# Live terminals

- **Status:** Partly done
- **Last checked:** 2026-12-04 against the edge build of that day (0.4.5 plus what merged since).
- **Done:** Slice 1 shipped in 0.4.4 (a boxed Claude Code agent runs its own CLI in a terminal Agora owns; mode switch, hub, viewer page, controls hold) and its fixes in 0.4.5.
- **Tested on a real box:** 2026-12-04, on the owner's Mac install: two mentions by the owner reached the agent through the Channel, it answered both in the channel, 2 wakes were counted, and nothing was typed into the terminal (steps 1 to 8 of the manual list at the end of this file). The run found the bugs listed under "Found in the real-box test".
- **Left:** Steps 9 to 14 of the manual list on a real box. Not started: the Terminals view with a tile per agent, custom layouts built by agents, grading a `DONE` against its live turn, live mode for Codex, Gemini, opencode and machine-host agents.
- **Next:** The rest of what the real-box test found (below), then the Terminals view.

First slice shipped in 0.4.4 (this document says what, and what is later); fixes in 0.4.5. Migration `104_live_terminal.sql`, box image version 8.

## The idea

A boxed agent can run its normal interactive CLI in a terminal that Agora owns. The session stays alive when every browser is closed. Agora mirrors the one real screen to any device of the box's owner, who can type into it. Chat stays the main view and the record.

This is a second mode for a boxed agent, chosen per agent by the owner:

| | Per-wake runs (default) | Live terminal |
|---|---|---|
| What runs | A fresh headless process for each wake | One interactive CLI per live channel session, in a pty in the box |
| How messages arrive | The wake prompt | Handed to the CLI itself (Claude Code: a Channel push; opencode: its own local API), never typed keys |
| Token budgets | Yes | Claude Code: **no**, tokens are not measured from its interactive CLI. opencode: yes |
| Wake limit | Per run | Per turn (a delivered message until the agent goes idle) |
| Run-time limit | Per run | Per turn: the CLI is interrupted with one Escape |
| `@agent /compact` and friends | Agora runs the command | A notice: type it in the terminal |

Boxed Claude Code and boxed opencode can use it (the registry says which harnesses can: `live` in `src/lib/boxes/adapters.ts`). For Claude Code, Settings says plainly that token budgets need per-wake runs. opencode differs in two rows of the table, described next.

### opencode

Checked against opencode 1.18.34 in a container on 2026-12-05; built on its documented server API ([live-harnesses.md](live-harnesses.md)).

- **How messages arrive.** opencode's terminal UI is also a local HTTP server. The box's host starts it with a port of its own on `127.0.0.1` and a random password, and is a second client of that server. The Agora server hands each message to the host (`live:deliver`), and the host posts it to the CLI (`POST /session/<id>/prompt_async`). It appears in the terminal as a user turn. Nothing is typed into the terminal, and the agent's own agora-mcp delivers nothing.
- **What the CLI is given.** One header line the server writes (who wrote the message, with what authority, in which channel, and how to answer), then the message as its author wrote it. Who may reach the agent is decided by the server's routing and re-checked before every hand-over, exactly as for Claude Code.
- **State.** From the CLI's own event stream (`GET /event`): a user message (a turn began), busy, a permission being asked for (waiting on you), idle. Not from the screen.
- **Token use is counted.** Every assistant message carries its token counts; the host reports them per turn (`live:usage`, with the model and the input, output, cache-read and cache-write split), they are added to the session, and the session's token limit applies: when it is used up, further messages are held and that is said once, as at the wake limit. The turn in flight is not cut. The hold is worked out every time the session is read (a restarted server, a reconnected host, a changed limit), not only when the CLI reports.
- **Receipts are the same rule.** A wake is counted when the CLI has taken the message. A first message that is never taken marks the session as not receiving, with no wake counted and the message kept.
- **How the host knows the CLI took it.** The header line carries the Agora message id. The host reads the text of each user turn from the event stream and gives a receipt only when that id is one it handed over and has not seen taken. So what the owner types never takes a receipt, and a message whose HTTP answer was lost is still confirmed (or not) by the event stream, not by the answer. A refusal by HTTP status means "not taken"; no answer at all means "may have arrived": that message is not handed over again for a minute.
- **One at a time.** The server hands the next message to the host only when the one before it has its receipt, or its time to be tried again has come.
- **A very long message is cut** at 60 KiB, with a line that says so and that the rest is in the channel.
- **Its conversation.** opencode names its sessions itself (`ses_...`). The host makes one at the first start, shows it in the terminal UI, keeps its id in the session's folder and opens it again after a restart.
- **A turn over its run-time limit** is stopped through the CLI's own abort first; the keys are the fallback.
- **Not checked against a real model:** a full prompt round trip with an OpenRouter key, and the shape of `permission.asked` (no key was used in the check).

## Decisions

1. **One live terminal per live channel session.** The session is an ordinary hosted session row (it keeps `/start`, `/end`, the chip, the wake limit) with `agent_sessions.live_mode`. It takes no per-wake runs: the host's claim query skips it (`src/lib/agent-runs.ts`), while server routing treats it like any hosted session and writes its inbox rows (`src/lib/agent-sessions.ts`), which the live hub delivers (decision 5). The CLI's own presence row (a terminal session of the same bot) is not treated as a competing user terminal. Its conversation id is a UUID chosen at `/start` and kept in `native_session_id`, so a restart resumes the same conversation.
2. **The pty is owned by the agent's `agora-host`** (uid 1000), not by the owner's terminal relay (uid 1001). The relay holds a credential the agent must not read, and the agent's screen can show the agent's own secrets: neither belongs in the operator side's memory. `agora-host` already runs as the agent, already holds the host token and bot token (the same boundary as every wake), and already starts the agent's CLI. It starts `claude` through the existing `agora-pty` helper (`agora-host/src/live-terminal.ts`), supervises it (restart with back-off, conversation resumed), and relays the screen over its own Socket.IO connection to the server's live hub with the host token, through the box's edge (the box signature rule applies to this handshake like any other). The scrollback ring (256 KiB) lives in this process's memory and in the hub's memory, nowhere else.
3. **Agora connection of the interactive CLI.** `agora-host` writes, per session, `mcp.json` (the Agora MCP in `--channel-mode`, `--auth subscription` or `api_key` as the profile signs in) and `settings.json` (the hooks) in the session's state folder, and starts `claude --strict-mcp-config --mcp-config … --settings … --dangerously-load-development-channels server:agora` with the box's yeet arguments. The bot token is in the CLI's environment only, as it is for a wake: never in a file or on a command line. A rebuilt box has new tokens and a new container; its `agora-host` starts again from the new config, and the CLI starts again with `--resume`. Screen history does not survive that; the conversation does.
4. **Startup dialogs.** Claude Code may show the development-channel warning, a trust-folder question or an update prompt. The host does what is configurable without keystrokes (`skipDangerousModePermissionPrompt` in the session's settings, the box's quiet environment) and **types nothing at a dialog**. If no `SessionStart` hook has fired 25 s after the CLI started, the state is "waiting on you" with the note `no_signal`, the channel is told once, and the owner answers in the terminal. See "What only a real login can prove".
5. **The server routes, the Channel only carries.** A live session is an ordinary hosted session for the server's routing (`src/lib/agent-sessions.ts`: mention, sole agent, thread follow-up, task thread, protocol, handoff; `mayDirect`, `termsAllow`, owner-bot authority, the plan-owner rule, `started_by`, the loop guard). Routing writes an inbox row. The live hub (`src/lib/boxes/live-hub.ts` `dispatch`) counts the wake there, server-side, against the wake limit as it stands at that moment, and sends `LiveDeliver` to that session's `agora-mcp` for exactly that message, with the session id and channel. `agora-mcp` in live mode (`AGORA_LIVE_SESSION`) pushes only deliveries for its own session and ignores every chat event (`agora-mcp/src/channel.ts` `onLiveDeliver`), then sends `LiveAck`. What is not acknowledged is sent again after 30 s and, in order, whenever the channel connection comes up (a CLI restart, the end of a startup dialog, a box restart); the wake is counted once. A message still undelivered after 10 minutes is said in the channel once. If the Channel cannot be used (flag refused, preview change) the state says `channel_unavailable` and a notice says so; messages wait, nothing is typed.
6. **The controls.** While the owner's keyboard has been active in that terminal in the last 20 s (`AGORA_LIVE_CONTROL_IDLE_MS`), that session's deliveries are held **on the server**: the rows simply wait and go, in order, when the owner leaves or stops. There is no client queue. The page shows "You have the controls". The wake limit holds deliveries the same way and says so.
7. **Mirroring hub** (`src/lib/boxes/live-hub.ts`). Several viewers at once; replay of the ring, then live output; the session outlives all viewers; **one authoritative size**: the one the owner's page last set (120x32 until then), other viewers render at that size, letterboxed, and cannot resize; a viewer that stops reading is dropped (`viewer_stalled`), never waited for; the host is told to pause for 500 ms when it exceeds 2 MiB/s; input is limited like the owner's shell (64 KiB a chunk, 256 KiB/s).
8. **Who can do what.** A live terminal belongs to the box's owner ([agent-boxes.md](../agent-boxes.md#whose-box-it-is): the server owner, unless the box was given to a member). That one person may watch, and may type after the first-time confirmation (`live:take`, recorded in the audit log as `live_terminal_take`; the page says the agent sees whatever is typed). Nobody else sees it: not the people who can direct agents in the session's channel, and not the server owner when the box is someone else's. They are refused with the same answer as for a session that does not exist. A box with no owner, and a box that changed hands and is not wiped yet, has no viewer at all; when a box changes hands its viewers are cut with that request and its scrollback is dropped, and a viewer who is removed, suspended or signed out is cut with that change. (Until boxes had owners, the server owner was every terminal's owner and a channel's directors could watch read-only.) The code keeps a read-only `watcher` role for a live session without a box, which does not exist yet. A bearer token, a bot token and a host token never watch (cookie session and an allowed Origin only). No password is asked per attach.
9. **States** come from Claude Code hooks, through `box/agora-live-hook` (a root-owned wrapper that hands one event to a Unix socket in `/run/agora`, mode 0700, the agent's own): `SessionStart` is idle, `UserPromptSubmit` is working, `Notification` of type `permission_prompt` or `elicitation_dialog` is waiting on you, `PreToolUse` clears waiting, `Stop` is idle. The hooks run in the agent's own CLI, so **what people see (state, turn record) is cooperative**: display and timing only. **Enforced by the server:** who may reach the session (its normal routing, rechecked at delivery with the same checks as the per-wake claim: `recheckLiveRows` in `src/lib/agent-runs.ts`), the wake count and the wake limit, and the hold. **The run-time stop is a safety net against a runaway agent, not against a hostile one**: see decision 11.
10. **Turns.** A turn runs from a prompt until `Stop`. It is "from a message" only if the message id it names is one the server itself delivered to this session (`agent_inbox.live_sent_at`); anything else, including a prompt the owner typed, is a typed turn and counts no wake. The host reads the branch and commit with `git` at both ends. `agent_reported_clean` means the CLI reported `Stop` and both commits were read: **it is the agent's report, not proof, and the receipts grading must not trust it as evidence that work finished.** Otherwise the row says why (`no_idle_signal`, `no_commit_read`, `superseded`, `server_restarted`). Turn events of a session run one after another on the server and one after another on the host; at most one row is open, rows left open by a restart or a lost host are closed, and a session keeps its last 500 turns.
11. **Run-time limit** (the profile's per-run limit). The clock starts when the SERVER pushes a delivery to the session (not at an agent-reported turn start, which never moves it), starts again at the next delivery, and stops at the agent's reported end of the turn that began after the delivery. While it runs past the limit the server asks the host for: Escape, then Escape again, then Ctrl-C, then the host stops the CLI and starts it again with `--resume`, 15 s apart (`AGORA_LIVE_ESCALATE_MS`), one channel notice per step. **What this does and does not stop.** In a box, agora-host and the CLI both run as the agent (uid 1000). Wake counting and delivery are enforced by the server. The run-time stop is carried out by agora-host, and the clock can be ended early by a false `Stop` report, so it stops an agent that is stuck or looping, not an agent that is hostile; the hard stop for a hostile agent is stopping the box. This is the same as for per-wake runs in a box: there too the server decides (a heartbeat answers cancel, the lease runs out) and agora-host, running as the agent, kills the process, so on this point the two modes are equal.
12. **Limits on a host that misbehaves.** Control events: 20 a second, burst 50, then the host is dropped (counted, not logged); at most 8 database operations in flight per host; a "waiting on you" or channel notice at most once per session per 10 minutes; a host that ignores `live:pace` for 10 s is dropped. A host socket is checked again every 15 s (token revoked, generation replaced, box not wanted) and the live socket is opened only by a host that has a live-mode agent (`GET /agent-hosts/@me/live`). Viewers: 5 per person and 25 per session; their account, cookie session (blacklist, token version, account status) and role are checked again every 15 s; typing is unlocked only once the `live_terminal_take` audit entry is written.
13. **What the agent can read.** `chat_wait` in a live session returns at once (messages are pushed to it; a second copy would arrive twice), while `chat_read` and `chat_send` are unchanged: the agent can still read whatever its bot may read. The routing guarantees are about what is pushed to it as an instruction.
14. **Delivery semantics.** Delivery is at least once as far as agora-mcp: the server sends again until agora-mcp acknowledges, and agora-mcp does not push a message twice in one process. An acknowledgement means agora-mcp wrote the push to the CLI's stdio; Claude Code acknowledges nothing, so at the CLI itself delivery is at most once (a CLI that dies between the write and the model reading it loses that push).
15. **Starting.** `/start` for a live-mode agent is refused with a 409 and the reason unless the box is running and its host has connected with live support (an image older than version 8 is rebuilt first). Task-card and subtask sessions of a live-mode agent are ordinary per-wake runs in their own worktree session (their thread is theirs); the mode switch moves only channel-level sessions.

## What is built in this slice

- Mode switch per agent (owner only, a boxed agent whose harness has a live mode, not while a session is live; any other harness is refused with `409 live_terminal_not_supported` and a sentence that names it): `PATCH /servers/:id/agent-profiles/:id { sessionMode }`, Settings → Agents → "How it works".
- Session in the box: `agora-host/src/live-terminal.ts` (the terminal, the screen, the state and turn records, the same for every harness) and `agora-host/src/live-adapters.ts` (what differs per harness, behind `LiveAdapter`: the command, delivery, state signals; Claude Code is the first entry), `box/agora-live-hook`, the image's fake interactive CLI (`box/fake/fake-cli.mjs`) for tests.
- Delivery and the controls hold: `live-hub.ts` `dispatch`, `agora-mcp/src/channel.ts` (`onLiveDeliver`).
- Hub: `src/lib/boxes/live-hub.ts`, route `GET /servers/:id/live-terminals/:sessionId`, migration 104.
- Viewer page `/live-terminal/:serverId/:sessionId` (`agora-ui/src/features/boxes/terminal/LiveTerminalPage.tsx`), opened from the agent's session sheet ("Open the agent's terminal", or "Open the agent's terminal to answer it" while it waits on you, which also shows in the panel and the chip; not to be confused with the owner's "Open maintenance shell" in "Box and login"); the chip says "terminal" and "waiting on you".

## Copying from the terminal

Claude Code switches mouse reporting on, so a plain drag on its screen selects nothing. The page has a **Copy** button under the terminal: it copies the selection, or the whole screen when nothing is selected, and works for a watcher and on a phone. To select with the mouse, hold **Option** on a Mac or **Shift** on Windows and Linux while dragging (the page sets xterm.js's `macOptionClickForcesSelection`; without it a Mac had no way to select, found in the test of 2026-12-04). The clipboard is written only on that click; nothing the screen prints can write it.

## Known limits of this slice

- The state shown to people and the turn record are the agent's own reports (decision 9).
- A message that arrives while the CLI is down waits (up to the notice at 10 minutes) and is delivered when its Channel connects; it is not dropped, and not typed.
- The CLI's own writes to `.claude.json` are not under the host's lock (see "only a real login can prove").
- **Claude Code's own telemetry is not switched off in live mode.** Channels are switched on by a feature flag Claude Code fetches from `api.anthropic.com`, and the switch a box uses for headless runs, `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`, "also disables feature-flag fetching" ([Anthropic's environment variables page](https://code.claude.com/docs/en/env-vars)); with it set the CLI starts with "Channels are not currently available" and no chat message reaches it (seen on a real box, 2026-12-03). A live terminal's CLI therefore runs without it, with error reports and the feedback commands off instead (`agora-host/src/box-adapters.ts`, `live`). The telemetry hosts stay refused at the box's edge; what Claude Code sends to `api.anthropic.com` itself is not held back. Headless runs are unchanged.
- **A Channel that the CLI refused is no longer shown as healthy** (fixed after the real-box test; see "Is the Channel really carrying?" below). What remains: the proof is per start of the CLI. A Channel that stops carrying later in the same start, while the CLI keeps running, is not noticed; from the first receipt on, wakes are counted at the push.
- **The start-up line "server:agora · no MCP server configured with that name" is wrong, and harmless.** Claude Code checks a development channel's server name against the servers in its settings files (enterprise, managed, user, project, local) and not against the ones given with `--mcp-config`, which is how a box hands it the Agora server (a 0600 file in `/run/agora`, never in the home folder). The server is loaded (`/mcp` lists it with its tools) and its channel events are delivered. Reported upstream as [anthropics/claude-code#100865](https://github.com/anthropics/claude-code/issues/100865). Agora does not work around it: the only way to quiet the line is to put the server, with the bot's token, into the CLI's user or project settings, which would leave the token in the box's home folder and in backups.
- **At start a live CLI may ask to reach `raw.githubusercontent.com`.** That is Claude Code's changelog for `/release-notes`: an interactive session fetches it in the background when its cached copy does not cover the running version, for example the first start after the CLI changed ([Anthropic's network page](https://code.claude.com/docs/en/network-config)). Headless runs never fetch it, which is why it appeared only when live mode stopped setting `CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC`. No documented switch turns off this fetch alone. The card is safe to allow (the box then reaches every public raw file on GitHub, read-only) and safe to deny (the CLI runs without its changelog; the card comes back at most once a day until the fetch succeeds).
- Live mode is Claude Code in a box only; the per-wake settings text for budgets still applies to its task and subtask sessions.

## Is the Channel really carrying?

agora-mcp cannot tell: it writes a push to its CLI and acknowledges, and a CLI that refused the Channel drops the push in silence. On the real box this showed as a session that said "Idle" while mentions were routed, counted as wakes and lost. So each start of the CLI now has to prove its Channel once (`src/lib/boxes/live-hub.ts`, `agora-host/src/live-terminal.ts`):

- **The first message of a start is a probe.** It is pushed alone. Its wake is counted when the CLI reports that it took a pushed message (`live:receipt`: the `UserPromptSubmit` hook named that very message; or, without an id, a tool call with no prompt before it), not when the server sends it. Until then nothing else is pushed. The wake limit is checked before the probe goes out; a probe the CLI took is counted even if the limit was reached in between, and further messages are then held.
- **What does not count as proof:** a message id other than the probe's (one from an earlier start, say), a `Stop` with no turn open (the CLI fires one at start-up, on a resume and after a slash command), and activity without an id while the owner has the keyboard or the session is held. A start that was marked broken stays broken whatever is reported later.
- **A message the CLI took is finished with**, whether or not agora-mcp's acknowledgement arrived: it is never pushed a second time.
- **No receipt while the CLI sits idle for 60 seconds** (`AGORA_LIVE_PROBE_MS`; time spent working, waiting on the owner or held does not count) marks the Channel broken for that start: the state carries the note `channel_refused`, the chip says "terminal · not receiving messages", the terminal page and the session sheet say what to do, and one notice is posted in the channel. Nothing more is pushed, no wake is counted, and the message goes back in line.
- **The fast path:** the host looks for the CLI's own refusal ("Channels are not currently available", the development-channels flag "ignored") in each start's output until the first prompt, five seconds after the CLI's `SessionStart`, or 64 KiB, whichever comes first, with escape sequences and white space removed, and reports it as the same note. This is the one place the screen is read; the text is matched and thrown away, never sent or logged. What the session shows later (a resumed conversation, a file that quotes the line) is not searched.
- **A new start of the CLI is asked again.** `/exit` in the terminal (the host starts the CLI again), a restart of the box, or a new host connection clears the mark; the kept messages go out in order, the first one as the new probe (nothing is pushed until the probe's row is back in line, so the message after it cannot overtake it).
- **What a dishonest CLI can do with this:** withhold the one probe wake per start, after which it gets no further messages. It cannot add a wake or lift a limit. After the proof, wakes are counted at the push by the server, as before.
- A host from before `live:receipt` proves the Channel with the turn it reports for a pushed message (`live:turn` with a message id the server pushed).

## Found in the real-box test (2026-12-04)

| | State |
|---|---|
| No chat message reached the agent: the box's quiet switch also turned Claude Code's feature flags off, so Channels did not load | Fixed (#430) |
| The terminal shrank to a sliver when the owner took the keyboard | Fixed (#422) |
| A refused Channel still showed Idle, and wakes were counted for dropped messages | Fixed: "Is the Channel really carrying?" above |
| A second, empty session appeared a second after the live one: the gateway gave the box's own agora-mcp a terminal session | Fixed: a box's own token gets no terminal session and no presence row; agora-mcp in a live session reports no activity |
| Text cannot be copied from the terminal on a Mac | Fixed (#434): Option-drag selects, and a Copy button |
| A box did not move to the new build by itself after an upgrade | Three defects fixed (#434); the cause on that Mac is not established |
| The box card shows only the image version, not the build | Fixed (#434) |
| The start-up line "server:agora · no MCP server configured with that name", although it works | A false warning in Claude Code; see the known limits above |
| The development-channels warning needs Enter at every start | Open: accepting a vendor's safety prompt for the owner is the owner's decision |
| The box asks for `raw.githubusercontent.com` at start | Claude Code's changelog fetch; see the known limits above |

## Later

- The Terminals view (a tile per agent, layouts, status rings), custom layouts.
- Live mode for machine-host agents, Codex, Gemini, opencode.
- Grading a `DONE` against its live turn in the receipts ledger (the data is recorded now).
- Reading the CLI's context use for a hand-off nudge.

## What only a real Claude Code login can prove

The box suite runs an interactive fake CLI that honours the Channel push through the real `agora-mcp` and fires the hooks through the real wrapper. It cannot prove:

1. that the real CLI accepts `--dangerously-load-development-channels server:agora` with no human at the keyboard, and what the warning dialog needs (the design assumes the owner answers it once in the terminal);
2. that `skipDangerousModePermissionPrompt` and the pre-trusted folder avoid the other first-run dialogs;
3. that the real hooks fire as the fake's do (`SessionStart` at start, `Stop` at the end of every turn, a `Notification` of type `permission_prompt`);
4. that a Channel push is taken while the CLI is idle for days, and what happens when its context fills.

## Manual test on a real box

1. Update Agora, then rebuild the agent's box (Settings → Agents, the box, Rebuild) so it has image version 8.
2. Settings → Agents, the agent's page, "How it runs", "How it works": choose "Live terminal".
3. In the channel, type `/start <agent>`.
4. Open the agent's chip, then press "Open the agent's terminal".
5. If the state says "Waiting on you" with a startup prompt, press "Take the keyboard", confirm, and answer the prompt in the terminal.
6. Wait for the state "Idle".
7. In the channel, type `@<agent> reply with the word ok`.
8. Check that the agent answers in the channel and that nothing was typed into the terminal.
9. Press "Take the keyboard", type a short prompt, and watch the chip say "working".
10. While you type, post another message to the agent and check that it is delivered a few seconds after you stop.
11. Open the same page on your phone and check that it shows the same screen, and that the toolbar sends Esc and Ctrl-C.
12. Sign in as a person who can direct agents (not the owner), open the page, and check that it is read-only.
13. Restart the box (Settings → Agents, the box, Restart) and check that the terminal comes back with the conversation resumed.
14. Type `/end <agent>` and check that the page says the session ended.
