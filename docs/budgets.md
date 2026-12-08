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

Settings → Models and assistant → **Usage** has a row "Hosted agents". Its two token columns show plain input and output; cached tokens are in the cost and not in those columns.

## For developers

- Hosts send `usage` beside `tokensUsed` on a run's heartbeat, completion and failure: an array of `{ model, inputTokens, outputTokens, cachedInputTokens, cacheWriteTokens }`, cumulative for the run, at most 16 models. `tokensUsed` stays what it was and still drives the session's token count and token limit.
- `src/lib/agent-usage.ts` writes the rows: `ai_usage_events` with `capability = 'agent'`, `agent_run_id`, `agent_session_id`, `usage_kind` (`split` or `total`), `cached_input_tokens`, `cache_write_tokens`, `unsplit_tokens`, `cost_micros` (NULL: unpriced) and `price` (the price row as it stood). Migration 110.
- A repeated or older report of a run changes nothing: each row keeps the highest numbers reported.
