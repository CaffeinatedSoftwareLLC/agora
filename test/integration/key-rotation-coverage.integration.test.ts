import fs from 'node:fs';
import path from 'node:path';
import { describe, test, expect, beforeAll, afterAll } from 'vitest';
import { setupTestApp } from '../helpers';
import { OTHER_SEALED_COLUMNS } from '../../src/lib/storage-maintenance';

/**
 * Every column sealed with AGORA_ENCRYPTION_KEY must be re-encrypted by `npm run key:rotate`
 * (src/lib/storage-maintenance.ts), or it stops decrypting after a rotation. This reads the
 * migrated schema, so a new `<name>_enc` column (or `<name>_iv` + `<name>_tag` pair) fails here
 * until the rotation covers it or it is listed below with a reason.
 */

let ctx: Awaited<ReturnType<typeof setupTestApp>>;
beforeAll(async () => { ctx = await setupTestApp(); });
afterAll(async () => { await ctx.close(); });

/** Sealed columns the rotation handles with its own code (checked against the source below). */
const HANDLED_INLINE: Record<string, string> = {
    'ai_providers.api_key': 'provider keys, rotated in rotateEncryptionKey',
    'push_devices.handle': 'push relay handles, rotated in rotateEncryptionKey',
    'files.encryption': 'file blobs, rotated one by one in rotateEncryptionKey (IV and tag are BYTEA, the data is the blob)',
};

/** Sealed columns the rotation deliberately does not touch. None today; add `'table.prefix': 'reason'`. */
const EXCEPTIONS: Record<string, string> = {};

describe('key rotation covers every sealed column', () => {
    test('each column sealed with the instance key is rotated or explicitly excepted', async () => {
        const res = await ctx.db.query(
            `SELECT table_name, column_name FROM information_schema.columns
             WHERE table_schema = 'public' AND (column_name LIKE '%\\_enc' OR column_name LIKE '%\\_iv' OR column_name LIKE '%\\_tag')`
        );
        const byTable = new Map<string, Set<string>>();
        for (const r of res.rows) {
            if (!byTable.has(r.table_name)) byTable.set(r.table_name, new Set());
            byTable.get(r.table_name)!.add(r.column_name);
        }
        const sealed: string[] = [];
        for (const [table, cols] of byTable) {
            for (const col of cols) {
                if (col.endsWith('_enc')) sealed.push(`${table}.${col.slice(0, -4)}`);
                else if (col.endsWith('_iv') && cols.has(`${col.slice(0, -3)}_tag`) && !cols.has(`${col.slice(0, -3)}_enc`)) {
                    sealed.push(`${table}.${col.slice(0, -3)}`);
                }
            }
        }
        // Sanity: the schema scan finds the columns we know about
        expect(sealed).toEqual(expect.arrayContaining(['ai_providers.api_key', 'push_devices.handle', 'agent_boxes.api_key', 'model_agents.token']));
        // `encryption_iv`/`encryption_tag` on files do not match the `<name>_iv`/`<name>_tag` pairing with a distinct name: add by hand
        if (byTable.get('files')?.has('encryption_iv')) sealed.push('files.encryption');

        const listed = new Set(OTHER_SEALED_COLUMNS.map(c => `${c.table}.${c.prefix}`));
        const source = fs.readFileSync(path.join(__dirname, '../../src/lib/storage-maintenance.ts'), 'utf8');
        const uncovered: string[] = [];
        for (const name of sealed) {
            if (listed.has(name) || EXCEPTIONS[name]) continue;
            const [table, prefix] = name.split('.');
            const inline = HANDLED_INLINE[name]
                && source.includes(`UPDATE ${table} SET`)
                && (prefix === 'encryption' ? source.includes('encryption_iv = $3') : source.includes(`${prefix}_enc = $1`));
            if (!inline) uncovered.push(name);
        }
        expect(uncovered, `sealed columns that key rotation does not re-encrypt: add them to OTHER_SEALED_COLUMNS in src/lib/storage-maintenance.ts (or to EXCEPTIONS here, with a reason)`).toEqual([]);

        // The list itself names real columns
        for (const c of OTHER_SEALED_COLUMNS) {
            expect(sealed, `${c.table}.${c.prefix}`).toContain(`${c.table}.${c.prefix}`);
        }
    });
});
