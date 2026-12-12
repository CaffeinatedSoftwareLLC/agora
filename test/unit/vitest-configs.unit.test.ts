import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// Every root vitest config that runs backend code must register the shared setup files, or tests
// that stub global fetch reach real providers: guarded-fetch.ts only uses the stub through the seam
// in test/setup-guarded-fetch.ts. The sandbox config once lacked it, and its end-to-end test called
// the real Gemini API. A new config must either register the file or be listed here with a reason.
const ROOT = path.resolve(__dirname, '../..');
const SETUP = 'test/setup-guarded-fetch.ts';
const EXEMPT: Record<string, string> = {
    'vitest.box.config.ts': 'box suites drive a stack in containers; no provider call runs in the test process',
};

describe('root vitest configs register the shared test setup', () => {
    const configs = fs.readdirSync(ROOT).filter(f => /^vitest(\..+)?\.config\.ts$/.test(f));

    it('finds the configs', () => {
        expect(configs).toContain('vitest.config.ts');
        expect(configs).toContain('vitest.sandbox.config.ts');
    });

    for (const file of configs) {
        it(`${file} registers ${SETUP} or is exempt with a reason`, () => {
            if (EXEMPT[file]) return;
            const text = fs.readFileSync(path.join(ROOT, file), 'utf8');
            const extendsBase = /from\s+['"]\.\/vitest\.config['"]/.test(text) && /mergeConfig\s*\(/.test(text);
            expect(extendsBase || text.includes(SETUP), `${file} must list ${SETUP} in setupFiles (or extend ./vitest.config)`).toBe(true);
        });
    }

    it('every exemption names a config that exists', () => {
        for (const file of Object.keys(EXEMPT)) expect(configs).toContain(file);
    });
});
