import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

// Every outbound request from src/ai must go through src/lib/guarded-fetch.ts, which pins the
// resolved address (SSRF guard). This fails if a file under src/ai opens its own connection.
const AI_DIR = path.resolve(__dirname, '../../src/ai');

function sourceFiles(dir: string): string[] {
    return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) return sourceFiles(full);
        return entry.name.endsWith('.ts') ? [full] : [];
    });
}

const FORBIDDEN: Array<[string, RegExp]> = [
    ['bare fetch(', /(?<![\w.$])fetch\s*\(/],
    ['globalThis.fetch', /globalThis\s*\.\s*fetch/],
    ['http(s).request/get', /\bhttps?2?\s*\.\s*(?:request|get)\s*\(/],
    // Any module that opens a connection, by import, require or dynamic import
    ['networking module', new RegExp(String.raw`(?:from\s+|require\(\s*|import\(\s*)['"](?:node:)?(?:https?2?|net|tls|dgram|undici|node-fetch|axios|got|ws)['"]`)],
    ['WebSocket', /\bnew\s+WebSocket\s*\(/],
];

describe('src/ai makes requests only through guarded-fetch', () => {
    const files = sourceFiles(AI_DIR);

    it('finds the ai sources', () => {
        expect(files.length).toBeGreaterThan(10);
    });

    for (const [label, pattern] of FORBIDDEN) {
        it(`has no ${label}`, () => {
            const hits = files.flatMap((file) =>
                fs.readFileSync(file, 'utf8').split('\n')
                    .map((text, i) => ({ text, line: i + 1 }))
                    .filter(({ text }) => pattern.test(text) && !/^\s*(\/\/|\*|\/\*)/.test(text))
                    .map(({ line }) => `${path.relative(AI_DIR, file)}:${line}`));
            expect(hits).toEqual([]);
        });
    }
});
