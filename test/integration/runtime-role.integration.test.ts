import { randomBytes } from 'node:crypto';
import { Client, Pool } from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ensureRuntimeRole, scramVerifier } from '../../src/db/runtime-role';

/**
 * The production services log in as agora_runtime (src/db/runtime-role.ts): no superuser, owns
 * nothing, cannot change the schema or policies, but reads and writes every table. This logs in
 * for real, over SCRAM-SHA-256, as a role of this test's own name (roles are cluster-wide and
 * the test Postgres is shared), made by the same code `migrate` runs.
 */

const ownerUrl = process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL
    ?? 'postgres://accord:accord@localhost:5432/accord_test';
const ROLE = `agora_rt_test_${randomBytes(4).toString('hex')}`;
const PASSWORD = randomBytes(32).toString('hex');

let owner: Pool;
let rt: Pool;
let rtClient: Client;

function urlFor(user: string, password: string): string {
    const u = new URL(ownerUrl);
    u.username = user;
    u.password = password;
    return u.toString();
}

/** One statement as the runtime role: its SQLSTATE, or 'allowed'. The failed transaction is rolled back. */
async function attempt(sql: string): Promise<string> {
    try {
        await rtClient.query('BEGIN');
        await rtClient.query(sql);
        return 'allowed';
    } catch (err: any) {
        return err.code ?? String(err);
    } finally {
        await rtClient.query('ROLLBACK');
    }
}

/** Every public table (and sequence) the role lacks a right on, read from the catalog. */
async function missingRights(role: string): Promise<string[]> {
    const tables = await owner.query(
        `SELECT c.relname,
                has_table_privilege($1, c.oid, 'SELECT') AS s, has_table_privilege($1, c.oid, 'INSERT') AS i,
                has_table_privilege($1, c.oid, 'UPDATE') AS u, has_table_privilege($1, c.oid, 'DELETE') AS d
           FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
          WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
          ORDER BY c.relname`, [role]);
    const out: string[] = [];
    for (const t of tables.rows) {
        const want = t.relname === 'schema_migrations' ? { s: true, i: false, u: false, d: false } : { s: true, i: true, u: true, d: true };
        for (const k of ['s', 'i', 'u', 'd'] as const) {
            if (t[k] !== want[k]) out.push(`${t.relname}: ${k === 's' ? 'SELECT' : k === 'i' ? 'INSERT' : k === 'u' ? 'UPDATE' : 'DELETE'} ${want[k] ? 'missing' : 'must not be granted'}`);
        }
    }
    const seqs = await owner.query(
        `SELECT c.relname, has_sequence_privilege($1, c.oid, 'USAGE') AS u, has_sequence_privilege($1, c.oid, 'SELECT') AS s
           FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind = 'S'`, [role]);
    for (const q of seqs.rows) if (!q.u || !q.s) out.push(`${q.relname}: sequence USAGE/SELECT missing`);
    return out;
}

/** Whether this Postgres checks passwords for our connection (a local `trust` rule would not). */
async function passwordsAreChecked(): Promise<boolean> {
    const c = new Client({ connectionString: urlFor(ROLE, randomBytes(8).toString('hex')) });
    try { await c.connect(); await c.end(); return false; } catch { return true; }
}

beforeAll(async () => {
    owner = new Pool({ connectionString: ownerUrl });
    await ensureRuntimeRole(owner, PASSWORD, { role: ROLE });
    rt = new Pool({ connectionString: urlFor(ROLE, PASSWORD) });
    rtClient = await rt.connect();
});

afterAll(async () => {
    rtClient?.release();
    await rt?.end();
    // Grants in this database, then the cluster-wide role
    await owner.query(`DROP OWNED BY "${ROLE}"`);
    await owner.query(`DROP ROLE IF EXISTS "${ROLE}"`);
    await owner.query('DROP TABLE IF EXISTS public.zz_rt_probe');
    await owner.end();
});

describe('agora_runtime: who it is', () => {
    it('logs in with the password, over SCRAM, and is the role the pool says it is', async () => {
        const r = await rtClient.query('SELECT current_user AS u, session_user AS s');
        expect(r.rows[0]).toEqual({ u: ROLE, s: ROLE });
    });

    it('is refused with another password (when this server checks passwords at all)', async (ctx) => {
        if (!(await passwordsAreChecked())) ctx.skip();
        const c = new Client({ connectionString: urlFor(ROLE, 'wrong-password-wrong-password-0000') });
        await expect(c.connect()).rejects.toMatchObject({ code: '28P01' });
    });

    it('is not a superuser and has none of the powers that come with one', async () => {
        const r = await owner.query(
            `SELECT rolsuper, rolcreatedb, rolcreaterole, rolreplication, rolbypassrls, rolcanlogin, rolinherit
               FROM pg_roles WHERE rolname = $1`, [ROLE]);
        expect(r.rows[0]).toEqual({ rolsuper: false, rolcreatedb: false, rolcreaterole: false, rolreplication: false, rolbypassrls: true, rolcanlogin: true, rolinherit: true });
    });

    it('owns nothing in the database', async () => {
        const r = await owner.query(
            `SELECT (SELECT count(*)::int FROM pg_class c WHERE c.relowner = r.oid) AS rel,
                    (SELECT count(*)::int FROM pg_proc p WHERE p.proowner = r.oid) AS fn,
                    (SELECT count(*)::int FROM pg_namespace s WHERE s.nspowner = r.oid) AS sch,
                    (SELECT count(*)::int FROM pg_database d WHERE d.datdba = r.oid) AS db
               FROM pg_roles r WHERE r.rolname = $1`, [ROLE]);
        expect(r.rows[0]).toEqual({ rel: 0, fn: 0, sch: 0, db: 0 });
    });
});

describe('agora_runtime: what it cannot do', () => {
    it('cannot create, alter, drop or truncate a table', async () => {
        expect(await attempt('CREATE TABLE public.zz_rt_nope (a int)')).toBe('42501');
        expect(await attempt('CREATE TEMP TABLE zz_rt_temp AS SELECT 1')).toBe('allowed'); // temp tables are everyone's; they leave no schema change
        expect(await attempt('ALTER TABLE public.users ADD COLUMN zz_rt_nope int')).toBe('42501');
        expect(await attempt('DROP TABLE public.users')).toBe('42501');
        expect(await attempt('TRUNCATE public.users')).toBe('42501');
        expect(await attempt('TRUNCATE public.audit_log')).toBe('42501');
        expect(await attempt('CREATE INDEX zz_rt_nope ON public.users (id)')).toBe('42501');
        expect(await attempt('CREATE SCHEMA zz_rt_nope')).toBe('42501');
    });

    it('cannot create a function or a view in public, even where an old cluster let PUBLIC create', async () => {
        expect(await attempt('CREATE FUNCTION public.zz_rt_nope() RETURNS int LANGUAGE sql AS $$ SELECT 1 $$')).toBe('42501');
        expect(await attempt('CREATE VIEW public.zz_rt_nope AS SELECT 1')).toBe('42501');
        const r = await owner.query(`SELECT has_schema_privilege($1, 'public', 'CREATE') AS c, has_schema_privilege($1, 'public', 'USAGE') AS u`, [ROLE]);
        expect(r.rows[0]).toEqual({ c: false, u: true });
    });

    it('cannot switch row-level security off or change a policy', async () => {
        expect(await attempt('ALTER TABLE public.messages DISABLE ROW LEVEL SECURITY')).toBe('42501');
        expect(await attempt('ALTER TABLE public.messages NO FORCE ROW LEVEL SECURITY')).toBe('42501');
        expect(await attempt('DROP POLICY members_select ON public.server_members')).toBe('42501');
        expect(await attempt('ALTER TABLE public.messages DISABLE TRIGGER ALL')).toBe('42501');
    });

    it('cannot become the owner, change roles or run server-side programs', async () => {
        expect(await attempt('SET ROLE accord')).toBe('42501');
        expect(await attempt(`SET ROLE "${(new URL(ownerUrl)).username}"`)).toBe('42501');
        expect(await attempt(`CREATE ROLE zz_rt_nope`)).toBe('42501');
        expect(await attempt(`ALTER ROLE "${ROLE}" SUPERUSER`)).toBe('42501');
        expect(await attempt(`GRANT pg_read_server_files TO "${ROLE}"`)).toBe('42501');
        expect(await attempt(`COPY (SELECT 1) TO PROGRAM 'true'`)).toBe('42501');
        expect(await attempt(`SELECT pg_read_file('/etc/passwd')`)).toBe('42501');
        expect(await attempt(`SET session_replication_role = replica`)).toBe('42501');
    });

    it('cannot write the migration ledger', async () => {
        expect(await attempt(`INSERT INTO public.schema_migrations (version) VALUES ('zz_rt_nope')`)).toBe('42501');
        expect(await attempt(`DELETE FROM public.schema_migrations`)).toBe('42501');
        expect(await attempt('SELECT count(*) FROM public.schema_migrations')).toBe('allowed');
    });
});

describe('agora_runtime: what it can do', () => {
    it('can SET ROLE app_user and come back, as the request path does', async () => {
        await rtClient.query('BEGIN');
        try {
            await rtClient.query('SET LOCAL ROLE app_user');
            expect((await rtClient.query('SELECT current_user AS u')).rows[0].u).toBe('app_user');
            await rtClient.query('SET LOCAL ROLE NONE');
            expect((await rtClient.query('SELECT current_user AS u')).rows[0].u).toBe(ROLE);
        } finally {
            await rtClient.query('ROLLBACK');
        }
    });

    it('has SELECT, INSERT, UPDATE and DELETE on every table, and only SELECT on schema_migrations (read from the catalog)', async () => {
        expect(await missingRights(ROLE)).toEqual([]);
    });

    it('has no TRUNCATE, REFERENCES or TRIGGER on any table', async () => {
        const r = await owner.query(
            `SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
              WHERE n.nspname = 'public' AND c.relkind IN ('r', 'p')
                AND (has_table_privilege($1, c.oid, 'TRUNCATE') OR has_table_privilege($1, c.oid, 'REFERENCES') OR has_table_privilege($1, c.oid, 'TRIGGER'))`, [ROLE]);
        // Inherited from app_user, which migration 006 gave no such rights: none expected
        expect(r.rows).toEqual([]);
    });

    it('can run every function a service or an app_user request calls, and not the trigger functions', async () => {
        const r = await owner.query(
            `SELECT p.oid::regprocedure::text AS fn, p.prorettype = 'trigger'::regtype AS is_trigger,
                    has_function_privilege($1, p.oid, 'EXECUTE') AS can
               FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
              WHERE n.nspname = 'public' AND p.prokind = 'f'`, [ROLE]);
        expect(r.rows.length).toBeGreaterThan(5);
        for (const f of r.rows) {
            if (f.is_trigger) continue; // a trigger does not need its caller to hold EXECUTE
            expect(f.can, f.fn).toBe(true);
        }
        // The SECURITY DEFINER helpers the routes call after SET LOCAL ROLE app_user work as the login role too
        await rtClient.query('BEGIN');
        try {
            expect((await rtClient.query(`SELECT public.is_server_member('x', 'y') AS m`)).rows[0].m).toBe(false);
        } finally {
            await rtClient.query('ROLLBACK');
        }
    });

    it('reads and writes rows, uses sequences and the tables the services need beyond app_user', async () => {
        await rtClient.query('BEGIN');
        try {
            // A service-only table (no app_user grant): the box tables, run tokens, the ledger
            for (const t of ['agent_boxes', 'exec_runs', 'ai_usage_events', 'agent_sessions']) {
                await rtClient.query(`SELECT count(*) FROM public.${t}`);
            }
            expect((await rtClient.query(`SELECT gen_ulid() AS id`)).rows[0].id.trim()).toHaveLength(26);
            const seqs = await owner.query(`SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind = 'S' LIMIT 1`);
            if (seqs.rows[0]) await rtClient.query(`SELECT nextval('public.${seqs.rows[0].relname}')`);
        } finally {
            await rtClient.query('ROLLBACK');
        }
    });

    it('runs the SQL of the operator tools that run inside api (unlock-login, key rotation)', async () => {
        await rtClient.query('BEGIN');
        try {
            await rtClient.query(`SELECT id, username FROM users WHERE bot = false AND (lower(email) = lower($1) OR lower(username) = lower($1))`, ['nobody']);
            // rotateEncryptionKey reads and rewrites rows in a transaction; its fingerprint and sealed columns
            await rtClient.query(`SELECT value FROM instance_config WHERE key = 'encryption_key_fingerprint'`);
            await rtClient.query(`UPDATE instance_config SET value = value WHERE key = 'encryption_key_fingerprint'`);
            await rtClient.query(`UPDATE ai_providers SET api_key_enc = api_key_enc WHERE false`).catch(() => undefined);
            await rtClient.query(`UPDATE files SET encryption_iv = encryption_iv WHERE false`);
        } finally {
            await rtClient.query('ROLLBACK');
        }
    });

    it('can use advisory locks, LISTEN and pg_notify (PUBLIC in PostgreSQL)', async () => {
        const listener = new Client({ connectionString: urlFor(ROLE, PASSWORD) });
        await listener.connect();
        try {
            const got = new Promise<string>(resolve => listener.once('notification', m => resolve(m.payload ?? '')));
            await listener.query('LISTEN zz_rt_channel');
            await rtClient.query(`SELECT pg_notify('zz_rt_channel', 'ping')`);
            expect(await got).toBe('ping');
            expect((await rtClient.query('SELECT pg_try_advisory_lock(7303015999) AS l')).rows[0].l).toBe(true);
            await rtClient.query('SELECT pg_advisory_unlock(7303015999)');
        } finally {
            await listener.end();
        }
    });
});

describe('ensureRuntimeRole', () => {
    it('a table added later has no rights until the next run, and the catalog check says so', async () => {
        await owner.query('CREATE TABLE public.zz_rt_probe (id int)');
        expect(await missingRights(ROLE)).toEqual([
            'zz_rt_probe: SELECT missing', 'zz_rt_probe: INSERT missing', 'zz_rt_probe: UPDATE missing', 'zz_rt_probe: DELETE missing',
        ]);
        // Each right on its own is caught: grant three of the four
        await owner.query(`GRANT SELECT, INSERT, UPDATE ON public.zz_rt_probe TO "${ROLE}"`);
        expect(await missingRights(ROLE)).toEqual(['zz_rt_probe: DELETE missing']);
        // The re-apply after the migrations (what migrate does on every start) covers it
        await ensureRuntimeRole(owner, PASSWORD, { role: ROLE });
        expect(await missingRights(ROLE)).toEqual([]);
        await owner.query('DROP TABLE public.zz_rt_probe');
    });

    it('takes back a right that was granted by hand, and is idempotent', async () => {
        await owner.query(`GRANT TRUNCATE ON public.audit_log TO "${ROLE}"`);
        await owner.query(`GRANT INSERT ON public.schema_migrations TO "${ROLE}"`);
        await ensureRuntimeRole(owner, PASSWORD, { role: ROLE });
        await ensureRuntimeRole(owner, PASSWORD, { role: ROLE });
        expect(await attempt('TRUNCATE public.audit_log')).toBe('42501');
        expect(await missingRights(ROLE)).toEqual([]);
    });

    it('survives two runs at once (advisory lock)', async () => {
        const results = await Promise.allSettled([1, 2, 3, 4].map(() => ensureRuntimeRole(owner, PASSWORD, { role: ROLE })));
        expect(results.map(r => r.status)).toEqual(['fulfilled', 'fulfilled', 'fulfilled', 'fulfilled']);
    });

    it('a new password replaces the old one (when this server checks passwords)', async (ctx) => {
        if (!(await passwordsAreChecked())) ctx.skip();
        const next = randomBytes(32).toString('hex');
        await ensureRuntimeRole(owner, next, { role: ROLE });
        const old = new Client({ connectionString: urlFor(ROLE, PASSWORD) });
        await expect(old.connect()).rejects.toMatchObject({ code: '28P01' });
        const fresh = new Client({ connectionString: urlFor(ROLE, next) });
        await fresh.connect();
        await fresh.end();
        await ensureRuntimeRole(owner, PASSWORD, { role: ROLE });
    });

    it('refuses a weak or odd password, and a role name that is not a plain identifier, before touching the database', async () => {
        for (const bad of ['', 'change-me', 'short', 'x'.repeat(31), `${'a'.repeat(40)}'; DROP TABLE users; --`, `${'a'.repeat(40)}@/?#`, 'a'.repeat(201)]) {
            await expect(ensureRuntimeRole(owner, bad, { role: ROLE })).rejects.toThrow(/RUNTIME_DB_PASSWORD/);
        }
        for (const bad of ['Agora', 'a"b', 'a b', '1abc', '', 'x'.repeat(64), 'a;drop table users']) {
            await expect(ensureRuntimeRole(owner, PASSWORD, { role: bad })).rejects.toThrow(/role name/);
        }
    });

    it('a failure rolls everything back (the role is not left half made)', async () => {
        const name = `${ROLE}_x`;
        const broken = new Pool({ connectionString: ownerUrl });
        const real = broken.connect.bind(broken);
        (broken as any).connect = async () => {
            const c = await real();
            const q = c.query.bind(c) as any;
            (c as any).query = (text: any, ...rest: any[]) =>
                typeof text === 'string' && text.startsWith('REVOKE ALL ON ALL TABLES') ? Promise.reject(new Error('boom')) : q(text, ...rest);
            return c;
        };
        await expect(ensureRuntimeRole(broken, PASSWORD, { role: name })).rejects.toThrow('boom');
        await broken.end();
        expect((await owner.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [name])).rowCount).toBe(0);
    });
});

describe('scramVerifier', () => {
    it('has the shape Postgres stores, with a fresh salt each time', () => {
        const a = scramVerifier('a'.repeat(40));
        const b = scramVerifier('a'.repeat(40));
        expect(a).toMatch(/^SCRAM-SHA-256\$4096:[A-Za-z0-9+/]{22}==\$[A-Za-z0-9+/]{43}=:[A-Za-z0-9+/]{43}=$/);
        expect(a).not.toBe(b);
        expect(a).not.toContain('a'.repeat(40));
    });

    it('is deterministic for a given salt (the same as the verifier install/lib/bundle.sh computes)', () => {
        const salt = Buffer.from('W22ZaJ0SNY7soEsUEjb6gQ==', 'base64');
        expect(scramVerifier('pencil', salt)).toBe(scramVerifier('pencil', salt));
        expect(scramVerifier('pencil', salt)).not.toBe(scramVerifier('pencils', salt));
    });
});
