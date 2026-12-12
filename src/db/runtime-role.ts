import crypto from 'crypto';
import type { Pool } from 'pg';

/**
 * The login the production services use for Postgres.
 *
 * `migrate` runs as the owner (`accord`, a superuser in the Docker image) and, when
 * RUNTIME_DB_PASSWORD is set, makes this role afterwards. The services then connect as it: no
 * superuser, owns nothing, cannot change the schema, the policies or other roles. It keeps
 * BYPASSRLS because logins, the gateway, the runner and asService read across users; it is a
 * member of app_user so the request path's `SET LOCAL ROLE app_user` works. See
 * docs/storage-and-encryption.md and docs/backend-architecture.md.
 */
export const RUNTIME_ROLE = 'agora_runtime';

/** Serialises overlapping `migrate` runs (two `compose up`, a restore beside an upgrade). */
const ROLE_LOCK_KEY = 7303015571;

const ROLE_NAME_RE = /^[a-z_][a-z0-9_]{0,62}$/;
/** What goes into the services' connection URL unescaped. setup-env.js and upgrade.sh make 64 hex. */
const PASSWORD_RE = /^[A-Za-z0-9._~-]{32,200}$/;
const VERIFIER_RE = /^SCRAM-SHA-256\$[0-9]{1,6}:[A-Za-z0-9+/=]+\$[A-Za-z0-9+/=]+:[A-Za-z0-9+/=]+$/;

const quoteIdent = (name: string): string => `"${name.replace(/"/g, '""')}"`;
/** Only for values that already passed VERIFIER_RE (no quote or backslash can be in them). */
const quoteLiteral = (value: string): string => `'${value.replace(/'/g, "''")}'`;

/**
 * The SCRAM-SHA-256 verifier Postgres stores for a password (RFC 5802 as Postgres uses it:
 * PBKDF2-HMAC-SHA256, 4096 iterations by default). Postgres takes it as is in CREATE/ALTER ROLE
 * ... PASSWORD, so the password itself never reaches the server or its logs. Same scheme as
 * `scram_verifier` in install/lib/bundle.sh. The password is ASCII (PASSWORD_RE), so SASLprep
 * changes nothing.
 */
export function scramVerifier(password: string, salt: Buffer = crypto.randomBytes(16), iterations = 4096): string {
    const salted = crypto.pbkdf2Sync(Buffer.from(password, 'utf8'), salt, iterations, 32, 'sha256');
    const clientKey = crypto.createHmac('sha256', salted).update('Client Key').digest();
    const serverKey = crypto.createHmac('sha256', salted).update('Server Key').digest();
    const storedKey = crypto.createHash('sha256').update(clientKey).digest();
    return `SCRAM-SHA-256$${iterations}:${salt.toString('base64')}$${storedKey.toString('base64')}:${serverKey.toString('base64')}`;
}

export function assertRuntimePassword(password: string): void {
    if (!PASSWORD_RE.test(password)) {
        throw new Error('RUNTIME_DB_PASSWORD must be 32 to 200 characters from A-Z a-z 0-9 . _ ~ - (it goes into a URL); setup-env.js and install/upgrade.sh make 64 hex characters');
    }
}

/**
 * Create or update the runtime login and re-apply its rights. Idempotent, one transaction, safe
 * when two runs overlap (advisory lock). Run as the owner, after the migrations; it grants on
 * whatever tables exist at that moment, so a table added by a migration is covered before any
 * service starts. Every statement is made of constants and quoted values.
 *
 * Rights: CONNECT; USAGE on schema public and no CREATE (also taken from PUBLIC: an older
 * cluster can have granted it there); SELECT, INSERT, UPDATE, DELETE on every table in public
 * (not TRUNCATE, REFERENCES, TRIGGER), SELECT only on schema_migrations; USAGE, SELECT on
 * sequences. EXECUTE needs no grant of its own: no service calls a function whose PUBLIC execute
 * was revoked as the login role (the three routes that call them have run `SET LOCAL ROLE
 * app_user` by then), and the role inherits app_user's grants anyway. Trigger functions stay
 * un-granted: a trigger does not need its caller to hold EXECUTE.
 */
export async function ensureRuntimeRole(pool: Pool, password: string, opts: { role?: string } = {}): Promise<void> {
    const role = opts.role ?? RUNTIME_ROLE;
    if (!ROLE_NAME_RE.test(role)) throw new Error('invalid database role name');
    assertRuntimePassword(password);
    const verifier = scramVerifier(password);
    if (!VERIFIER_RE.test(verifier)) throw new Error('could not compute the password verifier');

    const r = quoteIdent(role);
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        await client.query('SELECT pg_advisory_xact_lock($1)', [ROLE_LOCK_KEY]);

        const attrs = `LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION BYPASSRLS INHERIT PASSWORD ${quoteLiteral(verifier)}`;
        const exists = await client.query('SELECT 1 FROM pg_roles WHERE rolname = $1', [role]);
        await client.query(exists.rows.length > 0 ? `ALTER ROLE ${r} WITH ${attrs}` : `CREATE ROLE ${r} WITH ${attrs}`);

        // The request path's SET LOCAL ROLE app_user needs membership (migration 006 created it)
        await client.query(`GRANT app_user TO ${r}`);

        const db = (await client.query('SELECT current_database() AS name')).rows[0].name as string;
        await client.query(`GRANT CONNECT ON DATABASE ${quoteIdent(db)} TO ${r}`);

        await client.query(`GRANT USAGE ON SCHEMA public TO ${r}`);
        await client.query(`REVOKE CREATE ON SCHEMA public FROM ${r}`);
        // For every role of this database: it is Agora's own (only the bundled Postgres sets
        // RUNTIME_DB_PASSWORD), and PostgreSQL 15 and later start without this right anyway
        await client.query('REVOKE CREATE ON SCHEMA public FROM PUBLIC');

        // Start from nothing so a right granted by an earlier version (or by hand) does not stay
        await client.query(`REVOKE ALL ON ALL TABLES IN SCHEMA public FROM ${r}`);
        await client.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO ${r}`);
        // Only the migration runner writes the migration ledger
        await client.query(`REVOKE INSERT, UPDATE, DELETE ON TABLE public.schema_migrations FROM ${r}`);
        await client.query(`REVOKE ALL ON ALL SEQUENCES IN SCHEMA public FROM ${r}`);
        await client.query(`GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO ${r}`);

        await client.query('COMMIT');
    } catch (err) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw err;
    } finally {
        client.release();
    }
}
