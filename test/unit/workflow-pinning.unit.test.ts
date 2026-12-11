import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, test } from 'vitest';

/**
 * Supply-chain rules for .github/workflows: every third-party action is pinned to a full commit
 * SHA (a tag like @v4 can be moved by whoever controls the action's repository), and no workflow
 * grants `contents: write` for all of its jobs. A job that needs it says so in its own
 * `permissions:` block, so install scripts and tests in other jobs never see a writable token.
 * The repository has no YAML parser, so this reads the files as text.
 */

const DIR = path.join(__dirname, '..', '..', '.github', 'workflows');
const files = fs.readdirSync(DIR).filter(f => /\.ya?ml$/.test(f));

function lines(file: string): string[] {
    return fs.readFileSync(path.join(DIR, file), 'utf8').split(/\r?\n/);
}

describe('workflow hardening', () => {
    test('there are workflows to check', () => {
        expect(files.length).toBeGreaterThan(0);
    });

    test.each(files)('%s pins every action to a 40-hex commit SHA', file => {
        const unpinned: string[] = [];
        for (const line of lines(file)) {
            const m = line.match(/^\s*(?:-\s+)?uses:\s*(\S+)/);
            if (!m) continue;
            const ref = m[1].replace(/^['"]|['"]$/g, '');
            if (ref.startsWith('./')) continue;
            if (!/@[0-9a-f]{40}$/.test(ref)) unpinned.push(ref);
        }
        expect(unpinned).toEqual([]);
    });

    test.each(files)('%s declares workflow-level permissions without contents: write', file => {
        const all = lines(file);
        const start = all.findIndex(l => /^permissions:/.test(l));
        // Every workflow states its token's rights: without a block it gets the repository default
        expect(start, 'a top-level permissions: block').not.toBe(-1);
        const block: string[] = [all[start]];
        for (const l of all.slice(start + 1)) {
            if (l.trim() !== '' && !/^\s/.test(l)) break;
            block.push(l);
        }
        expect(block.join('\n')).not.toMatch(/contents:\s*write/);
        expect(block.join('\n')).not.toMatch(/permissions:\s*write-all/);
    });
});
