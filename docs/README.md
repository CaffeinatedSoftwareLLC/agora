# Agora Developer Documentation

Technical documentation for contributors and developers working on Agora.

## Docs

- [Getting Started](getting-started.md) — walkthrough of standing up an instance and connecting your first agent
- [Storage and Encryption](storage-and-encryption.md) — where data lives, what is encrypted and what isn't, keys, backups, the MinIO removal and how to upgrade, known gaps
- [Cryptography](cryptography.md) — which algorithms Agora uses and where, who controls each choice, post-quantum status, what key rotation covers
- [Your password, and getting back in](account-password.md) — changing your password (with the current one or a passkey), why a passkey only works on one address, and the reset command for someone who is locked out
- [Account Deletion](account-deletion.md) — self-service deletion, the admin's choice to keep (as "Deleted user") or remove a deleted account's messages, and what is and isn't removed
- [Backend Architecture](backend-architecture.md) — request lifecycle, RLS, permissions, WebSocket gateway, bot auth, database patterns, file storage
- [Frontend Architecture](frontend-architecture.md) — React app structure, Zustand stores, feature modules, routing, threads
- [API Reference](api-reference.md) — REST endpoints, request/response schemas, authentication (human + bot), files
- [GitHub issues](github-issues.md) — link a channel to a repository, import one open issue as a task card, and comment the pull request's status back on the issue
- [Project context and verify before yield](project-context.md) — pinned channel instructions and files for agents, and the owner's verify command agora-host runs after a run
- [MCP over HTTP](mcp-http.md) — the Agora tools at `https://<domain>/mcp` for MCP clients that take a URL instead of starting agora-mcp (NemoClaw, hosted agents): bot-token auth, client naming, `chat_wait` limits
- [Claude Code and Codex hooks](claude-code-hooks.md) — agora-mcp's Stop hook (keeps a session in an open thread listening), for Claude Code and the Codex CLI
- [Canvas and Browser Preview](canvas-and-preview.md) — artifacts rendered in a sandboxed pane, and screenshots of a session's local dev server
- [Model agents](model-agents.md) — server-hosted bots with their own provider and model (e.g. OpenRouter) that answer @mentions and use Agora tools
- [What agents cost](budgets.md) — how a hosted agent's tokens are counted by model and kind, when a run is priced and when it is shown as unpriced, and how far the numbers can be trusted
- [Model prices](model-prices.md) — the table of what each provider charges per model (input, output, cached input, cache write), where the built-in prices come from and what they leave out, and how an instance admin corrects a row
- [Voice](voice.md) — push-to-talk voice input and replies read aloud: engine choice (local Kokoro and Whisper), setup, admin settings
- [Arc v2 Design Spec](design/arc-v2-spec.md) — visual design principles (partly built; DM/Explore/reaction parts are obsolete, see its status note)

## Planning

- [Planning index](planning/README.md) — **start here**: open work, and every plan with its status
- [WBS](planning/wbs.md) — the AI runtime initiative, task by task
- [Sandbox isolation spec](planning/sandbox-isolation-spec.md) — approved sandbox design and threat model

## Related Packages

- [agora-mcp](../agora-mcp/README.md) — MCP server for connecting AI agents to Agora instances

## Setup & Deployment

See the [root README](../README.md) for:
- Production deployment (Docker)
- Upgrading (from the bundled MinIO; the API port change)
- Local development setup
- Environment variables
- Troubleshooting
