import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, test } from 'vitest';

/**
 * Only the validating Docker proxy (src/docker-proxy-main.ts: it reads the body of every container
 * create, spec §5) may hold the Docker socket, for the sandbox runner (`socket-proxy`) and for boxd
 * (`box-socket-proxy`, AGORA_PROXY_MODE=box). A path-matching proxy cannot stop a compromised
 * client asking for a privileged or host-mounted container. This reads the compose files as text
 * (the repository has no YAML parser) and fails if another service mounts the socket.
 */

const ROOT = path.join(__dirname, '..', '..');

/** Services allowed to hold the socket without being the validating proxy: none. */
const PATH_FILTERING_EXCEPTIONS: { file: string; service: string }[] = [];

function composeFiles(): string[] {
    const files = fs.readdirSync(ROOT).filter(f => /^docker-compose.*\.ya?ml$/.test(f));
    const e2e = path.join('e2e', 'docker-compose.e2e.yml');
    if (fs.existsSync(path.join(ROOT, e2e))) files.push(e2e);
    return files;
}

/** service name -> its block's lines (comments dropped), for the top-level `services:` key */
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

const mountsSocket = (block: string[]) => block.some(l => l.includes('docker.sock'));

describe('who holds the Docker socket', () => {
    const holders: { file: string; service: string; block: string[] }[] = [];
    for (const file of composeFiles()) {
        for (const [service, block] of services(file)) if (mountsSocket(block)) holders.push({ file, service, block });
    }

    test('the parser sees the services that mount it', () => {
        expect(holders.map(h => `${h.file}:${h.service}`).sort()).toEqual([
            'docker-compose.prod.yml:box-socket-proxy', 'docker-compose.prod.yml:socket-proxy', 'docker-compose.yml:socket-proxy',
        ]);
    });

    test('every service that mounts it is the validating proxy', () => {
        for (const h of holders) {
            const validating = h.block.some(l => l.includes('dist/src/docker-proxy-main.js'));
            const excepted = PATH_FILTERING_EXCEPTIONS.some(e => e.file === h.file && e.service === h.service);
            expect(validating || excepted, `${h.file}: ${h.service} mounts the Docker socket and is neither the validating proxy nor a listed exception`).toBe(true);
            // The exception stays what it is: if it is moved to the validating proxy, take it off the list
            expect(validating && excepted, `${h.service} is the validating proxy: remove it from PATH_FILTERING_EXCEPTIONS`).toBe(false);
        }
    });

    test('the exceptions list names real services', () => {
        for (const e of PATH_FILTERING_EXCEPTIONS) expect(holders.some(h => h.file === e.file && h.service === e.service), e.service).toBe(true);
    });

    test('the runner proxy is hardened and reachable only from where it should be', () => {
        for (const h of holders.filter(x => x.service === 'socket-proxy' || x.service === 'box-socket-proxy')) {
            const text = h.block.join('\n');
            expect(text, h.file).toMatch(/cap_drop: \[ALL\]/);
            expect(text, h.file).toMatch(/security_opt: \[no-new-privileges\]/);
            expect(text, h.file).toMatch(/read_only: true/);
            expect(text, h.file).toMatch(/\/var\/run\/docker\.sock:\/var\/run\/docker\.sock:ro/);
            // Not the path-matching proxy any more
            expect(text, h.file).not.toContain('wollomatic');
            expect(text, h.file).not.toMatch(/-allow(GET|POST|DELETE)=/);
            const ports = h.block.filter(l => /^\s+- ".*:2375"/.test(l));
            if (h.file === 'docker-compose.prod.yml') expect(ports, 'prod publishes no port').toEqual([]);
            else for (const p of ports) expect(p, 'dev publishes on localhost only').toContain('"127.0.0.1:');
        }
        const prod = services('docker-compose.prod.yml');
        const onRunnerNet = [...prod].filter(([, b]) => b.some(l => /^\s+networks:.*runner-docker/.test(l))).map(([n]) => n).sort();
        expect(onRunnerNet).toEqual(['runner', 'socket-proxy']);
        // boxd's proxy is in box mode, on a network of its own that only boxd shares
        const box = prod.get('box-socket-proxy')!.join('\n');
        expect(box).toContain('AGORA_PROXY_MODE: box');
        expect(box).toMatch(/networks: \[boxd-docker\]/);
        const onBoxdNet = [...prod].filter(([, b]) => b.some(l => /^\s+networks:.*boxd-docker/.test(l))).map(([n]) => n).sort();
        expect(onBoxdNet).toEqual(['box-socket-proxy', 'boxd']);
    });
});
