import Docker from 'dockerode';
import { generateUlid } from '../../src/utils/ulid';
import { buildContainerSpec, containerName } from '../../src/runtime/container-spec';
import { SandboxDocker } from '../../src/runtime/docker';
import { resolveLimits } from '../../src/runtime/limits';
import { hostDocker, containerExists } from './host-docker';

/**
 * #126 against the real socket proxy: two installs on one engine, each with the runner's proxy
 * as docker-compose.prod.yml runs it (the validating proxy, src/docker-proxy-main.ts, from the
 * backend image scripts/test-sandbox-gvisor.sh builds). Install B's proxy must refuse to list,
 * inspect, stop or remove install A's run containers; A's own proxy manages them. A create call
 * with a privileged container, a bind mount or the host network is refused whatever the path.
 * test/unit/docker-proxy.unit.test.ts checks the same rules without Docker.
 */

const PROXY_IMAGE = process.env.AGORA_PROXY_IMAGE ?? 'agora/api:sbxtest';
const SANDBOX_IMAGE = process.env.AGORA_SANDBOX_IMAGE ?? 'agora/sandbox-deno:test';
const PROBE_IMAGE = 'alpine/socat:latest';
const A = 'agora-pxa';
const B = 'agora-pxb';
const proxies: string[] = [];
const made: string[] = [];

/** Start one install's runner proxy; returns a Docker client that talks to it, and its port. */
function startProxy(instance: string): { docker: Docker; port: number } {
    const name = `${instance}-test-socket-proxy`;
    hostDocker(['rm', '-f', name], { ignoreErrors: true });
    // As in docker-compose.prod.yml, but reachable from this test (a published port)
    hostDocker(['run', '-d', '--name', name, '--user', '0:0', '--read-only', '--cap-drop', 'ALL',
        '--security-opt', 'no-new-privileges', '-v', '/var/run/docker.sock:/var/run/docker.sock:ro',
        '-p', '127.0.0.1::2375',
        '-e', `AGORA_INSTANCE=${instance}`, '-e', `AGORA_SANDBOX_IMAGE=${SANDBOX_IMAGE}`,
        '-e', `AGORA_SANDBOX_NETWORK=${instance}_sandbox`,
        PROXY_IMAGE, 'node', 'dist/src/docker-proxy-main.js']);
    proxies.push(name);
    const port = Number(hostDocker(['port', name, '2375/tcp']).split('\n')[0].split(':').pop());
    return { docker: new Docker({ protocol: 'http', host: '127.0.0.1', port }), port };
}

/** A running container named as one of `instance`'s runs, made with the host CLI. */
function runOf(instance: string): string {
    const name = containerName(generateUlid(), instance);
    hostDocker(['run', '-d', '--name', name, '--network', 'none', '--label', 'agora.managed=runtime',
        '--label', `agora.instance=${instance}`, '--entrypoint', 'sleep', PROBE_IMAGE, '300']);
    made.push(name);
    return name;
}

const status = (p: Promise<unknown>) => p.then(() => 'ok', (e: any) => e.statusCode ?? e.message);

let viaA: Docker;
let viaB: Docker;
let portA: number;

beforeAll(async () => {
    const a = startProxy(A);
    const b = startProxy(B);
    viaA = a.docker;
    viaB = b.docker;
    portA = a.port;
    // The network install A's proxy allows, so that a valid create can succeed
    hostDocker(['network', 'rm', `${A}_sandbox`], { ignoreErrors: true });
    hostDocker(['network', 'create', '--internal', `${A}_sandbox`]);
    for (let i = 0; i < 50; i++) {
        if (await status(viaA.ping()) === 'ok' && await status(viaB.ping()) === 'ok') return;
        await new Promise(r => setTimeout(r, 200));
    }
    throw new Error('the test proxies did not come up');
});

afterAll(() => {
    hostDocker(['rm', '-f', ...made, ...proxies], { ignoreErrors: true });
    hostDocker(['network', 'rm', `${A}_sandbox`], { ignoreErrors: true });
});

describe('the runner socket proxy keeps installs apart (#126)', () => {
    test("install B can't list, inspect, stop or remove install A's runs", async () => {
        const runA = runOf(A);
        const id = hostDocker(['inspect', '-f', '{{.Id}}', runA]);

        expect(await status(viaB.listContainers({ all: true }))).toBe(403);
        expect(await status(viaB.listContainers({ all: true, filters: { label: [`agora.instance=${B}`] } }))).toBe(403);
        const c = viaB.getContainer(runA);
        expect(await status(c.inspect())).toBe(403);
        expect(await status(c.logs({ stdout: true }))).toBe(403);
        expect(await status(c.kill({ signal: 'SIGKILL' }))).toBe(403);
        expect(await status(c.wait())).toBe(403);
        expect(await status(c.remove({ force: true }))).toBe(403);
        // Docker takes an ID in place of a name; the proxy doesn't
        expect(await status(viaB.getContainer(id).remove({ force: true }))).toBe(403);
        expect(await status(viaB.getContainer(id.slice(0, 12)).kill())).toBe(403);
        // The runner's own cleanup, pointed at A's name, removes nothing
        const { removed, failed } = await new SandboxDocker(viaB).removeRunContainers([runA]);
        expect([removed, failed.length]).toEqual([0, 1]);

        expect(hostDocker(['inspect', '-f', '{{.State.Running}}', runA])).toBe('true');
    });

    test("install A manages its own runs, and lists nobody's", async () => {
        const runA = runOf(A);
        expect(await status(viaA.listContainers({ all: true }))).toBe(403);
        const c = viaA.getContainer(runA);
        expect(((await c.inspect()) as any).Name).toBe(`/${runA}`);
        expect(await status(c.kill({ signal: 'SIGKILL' }))).toBe('ok');
        expect(await new SandboxDocker(viaA).removeRunContainers([runA])).toEqual({ removed: 1, failed: [] });
        expect(containerExists(runA)).toBe(false);
    });

    test("install B's own runs stay its own", async () => {
        const runB = runOf(B);
        expect(await status(viaA.getContainer(runB).remove({ force: true }))).toBe(403);
        expect(await status(viaB.getContainer(runB).remove({ force: true }))).toBe('ok');
        expect(containerExists(runB)).toBe(false);
    });

    test('a create call that asks for more than a sandbox is refused by the body, not the path', async () => {
        const runId = generateUlid();
        const name = containerName(runId, A);
        const { name: _name, ...valid } = buildContainerSpec({
            runId, serverId: generateUlid(), image: SANDBOX_IMAGE, network: `${A}_sandbox`, runtime: 'runsc',
            code: 'console.log(1)', runToken: 'art_test', capUrl: 'http://cap-gateway:8080',
            limits: resolveLimits('standard'), instance: A,
        });
        const create = async (body: Record<string, any>) => (await fetch(
            `http://127.0.0.1:${portA}/containers/create?name=${name}`,
            { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) },
        )).status;
        const withHost = (extra: Record<string, unknown>) => ({ ...valid, HostConfig: { ...valid.HostConfig, ...extra } });

        // Each one differs from the valid spec in one field, so the refusal is that field's
        expect(await create(withHost({ Privileged: true }))).toBe(403);
        expect(await create(withHost({ Binds: ['/:/host'] }))).toBe(403);
        expect(await create(withHost({ NetworkMode: 'host' }))).toBe(403);
        expect(await create(withHost({ PidMode: 'host' }))).toBe(403);
        expect(await create(withHost({ Runtime: 'runc' }))).toBe(403);
        expect(await create(withHost({ Mounts: [{ Type: 'volume', Source: 'v', Target: '/v' }] }))).toBe(403);
        expect(await create({ ...valid, Volumes: { '/data': {} } })).toBe(403);
        expect(containerExists(name)).toBe(false);

        // The unchanged spec, as the runner sends it, goes through
        expect(await create(valid)).toBe(201);
        expect(containerExists(name)).toBe(true);
        expect(await status(viaA.getContainer(name).remove({ force: true }))).toBe('ok');
    });
});
