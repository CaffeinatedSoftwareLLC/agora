# Backend Architecture

Agora's backend is built on **Fastify 5**, **PostgreSQL 16**, **Socket.IO 4**, and **Redis 7** (ioredis 5). The core design principle is that every HTTP request runs inside a dedicated PostgreSQL transaction with Row Level Security (RLS) enforced, and WebSocket events are only emitted after the transaction commits.

---

## Table of Contents

- [Per-Request Transaction Lifecycle](#per-request-transaction-lifecycle)
- [Row Level Security (RLS)](#row-level-security-rls)
- [Authentication](#authentication)
- [Authorization](#authorization)
- [Permission System](#permission-system)
- [Database Schema](#database-schema)
- [Migrations](#migrations)
- [WebSocket Gateway](#websocket-gateway)
- [Race Condition Patterns](#race-condition-patterns)
- [Input Validation](#input-validation)
- [Bot Infrastructure](#bot-infrastructure)
- [Threads](#threads)
- [File Storage and Encryption](#file-storage-and-encryption)
- [Decision Model](#decision-model)
- [Multi-speaker speech](#multi-speaker-speech)

---

## Per-Request Transaction Lifecycle

This is the most important pattern in the codebase. Every HTTP request gets its own database client and transaction, ensuring isolation and enabling RLS enforcement.

**Source:** `src/app.ts`

```
    HTTP Request
        |
        v
  +-------------------+
  | onRequest          |  Acquire client from pool, BEGIN transaction
  +-------------------+
        |
        v
  +-------------------+
  | preHandler #1      |  Initialization gate: reject if instance not set up (503)
  +-------------------+
        |
        v
  +-------------------+
  | preHandler #2      |  Auth: verify JWT, set (request).userId
  |                    |  Skips: /health, /auth/*, /instance/*
  +-------------------+
        |
        v
  +-------------------+
  | preHandler #3      |  RLS context (if userId exists):
  |                    |    SET LOCAL ROLE app_user
  |                    |    set_config('app.current_user_id', userId, true)
  +-------------------+
        |
        v
  +-------------------+
  | Route Handler      |  Uses (request).dbClient for all queries
  |                    |  Stashes events in (request).pendingEvents
  +-------------------+
        |
    success?
   /        \
  yes        no
  |           |
  v           v
+-----------+ +-----------+
| onSend    | | onError   |
| COMMIT    | | ROLLBACK  |
| release   | | release   |
| client    | | client    |
+-----------+ +-----------+
  |
  v  reply is sent
+-----------+
| onResponse|
| emit WS   |
| events    |
+-----------+
```

### Key details

- **Client acquisition**: `onRequest` calls `db.connect()` to get a dedicated `PoolClient`, then immediately `BEGIN`s a transaction. The client is stored on `(request as any).dbClient`.

- **RLS activation**: After the auth middleware sets `userId`, a second `preHandler` runs `SET LOCAL ROLE app_user` and `set_config('app.current_user_id', userId, true)`. `SET LOCAL` scopes the role change to the current transaction only.

- **Pending events queue**: Route handlers never emit Socket.IO events directly. Instead, they push event descriptors onto `(request as any).pendingEvents`:
  ```typescript
  (request as any).pendingEvents = (request as any).pendingEvents || [];
  (request as any).pendingEvents.push({
      room: `channel:${channelId.trim()}`,
      event: 'Message',
      data: message,
  });
  ```

- **Commit before the reply**: The `onSend` hook `COMMIT`s and releases the client *before* the response goes out. A client that acts on a response at once (uses a token it was just issued, reads back what it wrote) therefore always finds the data. Until 0.2.0 the commit happened in `onResponse`, after the reply, and such a client could arrive first; that race was the cause of the flaky integration tests.

- **A failed COMMIT is a 500**: if the commit throws (for example a deferred foreign key, which Postgres only checks at commit), the transaction is rolled back, the reply becomes `500 { "error": "commit_failed" }`, and no events are emitted. `request.txCommitted` records the outcome.

- **Post-commit emission**: The `onResponse` hook runs after the reply. It emits each entry of `pendingEvents` via Socket.IO, and only if the transaction committed, so clients never receive events for data that isn't saved. If a reply ever bypasses `onSend`, `onResponse` commits as a fallback.

- **ServerJoin room-join-before-emit**: When emitting a `ServerJoin` event, the `onResponse` hook first joins the user's sockets into the new channel rooms *before* emitting the event, preventing a race where the user could miss early channel events.

- **Pending disconnects**: Admin suspension routes stash user IDs in `(request as any).pendingDisconnects`. After commit, these users are force-disconnected from WebSocket with an `account_suspended` error.

- **Error path**: `onError` runs `ROLLBACK` and releases the client. No events are emitted. A handler that *returns* an error reply (for example `reply.status(403).send(...)`) is not an error in this sense: its transaction is committed like any other.

---

## Row Level Security (RLS)

RLS provides defense-in-depth authorization at the database level, independent of application-layer checks.

**Source:** `src/db/migrations/006_row_level_security.sql`

### Roles

| Role | Purpose | RLS? |
|------|---------|------|
| `accord` | Table owner, used by the migration runner (and by every service in dev and tests) | Bypasses RLS |
| `agora_runtime` | Login of every production service except `migrate`: not a superuser, owns nothing, cannot create, alter or truncate tables or change policies or roles. SELECT/INSERT/UPDATE/DELETE on every table (SELECT only on `schema_migrations`), USAGE/SELECT on sequences. Created by `src/db/runtime-role.ts` | Bypasses RLS (`BYPASSRLS`) |
| `app_user` | Non-login role, set per-request via `SET LOCAL ROLE` | Subject to RLS |

The `app_user` role is granted to the connection role (`GRANT app_user TO current_user`) so that `SET LOCAL ROLE app_user` works within transactions; the runtime role is a member too.

`migrate` (`src/db/migrate.ts`) creates or updates `agora_runtime` after the migrations when `RUNTIME_DB_PASSWORD` is set, and re-applies its rights to every table that exists then, so a new table is covered before any service starts. It gives Postgres a SCRAM-SHA-256 verifier computed in Node, not the password. The production compose file sets the variable on `migrate` only and builds the other services' `DATABASE_URL` from it; dev, tests and external setups leave it unset and connect as the owner. `agora_runtime` keeps `BYPASSRLS` because logins, the gateway, the runner and `asService` read across users, so a taken-over service can still read and write every row; what it cannot do is change the schema or policies, switch row-level security off, become `accord`, or run programs in the database container. `migrate` runs on `compose up`, not on a Docker restart; the role survives a restart. Rolling back to a release whose compose file uses `accord` is safe: the extra role stays unused.

### Helper function

```sql
CREATE OR REPLACE FUNCTION is_server_member(p_server_id CHAR(26), p_user_id TEXT)
RETURNS BOOLEAN
LANGUAGE sql
SECURITY DEFINER          -- Runs as the function owner (accord), bypassing RLS
SET search_path = public  -- Security best practice
AS $$
    SELECT EXISTS (
        SELECT 1 FROM server_members
        WHERE server_id = p_server_id AND user_id = p_user_id
    );
$$;
```

This function is `SECURITY DEFINER` because RLS on `server_members` would otherwise create a circular dependency: to read `server_members` you'd need to already be a server member.

### Active policies

**server_invites** (RLS enabled):
- `SELECT`: open to all (`USING (true)`) -- anyone can look up an invite code to consume it
- `INSERT`: only members (`is_server_member(server_id, current_user_id)`)
- `UPDATE`: open (`USING (true)`) -- use_count increment allowed for invite consumption

**server_members** (RLS enabled):
- `INSERT`: self-insert only (`user_id = current_user_id`)
- `SELECT`: own rows or co-members (`user_id = current_user_id OR is_server_member(server_id, current_user_id)`)

**channels** (RLS enabled):
- `SELECT`: DM channels open (`server_id IS NULL`), server channels require membership
- `INSERT`: same rule as SELECT

### Per-request RLS activation

```typescript
// src/app.ts, preHandler #3
app.addHook('preHandler', async (request) => {
    const client = (request as any).dbClient;
    const userId = (request as any).userId;
    if (client && userId) {
        await client.query('SET LOCAL ROLE app_user');
        await client.query(
            `SELECT set_config('app.current_user_id', $1, true)`,
            [userId]
        );
    }
});
```

The `true` parameter in `set_config` makes the setting local to the current transaction. When the transaction commits or rolls back, the role and setting are automatically cleared.

---

## Authentication

**Source:** `src/auth/tokens.ts`, `src/auth/passwords.ts`, `src/auth/middleware.ts`, `src/auth/bot-tokens.ts`

### Password hashing

Passwords are hashed with **Argon2id** (via the `argon2` package, version 0.41+):

```typescript
// src/auth/passwords.ts
import argon2 from 'argon2';

export async function hashPassword(password: string): Promise<string> {
    return argon2.hash(password, { type: argon2.argon2id });
}

export async function verifyPassword(password: string, hash: string): Promise<boolean> {
    try {
        return await argon2.verify(hash, password);
    } catch {
        return false;
    }
}
```

### JWT tokens

Tokens are signed using `jsonwebtoken` with a configurable secret (`JWT_SECRET` env var, defaults to `dev-secret-do-not-use-in-prod`). Tokens carry a single claim: `{ userId: string }`.

```typescript
// src/auth/tokens.ts
export function generateToken(payload: TokenPayload, secret: string): string {
    return jwt.sign(payload, secret);  // No expiration set (v1 tradeoff)
}

export function verifyToken(token: string, secret: string): TokenPayload {
    return jwt.verify(token, secret) as TokenPayload;
}
```

**v1 tradeoff**: Tokens do not have an expiration. The `sessions` table exists in the schema (with refresh token hashing and expiry columns) but is not yet wired up. Tokens are held in memory only on the frontend.

### Auth middleware

```typescript
// src/auth/middleware.ts
export async function requireAuth(request, reply) {
    // 1. Extract Bearer token from Authorization header
    // 2. Verify JWT signature, extract userId
    // 3. Check account_status in DB:
    //    - 'pending' -> 403 account_pending
    //    - 'suspended' -> 403 account_suspended
    //    - 'active' -> proceed
    // 4. Set (request).userId
}
```

### Instance admin middleware

```typescript
export async function requireInstanceAdmin(request, reply) {
    // Checks users.is_instance_admin flag
    // Returns 403 insufficient_permissions if false
    // Sets (request).isInstanceAdmin = true
}
```

Admin routes use this as a `preHandler`:
```typescript
app.get('/admin/stats', {
    preHandler: [requireInstanceAdmin],
}, handler);
```

### Bot token authentication

**Source:** `src/auth/bot-tokens.ts`, `src/auth/middleware.ts`

Bots authenticate with `Authorization: Bot bot_<tokenId>.<secret>` headers. The token format is `bot_<tokenId>.<secret>` where the secret is Argon2-hashed in the `bot_tokens` table.

Bot auth is restricted to an explicit **route allowlist** — only message, channel, cursor, and bot self-info endpoints are accessible. The `requireAuth` middleware detects the `Bot ` prefix and routes to the bot auth path, which:
1. Parses the `bot_<tokenId>.<secret>` format
2. Looks up the token by ID, verifies the secret hash
3. Checks the token is not revoked
4. Sets `(request).userId` to the bot's user ID and `(request).isBot = true`
5. Updates `last_used_at` for audit

Bots are **not** in the `server_members` table — they use `bot_channel_access` for authorization. This is intentional to limit bot scope.

---

## Authorization

Authorization is enforced at two layers (defense-in-depth):

### Layer 1: Route-level membership checks

Every route that accesses server resources explicitly checks membership before proceeding:

```typescript
// Standard pattern used across all server-resource routes
const member = await db.query(
    'SELECT 1 FROM server_members WHERE server_id = $1 AND user_id = $2',
    [serverId, userId]
);
if (member.rows.length === 0) {
    return reply.status(403).send({ error: 'Not a member of this server' });
}
```

For channels, a shared utility checks access (bots via `bot_channel_access`; the DM branch is a pre-pivot leftover, since DM channels are no longer created):

```typescript
// src/routes/shared.ts
export async function checkChannelMembership(db, channelId, userId): Promise<boolean> {
    // 1. Look up channel to get server_id
    // 2. If server channel: check server_members
    // 3. If DM channel: check channel_members
}
```

### Layer 2: RLS policies at the DB level

Even if a route-level check were accidentally skipped, the RLS policies on `server_members`, `channels`, and `server_invites` would prevent unauthorized data access.

---

## Permission System

**Source:** `src/permissions.ts`

Permissions use a **bigint bitmask** with 20 defined permission types:

| Bit | Permission | Bit | Permission |
|-----|-----------|-----|-----------|
| 0 | Administrator | 10 | ViewChannel |
| 1 | ManageServer | 11 | SendMessages |
| 2 | ManageChannels | 12 | ManageMessages |
| 3 | ManageRoles | 13 | EmbedLinks |
| 4 | ManageEmoji | 14 | UploadFiles |
| 5 | KickMembers | 16 | MentionEveryone |
| 6 | BanMembers | 17 | ReadMessageHistory |
| 7 | CreateInvites | 18 | UseExternalEmoji |
| 8 | ChangeNickname | 27 | ManageBots |
| 9 | ManageNicknames | 28 | UseBots |

Bits 15 and 19–26 held reactions and voice permissions, which were removed in the pivot to agent collaboration. They stay unassigned so existing role bitmasks keep their meaning; `ALL_PERMS_MASK` still covers bits 0–28.

### Permission computation order

The `computePermissions()` function layers permissions in this order:

1. **Server owner**: If `userId === server.ownerId`, return `ALL_PERMS_MASK` (bits 0–28 set).
2. **@everyone role**: Start with the `@everyone` role's permissions bitmask.
3. **Assigned roles**: OR all assigned role permissions together.
4. **Administrator shortcut**: If `Administrator` bit is set, return `ALL_PERMS_MASK`.
5. **@everyone channel override**: Apply the `@everyone` role's channel-specific allow/deny.
6. **Role channel overrides**: Aggregate all role overrides, then apply once.
7. **Member channel override**: Final word -- per-user channel override applied last.

The apply logic for each override step:
```
permissions = (permissions & ~deny) | allow
```

### Default @everyone permissions

New servers' `@everyone` role gets (`DEFAULT_EVERYONE_PERMS`): `ViewChannel`, `SendMessages`, `ReadMessageHistory`, `EmbedLinks`, `UploadFiles`, `UseExternalEmoji`, `CreateInvites`, `ChangeNickname`, `ManageChannels`. Migration `066` added `ManageChannels` to the `@everyone` role of servers created before it.

### Where bits are enforced

| Bit | Checked by |
|-----|-----------|
| SendMessages | People posting, replying and editing a message (`canPostInChannel` in `src/lib/channel-access.ts`, with ViewChannel), and people uploading (with ViewChannel and UploadFiles: nobody uploads into a channel they can't see). Bots are not gated by it when posting: their explicit channel access (`bot_channel_access`), with the pause and account checks, is the gate, so a channel can deny SendMessages to `@everyone` and still let its agents post. To silence a bot, remove its channel access. The other routes bots post through (subtasks, handoffs, browser previews, run output) follow the same rule, and so do uploads: a bot needs its channel access and UploadFiles (`uploadPermissions` in `src/lib/channel-access.ts`). |
| MentionEveryone | `@everyone` in a post or reply notifies members only when the author (person or bot) holds it; otherwise it stays plain text (`mentionsEveryone` is false, no mention counts). |
| ManageChannels | Creating a channel (checked against the server's permissions). Bots are refused whatever their roles. |
| CreateInvites | Creating an invite. Removing it does not revoke invites already created; delete those separately. |
| ManageRoles | Role and override routes, with the hierarchy rule below. |

The owner holds every bit, and Administrator implies every bit except DirectAgents.

**Role hierarchy.** A caller who is neither the owner nor an Administrator may only edit, delete, assign or unassign a role, or set an override on it, when everything the role grants is their own: its permissions within their server permissions, and each of its channel overrides' allow bits within their permissions in that channel. A new value must also be within their permissions. Assigning or unassigning a role also needs the member to be in reach: their server permissions all the caller's, and they are neither the owner nor an Administrator. A role carrying only denies (a "Muted" role) is within anyone's reach, so the member is what keeps it off someone more powerful. Unassigning or deleting a role lifts the denies in its channel overrides, and a lifted deny counts as a grant: the caller must hold those bits in each of those channels, so a muted member can't unmute themselves, or everyone, by removing the role. A role carrying Administrator is therefore out of a non-admin's reach. Roles that carry DirectAgents, in their permissions or in any channel override, stay with the owner whoever the caller is: only the owner assigns, unassigns, deletes or edits them, every field included (name, colour, hoist, mentionable, position, permissions). `@everyone` is the exception: when it carries DirectAgents, the owner and Administrators still edit it, and only adding or removing the bit is the owner's. Who directs is shown by the `[DIRECTOR]` tag and `GET /channels/:id/directors`, not by a role's name or colour. Channel overrides on such a role follow the usual rules below, except that adding or removing DirectAgents in one is the owner's alone. So an Administrator can still hide a channel from a director (a ViewChannel deny on their role, on `@everyone` or on the member), and a director who can't see a channel doesn't direct there: who may see a channel is ordinary channel management; who holds DirectAgents is the owner's. Changing `@everyone`'s permissions, or setting or removing an `@everyone` channel override, needs the owner or Administrator: those reach every member at once, so ManageRoles alone could lock everyone out of a channel or the server.

**Channel overrides.** Listing, setting or removing a channel's overrides needs ManageRoles and ViewChannel in that channel. For a caller who is neither the owner nor an Administrator, what an override grants (its allow bits, and any deny bits it lifts, including by being removed) must be bits they hold in that channel, so an override can't open a channel hidden from them or lift a deny that applies to them. A member override may only target a member whose server permissions are all the caller's, never the owner or an Administrator.

**A deny on a shared role reaches every holder.** The hierarchy looks at the role and at what the override grants, not at who holds the role. So a caller who may set an override on a role can deny a bit on it in a channel, and that deny reaches everyone holding the role, including members more powerful than the caller. Discord behaves the same way. What bounds it: the owner and Administrators are not affected (Administrator ignores overrides for every bit except DirectAgents, and adding or removing DirectAgents in an override is the owner's alone); an allow for the bit in another of the member's role overrides in that channel, or in their member override, still wins; and a deny never grants the caller anything. A ViewChannel deny also takes away a director's authority in that channel, since directing needs ViewChannel. To keep a powerful member out of reach, don't give them roles that less powerful managers can edit.

---

## Database Schema

### ID generation

All entities use **ULID** (Universally Unique Lexicographically Sortable Identifier) generated by a monotonic factory (`src/utils/ulid.ts`). ULIDs are 26-character, chronologically sortable strings.

**Important**: ULIDs are stored as `CHAR(26)` in PostgreSQL, which pads with trailing spaces. Always call `.trim()` on DB-returned ID values.

### Core tables

```
users
  id              CHAR(26) PK
  username        VARCHAR(32) UNIQUE
  email           VARCHAR(255) UNIQUE
  password_hash   TEXT (Argon2id)
  display_name    VARCHAR(64)
  avatar_id       CHAR(26)
  status_text     VARCHAR(128)
  status_mode     VARCHAR(12) DEFAULT 'online'
  is_instance_admin  BOOLEAN DEFAULT false
  account_status  VARCHAR(20) DEFAULT 'active'  -- 'active' | 'pending' | 'suspended'
  created_at      TIMESTAMPTZ

sessions
  id              CHAR(26) PK
  user_id         CHAR(26) FK -> users
  token_hash      TEXT
  expires_at      TIMESTAMPTZ
  (Not yet wired up -- v1 uses JWT only)

roles
  id              CHAR(26) PK
  server_id       CHAR(26) FK -> servers (DEFERRABLE INITIALLY DEFERRED)
  name            VARCHAR(64)
  permissions     BIGINT DEFAULT 0
  is_everyone     BOOLEAN DEFAULT false
  position        INTEGER DEFAULT 0
  -- Unique constraint: one @everyone per server

servers
  id              CHAR(26) PK
  name            VARCHAR(100)
  owner_id        CHAR(26) FK -> users
  everyone_role_id CHAR(26) FK -> roles (DEFERRABLE INITIALLY DEFERRED)
  system_channel_id CHAR(26) FK -> channels (DEFERRABLE INITIALLY DEFERRED)

channels            -- types 1/2 (DMs) and 4 (voice) are pre-pivot schema; no longer created or served
  id              CHAR(26) PK
  channel_type    SMALLINT    -- 0=saved_messages, 1=dm, 2=group_dm,
                              -- 3=server_text, 4=server_voice, 5=server_category
  server_id       CHAR(26) FK -> servers (NULL for DMs)
  name            VARCHAR(100)
  last_message_id CHAR(26)
  position        INTEGER DEFAULT 0
  -- CHECK: server channels require server_id; DMs forbid it

server_members
  server_id       CHAR(26) FK -> servers  \  composite PK
  user_id         CHAR(26) FK -> users    /
  nickname        VARCHAR(64)
  joined_at       TIMESTAMPTZ

member_roles
  server_id       CHAR(26)  \
  user_id         CHAR(26)   > composite PK
  role_id         CHAR(26)  /
  FK (server_id, user_id) -> server_members

messages
  id              CHAR(26) PK (ULID = chronological ordering)
  channel_id      CHAR(26) FK -> channels
  author_id       CHAR(26) FK -> users
  content         TEXT (NULL after soft delete)
  mentions_everyone  BOOLEAN DEFAULT false
  mentioned_role_ids CHAR(26)[]
  edited_at       TIMESTAMPTZ
  deleted_at      TIMESTAMPTZ (soft delete marker)

message_reactions   -- pre-pivot: reactions were removed, the table remains
  message_id      CHAR(26) FK -> messages
  user_id         CHAR(26) FK -> users
  emoji_type      SMALLINT (0=unicode, 1=custom)
  emoji_unicode   TEXT
  emoji_id        CHAR(26) FK -> emojis
  -- CHECK: exactly one of unicode or custom
  -- UNIQUE: (message_id, user_id, emoji_type, emoji_unicode, emoji_id)

channel_unreads
  channel_id      CHAR(26) FK -> channels  \  composite PK
  user_id         CHAR(26) FK -> users     /
  last_read_id    CHAR(26)
  mention_count   INTEGER DEFAULT 0

dm_pairs
  user_a          CHAR(26) FK -> users  \  composite PK
  user_b          CHAR(26) FK -> users  /
  channel_id      CHAR(26) FK -> channels UNIQUE
  -- CHECK: user_a < user_b (lexicographic)
  -- CHECK: user_a != user_b
```

### Bot tables

```
bot_tokens
  id              CHAR(26) PK
  bot_id          CHAR(26) FK -> users (bot=true)
  secret_hash     TEXT (Argon2id)
  name            VARCHAR(100)
  last_used_at    TIMESTAMPTZ
  created_at      TIMESTAMPTZ
  revoked_at      TIMESTAMPTZ

bot_channel_access
  bot_id          CHAR(26) FK -> users  \  composite PK
  channel_id      CHAR(26) FK -> channels /
  granted_by      CHAR(26) FK -> users
  created_at      TIMESTAMPTZ
  -- DB triggers enforce: server channels only, same server as bot

bot_read_cursors
  bot_id          CHAR(26) FK -> users  \  composite PK
  channel_id      CHAR(26) FK -> channels /
  last_read_id    CHAR(26)
  updated_at      TIMESTAMPTZ
```

Bot users reuse the `users` table with `bot = true`, nullable email/password, and additional columns:
- `bot_owner_id CHAR(26)` — the human user who created the bot
- `server_id CHAR(26)` — the server the bot belongs to
- `avatar_url TEXT` — data URI avatar (max 50KB)

CHECK constraints enforce bot/human invariants at the DB level (bots must have server_id, no email/password; humans must have email/password, no server_id/bot_owner_id).

### Thread columns on messages

Messages gain three thread-related columns:
- `thread_id CHAR(26)` — FK to parent message (NULL for top-level messages)
- `reply_count INTEGER` — denormalized count of replies (on parent only)
- `last_reply_at TIMESTAMPTZ` — timestamp of most recent reply (on parent only)
- `thread_closed_at TIMESTAMPTZ` — when the thread was closed (NULL = open)

### Additional tables

- **channel_members**: DM/group DM membership (pre-pivot, unused since DMs were removed)
- **channel_role_overrides**: Per-channel permission overrides for roles (allow/deny bitmasks)
- **channel_member_overrides**: Per-channel permission overrides for individual users
- **message_mentions**: Direct @user mentions (PK: message_id, user_id)
- **message_attachments**: File attachments on messages (denormalized channel_id for "all images in channel" queries)
- **files**: File registry: storage key, MIME type, size, per-file encryption IV and auth tag, soft-delete and expiry timestamps. `bucket` is a legacy column (always `agora-files`)
- **server_invites**: Invite codes with use counting and expiry
- **server_bans**: Ban records with reason and actor
- **relationships**: Friend/block/request status between users (pre-pivot, unused)
- **audit_log**: Admin action log with before/after change tracking
- **emojis**: Custom server emoji (linked to files)
- **instance_config**: Key-value store for instance-level settings

### Circular foreign key: roles <-> servers

`roles.server_id` references `servers(id)` and `servers.everyone_role_id` references `roles(id)`. Both constraints are `DEFERRABLE INITIALLY DEFERRED`, which means they are checked at transaction commit, not at statement execution. This allows the server creation sequence:

1. Insert `@everyone` role (with server_id that doesn't exist yet)
2. Insert server (with everyone_role_id referencing the role)
3. Both FKs validated at COMMIT

---

## Migrations

**Source:** `src/db/migrate.ts`, `src/db/migrations/`

The custom migration runner reads `.sql` files from `src/db/migrations/`, applies them in sorted order, and tracks applied versions in a `schema_migrations` table. Each migration runs in its own transaction.

| # | File | Description |
|---|------|-------------|
| 001 | `001_core_tables.sql` | Creates `users`, `sessions`, `roles`, `servers` tables. Establishes the circular FK between roles and servers using `DEFERRABLE INITIALLY DEFERRED`. |
| 002 | `002_channels_and_members.sql` | Creates `channels` (with channel_type CHECK constraint), `dm_pairs`, `channel_members`, `server_members`, `member_roles`. Adds category validation trigger. |
| 003 | `003_permissions.sql` | Creates `channel_role_overrides` and `channel_member_overrides` for per-channel permission overrides. |
| 004 | `004_messages.sql` | Creates `files`, `messages` (with full-text search index), `message_attachments`, `message_reactions`, `message_mentions`, `channel_unreads`. |
| 005 | `005_social_and_moderation.sql` | Creates `relationships`, `server_invites`, `server_bans`, `audit_log`, `emojis`. Wires up reaction emoji FK to emojis table. |
| 006 | `006_row_level_security.sql` | Creates the `app_user` role, grants table access, creates the `is_server_member()` SECURITY DEFINER function, and enables RLS policies on `server_invites`, `server_members`, and `channels`. |
| 007 | `007_instance_config.sql` | Creates `instance_config` key-value table with default rows: `setup_complete=false`, `registration_policy=open`, `instance_name=Agora`. |
| 008 | `008_instance_admin.sql` | Adds `is_instance_admin BOOLEAN` column to `users`. |
| 009 | `009_user_account_status.sql` | Adds `account_status VARCHAR(20)` column to `users` with CHECK constraint (`active`, `pending`, `suspended`). Supports registration approval workflows. |
| 010 | `010_nullable_audit_server_id.sql` | Makes `audit_log.server_id` nullable to allow instance-level admin actions that have no server context. |
| 011 | `011_grant_instance_config_to_app_user.sql` | Grants `SELECT, UPDATE` on `instance_config` to `app_user`. Required because the table was created in migration 007, after the blanket `GRANT ALL TABLES` in migration 006. |
| 012 | `012_instance_server_id.sql` | Stores the instance's server ID in `instance_config` (backfilled from the oldest server). |
| 013 | `013_ip_tracking_and_bans.sql` | Encrypted last-IP tracking on users (HMAC + ciphertext) and the `ip_bans` table. Removed again by 031. |
| 014 | `014_system_messages.sql` | Adds `messages.system_event`. Originally for call history; now used by system cards (runtime results, loop guard, reports). |
| 015 | `015_file_sharing.sql` | File sharing: extends `files` (channel, message, MIME type, storage key, encryption IV/tag, image dimensions), adds `instance_settings` for admin-set limits, file RLS. |
| 016 | `016_bot_infrastructure.sql` | Bot infrastructure: makes email/password nullable for bots, adds `bot_owner_id` and `server_id` to users with CHECK constraints enforcing bot/human invariants. Creates `bot_tokens`, `bot_channel_access`, `bot_read_cursors` tables. Adds `max_bot_hops` and `bot_rate_limit` columns to channels. Creates RLS policy for bot channel access via `is_bot_channel_member()` SECURITY DEFINER function. Three DB triggers enforce: (1) bot_channel_access targets server channels only, (2) bot and channel must share the same server, (3) bot_tokens reference bot users only. |
| 017 | `017_avatar_url.sql` | Adds `avatar_url TEXT` column to users for bot data URI avatars. |
| 018 | `018_channels_update_policy.sql` | Adds RLS UPDATE policy on channels for server members (enables bot config updates). |
| 019 | `019_threads.sql` | Thread support: adds `thread_id` FK, `reply_count`, `last_reply_at` to messages. Creates partial indexes for thread replies and active threads per channel. |
| 020 | `020_thread_close.sql` | Adds `thread_closed_at` column to messages. Recreates active threads index to exclude closed threads. |
| 021 | `021_ai_assistant.sql` | AI assistant: `ai_provider_config` (per server, encrypted key), `ai_usage_events` ledger, `ai_dispatch_log` for mention idempotency. |
| 022 | `022_bot_thread_cursors.sql` | `bot_thread_cursors`: per-thread read cursors for bots (channel cursors only cover top-level messages). |
| 023 | `023_thread_loop_guard.sql` | `channels.max_thread_bot_hops`: per-thread loop guard, 0 = off by default. |
| 024 | `024_message_protocol.sql` | `messages.protocol` JSONB: parsed agora-collab header (mode, state, yieldTo, decision, participants), set from content by `src/lib/protocol.ts`. |
| 025 | `025_bot_pause.sql` | Bot pause: paused bots can read but every write returns 423. |
| 026 | `026_provider_registry.sql` | Provider registry: any number of providers per server plus the capability → provider/model routing table, replacing the single key on `ai_provider_config`. |
| 027 | `027_runtime.sql` | Sandboxed runtime: `exec_runs` (audit record for every run, denied ones included) and `exec_run_tokens` (hashed per-run capability tokens). |
| 028 | `028_runtime_artifacts.sql` | `exec_runs.artifact_count` for files posted by a run. |
| 029 | `029_runtime_access.sql` | `users.runtime_access` (`none` / `approval` / `auto`): the per-bot "Code runs" setting. |
| 030 | `030_video_time_profile.sql` | A longer time profile for video (Veo) runs. |
| 031 | `031_remove_ip_tracking.sql` | Drops `ip_bans` and the `users.last_ip_*` columns: IP tracking and IP bans are removed, and every stored IP with them. |
| 032 | `032_run_token_bound_ip.sql` | `exec_run_tokens.bound_ip`: a run token is bound to the first address that uses it. |

---

## WebSocket Gateway

**Source:** `src/gateway.ts`

### Transport

Socket.IO is configured with **WebSocket-only transport** (no HTTP long-polling fallback):

```typescript
const io = new Server(app.server, {
    transports: ['websocket'],
    cors: { origin: '*' },
});
```

### Connection authentication

Two middleware functions run in sequence before `connection`, supporting both human and bot auth:

1. **Initialization gate**: Queries `instance_config` to verify `setup_complete = 'true'`. Rejects with `instance_not_initialized` error if not.

2. **Auth**: Extracts token from `socket.handshake.auth.token`. For `Bot ` prefixed tokens, validates via bot token auth (same as HTTP). For Bearer tokens, verifies JWT and checks `account_status`:
   - Missing/invalid token -> `Authentication required` / `Invalid token`
   - `account_status = 'pending'` -> `account_pending`
   - `account_status = 'suspended'` -> `account_suspended`

### Connection hydration

On successful connection, the gateway:

1. Joins the `user:{userId}` room (for targeted events like `ServerJoin`)
2. Fetches user info, servers, server channels, unread state, and co-member IDs
3. Joins `channel:{channelId}` rooms for all channels
4. Stores channel room IDs on the socket for disconnect cleanup
5. Filters online users to only those sharing a server
6. Emits a **Ready** event with the full hydration payload

### Room structure

| Room pattern | Purpose |
|-------------|---------|
| `channel:{channelId}` | Broadcasting messages, typing indicators, and thread updates to channel participants |
| `user:{userId}` | Sending targeted events to a specific user (e.g., ServerJoin after accepting an invite) |

### Presence tracking

Presence is tracked in an in-memory `Map<string, Set<string>>` mapping userId to socket IDs. This supports multiple connections per user (tabs/devices):

- **Connect**: If user was not previously online, broadcast `PresenceUpdate { status: 'online' }` to all their channel rooms
- **Disconnect**: Remove socket ID from set. If set becomes empty, broadcast `PresenceUpdate { status: 'offline' }`

### WebSocket events

#### Server -> Client events

| Event | Payload | Trigger |
|-------|---------|---------|
| `Ready` | `{ user, servers[], channels[], unreads[], onlineUserIds[] }` | On connection, after hydration |
| `Message` | `{ id, content, authorId, authorUsername, channelId, createdAt, mentions[], mentionsEveryone }` | POST `/channels/:id/messages` commits |
| `MessageUpdate` | `{ id, channelId, content, editedAt }` | PATCH `/channels/:id/messages/:msgId` commits |
| `MessageDelete` | `{ id, channelId, deletedAt }` | DELETE `/channels/:id/messages/:msgId` commits |
| `ServerJoin` | `{ server: { id, name, ownerId }, channels[] }` | POST `/invites/:code` commits (new member only) |
| `PresenceUpdate` | `{ userId, status: 'online' \| 'offline' }` | Socket connect/disconnect |
| `Typing` | `{ channelId, userId, username }` | Client sends `Typing` event |
| `BotReady` | `{ user, channels[] }` | Bot Socket.IO connect (subset of Ready) |
| `BotMessageStream` | `{ messageId, channelId, content, streaming }` | Built-in AI assistant streams a response |
| `MessageMention` | `{ messageId, channelId, mentionedUserId, ... }` | POST message with @bot mention (gated by UseBots permission) |
| `ChannelLoopGuard` | `{ channelId, message }` | Bot-to-bot loop detected (exceeds max_bot_hops) |
| `ThreadMetadataUpdate` | `{ messageId, channelId, replyCount, lastReplyAt, threadClosedAt }` | Reply created/deleted, or thread closed/reopened |

#### Ready event payload shape

```typescript
{
    user: {
        id: string,
        username: string,
    },
    servers: [{
        id: string,
        name: string,
        ownerId: string,
    }],
    channels: [{
        id: string,
        name: string,
        channelType: number,
        serverId: string | null,  // null for DM channels
    }],
    unreads: [{
        channelId: string,
        lastReadId: string | null,
        mentionCount: number,
    }],
    onlineUserIds: string[],  // filtered to co-members only
}
```

#### Client -> Server events

| Event | Payload | Effect |
|-------|---------|--------|
| `Typing` | `{ channelId: string }` | Broadcasts `Typing` event to the channel room (excluding sender) |

---

## Race Condition Patterns

### Concurrent invite use (FOR UPDATE)

**Source:** `src/routes/auth.ts`

When an invite-only registration validates an invite code:

```sql
SELECT code, server_id, max_uses, use_count, expires_at
FROM server_invites
WHERE code = $1
FOR UPDATE
```

`FOR UPDATE` locks the invite row for the duration of the transaction, preventing concurrent registrations from exceeding `max_uses`.

### Instance setup serialization (advisory lock)

**Source:** `src/routes/instance.ts`

```sql
SELECT pg_advisory_xact_lock(hashtext('instance_setup'))
```

`pg_advisory_xact_lock` acquires an exclusive lock that is held until the transaction commits or rolls back. This serializes concurrent setup attempts even if the `setup_complete` row is missing (e.g., from partial migration or data damage). After acquiring the lock, the handler double-checks `setup_complete` and user count as belt-and-suspenders guards.

### Server creation (SAVEPOINT)

**Source:** `src/routes/servers.ts`

Server creation uses a `SAVEPOINT` because the insert order matters for both deferred FKs and RLS:

1. Insert `@everyone` role (references server that doesn't exist yet -- deferred FK)
2. Insert server (references role -- deferred FK)
3. Insert server member (required before channel insert because RLS checks membership)
4. Insert `#general` channel (RLS passes because membership now exists)

---

## Input Validation

All routes use **Fastify JSON Schema validation** on their route definitions. Fastify automatically returns 400 with a validation error if the request body doesn't match the schema. This prevents unvalidated input from reaching database queries.

Example from message creation:

```typescript
app.post('/channels/:id/messages', {
    schema: {
        body: {
            type: 'object',
            required: ['content'],
            properties: {
                content: { type: 'string', minLength: 1, maxLength: 4000 },
            },
        },
    },
}, handler);
```

Query parameter validation is also used on paginated endpoints:

```typescript
schema: {
    querystring: {
        type: 'object',
        properties: {
            page: { type: 'integer', minimum: 1, default: 1 },
            limit: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
            status: { type: 'string', enum: ['active', 'pending', 'suspended'] },
            search: { type: 'string', minLength: 1 },
        },
    },
}
```

All database queries use **parameterized queries** (`$1`, `$2`, etc.) -- there is no string concatenation of user input into SQL.

---

## Bot Infrastructure

**Source:** `src/routes/bots.ts`, `src/routes/bot-self.ts`, `src/auth/bot-tokens.ts`, `src/auth/middleware.ts`

### Architecture

Bots are special user rows (`bot = true`) scoped to a single server. They do **not** appear in `server_members` — their access is controlled by an explicit channel allowlist (`bot_channel_access`). This limits blast radius: a bot can only see channels it's been assigned to.

### Token format

```
bot_<tokenId>.<secret>
```

The `<tokenId>` is a ULID (links to `bot_tokens.id`), and `<secret>` is a random string whose Argon2 hash is stored in `bot_tokens.secret_hash`. Tokens are shown once on creation.

### Bot REST API (`/bots/*`)

Requires `ManageBots` permission (bit 27) unless noted:

| Method | Endpoint | Description |
|--------|----------|-------------|
| POST | `/servers/:id/bots` | Create a bot (with initial token) |
| GET | `/servers/:id/bots` | List all bots in a server |
| GET | `/servers/:id/bots/:botId` | Get bot details |
| PATCH | `/servers/:id/bots/:botId` | Update bot (name, avatar) |
| DELETE | `/servers/:id/bots/:botId` | Delete bot (cascades tokens, access) |
| POST | `/servers/:id/bots/:botId/tokens` | Create a new token (owner/admin only) |
| GET | `/servers/:id/bots/:botId/tokens` | List tokens (owner/admin only), with `purpose`, `createdBy`, `createdByName` and `countsAsYou` for the caller (a live token on the caller's own bot that no other person made) |
| DELETE | `/servers/:id/bots/:botId/tokens/:tokenId` | Revoke a token (owner/admin only) |
| PUT | `/servers/:id/bots/:botId/channels/:channelId` | Grant channel access |
| DELETE | `/servers/:id/bots/:botId/channels/:channelId` | Revoke channel access |
| GET | `/bots/@me` | Bot self-info (bot token auth) |
| GET | `/bots/@me/cursors/:channelId` | Get read cursor |
| PUT | `/bots/@me/cursors/:channelId` | Update read cursor |

### Idempotency layer

Bot message sends support idempotency via the `Idempotency-Key` header. The flow:
1. `SET NX` in Redis with the key (30s TTL) — claims the request
2. If key already exists: return cached response (or 409 if in-flight)
3. On success: store the response body in Redis, replacing the in-flight marker
4. On failure/rollback: delete the key so retries can proceed

### Mention resolution

When a message contains `@botname`, the mention resolution queries both `server_members` (humans) and `bot_channel_access` (bots) via a UNION. Bot mentions fire `MessageMention` events (gated by `UseBots` permission) for the bot's Socket.IO connection.

### Loop guard

Off by default ([agent-limits.md](agent-limits.md)). When a channel has `max_bot_hops` set, a Redis-based per-channel counter tracks consecutive bot messages; when the count exceeds it, a system message is posted and the `ChannelLoopGuard` event is emitted. Human messages reset the counter. `NULL` (or 0) means no guard. `max_thread_bot_hops` is the same per thread.

### Rate limiting

Per-bot per-channel sliding window rate limit (default 10 messages/minute). Returns 429 with `retryAfter` header when exceeded.

---

## Threads

**Source:** `src/routes/threads.ts`, `src/db/migrations/019_threads.sql`, `src/db/migrations/020_thread_close.sql`, `src/db/migrations/084_thread_closure.sql`

### Design

Threads use a flat reply model (Discord-style): replies are regular message rows with `thread_id` pointing to the parent message. The parent message has denormalized `reply_count` and `last_reply_at` for fast thread indicator rendering without JOINs.

### Thread REST API

| Method | Endpoint | Description |
|--------|----------|-------------|
| POST | `/channels/:id/messages/:msgId/replies` | Create a reply (409 if thread closed; the body names the successor thread when there is one) |
| GET | `/channels/:id/messages/:msgId/replies` | List replies (cursor-paginated, oldest first). Headers: `X-Agora-Thread-State` (open/closed), and on a closed thread `X-Agora-Thread-Close-Reason` and `X-Agora-Thread-Successor` |
| GET | `/channels/:id/threads?limit&before&state` | List open threads (`state=open`, default, by last reply) or closed ones (`state=closed`, by close time) with LATERAL preview (2 latest replies). `X-Total-Count` is every matching thread, not the page |
| PATCH | `/channels/:id/messages/:msgId/thread` | Close or reopen a thread: `{ closed, reason?, successor? }` |

### Thread lifecycle

- **Reply creation**: Inserts the reply, increments parent's `reply_count`, updates `last_reply_at`
- **Reply deletion**: Soft-deletes the reply, decrements parent's `reply_count`, recalculates `last_reply_at` from remaining replies (preserves `thread_closed_at`)
- **Close/reopen**: Sets or clears `thread_closed_at` on the parent. Requires the parent's author, ManageMessages, or Administrator. The author of the thread's first `STATE=START` reply (unedited, by a bot or someone who could direct agents: an agent that ran a collaboration under someone else's message) may also close it and record why, but not reopen it or change a closure someone else recorded
- **Why and where (#132)**: a close can record `reason` (`done`, `blocked`, `cancelled`, `superseded`) and `successor` (a top-level message in the same channel; implies `superseded`) in `thread_close_reason` / `thread_successor_id`, with `thread_closed_by`. Recording either posts a `thread_closed` system notice in the thread; a later reason other than `superseded` drops the successor. Reopening clears all three
- **Stale-thread hint**: each open thread in the list has `newerRequestId`: the newest top-level message in the channel that @mentions the caller or YIELDs to it (by username, or a profile name it has run under here), not the caller's own, when it came after the thread's last reply. It is two indexed lookups per request. agora-mcp's `thread_list` shows it as a NOTE, so a returning agent checks the newer request before resuming an old thread
- **Closed thread guard**: Replies to closed threads return 409

### WebSocket events

- `Message` / `MessageUpdate` / `MessageDelete` events include `threadId` when the message is a reply
- `ThreadMetadataUpdate` is emitted on reply create/delete and thread close/reopen, carrying `replyCount`, `lastReplyAt`, and `threadClosedAt` (a close also carries `closeReason` and `successorId`)

### Exclusion from main feed

Replies (`thread_id IS NOT NULL`) are excluded from `GET /channels/:id/messages` — they only appear via the thread-specific endpoints. Parent messages include thread metadata (`replyCount`, `lastReplyAt`, `threadClosedAt`) in the message response.

---

## File Storage and Encryption

Operator-facing detail (keys, backups, upgrading from MinIO, known gaps) is in [Storage and Encryption](storage-and-encryption.md). This section covers the code.

### Pipeline

Every stored file goes through `storeFile()` in `src/lib/file-store.ts`. It has three callers: `POST /files/upload` (`src/routes/files.ts`), the capability gateway (`src/gateway/cap-gateway.ts`: `postFile()`, test reports, generated video) and the assistant's audio overview (`src/ai/assistant-handler.ts`). Callers authorize first; `storeFile()` then does, in order:

1. Size check against `files.max_size_bytes`.
2. Extension allowlist and magic-byte validation (`src/lib/file-validation.ts`). A mismatch is a `415`.
3. EXIF strip for images (re-encode with `sharp`), unless `files.exif_strip` is off. Animated GIFs are kept as-is.
4. **Encryption:** AES-256-GCM with `AGORA_ENCRYPTION_KEY` and a fresh 96-bit IV (`src/lib/encryption.ts`). Unconditional.
5. Quota check and `files` row insert in their own transaction, serialized instance-wide with `pg_advisory_xact_lock(hashtext('storage_quota'))`. The row stores the IV and auth tag.
6. `storage.put(key, ciphertext)`. If it fails, the row is deleted again and the caller gets a `502`.

The storage key is `<channelId>/<fileId>/blob`: the file name is only in the database row. (Files stored before 0.2.0 end in the sanitized file name; after a key rotation the leaf is `blob-<8 hex>`.)

`src/lib/storage-maintenance.ts` holds two one-off operations, each with a CLI in `src/tools/`: `stripFilenamesFromStorageKeys` (rename pre-0.2.0 blobs) and `rotateEncryptionKey` (re-encrypt files and provider keys, then switch the key fingerprint). Both write the new blob, then update the row, then delete the old blob, so an interruption never leaves a row pointing at the wrong bytes.

**The storage driver never sees plaintext.** New code must not call `storage.put` directly; go through `storeFile()`.

### Storage drivers

`src/lib/storage.ts` exports an `ObjectStore` (`init`, `put`, `get`, `remove`) chosen by `STORAGE_DRIVER`:

- `diskStore(root)` (default): files under `STORAGE_DIR`. Writes go to a temporary name and are renamed. A key with an empty, `.`, or `..` segment, a backslash or a NUL byte throws. `remove` also deletes the emptied parent directories.
- `s3Store(opts)`: any S3-compatible service, through the `minio` npm client (path-style requests). The bucket is created on `init()` if missing.

`get` returns `null` for a missing blob on both drivers.

In Docker, `api` and `cap-gateway` mount the same `files-data` volume at `/data/files`. Both processes call `storage.init()` at startup.

### Downloads and deletes

- `GET /files/:fileId` checks `ViewChannel` on the file's channel, reads the blob, decrypts it in process and sends it. Inline-safe MIME types (`INLINE_SAFE_MIMES`) are served `inline`, everything else as an `attachment`, always with `X-Content-Type-Options: nosniff`. A missing blob returns `404` and leaves the row alone.
- `DELETE /files/:fileId` (the uploader, or a member with `ManageMessages`) soft-deletes the row and removes the blob, best effort.
- `src/workers/file-cleanup.ts` (BullMQ, hourly, one scheduler per instance through a Redis lock) removes blobs for expired files (`expires_at`) and for uploads never attached to a message after one hour, then hard-deletes rows soft-deleted more than 24 hours ago.

### Other encrypted columns

| Data | Code | Key |
|---|---|---|
| AI provider API keys (`ai_providers.api_key_enc` / `_iv` / `_tag`) | `encryptString` / `decryptString` in `src/lib/encryption.ts` | `AGORA_ENCRYPTION_KEY` |

Client IPs are not stored (removed in migration 031); `request.ip` is only used by the rate limiter.

Key validation lives in `src/config.ts`: the key must be 64 hex characters when set, and with `NODE_ENV=production` (set in the Docker image) a missing or all-zero key throws at load. `assertProductionJwtSecret()` rejects a placeholder `JWT_SECRET`; only the API calls it, because the runner and cap-gateway load the config without a JWT secret.

`src/lib/key-fingerprint.ts` guards against a *changed* key. `verifyEncryptionKeyAtStartup()` runs in `src/index.ts` (before `listen`) and `src/gateway-main.ts`: it stores `HMAC-SHA256(key, fixed label)` in `instance_config` under `encryption_key_fingerprint` on first start (`INSERT … ON CONFLICT DO NOTHING`, so processes starting together agree), and throws `EncryptionKeyMismatchError` on any later start with a different key. With no fingerprint yet, it first tries the key on one stored provider key and refuses to record a key that fails. `AGORA_ACCEPT_NEW_ENCRYPTION_KEY=1` records the current key instead of throwing.

---

## Decision Model

An optional model that answers typed questions about text: TypeSafe Jev, GreenPT Metis, or Cloudflare Clef and Clef Flash on Workers AI ([`planning/decision-models-clef-metis.md`](planning/decision-models-clef-metis.md)). The plan and its decisions are in [`planning/jev-wbs.md`](planning/jev-wbs.md). Three rules hold everywhere:

1. **Optional.** With no `decide` route, or a use switched off, the code path makes no decision call and behaves as before. Every caller has a named fallback.
2. **Advisory.** An answer orders, labels or routes. It never grants access, loosens a limit or picks a provider.
3. **Untrusted text goes in `state` only.** Questions are written by Agora or by an admin; the content being judged is never part of a question.

### The call path

| Layer | File | What it does |
|---|---|---|
| Contract | `src/ai/adapters/types.ts` | `DecideQuestion` (`noul` yes/no, `choice`, `score`), `DecideAnswer`, `DecideError`. Provider-neutral: another decision model is another adapter |
| Adapters | `src/ai/adapters/typesafe.ts`, `greenpt.ts`, `cloudflare.ts`, `decide-http.ts` | All three speak System One (`state` and typed `questions` in, `answers` out). `systemOneAdapter()` builds TypeSafe and GreenPT (`POST /v1/systemone`; their errors are `{ detail }` and `{ error, code }`); Cloudflare posts the same body to Workers AI (`/accounts/{accountId}/ai/run/@cf/cloudflare/clef[-flash]`) and unwraps its `{ result, success, errors }` envelope. `decide-http.ts`: one total deadline (3 s by default) that covers retries; backoff on each provider's retryable statuses honouring `Retry-After`; errors without key material. Limits can differ per model (`decideModelLimits`) and may cap questions and answer options per request |
| Validation | `src/ai/decide-validate.ts` | Request size guards before the call. After it: every question answered and none extra, types match, probabilities finite and in 0–1, a choice that was offered |
| Service | `src/ai/decide.ts` | **The only caller of an adapter's `decide`.** Resolves the server's route, checks the use's switch, the route's budget and the use's share, calls, validates, records usage with `decision_use`. Returns a typed outcome: `ok`, `disabled`, `unconfigured`, `over_budget`, `too_large`, `provider_error`, `invalid_response` |
| Questions | `src/ai/decision-questions.ts` | The wording of every question, versioned. A version is stored with each result |

Settings are one row per server in `ai_decision_settings` (`src/routes/ai-decisions.ts`). Budgets per use are counted from `ai_usage_events.decision_use`; they are soft limits (concurrent calls can overshoot).

### Uses

- **Routing** (`src/ai/intent-routing.ts`, called from `assistant-handler.ts` after the bot, channel, thread and duplicate-dispatch checks). A `choice` among the handlers that can run right now; below `routing_min_confidence` the reply is chat. With routing off, one handler available, or any failure, `intentByRules()` decides (the audio overview keywords). Ordinary messages never reach it.
- **Search screening** (`src/ai/search-screening.ts`, used by the capability gateway's `search` and the assistant's search handler). One call per result, one `noul` per piece of text an agent would read (the answer, each title, each snippet). At or above the flag threshold the text is withheld and the link kept; between the suspect and flag thresholds it is delivered marked. Default mode never blocks a search. After the assistant's search card, `writeSearchAnswer()` gives the chat model only the text that passed screening and streams its answer; not for results under display terms. Strict mode refuses a search that could not be fully screened, in `screeningPrecheck()` before the search call where that is already known. Adapters with `restrictedSearchResults` (Gemini grounding) are never screened: Google's terms forbid passing those results to another model.
- **File tagging** (`src/workers/file-tagging.ts`, `src/lib/file-tagging-queue.ts`). `storeFile()` queues a job after the blob is written, if the server has tagging on. The worker decrypts in memory, extracts text (`src/lib/text-extract.ts`: plain text directly, PDF through `unpdf` in a worker thread with time and memory limits), splits it into chunks, and asks one `noul` per tag per chunk plus one injection question. A tag's probability is its highest across chunks. No file text is stored.
- **File ranking** (`src/lib/file-search.ts`). See below.

### The tagging queue

`file_tag_jobs` has one row per file: `pending → running → done | skipped | failed`.

- **Claim:** a short transaction under one advisory lock picks a due job with `FOR UPDATE SKIP LOCKED`, sets a lease and raises `claim_generation`. The per-server limit on running jobs is exact across processes because claims are serialized.
- **Fencing:** every later write is conditional on the generation. A worker that outlived its lease finds its generation gone and stops; the lease is renewed before each model call, which is also where a taken-over job is noticed.
- **Before storing** the worker re-checks, in one transaction: the file still exists and has not expired, tagging is still on, and each tag still exists, is enabled and has the revision that was asked about.
- **Outcomes:** rate limits, timeouts and malformed answers retry with backoff, up to 5 attempts. A rejected key or request fails the job at once. A spent budget or a switched-off model leaves the job waiting and costs no attempt.
- **Staleness** is one rule: a file needs tagging when an enabled tag of its server has no result with that tag's current revision and the current question version. The sweep (every minute) and the admin re-tag action put such files back in the queue, and the worker asks only about the stale tags.
- A trigger on `files` removes a file's tags and job when it is soft-deleted, whichever code path deleted it.

### File search

`searchChannelFiles()` is shared by `GET /channels/:id/files/search` and the gateway's `POST /v1/files/search`. In order: (1) `canViewChannel()`; nothing is read before it passes; (2) a shortlist from file names and stored tags, where the decision model may first be asked which tags fit the query (a call that sees the query and the tag list, no file); (3) with ranking on, the top candidates (at most 8, each at most 5 MB) are decrypted in memory and scored against the query, skipping any file whose stored injection probability is at or above the flag threshold; (4) access is checked again and files deleted meanwhile are dropped. The response is metadata only.

`readFileText()` (`src/lib/file-read.ts`, behind `GET /files/:fileId/text` and the gateway's `POST /v1/files/read`) returns a file's extracted text in pages under the same access rule. A file the caller cannot see answers exactly like one that does not exist, and nothing is decrypted before the check. It needs no decision model.

Both run on the pool rather than the request's RLS-bound client: bots are not server members, so row-level policies cannot express their per-channel access. Authorization is the explicit check in step 1 and step 4.

---

## Multi-speaker speech

Multi-speaker speech (audio overviews) goes through `synthesizeDialogue()` in `src/ai/speech.ts`. An adapter with native multi-speaker support implements `ttsDialogue`. The Gemini adapter sends one text part per line with `speechMetadata: { speaker }`, plus `multiSpeakerVoiceConfig`, and no preamble. An adapter without it voices each line with `tts` and joins the WAVs with a 0.3 s pause. If only one speaker is used, it is a single-voice call.

In the sandbox, `agora:std` `tts(text, { speakers })` makes the gateway parse `Name: ...` turns. It refuses undeclared labels and an unlabelled opening with a 400.

If Gemini changes the multi-speaker contract again, the quick fallback is to delete `ttsDialogue` from `src/ai/adapters/gemini.ts`. Gemini then voices line by line, one call per line, so watch the TTS preview requests-per-minute limits.
