-- A price table per model (docs/model-prices.md): what a provider charges for a model's tokens, so
-- the token use of a run can be turned into money. Instance-wide: a price is a fact about a
-- provider, not a choice a server makes.
--
-- The same unit as the prices on capability routes (026) and model agents (069): micro-USD per one
-- million tokens, in a BIGINT. Two more kinds of token than those have: input read from the
-- provider's prompt cache, and input written to it. NULL for either means "charged as plain input".
--
-- `model` is the provider's own model ID. A row also prices IDs that only add a version suffix to
-- it (a date, "-latest", "@001"): src/lib/model-prices.ts findPrice.
--
-- `origin`: 'seed' for the rows below, 'owner' once an instance admin added or changed the row. A
-- later migration that brings new list prices changes only rows that are still 'seed', so a
-- correction made here is never overwritten.
CREATE TABLE model_prices (
    id                                  CHAR(26) PRIMARY KEY,
    provider                            VARCHAR(32)  NOT NULL CHECK (provider ~ '^[a-z0-9][a-z0-9._-]{0,31}$'),
    model                               VARCHAR(128) NOT NULL CHECK (model ~ '^[a-z0-9][a-z0-9._:@/-]{0,127}$'),
    input_price_micros_per_mtok         BIGINT NOT NULL CHECK (input_price_micros_per_mtok >= 0),
    output_price_micros_per_mtok        BIGINT NOT NULL CHECK (output_price_micros_per_mtok >= 0),
    cached_input_price_micros_per_mtok  BIGINT CHECK (cached_input_price_micros_per_mtok >= 0),
    cache_write_price_micros_per_mtok   BIGINT CHECK (cache_write_price_micros_per_mtok >= 0),
    -- What the row leaves out (a higher tier for long prompts, a dated price change), in plain words
    note                                VARCHAR(500),
    -- Where the price was read, and on which day
    source_url                          VARCHAR(500),
    checked_on                          DATE,
    origin                              VARCHAR(8) NOT NULL DEFAULT 'owner' CHECK (origin IN ('seed', 'owner')),
    -- Who last changed the row. Not a foreign key on purpose: the table is instance-wide and must
    -- outlive any account (and a TRUNCATE of users ... CASCADE in the tests would empty it).
    updated_by                          CHAR(26),
    created_at                          TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at                          TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (provider, model)
);

-- Anyone signed in may read a price (it is public information, and what a person is charged for
-- their agents' runs is computed from it); only an instance admin changes the table.
ALTER TABLE model_prices ENABLE ROW LEVEL SECURITY;
CREATE POLICY model_prices_read ON model_prices FOR SELECT TO app_user USING (true);
CREATE POLICY model_prices_insert ON model_prices FOR INSERT TO app_user
    WITH CHECK (EXISTS (SELECT 1 FROM users WHERE id = current_setting('app.current_user_id', true)::char(26) AND is_instance_admin));
CREATE POLICY model_prices_update ON model_prices FOR UPDATE TO app_user
    USING (EXISTS (SELECT 1 FROM users WHERE id = current_setting('app.current_user_id', true)::char(26) AND is_instance_admin))
    WITH CHECK (EXISTS (SELECT 1 FROM users WHERE id = current_setting('app.current_user_id', true)::char(26) AND is_instance_admin));
CREATE POLICY model_prices_delete ON model_prices FOR DELETE TO app_user
    USING (EXISTS (SELECT 1 FROM users WHERE id = current_setting('app.current_user_id', true)::char(26) AND is_instance_admin));
GRANT SELECT, INSERT, UPDATE, DELETE ON model_prices TO app_user;

-- List prices read on 2026-12-04 from the providers' own pricing pages, standard (not batch, not
-- priority) rates in USD per one million tokens. Each row's note says what it leaves out.
--
-- Anthropic: https://platform.claude.com/docs/en/about-claude/pricing ("Model pricing"). The cache
-- write price is the 5-minute one; a 1-hour cache write costs 2x input. US-only inference
-- (inference_geo "us") is 1.1x and fast mode is priced higher: neither is applied.
-- Google: https://ai.google.dev/gemini-api/docs/pricing (paid tier, "Standard"). Output includes
-- thinking tokens. Caching is implicit on the Gemini 4 models (no write charge); storage of an
-- explicit cache is billed per hour and is not counted. Grounding with Google Search is billed per
-- request and is not counted (an agent box has it switched off).
INSERT INTO model_prices (id, provider, model, input_price_micros_per_mtok, output_price_micros_per_mtok,
                          cached_input_price_micros_per_mtok, cache_write_price_micros_per_mtok, note, source_url, checked_on, origin)
SELECT gen_ulid(), v.provider, v.model, v.input, v.output, v.cached, v.cache_write, v.note,
       CASE v.provider WHEN 'anthropic' THEN 'https://platform.claude.com/docs/en/about-claude/pricing'
                       ELSE 'https://ai.google.dev/gemini-api/docs/pricing' END,
       DATE '2026-12-04', 'seed'
FROM (VALUES
    ('anthropic', 'claude-fable-5-2',   8000000::bigint, 40000000::bigint,  200000::bigint, 10000000::bigint, 'Cache writes at the 5-minute price; a 1-hour cache write is $16.'),
    ('anthropic', 'claude-fable-5-1',  10000000, 50000000,  250000, 12500000, 'Cache writes at the 5-minute price; a 1-hour cache write is $20.'),
    ('anthropic', 'claude-fable-5',    10000000, 50000000, 1000000, 12500000, 'Cache writes at the 5-minute price; a 1-hour cache write is $20.'),
    ('anthropic', 'claude-opus-5-5',    4000000, 20000000,  200000,  5000000, 'Cache writes at the 5-minute price; a 1-hour cache write is $8.'),
    ('anthropic', 'claude-opus-5',      5000000, 25000000,  500000,  6250000, 'Cache writes at the 5-minute price; a 1-hour cache write is $10.'),
    ('anthropic', 'claude-opus-4-8',    5000000, 25000000,  500000,  6250000, 'Cache writes at the 5-minute price; a 1-hour cache write is $10.'),
    ('anthropic', 'claude-opus-4-7',    5000000, 25000000,  500000,  6250000, 'Cache writes at the 5-minute price; a 1-hour cache write is $10.'),
    ('anthropic', 'claude-opus-4-6',    5000000, 25000000,  500000,  6250000, 'Cache writes at the 5-minute price; a 1-hour cache write is $10.'),
    ('anthropic', 'claude-opus-4-5',    5000000, 25000000,  500000,  6250000, 'Cache writes at the 5-minute price; a 1-hour cache write is $10.'),
    ('anthropic', 'claude-sonnet-5-5',  2000000, 10000000,  100000,  2500000, 'Cache writes at the 5-minute price; a 1-hour cache write is $4.'),
    ('anthropic', 'claude-sonnet-5',    2000000, 10000000,  200000,  2500000, 'Cache writes at the 5-minute price; a 1-hour cache write is $4.'),
    ('anthropic', 'claude-sonnet-4-6',  3000000, 15000000,  300000,  3750000, 'Cache writes at the 5-minute price; a 1-hour cache write is $6.'),
    ('anthropic', 'claude-haiku-5-5',    100000,   500000,   10000,   125000, 'The price for prompts up to 100,000 tokens. A longer prompt costs 5x ($0.50 in, $2.50 out, $0.05 cached, $0.625 cache write): not applied.'),
    ('anthropic', 'claude-haiku-4-5',   1000000,  5000000,  100000,  1250000, 'Cache writes at the 5-minute price; a 1-hour cache write is $2.'),
    ('google', 'gemini-4-carbon',       4000000, 20000000,  200000, NULL, 'Implicit caching only: no cache write charge.'),
    ('google', 'gemini-4-neon',         3000000, 15000000,  150000, NULL, 'Implicit caching only: no cache write charge.'),
    ('google', 'gemini-4-hydrogen',     1500000,  7500000,   75000, NULL, 'Implicit caching only: no cache write charge.'),
    ('google', 'gemini-4-argon',        4000000, 20000000,  200000, NULL, 'Deprecated: from 2026-12-15 requests go to Gemini 4 Carbon at its rates (the same).'),
    ('google', 'gemini-3.8-flash',       750000,  3750000,   75000, NULL, 'The price through 2026-12-31. From 2027-01-01 it doubles ($1.50 in, $7.50 out, $0.15 cached): change this row then. Cache storage per hour is not counted.'),
    ('google', 'gemini-3.6-flash',       750000,  3750000,   75000, NULL, 'The price through 2026-12-31. From 2027-01-01 it doubles ($1.50 in, $7.50 out, $0.15 cached): change this row then. Cache storage per hour is not counted.'),
    ('google', 'gemini-3.5-flash-lite',  300000,  2500000,   30000, NULL, 'Cache storage per hour is not counted.'),
    ('google', 'gemini-3.1-flash-lite',  250000,  1500000,   25000, NULL, 'The text, image and video price; audio input is $0.50. Cache storage per hour is not counted.'),
    ('google', 'gemini-3.1-pro-preview', 2000000, 12000000,  200000, NULL, 'The price for prompts up to 200,000 tokens. A longer prompt costs $4 in, $18 out, $0.40 cached: not applied. Cache storage per hour is not counted.'),
    ('google', 'gemini-3-flash-preview',  500000,  3000000,   50000, NULL, 'The text, image and video price; audio input is $1. Cache storage per hour is not counted.'),
    ('google', 'gemini-2.5-flash-lite',   100000,   400000,   10000, NULL, 'The text, image and video price; audio input is $0.30. Cache storage per hour is not counted.')
) AS v(provider, model, input, output, cached, cache_write, note)
ON CONFLICT (provider, model) DO NOTHING;
