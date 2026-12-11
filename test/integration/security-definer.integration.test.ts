import { setupTestApp } from '../helpers';

/**
 * Catalog guards (H1). PostgreSQL searches pg_temp FIRST unless it is named in search_path,
 * so every SECURITY DEFINER function must end its search_path with pg_temp; and a new table
 * must not reach app_user without row-level security unless someone lists it here on purpose.
 */

let ctx: Awaited<ReturnType<typeof setupTestApp>>;
beforeAll(async () => { ctx = await setupTestApp(); });
afterAll(async () => { await ctx.close(); });

// Tables app_user can touch with RLS off today. Adding a table here is a deliberate decision.
const NO_RLS_ALLOWLIST = new Set([
    // reason not checked
    'ai_capability_routes', 'ai_decision_settings', 'ai_dispatch_log', 'ai_model_agent_settings',
    'ai_provider_config', 'ai_providers', 'ai_usage_events', 'ai_voice_settings', 'audit_log',
    'bot_channel_access', 'bot_read_cursors', 'bot_thread_cursors', 'bot_tokens',
    'channel_member_overrides', 'channel_members', 'channel_role_overrides', 'channel_unreads',
    'dm_pairs', 'emojis', 'exec_run_tokens', 'exec_runs',
    'instance_config', 'instance_settings', 'member_roles', 'message_attachments',
    'message_mentions', 'message_reactions', 'messages', 'relationships', 'roles',
    'schema_migrations', 'server_bans', 'servers', 'sessions', 'users',
]);

describe('SECURITY DEFINER hardening', () => {
    it('every SECURITY DEFINER function in public ends its search_path with pg_temp', async () => {
        const { rows } = await ctx.db.query(
            `SELECT p.oid::regprocedure::text AS fn, p.proconfig
               FROM pg_proc p WHERE p.prosecdef AND p.pronamespace = 'public'::regnamespace`);
        expect(rows.length).toBeGreaterThan(0);
        const bad = rows.filter((r: any) => {
            const sp = (r.proconfig ?? []).find((c: string) => c.startsWith('search_path='));
            if (!sp) return true;
            const parts = sp.slice('search_path='.length).split(',').map((s: string) => s.trim());
            return parts[parts.length - 1] !== 'pg_temp';
        }).map((r: any) => r.fn);
        expect(bad).toEqual([]);
    });

    it('no SECURITY DEFINER function in public is executable by PUBLIC', async () => {
        const { rows } = await ctx.db.query(
            `SELECT p.oid::regprocedure::text AS fn FROM pg_proc p
              WHERE p.prosecdef AND p.pronamespace = 'public'::regnamespace
                AND (p.proacl IS NULL OR EXISTS (SELECT 1 FROM aclexplode(p.proacl) a WHERE a.grantee = 0 AND a.privilege_type = 'EXECUTE'))`);
        expect(rows.map((r: any) => r.fn)).toEqual([]);
    });

    it('tables reachable by app_user without row-level security are all allowlisted', async () => {
        const { rows } = await ctx.db.query(
            `SELECT c.relname FROM pg_class c
              WHERE c.relnamespace = 'public'::regnamespace AND c.relkind IN ('r','p')
                AND NOT c.relrowsecurity
                AND has_table_privilege('app_user', c.oid, 'SELECT,INSERT,UPDATE,DELETE')`);
        const found = rows.map((r: any) => r.relname).filter((n: string) => !NO_RLS_ALLOWLIST.has(n));
        expect(found).toEqual([]);
    });
});
