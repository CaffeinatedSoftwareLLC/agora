-- U5 of the receipts ledger (docs/receipts.md, "Checking a reported commit"): the owner or a director
-- asks an agent host whether a commit a claim's author reported exists in that profile's repository.
-- 'commit_check' only reads (git rev-parse, git branch --contains) in the profile's workdir. Its result
-- goes into the claim's evidence and never changes the grade.
ALTER TABLE agent_workspace_commands DROP CONSTRAINT agent_workspace_commands_action_check;
ALTER TABLE agent_workspace_commands ADD CONSTRAINT agent_workspace_commands_action_check
    CHECK (action IN ('diff','discard','commit','merge','pr','restore','fork','pr_status','commit_check'));

-- A host that can run it says so when it polls (`workspace-commands/next?caps=commit_check`); the server
-- queues one only for a host that did so lately, so an older agora-host never claims a command it can't read.
ALTER TABLE agent_hosts ADD COLUMN commit_check_seen_at TIMESTAMPTZ;
