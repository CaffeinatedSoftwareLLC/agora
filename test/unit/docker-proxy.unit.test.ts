import { describe, it, expect, afterEach } from 'vitest';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import { buildContainerSpec } from '../../src/runtime/container-spec';
import { resolveLimits, HARD_CEILINGS } from '../../src/runtime/limits';
import {
    createDockerProxyServer,
    isAllowedDockerRequest,
    validateContainerCreate,
} from '../../src/runtime/docker-proxy';

const ALLOWED_IMAGE = 'agora/sandbox-deno:local';
const ALLOWED_NETWORK = 'agora_sandbox';
const RUN_ID = '01ARZ3NDEKTSV4RRFFQ69G5FAV';

function validCreatePayload(overrides?: { runtime?: 'runsc' | 'runc' }) {
    const spec = buildContainerSpec({
        runId: RUN_ID,
        serverId: '01ARZ3NDEKTSV4RRFFQ69G5FAW',
        image: ALLOWED_IMAGE,
        network: ALLOWED_NETWORK,
        runtime: overrides?.runtime ?? 'runsc',
        code: 'console.log("ok")',
        runToken: 'art_testtoken1234567890',
        capUrl: 'http://cap-gateway:8080',
        limits: resolveLimits('standard'),
        gatewayIp: '172.20.0.2',
    });
    const { name, ...rest } = spec;
    return { name: name!, body: rest };
}

describe('docker-proxy validation', () => {
    it('accepts buildContainerSpec output', () => {
        const { name, body } = validCreatePayload();
        expect(validateContainerCreate(body, {
            allowedImage: ALLOWED_IMAGE,
            allowedNetwork: ALLOWED_NETWORK,
            allowRunc: false,
            queryName: name,
        })).toEqual({ ok: true });
    });

    it('rejects host-level fields the host daemon applies (cgroup parent, sysctls, groups, devices, restart)', () => {
        const { name, body } = validCreatePayload();
        const check = (hc: Record<string, unknown>) => validateContainerCreate(
            { ...body, HostConfig: { ...(body as any).HostConfig, ...hc } },
            { allowedImage: ALLOWED_IMAGE, allowedNetwork: ALLOWED_NETWORK, allowRunc: false, queryName: name },
        );
        for (const hc of [
            { CgroupParent: 'system.slice' }, { Sysctls: { 'net.ipv4.ip_forward': '1' } }, { GroupAdd: ['docker'] },
            { DeviceRequests: [{ Driver: 'nvidia', Count: -1 }] }, { DeviceCgroupRules: ['c *:* rwm'] },
            { RestartPolicy: { Name: 'always' } }, { RestartPolicy: { Name: 'unless-stopped' } },
        ]) expect(check(hc).ok, JSON.stringify(hc)).toBe(false);
        // Empty or unset values, and the runner's own RestartPolicy "no", are fine
        for (const hc of [{ RestartPolicy: { Name: 'no' } }, { RestartPolicy: { Name: '' } }]) expect(check(hc), JSON.stringify(hc)).toEqual({ ok: true });
        // Fields the runner never sends are refused even when empty: Docker reads field names ignoring case
        for (const hc of [{ CgroupParent: '' }, { Sysctls: {} }, { GroupAdd: [] }, { DeviceRequests: [] }, { DeviceCgroupRules: [] }]) {
            expect(check(hc).ok, JSON.stringify(hc)).toBe(false);
        }
    });

    it('rejects runc when allowRunc is false, allows when true', () => {
        const { name, body } = validCreatePayload({ runtime: 'runc' });
        expect(validateContainerCreate(body, {
            allowedImage: ALLOWED_IMAGE,
            allowedNetwork: ALLOWED_NETWORK,
            allowRunc: false,
            queryName: name,
        }).ok).toBe(false);

        expect(validateContainerCreate(body, {
            allowedImage: ALLOWED_IMAGE,
            allowedNetwork: ALLOWED_NETWORK,
            allowRunc: true,
            queryName: name,
        })).toEqual({ ok: true });
    });

    it.each([
        ['Privileged: true', (b: any) => { b.HostConfig.Privileged = true; }],
        ['ReadonlyRootfs: false', (b: any) => { b.HostConfig.ReadonlyRootfs = false; }],
        ['NetworkMode: host', (b: any) => { b.HostConfig.NetworkMode = 'host'; }],
        ['NetworkMode: default', (b: any) => { b.HostConfig.NetworkMode = 'default'; }],
        ['NetworkingConfig EndpointsConfig', (b: any) => { b.NetworkingConfig = { EndpointsConfig: { bridge: {} } }; }],
        ['HostConfig.Binds', (b: any) => { b.HostConfig.Binds = ['/:/host:rw']; }],
        ['HostConfig.Mounts', (b: any) => { b.HostConfig.Mounts = [{ Type: 'volume', Source: 'pgdata', Target: '/mnt' }]; }],
        ['HostConfig.Devices', (b: any) => { b.HostConfig.Devices = [{ PathOnHost: '/dev/kmsg' }]; }],
        ['HostConfig.CapAdd', (b: any) => { b.HostConfig.CapAdd = ['SYS_ADMIN']; }],
        ['HostConfig.CapDrop missing ALL', (b: any) => { b.HostConfig.CapDrop = []; }],
        ['HostConfig.PidMode host', (b: any) => { b.HostConfig.PidMode = 'host'; }],
        ['HostConfig.IpcMode host', (b: any) => { b.HostConfig.IpcMode = 'host'; }],
        ['HostConfig.SecurityOpt unconfined', (b: any) => { b.HostConfig.SecurityOpt = ['no-new-privileges', 'seccomp=unconfined']; }],
        ['User root', (b: any) => { b.User = '0:0'; }],
        ['Wrong image', (b: any) => { b.Image = 'postgres:16-alpine'; }],
        ['Oversized memory', (b: any) => {
            b.HostConfig.Memory = (HARD_CEILINGS.memoryMb + 1) * 1024 * 1024;
            b.HostConfig.MemorySwap = b.HostConfig.Memory;
        }],
        ['MemorySwap mismatch', (b: any) => { b.HostConfig.MemorySwap = b.HostConfig.Memory * 2; }],
        ['Oversized NanoCpus', (b: any) => { b.HostConfig.NanoCpus = (HARD_CEILINGS.cpus + 1) * 1e9; }],
        ['Oversized PidsLimit', (b: any) => { b.HostConfig.PidsLimit = HARD_CEILINGS.pidsLimit + 1; }],
        ['Exec tmpfs', (b: any) => { b.HostConfig.Tmpfs['/scratch'] = 'rw,exec,nosuid,nodev,size=64m'; }],
        ['AttachStdin true', (b: any) => { b.AttachStdin = true; }],
    ])('rejects %s', (_label, mutate) => {
        const { name, body } = validCreatePayload();
        mutate(body);
        expect(validateContainerCreate(body, {
            allowedImage: ALLOWED_IMAGE,
            allowedNetwork: ALLOWED_NETWORK,
            allowRunc: false,
            queryName: name,
        }).ok).toBe(false);
    });

    it('rejects non-agora container names', () => {
        const { body } = validCreatePayload();
        expect(validateContainerCreate(body, {
            allowedImage: ALLOWED_IMAGE,
            allowedNetwork: ALLOWED_NETWORK,
            allowRunc: false,
            queryName: 'agora-api-1',
        }).ok).toBe(false);
    });

    it('enforces route allowlist', () => {
        expect(isAllowedDockerRequest('POST', '/v1.45/containers/create?name=agora-run-01arz3ndektsv4rrffq69g5fav', {
            allowedImage: ALLOWED_IMAGE,
            allowedNetwork: ALLOWED_NETWORK,
        }).allowed).toBe(true);

        // Exactly one name on a create: none, or two that Docker and this check could read differently
        for (const query of ['', '?name=agora-run-01arz3ndektsv4rrffq69g5fav&name=other', '?other=1']) {
            expect(isAllowedDockerRequest('POST', `/v1.45/containers/create${query}`, {
                allowedImage: ALLOWED_IMAGE,
                allowedNetwork: ALLOWED_NETWORK,
            }), query).toEqual({ allowed: false, reason: 'Container create needs exactly one name' });
        }

        expect(isAllowedDockerRequest('POST', '/v1.45/containers/agora-run-01arz3ndektsv4rrffq69g5fav/exec', {
            allowedImage: ALLOWED_IMAGE,
            allowedNetwork: ALLOWED_NETWORK,
        }).allowed).toBe(false);

        expect(isAllowedDockerRequest('GET', '/containers/json', {
            allowedImage: ALLOWED_IMAGE,
            allowedNetwork: ALLOWED_NETWORK,
        }).allowed).toBe(false);

        // No container list, with or without a label filter: the runner never lists (#126)
        expect(isAllowedDockerRequest('GET', '/containers/json?all=1&filters=%7B%22label%22%3A%5B%22agora.managed%3Druntime%22%5D%7D', {
            allowedImage: ALLOWED_IMAGE,
            allowedNetwork: ALLOWED_NETWORK,
        }).allowed).toBe(false);

        expect(isAllowedDockerRequest('GET', '/networks/bridge', {
            allowedImage: ALLOWED_IMAGE,
            allowedNetwork: ALLOWED_NETWORK,
        }).allowed).toBe(false);
    });

    it('acts only on its own install\'s runs (#126)', () => {
        const other = { allowedImage: ALLOWED_IMAGE, allowedNetwork: 'agora2_sandbox', instance: 'agora2' };
        const mine = { allowedImage: ALLOWED_IMAGE, allowedNetwork: ALLOWED_NETWORK };
        const run = '01arz3ndektsv4rrffq69g5fav';
        // Another install's proxy refuses the default install's run names, and the other way round
        expect(isAllowedDockerRequest('DELETE', `/containers/agora-run-${run}`, other).allowed).toBe(false);
        expect(isAllowedDockerRequest('DELETE', `/containers/agora2-run-${run}`, other).allowed).toBe(true);
        expect(isAllowedDockerRequest('POST', `/containers/agora2-run-${run}/kill`, mine).allowed).toBe(false);
        expect(isAllowedDockerRequest('GET', '/networks/agora_sandbox', other).allowed).toBe(false);
        expect(isAllowedDockerRequest('GET', '/networks/agora2_sandbox', other).allowed).toBe(true);

        // A create must carry this install's name in its container name and in its label
        const { name, body } = validCreatePayload();
        const opts = { allowedImage: ALLOWED_IMAGE, allowedNetwork: ALLOWED_NETWORK, allowRunc: false };
        expect(validateContainerCreate(body, { ...opts, queryName: name }).ok).toBe(true);
        expect(validateContainerCreate(body, { ...opts, queryName: name, instance: 'agora2' }).ok).toBe(false);
        expect(validateContainerCreate({ ...body, Labels: { ...body.Labels, 'agora.instance': 'agora2' } }, { ...opts, queryName: name }).ok).toBe(false);
        expect(validateContainerCreate({ ...body, Labels: {} }, { ...opts, queryName: name }).ok).toBe(false);
    });
});

describe('docker-proxy: case and duplicate keys (Docker decodes field names ignoring case)', () => {
    const opts = { allowedImage: ALLOWED_IMAGE, allowedNetwork: ALLOWED_NETWORK, allowRunc: false };

    it('refuses a lower-case twin of a checked field, and any field the runner does not send', () => {
        const { name, body } = validCreatePayload();
        const check = (hc: Record<string, unknown>, top: Record<string, unknown> = {}) =>
            validateContainerCreate({ ...body, ...top, HostConfig: { ...(body as any).HostConfig, ...hc } }, { ...opts, queryName: name }).ok;
        expect(check({})).toBe(true);
        expect(check({ binds: ['/:/host'] })).toBe(false);
        expect(check({ privileged: true })).toBe(false);
        expect(check({ Privileged: false, privileged: true })).toBe(false);
        expect(check({ VolumesFrom: ['agora-postgres-1'] })).toBe(false);
        expect(check({}, { image: 'alpine' })).toBe(false);
        expect(check({}, { Volumes: {} })).toBe(false);
        expect(check({}, { NetworkingConfig: {} })).toBe(false);
        expect(check({ Ulimits: [{ Name: 'nofile', Soft: 1, Hard: 1 }, { name: 'x' }] })).toBe(false);
        expect(check({ Ulimits: [{ Name: 'nofile', name: 'x' }] })).toBe(false);
    });

    it('refuses a lower-case key inside each nested object (Docker reads names ignoring case)', () => {
        const { name, body } = validCreatePayload();
        const hc = (body as any).HostConfig;
        expect(hc.RestartPolicy).toEqual({ Name: 'no' });
        expect(Object.keys(hc.LogConfig)).toEqual(['Type', 'Config']);
        expect(hc.Ulimits).toHaveLength(1);
        const check = (patch: Record<string, unknown>) =>
            validateContainerCreate({ ...body, HostConfig: { ...hc, ...patch } }, { ...opts, queryName: name }).ok;
        expect(check({ RestartPolicy: { name: 'always' } })).toBe(false);
        expect(check({ RestartPolicy: { Name: 'no', MaximumRetryCount: 3 } })).toBe(false);
        expect(check({ LogConfig: { ...hc.LogConfig, type: 'syslog' } })).toBe(false);
        expect(check({ LogConfig: { Type: 'local', config: hc.LogConfig.Config } })).toBe(false);
        expect(check({ LogConfig: { Type: 'local', Config: { ...hc.LogConfig.Config, 'syslog-address': 'tcp://x' } } })).toBe(false);
        expect(check({ Ulimits: [{ name: 'nofile', Soft: 256, Hard: 256 }] })).toBe(false);
        expect(check({ Ulimits: [{ Name: 'nofile', Soft: 256, Hard: 256, soft: 1 }] })).toBe(false);
        expect(check({ Ulimits: 'x' })).toBe(false);
        expect(check({ PortBindings: { '22/tcp': [{ HostPort: '22' }] } })).toBe(false);
        expect(check({ Tmpfs: { ...hc.Tmpfs, '/TMP': 'rw' } })).toBe(false);
        expect(check({})).toBe(true);
    });

    it('every field of a real runner body is in the allowlist', () => {
        const { name, body } = validCreatePayload();
        expect(validateContainerCreate(body, { ...opts, queryName: name })).toEqual({ ok: true });
    });
});

describe('docker-proxy HTTP server', () => {
    const servers: http.Server[] = [];

    afterEach(async () => {
        for (const s of servers.splice(0)) {
            await new Promise<void>(resolve => s.close(() => resolve()));
        }
    });

    it('returns 403 over HTTP for privileged create or disallowed exec without touching docker socket', async () => {
        const proxy = createDockerProxyServer({
            socketPath: '/nonexistent/docker.sock',
            allowedImage: ALLOWED_IMAGE,
            allowedNetwork: ALLOWED_NETWORK,
            allowRunc: false,
        });
        servers.push(proxy);
        await new Promise<void>(resolve => proxy.listen(0, '127.0.0.1', resolve));
        const port = (proxy.address() as AddressInfo).port;

        const { name, body } = validCreatePayload();
        (body as any).HostConfig.Privileged = true;

        const res1 = await fetch(`http://127.0.0.1:${port}/containers/create?name=${name}`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(body),
        });
        expect(res1.status).toBe(403);

        const res2 = await fetch(`http://127.0.0.1:${port}/containers/${name}/exec`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: '{}',
        });
        expect(res2.status).toBe(403);
    });

    it('forwards what it checked: a duplicate HostConfig never reaches Docker, in runner mode', async () => {
        const sock = process.platform === 'win32' ? `\\\\.\\pipe\\agora-proxy-test-${process.pid}` : path.join(os.tmpdir(), `agora-proxy-test-${process.pid}.sock`);
        const got: string[] = [];
        const upstream = http.createServer((req, res) => {
            const chunks: Buffer[] = [];
            req.on('data', c => chunks.push(c));
            req.on('end', () => { got.push(Buffer.concat(chunks).toString('utf8')); res.writeHead(201, { 'Content-Type': 'application/json' }); res.end('{"Id":"x"}'); });
        });
        servers.push(upstream);
        await new Promise<void>(r => upstream.listen(sock, r));
        const proxy = createDockerProxyServer({ socketPath: sock, allowedImage: ALLOWED_IMAGE, allowedNetwork: ALLOWED_NETWORK, allowRunc: false });
        servers.push(proxy);
        await new Promise<void>(r => proxy.listen(0, '127.0.0.1', r));
        const port = (proxy.address() as AddressInfo).port;
        const { name, body } = validCreatePayload();
        const good = JSON.stringify(body);
        // A second HostConfig first: JSON.parse keeps the last, Go's decoder would merge both
        const dup = good.replace('{', '{"HostConfig":{"VolumesFrom":["agora-postgres-1"]},');
        expect(JSON.parse(dup).HostConfig.VolumesFrom).toBeUndefined();
        const res = await fetch(`http://127.0.0.1:${port}/containers/create?name=${name}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: dup });
        expect(got.join('')).not.toContain('VolumesFrom');
        expect(res.status).toBe(201);
        expect(got).toHaveLength(1);
        expect(JSON.parse(got[0])).toEqual(JSON.parse(good));
        // The real body passes; a case twin is refused before Docker
        const twin = await fetch(`http://127.0.0.1:${port}/containers/create?name=${name}`, { method: 'POST', body: good.replace('"Privileged":false', '"Privileged":false,"privileged":true') });
        expect(twin.status).toBe(403);
        expect(got).toHaveLength(1);
    });
});
