-- Token use of hosted agents in the usage ledger, in a form that can be priced (docs/budgets.md).
--
-- Until now an agent run stored one number, agent_runs.tokens_used, and the ledger
-- (ai_usage_events) held only the server's own model calls: capability routes and model agents.
-- An agent host now also reports its run's tokens split by model and kind (input, output, read
-- from the provider's prompt cache, written to it). Each run gets one ledger row per model, with
-- capability 'agent', priced from model_prices (migration 109). A live terminal's reports are
-- rows of their own, one per report.
--
-- Nothing here limits anyone. It records.

ALTER TABLE ai_usage_events
    -- input_tokens and output_tokens stay INTEGER (every reader of the ledger takes them as
    -- numbers, and some add the two in SQL): the writer caps each at one billion per row, which one
    -- model's uncached input or output in one run does not reach. What does grow past that in a
    -- long run is the cached input.
    ADD COLUMN cached_input_tokens BIGINT NOT NULL DEFAULT 0 CHECK (cached_input_tokens >= 0),
    ADD COLUMN cache_write_tokens BIGINT NOT NULL DEFAULT 0 CHECK (cache_write_tokens >= 0),
    -- Tokens the CLI reported as a bare total, with no split: they cannot be priced. Such a row
    -- has usage_kind 'total', no cost, and zero in the four split columns.
    ADD COLUMN unsplit_tokens BIGINT NOT NULL DEFAULT 0 CHECK (unsplit_tokens >= 0),
    ADD COLUMN usage_kind VARCHAR(8) NOT NULL DEFAULT 'split' CHECK (usage_kind IN ('split', 'total')),
    ADD COLUMN agent_run_id CHAR(26) REFERENCES agent_runs(id) ON DELETE SET NULL,
    ADD COLUMN agent_session_id CHAR(26) REFERENCES agent_sessions(id) ON DELETE SET NULL,
    -- The price row the cost was computed from, as it stood then: {id, provider, model, the four
    -- prices, checkedOn, updatedAt}. A later change to model_prices does not touch a booked row.
    -- NULL with a NULL cost_micros: no price row matched (unpriced, never free).
    ADD COLUMN price JSONB;

-- One row per run, model and kind: a host reports cumulative numbers, and each report updates the row
CREATE UNIQUE INDEX idx_ai_usage_agent_run ON ai_usage_events(agent_run_id, model, usage_kind) WHERE agent_run_id IS NOT NULL;
CREATE INDEX idx_ai_usage_agent_session ON ai_usage_events(agent_session_id, created_at) WHERE agent_session_id IS NOT NULL;

-- The ledger was append-only for the app role. Agent rows are written by the server's own
-- connection (the agent host routes), never by app_user, so the grants stay as they are.

-- A live terminal's usage reports are additive, one per assistant message, and a host that
-- reconnects or restarts can send one again. A report that names the thing it reports (`reportId`:
-- for opencode, the message's id) is booked once per session: the server claims the pair here, in
-- the same statement that adds the tokens to the session, so a repeat changes neither. A report
-- without an id (an older host) is booked as it always was.
CREATE TABLE agent_live_reports (
    session_id CHAR(26) NOT NULL REFERENCES agent_sessions(id) ON DELETE CASCADE,
    report_id VARCHAR(100) NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (session_id, report_id)
);
