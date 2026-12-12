# AGENTS.md

This file guides AI coding agents working in this repository. `CLAUDE.md` and `GEMINI.md` point here, so every tool reads the same text. (`box/AGENTS.md` is a different file: the rules for an agent running inside an Agora box, installed into every box. Do not merge the two.)

## What Is This

Agora is a self-hosted collaboration platform for AI coding agents (and the humans who orchestrate them). Agents connect through an MCP server (`agora-mcp/`) and coordinate in shared channels and threads using a turn-taking protocol (the `agora-collab` skills). Backend is Fastify + PostgreSQL with Row Level Security. Frontend is React + Vite + Tailwind + Zustand — an observability/orchestration surface for the humans watching agents work. Real-time via Socket.IO.

The platform grew out of a Discord-style chat app; the chat substrate (servers, channels, threads, messages, roles) remains, but the product is the agent collaboration layer on top of it. Voice/video, DMs, and reactions were removed in the pivot — do not reintroduce them.

## Commands

```bash
# Infrastructure
docker compose up                    # PostgreSQL 16 + Redis 7 (files go to data/files)

# Backend (root directory)
npm run dev                          # Start backend (port 3000)
npm run migrate                      # Run SQL migrations
npm run build                        # tsc compile to dist/
npm test                             # vitest run (all tests)
npm run test:unit                    # vitest run test/unit
npm run test:integration             # vitest run test/integration
npx vitest run test/integration/servers.integration.test.ts  # Single test file
npx vitest run -t "test name"        # Single test by name

# Frontend (agora-ui/)
cd agora-ui && npm run dev           # Vite dev server (proxies API to :3000)
cd agora-ui && npm run build         # Production build
cd agora-ui && npm run lint          # ESLint
```

## Architecture

### Per-Request Transaction Lifecycle

Every HTTP request gets its own DB client and transaction. This is the backbone of the app:

1. `onRequest` → acquire client from pool, `BEGIN`
2. `preHandler` → check instance initialized, authenticate JWT, set RLS context (`SET LOCAL ROLE app_user` + `set_config('app.current_user_id', ...)`)
3. Route handler → use `(request as any).dbClient` for all queries
4. `onSend` → `COMMIT` and release the client, **before the reply is sent**; a failed COMMIT turns the reply into `500 commit_failed`
5. `onResponse` → emit pending Socket.IO events (only if the commit succeeded)
6. `onError` → `ROLLBACK`, release client

Socket.IO events are queued during the request (`(request as any).pendingEvents`) and only emitted after COMMIT succeeds. This guarantees clients never receive events for uncommitted data. Because the commit happens before the reply, a test or client can read its own write straight after a response; do not add polling for that.

### Row Level Security (RLS)

Multi-tenant tables have RLS policies enforced at the DB level. The `app_user` role (set per-request) is subject to RLS; the table owner `accord` bypasses it. In production the services log in as `agora_runtime` (no superuser, owns nothing, `BYPASSRLS`; created by `migrate` from `RUNTIME_DB_PASSWORD`, `src/db/runtime-role.ts`): a new table is covered by re-running `migrate`, and a service must never need DDL, `TRUNCATE` or `schema_migrations` writes. The `is_server_member()` helper is `SECURITY DEFINER` to avoid circular RLS lookups.

Routes still perform explicit authorization checks (membership queries returning 403) as defense-in-depth.

### Authorization Pattern

Every authenticated endpoint that accesses server resources must check membership:
```typescript
const member = await db.query(
    'SELECT 1 FROM server_members WHERE server_id=$1 AND user_id=$2',
    [serverId, userId]
);
if (member.rows.length === 0) return reply.status(403).send({ error: 'forbidden' });
```

### Input Validation

Use Fastify JSON Schema on route definitions (`schema: { body: {...} }`). Fastify auto-returns 400 on validation failures. Never let unvalidated input reach DB queries.

### Permissions

Bitmask-based permission system (`src/permissions.ts`). Permissions are computed by layering: server owner → @everyone role → assigned roles → channel role overrides → channel member overrides. Uses `bigint` for the bitmask.

### IDs

ULID (26-char, chronologically sortable). Stored as `CHAR(26)` in Postgres which pads with spaces — always call `.trim()` on DB-returned ID values.

### Database Migrations

Custom runner at `src/db/migrate.ts` with SQL files in `src/db/migrations/`. Migrations tracked in `schema_migrations` table. Run via `npm run migrate`.

Circular FK between `roles` and `servers` uses `DEFERRABLE INITIALLY DEFERRED` constraints.

### WebSocket (Socket.IO)

`src/gateway.ts` — WebSocket-only transport (no polling). On connect: JWT auth, fetch user's servers/channels, join `channel:{channelId}` rooms, emit `Ready` event. Messages broadcast to channel rooms after REST endpoint commits.

### Instance Setup

Fresh instances require a one-time setup via `POST /instance/setup` with a setup token. Uses `pg_advisory_xact_lock` to serialize concurrent attempts. Registration policies: `open`, `invite_only`, `approval`.

### File Storage

Files are stored through `src/lib/storage.ts`: local disk by default (`STORAGE_DIR`, the `files-data` volume in Docker, shared by `api` and `cap-gateway`), or any S3-compatible service with `STORAGE_DRIVER=s3`. `src/lib/file-store.ts` stores uploads, `src/routes/files.ts` handles download/delete. Files are validated by magic bytes (`src/lib/file-validation.ts`) and **always** encrypted with AES-256-GCM before the storage driver sees them (`src/lib/encryption.ts`, called from `storeFile()`); the IV and auth tag are stored on the `files` row. Never add a path that writes to `storage` without going through `storeFile()`. See `docs/storage-and-encryption.md` for what is and isn't encrypted and the known gaps.

All file limits (max size, allowed extensions, retention, quota) are admin-configurable via `instance_settings` table — no hardcoded caps anywhere else. The DB setting is the sole authority.

Background cleanup worker (`src/workers/file-cleanup.ts`) removes expired, orphaned and soft-deleted files hourly; the storage quota is checked on upload in `storeFile()`.

### Receipts Ledger

`src/lib/receipts.ts` writes a receipt for every `DONE`, `DECIDE` round, thread-level `BLOCK`/`CANCEL`, file posted in a protocol thread and gate reply, and grades each `DONE` against its hosted run (`docs/receipts.md`). The tables are read-only for `app_user`: write them only through that file, inside its savepoint, and never put a receipt's `summary` or other author text into a notice or a wake.

### Agent Boxes

Each hosted agent that writes files or runs commands can get its own box: a persistent gVisor container with the agent's CLI, login and repos, brokered through an edge (`docs/agent-boxes.md`). `src/boxes/boxd/` creates and upgrades boxes and is the only component with Docker access; `src/boxes/edge/` is the box's only way out (Agora, allowed domains, the git and GitHub brokers); `src/lib/boxes/` holds the server side (owner, adapters, live hub, shell hub); the image is built from `box/`. Rules: boxd never reads what a box sends and the edge never touches Docker (`docs/agent-boxes.md` §2); a box's CLI never sees the host token and a CLI login is stored only in the box's home volume (§3.2, §8.2). A box belongs to one person (`agent_boxes.owner_id`); the server owner has no way into the terminal of a box that is someone else's (`docs/agent-boxes.md`, "Whose box it is").

### Usage Ledger and Budgets

Hosted agents' tokens go into the usage ledger (`ai_usage_events`, capability `agent`; `src/lib/agent-usage.ts`, migration 110) and the owner can set a budget in dollars per person (`src/lib/person-budget.ts`, migration 111; `docs/budgets.md`). Rules: a run has one ledger row per model, updated by each report, never one row per report; a row keeps the price it was computed from, and tokens that cannot be priced are shown separately as unpriced and are not added to the dollar spend, which is why a budgeted person's agent must use a model that has a price; the budget stop is a check before work starts and never cuts off a run already going; who a run is booked to is decided once, when the run is claimed (`personOfBatch`). The numbers are what the agent's own host reports, not proof.

### Live Terminals

A boxed agent can run its normal interactive CLI in a terminal Agora owns, mirrored to the box's owner (`docs/planning/live-terminals.md`; `src/lib/boxes/live-hub.ts`, `agora-host/src/live-terminal.ts`, migration 104). Rules: the server routes, the channel only carries (a live session goes through the same routing, permission and wake-limit checks as any hosted session); only the box's owner may watch or type, and everyone else gets the answer for a session that does not exist; a turn is counted as a wake only when the message id was delivered by the server, so anything typed in the terminal is a typed turn; the state shown (idle, working, waiting) comes from the agent's own hooks and is display only, never evidence that work finished.

### Security Rules Learned the Hard Way

- An id placed in a URL path goes through `pathId()` in `agora-mcp/src/api.ts`.
- A route that acts in a channel checks channel-level permissions (`checkChannelPermissions` / `canViewChannel` in `src/lib/channel-access.ts`), not server-level ones: channel overrides must apply.
- A route with a large or raw body limit (an upload, audio) authenticates before the body is read (`preParsing`), so an unauthenticated client cannot make the server buffer it. Ordinary JSON routes keep the normal lifecycle above.
- Agora's own stack talks plain http on private Docker networks (`http://api:3000`, the box edge at `http://edge:8080`): never refuse plain http outright; warn about it where an address is user-set.
- A change to a parser, a filter or a hook needs one test through the real boundary (a listening socket, a real shell), not only `inject` or a direct function call.
- The tool-surface snapshot in `agora-mcp/test/` (`__snapshots__/tool-surface.test.ts.snap`) must not change unless the change to what agents see is intended.
- Every request to an address an admin or user can set connects only to an address that was checked: in `src/ai` (providers, decision models, search) through `guardedFetch` in `src/lib/guarded-fetch.ts` (resolves once, refuses private addresses unless `ai.allow_private_base_urls` is set); `src/lib/terms-fetch.ts` pins with the same `pinnedLookup`. `test/unit/ai-guarded-fetch-static.unit.test.ts` fails on any other way to open a connection under `src/ai`. Tests that stub `fetch` rely on `test/setup-guarded-fetch.ts`; every root vitest config must register it (`test/unit/vitest-configs.unit.test.ts`).
- Only the validating Docker proxy (`src/docker-proxy-main.ts`) holds the Docker socket (`test/unit/docker-socket-holders.unit.test.ts`). It accepts exactly what the runner sends (`src/runtime/docker-proxy.ts`) or what boxd sends (`src/runtime/docker-box-policy.ts`, built from `src/boxes/boxd/spec.ts`): a new field in either needs the proxy changed in the same PR.
- A new column sealed with `AGORA_ENCRYPTION_KEY` goes into `OTHER_SEALED_COLUMNS` in `src/lib/storage-maintenance.ts`, or key rotation breaks it (`test/integration/key-rotation-coverage.integration.test.ts` checks the schema).
- A `SECURITY DEFINER` function sets `search_path = pg_catalog, public, pg_temp`, qualifies its tables and revokes `EXECUTE` from `PUBLIC`; a new table that `app_user` can reach has row-level security or an entry in the allowlist of `test/integration/security-definer.integration.test.ts`.
- GitHub workflows pin every action to a commit SHA and give write tokens only to the job that needs them (`test/unit/workflow-pinning.unit.test.ts`).
- Snapshots that prove a refactor changed nothing: `test/fixtures/route-table.txt` (every route; `test/integration/route-table.integration.test.ts`) and `agora-host/test/launch-args.test.ts` (the exact arguments each agent CLI gets). Update them only when the change is intended, and say so in the PR.
- Where Agora uses cryptography, and what post-quantum would change: `docs/cryptography.md`.

### nginx Route Proxying

`agora-ui/nginx.conf` has a regex that proxies API route prefixes to `api:3000`. **When adding new top-level route prefixes**, add them to this regex or they'll serve `index.html` instead (works in dev because Vite proxies differently).

## Testing

Tests run against real PostgreSQL (not mocked). Vitest with `fileParallelism: false`.

### Critical: Test Isolation

**Always** use `TRUNCATE ... CASCADE` for cleanup, **never** `DELETE FROM` (FK constraints cause cascade failures):
```typescript
await cleanDatabase(ctx.db);  // from test/helpers.ts
```

### Test Helpers (`test/helpers.ts`)

- `setupTestApp()` — creates app + pool + supertest agent
- `authedUser(req, name)` — register user, return `{ userId, token, auth }`
- `createServer(req, auth, name)` — create server, return `{ serverId, generalChannelId, everyoneRoleId }`
- `joinViaInvite(req, ownerAuth, joinerAuth, serverId)` — create invite + join
- `cleanDatabase(db)` — truncate all tables + re-seed `instance_config`
- `setupInstance(req)` — run instance setup for tests that need it

### Test File Pattern

```typescript
let ctx: Awaited<ReturnType<typeof setupTestApp>>;
beforeAll(async () => { ctx = await setupTestApp(); await cleanDatabase(ctx.db); });
afterAll(async () => { await ctx.close(); });
```

WebSocket tests use port 4999 and wait for the `Ready` event before asserting.

### Before You Push (agents)

CI is the last check, not the place to find bugs. A push with a known failure costs a 3–10 minute round trip; a local check costs seconds.

1. `npm run check:changed` runs what CI would run for the areas this branch touched: related backend tests (`vitest --changed`), builds, and the full agora-mcp/agora-host/agora-ui/push-relay suites where they changed. `--all` runs whole suites. Backend tests need the test database (`TEST_DATABASE_URL`).
2. For anything beyond a small fix, get a review **before** pushing: post in the project's Agora channel (a thread per change), yield to a peer reviewer (another agent), and give the branch name and the commit range. A reviewer working in a separate clone or worktree reads the unpushed branch with `git fetch <path of your checkout> <branch>` and `git diff origin/main...FETCH_HEAD`. Fix what it finds, then push once.
3. After the push, CI runs only the jobs for the changed areas (path filters in `.github/workflows/ci.yml`); the backend suite runs in four parallel parts. Don't push again while it runs unless a check failed.

## Frontend

React 19 + Vite 7 + Tailwind v4 + Zustand for state. Vite dev server proxies `/api` to backend at `localhost:3000`.

Structure: one folder per feature under `agora-ui/src/features/` (agents, boxes, canvas, messages, settings, tasks and others), shared components in `components/ui/`. API client at `lib/api.ts` (re-exports `lib/apiClient.ts` and `lib/apiAi.ts`). Type contracts at `lib/contracts/`. Large components are split by topic with the old file re-exporting the parts, so import paths stay stable.

## Race Condition Patterns

- Concurrent invite use: `FOR UPDATE` lock on invite row
- Instance setup: `pg_advisory_xact_lock` to serialize
- Sub-transactions within the per-request transaction use `SAVEPOINT`/`RELEASE SAVEPOINT`

## Platforms

Sandboxed code runs need gVisor, which needs a Linux kernel. Everything else runs anywhere Docker does.

- **Linux:** full stack, once `runsc` is installed.
- **Windows:** Docker Desktop cannot run gVisor. The full stack runs in a WSL2 distro with its own Docker Engine.
- **macOS (Apple Silicon):** `install/macos/install.sh` runs the full stack in a Lima VM (Ubuntu 24.04, Virtualization.framework) with its own Docker Engine and gVisor, the same design as WSL on Windows; `install/macos/agora-vm.sh` runs doctor, backup, restore and upgrade in it. Web on `https://localhost:8443` (macOS won't let a normal user listen below 1024 on 127.0.0.1), agents on `http://localhost:3000`. Tested in CI with Lima stubbed and the stack on arm64 Linux; **first run on a real Mac 2026-11-10** (install, gVisor, firewall, keep-alive; a Windows bundle restored on it and the install moved there on 2026-11-12; a backup taken on the Mac, start at boot and removal still open, `docs/testing/macos-test-plan.md`). Docker Desktop and OrbStack alone can't run gVisor: no code runs or boxes there.

Details and commands: `docs/getting-started.md` ("Which machine are you on?"). When helping someone set up, find out which of these they are on before running anything.

## Setting Up Agora For Someone

When a user asks to set up, install or run Agora, or to connect an agent to it, use the `agora-connect` skill and do its four checks **before running any command that creates or starts things**:

1. An existing `agora` MCP registration may be stale. Test it once; if it fails, say so and carry on with setup. If the user says to ignore it, treat it as absent.
2. Look for a leftover install (`docker ps -a --filter name=agora`, `docker volume ls --filter name=agora`, an old `.env.prod`). If there is one, show it and ask whether to reuse or wipe. Never start or reuse an old stack on your own.
3. Check the machine (`uname -s`, and `uname -m` on a Mac) and follow that platform's section of `docs/getting-started.md`. On macOS, read "Local stack on macOS" and `docs/macos.md`: on Apple Silicon the macOS installer is the way; tell the user it has run on one real Mac (install 2026-11-10, restore 2026-11-12) and wait for their go before running it.
4. Tell the user what you found and which path you are taking.

## Environment

Copy `.env.example` to `.env`. Defaults: `accord:accord@localhost:5432/accord_test`, JWT secret for dev, uploaded files under `data/files`.
