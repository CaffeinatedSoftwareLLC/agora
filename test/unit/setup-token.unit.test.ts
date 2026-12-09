import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, statSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { getSetupToken, resetSetupTokenCache } from '../../src/instance/setup-token';

let dir: string;
const saved = { token: process.env.AGORA_SETUP_TOKEN, dir: process.env.AGORA_DATA_DIR };

beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'agora-token-'));
    delete process.env.AGORA_SETUP_TOKEN;
    process.env.AGORA_DATA_DIR = dir;
    resetSetupTokenCache();
    vi.spyOn(console, 'log').mockImplementation(() => {});
});
afterEach(() => {
    vi.restoreAllMocks();
    resetSetupTokenCache();
    if (saved.token === undefined) delete process.env.AGORA_SETUP_TOKEN; else process.env.AGORA_SETUP_TOKEN = saved.token;
    if (saved.dir === undefined) delete process.env.AGORA_DATA_DIR; else process.env.AGORA_DATA_DIR = saved.dir;
    rmSync(dir, { recursive: true, force: true });
});

describe('setup token file', () => {
    it.skipIf(process.platform === 'win32')('is written with mode 0o600', async () => {
        const token = await getSetupToken();
        expect(token).toMatch(/^[0-9a-f]{64}$/);
        expect(statSync(join(dir, 'setup-token')).mode & 0o777).toBe(0o600);
    });

    it.skipIf(process.platform === 'win32')('an existing non-empty token file is tightened to 0o600 and its value kept', async () => {
        const p = join(dir, 'setup-token');
        writeFileSync(p, 'existing-token-value');
        chmodSync(p, 0o644);
        expect(await getSetupToken()).toBe('existing-token-value');
        expect(statSync(p).mode & 0o777).toBe(0o600);
    });

    it.skipIf(process.platform === 'win32')('is tightened to 0o600 when it already exists with wider permissions', async () => {
        // Regenerated only when the file is empty, so an empty wide-open file exercises the rewrite path.
        const p = join(dir, 'setup-token');
        writeFileSync(p, '');
        chmodSync(p, 0o644);
        await getSetupToken();
        expect(statSync(p).mode & 0o777).toBe(0o600);
    });
});
