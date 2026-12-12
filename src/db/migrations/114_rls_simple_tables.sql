-- 114: row-level security on twelve tables that app_user could read and write without any
-- boundary (they were listed in NO_RLS_ALLOWLIST of test/integration/security-definer.integration.test.ts).
--
-- The routes already check who may do what (admin, can_manage); these policies only guarantee the
-- boundary underneath them: a person sees and changes rows of their own servers, a bot sees its
-- own cursors. Everything that runs on the owner connection (the AI mention handlers, workers,
-- the capability gateway, the agent host routes, SET LOCAL ROLE NONE in asService) is not
-- subject to them, and foreign-key cascades run with the owner's rights as before. No FORCE.

-- A person who belongs to the server, or a bot made for it. A bot is not a server member, but
-- reading messages and files as a bot (GET /channels/:id/messages and the like) joins the
-- server's decision settings (screening threshold, tag threshold), and a missing row would
-- silently give the default thresholds. SECURITY DEFINER so that the lookups of server_members
-- and users do not run into row-level security of their own.
CREATE FUNCTION public.rls_in_server(p_server_id CHAR(26))
RETURNS BOOLEAN
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $$
    SELECT public.is_server_member(p_server_id, current_setting('app.current_user_id', true))
        OR EXISTS (
            SELECT 1 FROM public.users u
            WHERE u.id = current_setting('app.current_user_id', true)
              AND u.bot AND u.server_id = p_server_id
        );
$$;
REVOKE ALL ON FUNCTION public.rls_in_server(CHAR) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION public.rls_in_server(CHAR) TO app_user;

-- ─── Server settings written by admins through the API (members of the server) ───
-- Only the owner connection reads ai_providers' encrypted keys to call a provider; the routes
-- never return them. Member policy for all commands, as model_agents (069).

ALTER TABLE ai_providers ENABLE ROW LEVEL SECURITY;
CREATE POLICY ai_providers_member ON ai_providers
    FOR ALL TO app_user
    USING (public.is_server_member(server_id, current_setting('app.current_user_id', true)))
    WITH CHECK (public.is_server_member(server_id, current_setting('app.current_user_id', true)));

ALTER TABLE ai_capability_routes ENABLE ROW LEVEL SECURITY;
CREATE POLICY ai_capability_routes_member ON ai_capability_routes
    FOR ALL TO app_user
    USING (public.is_server_member(server_id, current_setting('app.current_user_id', true)))
    WITH CHECK (public.is_server_member(server_id, current_setting('app.current_user_id', true)));

ALTER TABLE ai_provider_config ENABLE ROW LEVEL SECURITY;
CREATE POLICY ai_provider_config_member ON ai_provider_config
    FOR ALL TO app_user
    USING (public.is_server_member(server_id, current_setting('app.current_user_id', true)))
    WITH CHECK (public.is_server_member(server_id, current_setting('app.current_user_id', true)));

ALTER TABLE ai_model_agent_settings ENABLE ROW LEVEL SECURITY;
CREATE POLICY ai_model_agent_settings_member ON ai_model_agent_settings
    FOR ALL TO app_user
    USING (public.is_server_member(server_id, current_setting('app.current_user_id', true)))
    WITH CHECK (public.is_server_member(server_id, current_setting('app.current_user_id', true)));

ALTER TABLE ai_voice_settings ENABLE ROW LEVEL SECURITY;
CREATE POLICY ai_voice_settings_member ON ai_voice_settings
    FOR ALL TO app_user
    USING (public.is_server_member(server_id, current_setting('app.current_user_id', true)))
    WITH CHECK (public.is_server_member(server_id, current_setting('app.current_user_id', true)));

-- Bots read this one too: attachments of messages carry the thresholds (see rls_in_server).
ALTER TABLE ai_decision_settings ENABLE ROW LEVEL SECURITY;
CREATE POLICY ai_decision_settings_select ON ai_decision_settings
    FOR SELECT TO app_user
    USING (public.rls_in_server(server_id));
CREATE POLICY ai_decision_settings_member ON ai_decision_settings
    FOR ALL TO app_user
    USING (public.is_server_member(server_id, current_setting('app.current_user_id', true)))
    WITH CHECK (public.is_server_member(server_id, current_setting('app.current_user_id', true)));

-- ─── Written only on the owner connection ───
-- ai_usage_events: every insert (recordUsage, agent-usage) runs as the owner; app_user reads it
-- for the usage views of its server and is not given an insert path. The grant stays as it is.
ALTER TABLE ai_usage_events ENABLE ROW LEVEL SECURITY;
CREATE POLICY ai_usage_events_select ON ai_usage_events
    FOR SELECT TO app_user
    USING (public.is_server_member(server_id, current_setting('app.current_user_id', true)));

-- ai_dispatch_log has no server column and no app_user path: the mention handlers claim a
-- message on the owner connection, and nothing reads it. RLS without a policy denies app_user
-- everything, which is what the code needs.
ALTER TABLE ai_dispatch_log ENABLE ROW LEVEL SECURITY;

-- ─── A bot's own read cursors ───
ALTER TABLE bot_read_cursors ENABLE ROW LEVEL SECURITY;
CREATE POLICY bot_read_cursors_owner ON bot_read_cursors
    FOR ALL TO app_user
    USING (bot_id = current_setting('app.current_user_id', true))
    WITH CHECK (bot_id = current_setting('app.current_user_id', true));

ALTER TABLE bot_thread_cursors ENABLE ROW LEVEL SECURITY;
CREATE POLICY bot_thread_cursors_owner ON bot_thread_cursors
    FOR ALL TO app_user
    USING (bot_id = current_setting('app.current_user_id', true))
    WITH CHECK (bot_id = current_setting('app.current_user_id', true));

-- ─── Channel permission overrides ───
-- Every permission check reads these (lib/channel-access.ts), for people and for bots with
-- access to the channel, so the policy is rls_is_channel_member (062): a member of the channel's
-- server, or a bot with access to the channel. The helper is SECURITY DEFINER and reads
-- channels, server_members and bot_channel_access as the owner, so it cannot recurse into
-- these policies. Both tables are keyed (channel_id, ...), so the lookups stay on the primary key.
ALTER TABLE channel_role_overrides ENABLE ROW LEVEL SECURITY;
CREATE POLICY channel_role_overrides_channel ON channel_role_overrides
    FOR ALL TO app_user
    USING (public.rls_is_channel_member(channel_id))
    WITH CHECK (public.rls_is_channel_member(channel_id));

ALTER TABLE channel_member_overrides ENABLE ROW LEVEL SECURITY;
CREATE POLICY channel_member_overrides_channel ON channel_member_overrides
    FOR ALL TO app_user
    USING (public.rls_is_channel_member(channel_id))
    WITH CHECK (public.rls_is_channel_member(channel_id));
