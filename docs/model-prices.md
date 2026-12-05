# Model prices

Agora keeps a table of what each provider charges for a model's tokens. It is used to turn the tokens a run used into a cost in US dollars.

It is one table for the whole instance: a price is a fact about a provider, not a choice a server makes.

## What is in it

Each row is one model of one provider, with up to four prices, in **US dollars per one million tokens**:

| Price | For |
|---|---|
| Input | Input tokens that were neither read from the provider's prompt cache nor written to it |
| Output | Everything the model produced, thinking included |
| Cached input (optional) | Input read from the prompt cache. Empty: charged as plain input |
| Cache write (optional) | Input written to the prompt cache. Empty: charged as plain input |

A row also has a note (what the price leaves out), the page the price was read from and the day it was read.

**Built-in rows.** A new install has the list prices of the Claude and Gemini models an agent box can run on an API key. They were read on **2026-12-04** from the providers' own pages:

- Anthropic: <https://platform.claude.com/docs/en/about-claude/pricing>
- Google: <https://ai.google.dev/gemini-api/docs/pricing> (paid tier, standard)

**What the built-in rows leave out.** Each row's note says so. In short:

- Prices that depend on the size of one request. Claude Haiku 5.5 costs five times more for a prompt over 100,000 tokens, and Gemini 3.1 Pro Preview more for a prompt over 200,000 tokens. The table holds the lower price, because a run's token count is a sum over many requests and does not say how long each prompt was.
- Anthropic's 1-hour cache write (twice the input price). The table holds the 5-minute cache write price.
- US-only inference and fast mode on Anthropic's API, and batch or priority rates on either.
- Google's hourly charge for storing an explicit cache, and its per-request charge for Google Search (an agent box has that tool switched off).
- **A price change that is already announced:** Gemini 3.8 Flash and 3.6 Flash double on 2027-01-01. Change those two rows then.

So a cost computed from this table is an estimate of the provider's bill, and for the cases above it is too low. The provider's own invoice is the real number.

## Change it

Instance settings → **Model prices** (`/admin/model-prices`). Only an instance admin sees the page.

- **Add a model:** give the provider (`anthropic`, `google`, or any lower-case name), the model ID as the provider's API takes it (`claude-sonnet-5-5`, `gemini-4-neon`; for `openrouter` the whole ID, `qwen/qwen3-coder`), and the prices in dollars.
- **Correct a row:** press **Change** on it. The provider and the model ID stay fixed.
- **Remove a row:** press **Remove**. Runs of that model then have no price.

A row is marked **built in** as long as it is what the release shipped, and **yours** once you added or changed it. A later Agora release that brings new list prices changes only rows that are still built in. It never overwrites a row that is yours. A built-in row you removed may come back with a later release.

## How a model is matched to a row

- The model ID is compared in lower case. A leading `models/` (as Gemini writes it) or `<provider>/` (as OpenRouter writes it) is taken off first.
- An exact match wins.
- Otherwise a row prices an ID that only adds a version suffix to the row's ID: a date (`claude-haiku-4-5-20251001`), a dated version (`-2026-12-04`), a build number (`-001`), `-latest`, `-preview`, `-exp`, `@…` or `[1m]`.
- Nothing else matches. `claude-opus-5-7` is **not** priced by the `claude-opus-5` row, and `gemini-3.8-flash-lite` is not priced by `gemini-3.8-flash`. A model with no row has **no price**: Agora does not guess, and does not treat the run as free.
- If two providers each have a row for the same model ID, the provider must be known to pick one.
- A provider that is given and a `<provider>/` prefix on the ID must agree: `anthropic/claude-sonnet-5-5` asked of `google` has no price.
- **OpenRouter is the exception.** Its model IDs name the upstream first (`qwen/qwen3-coder`). A row of the provider `openrouter` holds that whole ID, slash included, and is matched whole; the `:free` and `:online` variants are other rows.

## What uses it

- `priceOf(model, usage, prices)` in `src/lib/model-prices.ts` returns the cost of a run in micro-dollars (millionths of a dollar), or `null` when the model has no price.
- Capability routes and model agents ([model-agents.md](model-agents.md)) still carry their own input and output price, entered per route or per agent. They now use the same arithmetic (`costMicros`).
- **Not built yet:** booking a boxed agent's runs to a person and stopping at a budget. An agent host reports one total token count per run today. A cost needs the four kinds of token and the model that was used, so the host has to report those first.

## For developers

- Table `model_prices` (migration 109). Prices are whole micro-dollars per one million tokens in a `BIGINT`, the same unit as `ai_capability_routes` and `model_agents`. `origin` is `seed` or `owner`.
- Row level security: anyone signed in may read; only an instance admin may insert, update or delete.
- A migration that updates the built-in prices must touch only rows `WHERE origin = 'seed'`, and add new models with `ON CONFLICT (provider, model) DO NOTHING`.

| Endpoint | Body | Result |
|---|---|---|
| `GET /admin/model-prices` | | `{ prices: [...] }`, by provider and model |
| `PUT /admin/model-prices` | `provider`, `model`, `inputPriceMicrosPerMtok`, `outputPriceMicrosPerMtok`, and optionally `cachedInputPriceMicrosPerMtok`, `cacheWritePriceMicrosPerMtok`, `note`, `sourceUrl` (https), `checkedOn` (`YYYY-MM-DD`) | `{ price }`. Adds the row or replaces the one for that provider and model, and marks it `owner` |
| `DELETE /admin/model-prices/:id` | | `{ deleted: true }`; `404 price_not_found` |

All three need an instance admin (`403` otherwise).
