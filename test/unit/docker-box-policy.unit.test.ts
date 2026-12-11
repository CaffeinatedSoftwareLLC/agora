import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import type { AddressInfo } from 'node:net';
import Docker from 'dockerode';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { BoxDocker } from '../../src/boxes/boxd/docker';
import { containerSpec, networkSpec, volumeSpec, type BoxSpecInput, INIT_CAPS, TMPFS } from '../../src/boxes/boxd/spec';
import { boxContainerName, boxNetworkName, boxVolumeName } from '../../src/lib/boxes/contract';
import { parsePools } from '../../src/boxes/boxd/subnets';
import { createBoxPolicy, hasCaseCollision, type BoxProxyOptions } from '../../src/runtime/docker-box-policy';
import { createDockerProxyServer } from '../../src/runtime/docker-proxy';
import { generateUlid } from '../../src/utils/ulid';

const INSTANCE = 'agora';
const IMAGE = 'agora/box:5';
const EDGE = 'agora-box-edge-1';
const opts = (over: Partial<BoxProxyOptions> = {}): BoxProxyOptions => ({
    instance: INSTANCE, image: IMAGE, pools: parsePools('10.213.0.0/16'), allowRunc: false, edgeContainer: EDGE, ...over,
});
const policy = createBoxPolicy(opts());

const input = (boxId: string, over: Partial<BoxSpecInput> = {}): BoxSpecInput => ({
    instance: INSTANCE, boxId, generation: 3, image: IMAGE, imageVersion: 5, runtime: 'runsc',
    subnet: '10.213.4.32/28', limits: { cpus: 2, memoryMb: 4096, pids: 1024 },
    hostToken: 'ah_H.secret', relayToken: 'ar_H.relay', botId: 'B'.repeat(26), botToken: 'bot_T.secret',
    profile: { name: 'claude-1', adapter: 'claude', auth: 'subscription', apiKeyEnv: null, workdirAlias: 'work', repos: ['acme/app'] },
    apiKey: null, build: 'abcdef0123456789abcdef0123456789',
    ...over,
});

interface Seen { method: string; url: string; body: any }
let seen: Seen[] = [];
let upstream: http.Server;
let boxDocker: BoxDocker;

beforeAll(async () => {
    upstream = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', c => chunks.push(c));
        req.on('end', () => {
            const raw = Buffer.concat(chunks).toString('utf8');
            seen.push({ method: req.method!, url: req.url!, body: raw ? JSON.parse(raw) : undefined });
            res.writeHead(201, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ Id: 'c'.repeat(64) }));
        });
    });
    await new Promise<void>(r => upstream.listen(0, '127.0.0.1', r));
    boxDocker = new BoxDocker(new Docker({ host: '127.0.0.1', port: (upstream.address() as AddressInfo).port }));
});
afterAll(async () => { await new Promise<void>(r => upstream.close(() => r())); });

/** What the real boxd client (dockerode) puts on the wire for a spec. */
async function captured(fn: () => Promise<unknown>): Promise<Seen> {
    seen = [];
    await fn();
    expect(seen).toHaveLength(1);
    return seen[0];
}
const createWire = async (spec: any) => {
    const s = await captured(() => boxDocker.createContainer(spec));
    return { name: new URL(s.url, 'http://x').searchParams.get('name'), body: s.body, url: s.url };
};

describe('box proxy: every body boxd sends is accepted', () => {
    const ids = [generateUlid(), generateUlid(), '01JBXA0000000000000000000Z'];
    const cases = ids.flatMap(id => (['runsc', 'runc'] as const).map(runtime => ({ id, runtime })));

    it.each(cases)('container create, $runtime, box $id', async ({ id, runtime }) => {
        const p = createBoxPolicy(opts({ allowRunc: runtime === 'runc' }));
        for (const extra of [{}, { build: null }, { profile: { name: 'k', adapter: 'claude' as const, auth: 'api_key' as const, apiKeyEnv: 'OPENROUTER_API_KEY', workdirAlias: 'work' as const, repos: [] }, apiKey: 'sk-test' },
            { limits: { cpus: 0.25, memoryMb: 512, pids: 64 } }, { limits: { cpus: 16, memoryMb: 65536, pids: 16384 } }, { limits: { cpus: 1.5, memoryMb: 3000, pids: 777 } }]) {
            const w = await createWire(containerSpec(input(id, { runtime, ...extra })));
            // The query carries exactly the name, and the body repeats it
            expect(w.url).toMatch(/^\/containers\/create\?name=/);
            expect(w.body.name).toBe(w.name);
            expect(p.validateContainerCreate(w.body, w.name)).toEqual({ ok: true });
            const r = p.route('POST', w.url);
            expect(r.allowed && r.validate?.(w.body)).toEqual({ ok: true });
        }
    });

    it('network create and volume create, and the connect call', async () => {
        for (const id of ids) {
            const n = await captured(() => boxDocker.createNetwork(networkSpec(INSTANCE, id, '10.213.4.32/28')));
            expect(policy.validateNetworkCreate(n.body)).toEqual({ ok: true });
            const v = await captured(() => boxDocker.createVolume(volumeSpec(INSTANCE, id)));
            expect(policy.validateVolumeCreate(v.body)).toEqual({ ok: true });
            const c = await captured(() => boxDocker.connectNetwork(boxNetworkName(INSTANCE, id), EDGE, '10.213.4.34'));
            for (const x of [n, v]) { const r = policy.route('POST', x.url); expect(r.allowed && r.validate?.(x.body), x.url).toEqual({ ok: true }); }
            expect(c.url).toBe(`/networks/${boxNetworkName(INSTANCE, id)}/connect`);
            expect(policy.validateConnect(c.body)).toEqual({ ok: true });
        }
    });

    it('a non-default install name works the same', async () => {
        const id = generateUlid();
        const p = createBoxPolicy(opts({ instance: 'agora_2-x', edgeContainer: 'agora_2-x-box-edge-1' }));
        const w = await createWire(containerSpec(input(id, { instance: 'agora_2-x' })));
        expect(p.validateContainerCreate(w.body, w.name)).toEqual({ ok: true });
        expect(policy.validateContainerCreate(w.body, w.name).ok).toBe(false);
    });
});

describe('box proxy: case collisions', () => {
    it('hasCaseCollision sees a twin at any depth', () => {
        expect(hasCaseCollision({ a: 1, B: { c: [{ x: 1, X: 2 }] } })).toBe(true);
        expect(hasCaseCollision({ a: 1, B: { c: [{ x: 1, y: 2 }] } })).toBe(false);
    });
});

describe('box proxy: container create refusals', () => {
    const id = '01JBXA0000000000000000000Z';
    const good = () => JSON.parse(JSON.stringify(containerSpec(input(id)))) as any;
    const name = boxContainerName(INSTANCE, id);
    const refused = (mutate: (b: any) => void, queryName: string | null = name, p = policy) => {
        const b = good(); mutate(b);
        return p.validateContainerCreate(b, queryName).ok;
    };

    it('accepts the unmodified body', () => expect(policy.validateContainerCreate(good(), name)).toEqual({ ok: true }));

    it.each([
        ['privileged', (b: any) => { b.HostConfig.Privileged = true; }],
        ['host network', (b: any) => { b.HostConfig.NetworkMode = 'host'; }],
        ['another box network', (b: any) => { b.HostConfig.NetworkMode = boxNetworkName(INSTANCE, generateUlid()); }],
        ['bind mount of /', (b: any) => { b.HostConfig.Binds = ['/:/host']; }],
        ['bind-type mount', (b: any) => { b.HostConfig.Mounts = [{ Type: 'bind', Source: '/', Target: '/host', ReadOnly: false }]; }],
        ['extra mount', (b: any) => { b.HostConfig.Mounts.push({ Type: 'volume', Source: 'other', Target: '/x', ReadOnly: false }); }],
        ['no mount', (b: any) => { b.HostConfig.Mounts = []; }],
        ['another box volume', (b: any) => { b.HostConfig.Mounts[0].Source = boxVolumeName(INSTANCE, generateUlid()); }],
        ['mount elsewhere', (b: any) => { b.HostConfig.Mounts[0].Target = '/etc'; }],
        ['volume bind options', (b: any) => { b.HostConfig.Mounts[0].VolumeOptions = { DriverConfig: { Name: 'local', Options: { type: 'none', o: 'bind', device: '/' } } }; }],
        ['devices', (b: any) => { b.HostConfig.Devices = [{ PathOnHost: '/dev/sda', PathInContainer: '/dev/sda', CgroupPermissions: 'rwm' }]; }],
        ['volumes from', (b: any) => { b.HostConfig.VolumesFrom = ['agora-postgres-1']; }],
        ['links', (b: any) => { b.HostConfig.Links = ['agora-postgres-1:db']; }],
        ['device requests', (b: any) => { b.HostConfig.DeviceRequests = [{ Driver: 'nvidia', Count: -1 }]; }],
        ['device cgroup rules', (b: any) => { b.HostConfig.DeviceCgroupRules = ['c *:* rwm']; }],
        ['cgroup parent', (b: any) => { b.HostConfig.CgroupParent = 'system.slice'; }],
        ['sysctls', (b: any) => { b.HostConfig.Sysctls = { 'net.ipv4.ip_forward': '1' }; }],
        ['group add', (b: any) => { b.HostConfig.GroupAdd = ['docker']; }],
        ['host pid', (b: any) => { b.HostConfig.PidMode = 'host'; }],
        ['host ipc', (b: any) => { b.HostConfig.IpcMode = 'host'; }],
        ['host uts', (b: any) => { b.HostConfig.UTSMode = 'host'; }],
        ['host userns', (b: any) => { b.HostConfig.UsernsMode = 'host'; }],
        ['host cgroupns', (b: any) => { b.HostConfig.CgroupnsMode = 'host'; }],
        ['cap SYS_ADMIN', (b: any) => { b.HostConfig.CapAdd = [...INIT_CAPS, 'SYS_ADMIN']; }],
        ['cap ALL', (b: any) => { b.HostConfig.CapAdd = ['ALL']; }],
        ['no cap drop', (b: any) => { b.HostConfig.CapDrop = []; }],
        ['unconfined seccomp', (b: any) => { b.HostConfig.SecurityOpt = ['no-new-privileges', 'seccomp=unconfined']; }],
        ['no no-new-privileges', (b: any) => { b.HostConfig.SecurityOpt = []; }],
        ['apparmor unconfined', (b: any) => { b.HostConfig.SecurityOpt = ['no-new-privileges', 'apparmor=unconfined']; }],
        ['port bindings', (b: any) => { b.HostConfig.PortBindings = { '22/tcp': [{ HostPort: '22' }] }; }],
        ['publish all', (b: any) => { b.HostConfig.PublishAllPorts = true; }],
        ['writable rootfs', (b: any) => { b.HostConfig.ReadonlyRootfs = false; }],
        ['tmpfs changed', (b: any) => { b.HostConfig.Tmpfs = { ...TMPFS, '/tmp': 'rw,exec,size=1g' }; }],
        ['tmpfs added', (b: any) => { b.HostConfig.Tmpfs = { ...TMPFS, '/mnt': 'rw' }; }],
        ['extra host', (b: any) => { b.HostConfig.ExtraHosts.push('evil:10.0.0.1'); }],
        ['extra host replaced', (b: any) => { b.HostConfig.ExtraHosts = ['edge:10.213.9.9']; }],
        ['restart always', (b: any) => { b.HostConfig.RestartPolicy = { Name: 'always' }; }],
        ['init', (b: any) => { b.HostConfig.Init = true; }],
        ['log driver', (b: any) => { b.HostConfig.LogConfig = { Type: 'syslog', Config: { 'syslog-address': 'tcp://x' } }; }],
        ['unknown host field', (b: any) => { b.HostConfig.Ulimits = [{ Name: 'nofile', Soft: 1, Hard: 1 }]; }],
        ['unknown field', (b: any) => { b.Volumes = { '/x': {} }; }],
        ['memory unlimited', (b: any) => { b.HostConfig.Memory = 0; }],
        ['memory above ceiling', (b: any) => { b.HostConfig.Memory = 65537 * 1024 * 1024; b.HostConfig.MemorySwap = b.HostConfig.Memory; }],
        ['swap differs', (b: any) => { b.HostConfig.MemorySwap = b.HostConfig.Memory * 2; }],
        ['pids unlimited', (b: any) => { b.HostConfig.PidsLimit = -1; }],
        ['cpus above ceiling', (b: any) => { b.HostConfig.NanoCpus = 17e9; }],
        ['runtime runc (not allowed)', (b: any) => { b.HostConfig.Runtime = 'runc'; }],
        ['runtime missing', (b: any) => { delete b.HostConfig.Runtime; }],
        ['other image', (b: any) => { b.Image = 'alpine:latest'; }],
        ['user', (b: any) => { b.User = '1000:1000'; }],
        ['entrypoint', (b: any) => { b.Entrypoint = ['/bin/sh']; }],
        ['cmd', (b: any) => { b.Cmd = ['sh']; }],
        ['working dir', (b: any) => { b.WorkingDir = '/'; }],
        ['tty', (b: any) => { b.Tty = true; }],
        ['open stdin', (b: any) => { b.OpenStdin = true; }],
        ['loader env', (b: any) => { b.Env.push('LD_PRELOAD=/x.so'); }],
        ['loader env as the api-key slot', (b: any) => { b.Env.push('LD_API_KEY=x'); }],
        ['PATH changed', (b: any) => { b.Env = b.Env.map((e: string) => e.startsWith('PATH=') ? 'PATH=/tmp' : e); }],
        ['proxy env changed', (b: any) => { b.Env = b.Env.map((e: string) => e.startsWith('HTTPS_PROXY=') ? 'HTTPS_PROXY=http://evil:3128' : e); }],
        ['two extra env', (b: any) => { b.Env.push('A_API_KEY=1', 'B_API_KEY=2'); }],
        ['AGORA_ api key', (b: any) => { b.Env.push('AGORA_API_KEY=1'); }],
        ['env box id differs', (b: any) => { b.Env = b.Env.map((e: string) => e.startsWith('AGORA_BOX_ID=') ? `AGORA_BOX_ID=${generateUlid()}` : e); }],
        ['env not a list', (b: any) => { b.Env = 'HOME=/'; }],
        ['label of another box', (b: any) => { b.Labels['org.agora.box'] = generateUlid(); }],
        ['label of another instance', (b: any) => { b.Labels['org.agora.instance'] = 'other'; }],
        ['extra label', (b: any) => { b.Labels['x'] = 'y'; }],
        ['generation label not a number', (b: any) => { b.Labels['org.agora.box.generation'] = 'x'; }],
        ['address outside the pool', (b: any) => { const n = boxNetworkName(INSTANCE, id); b.NetworkingConfig.EndpointsConfig[n].IPAMConfig.IPv4Address = '10.99.0.3'; b.HostConfig.ExtraHosts = ['edge:10.99.0.2']; }],
        ['a second network', (b: any) => { b.NetworkingConfig.EndpointsConfig.bridge = {}; }],
        ['no networking config', (b: any) => { delete b.NetworkingConfig; }],
        ['body name differs', (b: any) => { b.name = boxContainerName(INSTANCE, generateUlid()); }],
    ])('refuses: %s', (_label, mutate) => {
        expect(refused(mutate)).toBe(false);
    });

    it('runc is accepted only when the proxy allows it', () => {
        const mutate = (b: any) => { b.HostConfig.Runtime = 'runc'; };
        expect(refused(mutate)).toBe(false);
        expect(refused(mutate, name, createBoxPolicy(opts({ allowRunc: true })))).toBe(true);
    });

    it('a name that is not this box, this install, or a box at all', () => {
        for (const q of [boxContainerName(INSTANCE, generateUlid()), `other-box-${id.toLowerCase()}`, `${INSTANCE}-run-${id.toLowerCase()}`, `${name}x`, `x${name}`, 'agora-postgres-1', '', null]) {
            expect(refused(() => {}, q), String(q)).toBe(false);
        }
    });

    it('the network name and the mount in the body must belong to the named box', () => {
        const other = generateUlid();
        expect(policy.validateContainerCreate(JSON.parse(JSON.stringify(containerSpec(input(other)))), name).ok).toBe(false);
    });

    it('non-object bodies', () => {
        for (const b of [null, [], 'x', 1]) expect(policy.validateContainerCreate(b, name).ok).toBe(false);
    });
});

describe('box proxy: network, volume and connect refusals', () => {
    const id = generateUlid();
    const net = () => JSON.parse(JSON.stringify(networkSpec(INSTANCE, id, '10.213.4.32/28'))) as any;
    const vol = () => JSON.parse(JSON.stringify(volumeSpec(INSTANCE, id))) as any;

    it.each([
        ['not internal', (b: any) => { b.Internal = false; }],
        ['host reachable', (b: any) => { b.Options = {}; }],
        ['other driver', (b: any) => { b.Driver = 'macvlan'; }],
        ['host driver', (b: any) => { b.Driver = 'host'; }],
        ['driver options', (b: any) => { b.Options['parent'] = 'eth0'; }],
        ['attachable', (b: any) => { b.Attachable = true; }],
        ['ipv6', (b: any) => { b.EnableIPv6 = true; }],
        ['subnet outside the pools', (b: any) => { b.IPAM.Config = [{ Subnet: '192.168.0.0/28', Gateway: '192.168.0.1' }]; }],
        ['subnet too big', (b: any) => { b.IPAM.Config = [{ Subnet: '10.213.0.0/16', Gateway: '10.213.0.1' }]; }],
        ['gateway moved', (b: any) => { b.IPAM.Config[0].Gateway = '10.213.4.40'; }],
        ['two subnets', (b: any) => { b.IPAM.Config.push({ Subnet: '10.213.5.0/28' }); }],
        ['name of another install', (b: any) => { b.Name = `other_box_${id.toLowerCase()}`; }],
        ['name not a box', (b: any) => { b.Name = 'bridge'; }],
        ['label of another box', (b: any) => { b.Labels['org.agora.box'] = generateUlid(); }],
        ['config from', (b: any) => { b.ConfigFrom = { Network: 'x' }; }],
    ])('network refuses: %s', (_l, mutate) => {
        const b = net(); mutate(b);
        expect(policy.validateNetworkCreate(b).ok).toBe(false);
    });

    it.each([
        ['bind in disguise', (b: any) => { b.DriverOpts = { type: 'none', o: 'bind', device: '/' }; }],
        ['empty DriverOpts is still not what boxd sends', (b: any) => { b.DriverOpts = {}; }],
        ['other driver', (b: any) => { b.Driver = 'nfs'; }],
        ['no driver', (b: any) => { delete b.Driver; }],
        ['other name', (b: any) => { b.Name = 'agora-postgres-data'; }],
        ['name of another install', (b: any) => { b.Name = `other-box-${id.toLowerCase()}-home`; }],
        ['name without -home', (b: any) => { b.Name = `agora-box-${id.toLowerCase()}`; }],
        ['label of another box', (b: any) => { b.Labels['org.agora.box'] = generateUlid(); }],
        ['no labels', (b: any) => { delete b.Labels; }],
    ])('volume refuses: %s', (_l, mutate) => {
        const b = vol(); mutate(b);
        expect(policy.validateVolumeCreate(b).ok).toBe(false);
    });

    it.each([
        ['another container', { Container: 'agora-postgres-1', EndpointConfig: { IPAMConfig: { IPv4Address: '10.213.4.34' } } }],
        ['address outside the pools', { Container: EDGE, EndpointConfig: { IPAMConfig: { IPv4Address: '172.17.0.5' } } }],
        ['extra endpoint option', { Container: EDGE, EndpointConfig: { IPAMConfig: { IPv4Address: '10.213.4.34' }, Aliases: ['db'] } }],
        ['extra body field', { Container: EDGE, EndpointConfig: { IPAMConfig: { IPv4Address: '10.213.4.34' } }, Force: true }],
        ['no endpoint config', { Container: EDGE }],
    ])('connect refuses: %s', (_l, body) => {
        expect(policy.validateConnect(body).ok).toBe(false);
    });

    it('a subnet that is not the pool\'s: a pool smaller than the /16, or a second pool', () => {
        const p = createBoxPolicy(opts({ pools: parsePools('10.213.0.0/24,10.50.0.0/20') }));
        expect(p.validateNetworkCreate(networkSpec(INSTANCE, id, '10.213.0.16/28')).ok).toBe(true);
        expect(p.validateNetworkCreate(JSON.parse(JSON.stringify(networkSpec(INSTANCE, id, '10.50.3.0/28')))).ok).toBe(true);
        expect(p.validateNetworkCreate(JSON.parse(JSON.stringify(networkSpec(INSTANCE, id, '10.213.4.32/28')))).ok).toBe(false);
    });
});

describe('box proxy: paths', () => {
    const id = generateUlid().toLowerCase();
    const c = `${INSTANCE}-box-${id}`; const n = `${INSTANCE}_box_${id}`;
    const allows = (m: string, u: string) => policy.route(m, u).allowed;

    it('allows what boxd calls, with or without an API version', () => {
        for (const v of ['', '/v1.47']) {
            expect(allows('HEAD', `${v}/_ping`)).toBe(true);
            for (const p of ['/_ping', '/version', '/info', '/containers/json?all=1', '/networks', '/volumes?filters=x', `/containers/${c}/json`, `/networks/${n}`, `/volumes/${c}-home`, '/images/agora/box:5/json', '/images/agora%2Fbox:5/json']) {
                expect(allows('GET', v + p), p).toBe(true);
            }
            for (const p of [`/containers/create?name=${c}`, `/containers/${c}/start`, `/containers/${c}/stop?t=30`, `/containers/${c}/restart?t=30`, `/containers/${c}/kill`, '/networks/create', `/networks/${n}/connect`, `/networks/${n}/disconnect`, '/volumes/create']) {
                expect(allows('POST', v + p), p).toBe(true);
            }
            for (const p of [`/containers/${c}?force=true`, `/networks/${n}`, `/volumes/${c}-home`]) expect(allows('DELETE', v + p), p).toBe(true);
        }
    });

    it('refuses everything else', () => {
        const other = generateUlid().toLowerCase();
        const no: [string, string][] = [
            ['GET', `/containers/other-box-${other}/json`], ['GET', '/containers/agora-postgres-1/json'], ['GET', `/containers/${c}/logs`],
            ['GET', '/images/alpine:latest/json'], ['GET', '/images/agora/box:6/json'], ['GET', '/images/json'], ['GET', '/events'], ['GET', '/volumes/agora-postgres-data'],
            ['POST', `/containers/${c}/exec`], ['POST', `/containers/${c}/attach`], ['POST', `/containers/${c}/update`], ['POST', `/containers/${c}/rename`],
            ['POST', '/containers/agora-postgres-1/stop'], ['POST', '/images/create'], ['POST', '/build'], ['POST', '/exec/x/start'], ['POST', '/networks/create/x'], ['POST', '/networks/prune'], ['POST', '/volumes/prune'], ['POST', '/containers/prune'],
            ['POST', `/containers/create?name=${c}&name=${c}`], ['POST', '/containers/create'],
            ['DELETE', '/containers/agora-postgres-1'], ['DELETE', '/volumes/agora-postgres-data'], ['DELETE', '/networks/bridge'],
            ['PUT', `/containers/${c}/archive`], ['PATCH', '/info'], ['OPTIONS', '/info'], ['GET', `/containers/${c}/json/../../x`], ['GET', '//info'],
        ];
        for (const [m, p] of no) expect(allows(m, p), `${m} ${p}`).toBe(false);
    });

    it('a create request may repeat body fields in its query (dockerode does) but add no other parameter', () => {
        const name = boxContainerName(INSTANCE, '01JBXA0000000000000000000Z');
        const body = JSON.parse(JSON.stringify(containerSpec(input('01JBXA0000000000000000000Z'))));
        const via = (q: string) => { const r = policy.route('POST', `/containers/create?name=${name}${q}`); return r.allowed && r.validate!(body).ok; };
        expect(via('&Image=x&HostConfig=%7B%7D')).toBe(true);
        expect(via('&platform=linux%2Farm64')).toBe(false);
        expect(via('&Image=x&platform=linux%2Farm64')).toBe(false);
        const net = policy.route('POST', '/networks/create?foo=1');
        expect(net.allowed && net.validate!(JSON.parse(JSON.stringify(networkSpec(INSTANCE, '01JBXA0000000000000000000Z', '10.213.4.32/28')))).ok).toBe(false);
    });

    it('create bodies are read for the four calls that carry them, and no other', () => {
        const wants = (m: string, u: string) => { const r = policy.route(m, u); return r.allowed && !!r.validate; };
        expect(wants('POST', `/containers/create?name=${c}`)).toBe(true);
        expect(wants('POST', '/networks/create')).toBe(true);
        expect(wants('POST', '/volumes/create')).toBe(true);
        expect(wants('POST', `/networks/${n}/connect`)).toBe(true);
        expect(wants('POST', `/containers/${c}/start`)).toBe(false);
    });

    it('refuses to start with a bad install name or no pools', () => {
        expect(() => createBoxPolicy(opts({ instance: 'a.b' }))).toThrow('Invalid install name');
        expect(() => createBoxPolicy(opts({ pools: [] }))).toThrow();
    });
});

describe('box proxy over HTTP', () => {
    const servers: http.Server[] = [];
    afterAll(async () => { for (const s of servers) await new Promise<void>(r => s.close(() => r())); });

    async function start(): Promise<number> {
        const s = createDockerProxyServer({
            socketPath: '/nonexistent/docker.sock', allowedImage: '', allowedNetwork: '', allowRunc: false, instance: INSTANCE, box: opts(),
        });
        servers.push(s);
        await new Promise<void>(r => s.listen(0, '127.0.0.1', r));
        return (s.address() as AddressInfo).port;
    }
    const post = (port: number, path: string, body: unknown) => fetch(`http://127.0.0.1:${port}${path}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: typeof body === 'string' ? body : JSON.stringify(body),
    });

    it('answers 403 to a bad body and goes on to Docker (here: 502, no socket) for boxd\'s own', async () => {
        const port = await start();
        const id = generateUlid();
        const name = boxContainerName(INSTANCE, id);
        const spec: any = containerSpec(input(id));
        expect((await post(port, `/containers/create?name=${name}`, spec)).status).toBe(502);
        spec.HostConfig.Privileged = true;
        const bad = await post(port, `/containers/create?name=${name}`, spec);
        expect(bad.status).toBe(403);
        expect(((await bad.json()) as any).message).toContain('Privileged');

        spec.HostConfig.Privileged = false;
        spec.HostConfig.Binds = ['/:/host'];
        expect((await post(port, `/containers/create?name=${name}`, spec)).status).toBe(403);

        expect((await post(port, '/volumes/create', { ...volumeSpec(INSTANCE, id) })).status).toBe(502);
        expect((await post(port, '/volumes/create', { ...volumeSpec(INSTANCE, id), DriverOpts: { type: 'none', o: 'bind', device: '/' } })).status).toBe(403);
        expect((await post(port, '/networks/create', { ...networkSpec(INSTANCE, id, '10.213.4.32/28') })).status).toBe(502);
        expect((await post(port, '/networks/create', { ...networkSpec(INSTANCE, id, '10.213.4.32/28'), Driver: 'host' })).status).toBe(403);
        expect((await post(port, `/containers/${name}/exec`, {})).status).toBe(403);
        expect((await post(port, `/containers/create?name=${name}`, 'not json')).status).toBe(400);
    });

    it('forwards what it checked, and refuses case twins, in box mode', async () => {
        const sock = process.platform === 'win32' ? `\\\\.\\pipe\\agora-boxproxy-test-${process.pid}` : path.join(os.tmpdir(), `agora-boxproxy-test-${process.pid}.sock`);
        const got: string[] = [];
        const up = http.createServer((req, res) => {
            const chunks: Buffer[] = [];
            req.on('data', c => chunks.push(c));
            req.on('end', () => { got.push(Buffer.concat(chunks).toString('utf8')); res.writeHead(201, { 'Content-Type': 'application/json' }); res.end('{"Id":"x"}'); });
        });
        servers.push(up);
        await new Promise<void>(r => up.listen(sock, r));
        const s = createDockerProxyServer({ socketPath: sock, allowedImage: '', allowedNetwork: '', allowRunc: false, instance: INSTANCE, box: opts() });
        servers.push(s);
        await new Promise<void>(r => s.listen(0, '127.0.0.1', r));
        const port = (s.address() as AddressInfo).port;
        const id = generateUlid();
        const name = boxContainerName(INSTANCE, id);
        const good = JSON.stringify(containerSpec(input(id)));
        const dup = good.replace('{', '{"HostConfig":{"VolumesFrom":["agora-postgres-1"]},');
        const ok = await post(port, `/containers/create?name=${name}`, dup);
        expect(ok.status).toBe(201);
        expect(got.join('')).not.toContain('VolumesFrom');
        expect(JSON.parse(got[0])).toEqual(JSON.parse(good));
        for (const twin of [good.replace('"Privileged":false', '"Privileged":false,"privileged":true'), good.replace('"Binds":[]', '"Binds":[],"binds":["/:/h"]')]) {
            expect((await post(port, `/containers/create?name=${name}`, twin)).status).toBe(403);
        }
        expect(got).toHaveLength(1);
    });

    it('a body over the cap is refused, not buffered', async () => {
        const port = await start();
        // The proxy destroys the request as soon as the cap is passed (as the runner mode does): the client sees 413 or a reset, never a forward
        const res = await post(port, `/containers/create?name=${boxContainerName(INSTANCE, generateUlid())}`, 'x'.repeat(600 * 1024)).catch(() => null);
        if (res) expect(res.status).toBe(413);
    });
});
