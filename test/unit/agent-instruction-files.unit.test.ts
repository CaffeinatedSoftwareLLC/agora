import { describe, it, expect } from 'vitest';
import { readFileSync } from 'fs';
import { join } from 'path';

/**
 * The instructions for AI agents live in one file, AGENTS.md. CLAUDE.md (Claude Code) and
 * GEMINI.md (Gemini CLI) only import it, so a tool that reads one file still gets the same text.
 * If real instructions are written into a pointer, every other tool stops seeing them.
 */
const root = join(__dirname, '..', '..');
const read = (f: string) => readFileSync(join(root, f), 'utf-8');
const lines = (s: string) => s.split('\n').filter(l => l.trim() !== '');

describe('agent instruction files', () => {
    it('AGENTS.md holds the real instructions', () => {
        const agents = read('AGENTS.md');
        expect(lines(agents).length).toBeGreaterThan(50);
        expect(lines(agents).length).toBeGreaterThan(lines(read('CLAUDE.md')).length * 10);
        expect(lines(agents).length).toBeGreaterThan(lines(read('GEMINI.md')).length * 10);
    });

    it.each([
        ['CLAUDE.md', /^@AGENTS\.md$/m],
        ['GEMINI.md', /^@(\.\/)?AGENTS\.md$/m],
    ])('%s only imports AGENTS.md', (file, importLine) => {
        const text = read(file);
        expect(text).toMatch(importLine);
        expect(text.split('\n').length).toBeLessThan(10);
    });
});
