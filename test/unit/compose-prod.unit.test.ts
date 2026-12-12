import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, test } from 'vitest';

/**
 * Redis on the compose network is open to every service that shares it, so the production file
 * starts it with a password and every service's REDIS_URL carries it. Read as text, like
 * docker-socket-holders.unit.test.ts (the repository has no YAML parser).
 */

const ROOT = path.join(__dirname, '..', '..');
const FILE = 'docker-compose.prod.yml';

function services(file: string): Map<string, string[]> {
    const lines = fs.readFileSync(path.join(ROOT, file), 'utf8').split(/\r?\n/);
    const out = new Map<string, string[]>();
    let inServices = false;
    let current: string[] | null = null;
    for (const raw of lines) {
        if (/^\S/.test(raw)) { inServices = /^services:\s*$/.test(raw); current = null; continue; }
        if (!inServices || /^\s*(#.*)?$/.test(raw)) continue;
        const key = raw.match(/^ {2}([A-Za-z0-9_.-]+):\s*$/);
        if (key) { current = []; out.set(key[1], current); continue; }
        if (current && !/^\s*#/.test(raw)) current.push(raw);
    }
    return out;
}

describe(`${FILE}: Redis password`, () => {
    const all = services(FILE);

    test('redis starts with --requirepass from REDIS_PASSWORD, which compose requires', () => {
        const redis = (all.get('redis') ?? []).join('\n');
        expect(redis).toMatch(/--requirepass\s+\\"\$\$REDIS_PASSWORD\\"/);
        expect(redis).toMatch(/REDIS_PASSWORD:\s*\$\{REDIS_PASSWORD:\?/);
        // The password is read from the environment by the shell: not written into the arguments
        expect(redis).not.toMatch(/--requirepass[^\n]*\$\{/);
    });

    test('redis healthcheck authenticates', () => {
        const redis = (all.get('redis') ?? []).join('\n');
        expect(redis).toMatch(/healthcheck:[\s\S]*REDISCLI_AUTH/);
    });

    test('every service with REDIS_URL uses the password form, and there are some', () => {
        const withUrl = [...all].filter(([, body]) => body.some(l => /^\s*REDIS_URL:/.test(l)));
        expect(withUrl.map(([name]) => name).sort()).toEqual(['api', 'box-edge', 'boxd', 'cap-gateway', 'runner']);
        for (const [name, body] of withUrl) {
            const line = body.find(l => /^\s*REDIS_URL:/.test(l))!;
            expect(line, name).toMatch(/REDIS_URL:\s*redis:\/\/:\$\{REDIS_PASSWORD(:\?[^}]*)?\}@redis:6379\s*$/);
        }
    });

    test('no other file in the production stack hands out an unauthenticated Redis URL', () => {
        for (const f of ['docker-compose.prod.yml', 'docker-compose.tailnet.yml']) {
            expect(fs.readFileSync(path.join(ROOT, f), 'utf8'), f).not.toMatch(/redis:\/\/redis:6379/);
        }
    });

    test('.env.prod.example lists REDIS_PASSWORD', () => {
        expect(fs.readFileSync(path.join(ROOT, '.env.prod.example'), 'utf8')).toMatch(/^REDIS_PASSWORD=/m);
    });
});

describe(`${FILE}: database login`, () => {
    const all = services(FILE);
    const withDb = () => [...all].filter(([, body]) => body.some(l => /^\s*DATABASE_URL:/.test(l)));

    test('only migrate logs in as the owner; it gets the password it makes the runtime role with', () => {
        const migrate = all.get('migrate') ?? [];
        expect(migrate.find(l => /^\s*DATABASE_URL:/.test(l))).toMatch(/DATABASE_URL:\s*postgres:\/\/accord:\$\{DB_PASSWORD\}@postgres:5432\/agora\s*$/);
        expect(migrate.join('\n')).toMatch(/RUNTIME_DB_PASSWORD:\s*\$\{RUNTIME_DB_PASSWORD:\?/);
    });

    test('every other service with a database logs in as agora_runtime, and compose requires its password', () => {
        const others = withDb().filter(([name]) => name !== 'migrate');
        expect(others.map(([name]) => name).sort()).toEqual(['api', 'box-edge', 'boxd', 'cap-gateway', 'runner']);
        for (const [name, body] of others) {
            const line = body.find(l => /^\s*DATABASE_URL:/.test(l))!;
            expect(line, name).toMatch(/DATABASE_URL:\s*postgres:\/\/agora_runtime:\$\{RUNTIME_DB_PASSWORD:\?[^}]*\}@postgres:5432\/agora\s*$/);
            expect(body.join('\n'), name).not.toMatch(/RUNTIME_DB_PASSWORD:\s/); // the variable itself goes to migrate only
        }
    });

    test('no service gets the owner password except migrate (and postgres, whose password it is)', () => {
        for (const [name, body] of all) {
            if (name === 'migrate' || name === 'postgres') continue;
            expect(body.join('\n'), name).not.toMatch(/\$\{DB_PASSWORD/);
        }
    });

    test('the one-shot maintenance file stays on the owner, on purpose', () => {
        expect(fs.readFileSync(path.join(ROOT, 'docker-compose.minio-migrate.yml'), 'utf8'))
            .toMatch(/DATABASE_URL:\s*postgres:\/\/accord:\$\{DB_PASSWORD\}@postgres/);
    });

    test('.env.prod.example lists RUNTIME_DB_PASSWORD, and every generator of a production env writes it', () => {
        expect(fs.readFileSync(path.join(ROOT, '.env.prod.example'), 'utf8')).toMatch(/^RUNTIME_DB_PASSWORD=/m);
        expect(fs.readFileSync(path.join(ROOT, 'scripts/setup-env.js'), 'utf8')).toMatch(/RUNTIME_DB_PASSWORD:\s*hexSecret\(\)/);
        expect(fs.readFileSync(path.join(ROOT, 'scripts/test-boxes.sh'), 'utf8')).toMatch(/^RUNTIME_DB_PASSWORD=\$\(hex\)$/m);
        expect(fs.readFileSync(path.join(ROOT, 'install/upgrade.sh'), 'utf8')).toMatch(/env_set "\$ENV" RUNTIME_DB_PASSWORD "\$\(hex64\)"/);
        expect(fs.readFileSync(path.join(ROOT, 'install/restore.sh'), 'utf8')).toMatch(/^fill_missing_secrets /m);
        expect(fs.readFileSync(path.join(ROOT, 'install/lib/bundle.sh'), 'utf8')).toMatch(/for k in [A-Z_ ]*\bRUNTIME_DB_PASSWORD\b/);
        expect(fs.readFileSync(path.join(ROOT, 'install/doctor.sh'), 'utf8')).toMatch(/REDIS_PASSWORD RUNTIME_DB_PASSWORD/);
    });
});

describe(`${FILE}: mcp service`, () => {
    test('silences agora-mcp\'s plain-http warning for the private compose network', () => {
        const mcp = (services(FILE).get('mcp') ?? []).join('\n');
        expect(mcp).toMatch(/AGORA_API_URL:\s*http:\/\/api:3000/);
        expect(mcp).toMatch(/AGORA_ALLOW_INSECURE_HTTP:\s*"1"/);
    });
});
