import { beforeAll, describe, expect, it } from 'vitest';
import { instance, psql } from './harness';

/**
 * The production compose file runs every service but migrate as the database login agora_runtime
 * (src/db/runtime-role.ts), not as the owner. Read from the server's own view of its connections,
 * as the owner: no service backend is `accord`, and the ones that are connected are not superusers.
 */

beforeAll(async () => {
    await instance(); // the stack is up: api, boxd, box-edge, runner and cap-gateway have connected
}, 600_000);

describe('database login of the services', () => {
    it('every service connection is agora_runtime, none is the owner', async () => {
        const rows = await psql(
            `SELECT usename || ' ' || count(*) FROM pg_stat_activity
              WHERE datname = 'agora' AND backend_type = 'client backend' AND pid <> pg_backend_pid()
              GROUP BY usename ORDER BY usename`);
        const byRole = Object.fromEntries(rows.split('\n').filter(Boolean).map(l => l.split(' ')));
        expect(Object.keys(byRole)).toEqual(['agora_runtime']);
        expect(Number(byRole.agora_runtime)).toBeGreaterThanOrEqual(2);
    });

    it('the role is not a superuser and owns no table', async () => {
        expect(await psql(`SELECT rolsuper::text || ' ' || rolbypassrls::text || ' ' || rolcanlogin::text FROM pg_roles WHERE rolname = 'agora_runtime'`)).toBe('false true true');
        expect(await psql(`SELECT count(*) FROM pg_class WHERE relowner = (SELECT oid FROM pg_roles WHERE rolname = 'agora_runtime')`)).toBe('0');
    });
});
