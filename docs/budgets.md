# What agents cost

Agora counts the tokens a hosted agent uses and, where it can, turns them into money. This page says what is counted, what is priced, and what is not.

## What is counted

Every run of an agent on a box or an agent host reports its tokens to the server. A run's tokens go in the usage ledger (the same one that holds the built-in assistant's and model agents' calls), under the capability **Hosted agents**.

- **One row per run and model.** A run that used two models (Claude Code with a small model for a subtask) has two rows.
- **Four kinds of tokens**, which never overlap: input, output, input read from the provider's prompt cache, and input written to it. They have different prices.
- A **live terminal** has no runs. Each report from its CLI is a row of its own. Only a harness that reports its tokens in live mode is counted there: opencode is, Claude Code is not ([live terminals](planning/live-terminals.md)).

## What is priced

A row is priced from the [model price table](model-prices.md): the provider's price for that model, times the tokens of each kind. The row keeps the price it was computed from, with the day that price was read. Changing the table later does not change rows that are already there.

A row has **no price** in three cases. Agora shows it as *unpriced*; it is never counted as free.

| Case | Why | What to do |
|---|---|---|
| The model has no row in the price table | A model with no row of its own is not priced by a similar one | Add the model's price under Admin → Model prices |
| The run reported only a total, with no split | Without the kinds there is no way to price it. An agent host from before this version reports only a total; so does a CLI that gives no split | Update the agent host (boxes are rebuilt on upgrade) |
| Nobody named the model | The CLI did not say which model it used and the agent has none set | Set a model on the agent |

Which harness reports what:

| Harness | Split by kind | Names the model |
|---|---|---|
| Claude Code (headless) | Yes, per model | Yes |
| Codex (headless) | Yes; no cache writes | No: the agent's own model setting is used |
| Codex on a ChatGPT plan (sign in with ChatGPT) | No: a total only, which is booked as unpriced | |
| Gemini CLI, opencode, oh-my-pi, Devin (over ACP) | Only when the agent's report can be split with certainty; otherwise the total alone | The agent's model setting |
| opencode (live terminal) | Yes | Yes |
| Claude Code (live terminal) | Not counted at all | |

For the ACP row: the protocol's usage report does not say whether its input count includes the cached tokens. Agora works it out from the report's own total, and when the numbers do not settle it, it books the total as unpriced instead of guessing.

## How far to trust the numbers

The numbers are what the agent's own host reports. In a box, the agent can reach its host's token. So the ledger is "what the agent says it used": good for seeing where money goes and for a budget among people who know each other. It is not proof against an agent that sets out to under-report, and the provider's own bill is the final word. Setting a spending limit at the provider on each API key is the backstop.

Costs are estimates from list prices. They leave out what the price table's notes say they leave out (a higher price above a prompt size, batch discounts).

## Where to see it

Settings → Models and assistant → **Usage** has a row "Hosted agents". Its two token columns show plain input and output; cached tokens are in the cost and not in those columns. What one person has spent against their budget is under Settings → Agents → **Budgets** (below).

## A budget per person

The server's owner can give each person in the server a budget: an amount in US dollars that covers every model and provider together. It is off until the owner sets one; no budget means no limit.

- **Period.** *No reset*: one amount, counted from when the owner set it or last pressed **Reset count**. *Monthly*: the amount again each calendar month (UTC), counted from the 1st, or from when it was set or reset if that was later in the month.
- **What counts.** The priced rows of the usage ledger booked to that person in this server, in the current period. Unpriced tokens are shown beside it and are not in it (below).
- **Who sets it.** Only the server's owner sets, raises, resets or removes a budget, and only they see everyone's. Each person sees their own.

### Who a run is booked to

Each run is booked to one person when it is claimed. The person is written on the run (`agent_runs.booked_to`) and on each of its usage rows (`ai_usage_events.user_id`), so a later change of a box's owner does not move money already spent. The rule, in order (`personOfBatch` in `src/lib/person-budget.ts`):

1. The person who wrote the earliest message in the run's batch that a person wrote. Messages the agent only read along (lurk) do not count: the author did not wake it.
2. Otherwise, if the batch holds the session's start notice (`/start`, `/resume`) or lurk reads, the person who started or last resumed the session.
3. Otherwise (a bot, another agent or a system event woke it) the box's owner. A box with no owner (its owner left, or it runs on the owner's subscription) is the server owner's.
4. An agent that is not in a box: the server's owner.

So the person who writes to an agent pays for that turn, whoever's box it is. When one batch holds messages from two people, the earliest one pays for the whole run.

A **live terminal** has no runs. Its use is booked to the box's owner, the one person who sees and types in it.

### The stop

When a person's spend in the current period reaches their budget, no agent starts work for them on any box in the server:

- A message that would wake an agent for them gets a notice in the channel instead. It names the budget, the amounts used and allowed, whose budget it is, and the one action that lifts it: the server's owner raises or resets it.
- The messages are **kept**, not dropped. The session is not shelved. When the owner raises or resets the budget, or a monthly budget's month turns, the next claim (or, in a live terminal, the next delivery pass) takes them, with no restart. The notice is posted again only for messages that arrive later.
- Messages in the same session from another person wait behind the held ones: a batch is booked to its earliest author.

**Overshoot.** The check is made before a run starts; a run already going is never stopped by it. So a person can end over their budget by the cost of the runs of theirs that were in progress when it ran out: at most one run per session (a session runs one at a time), on every session booked to them at that moment, and in a live terminal the turn in progress. Typing into a live terminal is not stopped either; it is still booked.

**Two messages at once.** The check reads the spend that is in the ledger. A run's cost is booked as its host reports it (heartbeats and the end), so runs that start for the same person at about the same time, on different sessions, each see room and each start. Once the spend is at the budget, every later claim refuses, whichever comes first. There is no lock that holds back one person's claims; the extra cost two simultaneous starts allow is the overshoot above.

**Held sessions** are tried after the others on a host, so sessions held for a budget never crowd out other work.

### Unpriced is not free

For a person with a budget:

- **A model with no price** is refused before a run starts: the notice names the model and says an instance admin adds its price under Admin → Model prices. An agent with no model set is refused the same way. A model a CLI picks on its own during a run (a subagent's small model) cannot be checked beforehand; if it has no price, its tokens are booked as unpriced.
- **Usage with no token breakdown** (a total only: an agent host older than step 1, or Codex on a ChatGPT plan) is booked to the person as unpriced and shown as such. It does not count toward the budget and does not stop them by itself.
- **Live terminal mode must count tokens.** While the person a box's use is booked to (its owner) has a budget, switching that box's agent to a live mode that reports no tokens (Claude Code) is refused, and setting a budget for a person who owns a box in such a mode is refused with the box's name. opencode's live mode counts tokens and is allowed. If such a box reaches a budgeted person another way (the box is given to them later), its messages are held with a notice until the owner switches it to per-wake runs or removes the budget; their existing budget can still be raised or reset.

### Where to see and set it

Settings → Agents → For all agents → **Budgets**. Each person sees what they spent and have left, since when, when a monthly budget starts again, and any unpriced tokens. The server's owner also sees a table of everyone in the server with their budget and spend, and a field to set it, **Reset count** and **Remove**.

API (people only; a bot gets 403):

- `GET /servers/:serverId/budgets` → `{ isOwner, mine, people? }`. `mine` is the caller's own budget or `null`; `people` (the owner only) lists every person with their budget or `null`. A budget is `{ limitMicros, period, periodStart, resetsAt, spentMicros, leftMicros, unpricedTokens, exhausted }`, money in micro-dollars.
- `GET /servers/:serverId/budgets/:userId` → `{ budget }`: the person themselves or the owner.
- `PUT /servers/:serverId/budgets/:userId` `{ limitMicros, period?, reset? }`: the owner. `limitMicros` is a whole number, 0 or more (25 dollars is 25000000). `reset: true` counts from now again. 409 `budget_needs_token_counts` when a new budget is refused for a person with a box in a live mode that counts no tokens.
- `DELETE /servers/:serverId/budgets/:userId`: the owner; no budget means no limit.

Tables: `person_budgets` (migration 111): the owner's settings only; spend is always summed from the ledger. Written only by the server's own connection; `app_user` may read its own row and the server owner every row of their server.

## For developers

- Hosts send `usage` beside `tokensUsed` on a run's heartbeat, completion and failure: an array of `{ model, inputTokens, outputTokens, cachedInputTokens, cacheWriteTokens }`, cumulative for the run, at most 16 models. `tokensUsed` stays what it was and still drives the session's token count and token limit.
- `src/lib/agent-usage.ts` writes the rows: `ai_usage_events` with `capability = 'agent'`, `agent_run_id`, `agent_session_id`, `usage_kind` (`split` or `total`), `cached_input_tokens`, `cache_write_tokens`, `unsplit_tokens`, `cost_micros` (NULL: unpriced) and `price` (the price row as it stood). Migration 110.
- A repeated or older report of a run changes nothing: each row keeps the highest numbers reported.
