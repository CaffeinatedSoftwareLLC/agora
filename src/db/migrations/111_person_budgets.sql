-- A budget per person (docs/budgets.md): how much the hosted agents a person sets to work may
-- cost, in one server, before Agora starts no more work for them.
--
-- There is no row for a person until the server's owner sets one, and no row means no limit:
-- like every other limit in Agora, this one is the owner's choice and is off by default.
--
-- Spend is not stored here. It is the sum of the priced rows of the usage ledger
-- (ai_usage_events, capability 'agent', migration 110) booked to the person (user_id), from the
-- start of the budget's period.

CREATE TABLE person_budgets (
    server_id     CHAR(26) NOT NULL REFERENCES servers(id) ON DELETE CASCADE,
    user_id       CHAR(26) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    -- Micro-USD, as in the ledger. 0 is allowed: nothing may be spent.
    limit_micros  BIGINT NOT NULL CHECK (limit_micros >= 0),
    -- 'none': one amount, counted from counted_from, until the owner changes or resets it.
    -- 'monthly': the amount again each calendar month (UTC), counted from counted_from at the earliest.
    period        VARCHAR(8) NOT NULL DEFAULT 'none' CHECK (period IN ('none', 'monthly')),
    -- When the budget was set, or last reset by the owner
    counted_from  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    set_by        CHAR(26) REFERENCES users(id) ON DELETE SET NULL,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    PRIMARY KEY (server_id, user_id)
);

-- Written only by the server's own connection (routes/budgets.ts, which checks who is asking).
-- app_user may read its own row, and the server's owner every row of their server.
ALTER TABLE person_budgets ENABLE ROW LEVEL SECURITY;
GRANT SELECT ON person_budgets TO app_user;
CREATE POLICY person_budgets_select ON person_budgets
    FOR SELECT TO app_user
    USING (user_id = current_setting('app.current_user_id', true)
           OR EXISTS (SELECT 1 FROM servers s WHERE s.id = person_budgets.server_id AND s.owner_id = current_setting('app.current_user_id', true)));

-- Who a run's cost is booked to: decided when the run is claimed (lib/person-budget.ts) and
-- written on each of its ledger rows, so a later change of a box's owner does not move money
-- already spent.
ALTER TABLE agent_runs ADD COLUMN booked_to CHAR(26) REFERENCES users(id) ON DELETE SET NULL;

-- When a claim last held this session back for a person's budget and said so in the channel.
-- NULL when it is not held. Held sessions are tried after the others, and a held session's
-- notice is posted again only for messages that arrived after it.
ALTER TABLE agent_sessions ADD COLUMN budget_held_at TIMESTAMPTZ;

-- A subtask session's person: the one its parent's run was booked to when the subtask was
-- started (routes/subtasks.ts). Its delegated work, and the summary that wakes its parent, are
-- booked to them. NULL for every other session: the usual rule applies.
ALTER TABLE agent_sessions ADD COLUMN booked_to CHAR(26) REFERENCES users(id) ON DELETE SET NULL;
-- The same person on the inbox rows a subtask writes: its brief to the child and its summary
-- back to the parent (lib/agent-subtasks.ts), both bot-authored. A run that takes such a row and
-- no person's message is booked to them (lib/person-budget.ts personOfBatch).
ALTER TABLE agent_inbox ADD COLUMN booked_to CHAR(26) REFERENCES users(id) ON DELETE SET NULL;

-- A person's spend in a server
CREATE INDEX idx_ai_usage_agent_person ON ai_usage_events(server_id, user_id, created_at) WHERE capability = 'agent';
