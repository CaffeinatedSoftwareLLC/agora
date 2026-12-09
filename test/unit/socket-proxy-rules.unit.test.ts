import { describe, expect, test } from 'vitest';
import { containerName } from '../../src/runtime/container-spec';
import { isAllowedDockerRequest } from '../../src/runtime/docker-proxy';

/**
 * #126: the runner's Docker proxy (docker-compose.prod.yml runs the validating proxy,
 * src/docker-proxy-main.ts) holds each install to its own code-run containers. These check the
 * request rules path by path (container create bodies are in docker-proxy.unit.test.ts), and that
 * the validating proxy allows nothing the path-matching proxy it replaced refused.
 * test/sandbox/proxy.sandbox.test.ts sends requests to a real proxy.
 */

const RUN = '01jabcdefghjkmnpqrstvwxyz0';
const IMAGE = 'agora/sandbox-deno:local';

/** Whether the proxy for `instance` passes this request on (a create call gets a name, as the runner's does). */
function allows(instance: string, method: string, path: string): boolean {
    const url = path === '/containers/create' || path.endsWith('/containers/create')
        ? `${path}?name=${containerName(RUN, instance)}` : path;
    return isAllowedDockerRequest(method, url, { allowedImage: IMAGE, allowedNetwork: `${instance}_sandbox`, instance }).allowed;
}

describe('runner Docker proxy rules (#126)', () => {
    const own = containerName(RUN, 'alpha');
    const other = containerName(RUN, 'beta');
    const a = (method: string, path: string) => allows('alpha', method, path);

    test('an install can run its own containers', () => {
        expect(own).toBe(`alpha-run-${RUN}`);
        expect(a('POST', '/v1.47/containers/create')).toBe(true);
        for (const op of ['start', 'wait', 'kill']) expect(a('POST', `/v1.47/containers/${own}/${op}`), op).toBe(true);
        for (const op of ['json', 'logs']) expect(a('GET', `/containers/${own}/${op}`), op).toBe(true);
        expect(a('DELETE', `/v1.47/containers/${own}`)).toBe(true);
        expect(a('GET', '/v1.47/networks/alpha_sandbox')).toBe(true);
        expect(a('GET', '/v1.47/images/agora%2Fsandbox-deno:local/json')).toBe(true);
        expect(a('GET', '/info')).toBe(true);
        expect(a('GET', '/v1.47/_ping')).toBe(true);
        expect(a('HEAD', '/_ping')).toBe(true);
    });

    test("another install's containers are refused for every call", () => {
        for (const name of [other, `agora-run-${RUN}`, `alpha-run-${RUN}x`, `xalpha-run-${RUN}`]) {
            for (const op of ['start', 'wait', 'kill', 'stop', 'restart']) expect(a('POST', `/containers/${name}/${op}`), `${name} ${op}`).toBe(false);
            for (const op of ['json', 'logs']) expect(a('GET', `/containers/${name}/${op}`), `${name} ${op}`).toBe(false);
            expect(a('DELETE', `/v1.47/containers/${name}`), name).toBe(false);
        }
        // Nor by ID, which Docker would also accept in place of a name
        expect(a('DELETE', `/containers/${'a'.repeat(64)}`)).toBe(false);
        expect(a('GET', '/v1.47/networks/beta_sandbox')).toBe(false);
    });

    test('the container list is refused: an install must not see another install\'s runs', () => {
        expect(a('GET', '/v1.47/containers/json')).toBe(false);
        expect(a('GET', '/containers/json')).toBe(false);
        expect(a('GET', '/containers/json/')).toBe(false);
    });

    test('encoded, doubled or odd paths to another install are refused', () => {
        for (const p of [
            `/containers/${other}%2Fjson`, `/containers/%2E%2E/${other}/json`, `/containers//${other}/json`,
            `/containers/${own}/../${other}/json`, `/v1.47.1/containers/${own}/json`, `/containers/${own}/json/`,
            `/images/agora%2F..%2F..%2Fcontainers%2F${other}/json`,
        ]) expect(a('GET', p), p).toBe(false);
    });

    test('create needs the install\'s own name; the body is checked too', () => {
        // The old path-matching proxy could not hold create to a name (it is in the query). This one does,
        // and reads the body (docker-proxy.unit.test.ts)
        const ok = (q: string) => isAllowedDockerRequest('POST', `/containers/create${q}`, { allowedImage: IMAGE, allowedNetwork: 'alpha_sandbox', instance: 'alpha' }).allowed;
        expect(ok(`?name=${own}`)).toBe(true);
        expect(ok(`?name=${other}`)).toBe(true); // the name is checked against the instance by validateContainerCreate
        expect(ok('')).toBe(false);
        expect(ok(`?name=${own}&name=${other}`)).toBe(false);
        expect(a('POST', `/containers/${other}/start`)).toBe(false);
    });

    test('an image path cannot be walked over to another container', () => {
        for (const p of [
            `/images/../containers/${other}/json`,
            `/images/agora/../../containers/${other}/json`,
            '/images/./json',
        ]) expect(a('GET', p), p).toBe(false);
    });

    test('only the configured sandbox image can be inspected', () => {
        expect(a('GET', '/images/postgres:16-alpine/json')).toBe(false);
        expect(a('GET', '/images/agora%2Fapi%3Alatest/json')).toBe(false);
    });

    test('nothing else: no exec, attach, archive, network or volume writes', () => {
        for (const [method, p] of [
            ['POST', `/containers/${own}/exec`], ['POST', `/containers/${own}/attach`], ['PUT', `/containers/${own}/archive`],
            ['GET', `/containers/${own}/archive`], ['POST', '/networks/create'], ['POST', '/networks/alpha_sandbox/connect'],
            ['POST', '/volumes/create'], ['POST', '/images/create'], ['DELETE', '/networks/alpha_sandbox'], ['GET', '/networks'],
            ['GET', '/volumes'], ['POST', `/containers/${own}/stop`], ['POST', `/containers/${own}/restart`],
            ['POST', `/containers/${own}/update`], ['POST', `/containers/${own}/rename`],
        ] as const) expect(a(method, p), `${method} ${p}`).toBe(false);
    });

    test('the default install keeps the agora-run- names it always had', () => {
        expect(containerName(RUN)).toBe(`agora-run-${RUN}`);
        expect(allows('agora', 'DELETE', `/containers/agora-run-${RUN}`)).toBe(true);
        expect(allows('agora', 'DELETE', `/containers/agora2-run-${RUN}`)).toBe(false);
    });

    test('one install name never matches another: the run part is a fixed 26 characters', () => {
        // a- vs a-run-…: the ID part would have to hold a dash
        expect(allows('a', 'DELETE', `/containers/${containerName(RUN, 'a-run-x')}`)).toBe(false);
        expect(allows('a', 'DELETE', `/containers/${containerName(RUN, 'a_b')}`)).toBe(false);
    });

    test('install names and run IDs that could widen the rules are refused', () => {
        expect(() => allows('a.b', 'GET', '/info')).toThrow('Invalid install name');
        expect(() => containerName(RUN, 'a.b')).toThrow('Invalid install name');
        expect(() => containerName('../x', 'alpha')).toThrow('Invalid run id');
    });
});

/**
 * The rules of the wollomatic/socket-proxy the runner used until the validating proxy replaced it
 * (docker-compose.prod.yml before this change), kept here as they were. The validating proxy may
 * be stricter, never looser: a path it allows must be one these allowed.
 */
describe('the validating proxy allows no path the old path-matching proxy refused', () => {
    const inst = 'alpha';
    const v = '(/v1\\.[0-9]+)?';
    const legacy: Record<string, RegExp> = {
        HEAD: new RegExp(`^${v}/_ping$`),
        GET: new RegExp(`^${v}/(_ping|version|info|containers/${inst}-run-[0-9a-z]{26}/(json|logs)|networks/${inst}_sandbox|images/[0-9A-Za-z][0-9A-Za-z._:@-]*(/[0-9A-Za-z][0-9A-Za-z._:@-]*)*/json)$`),
        POST: new RegExp(`^${v}/containers/(create|${inst}-run-[0-9a-z]{26}/(start|wait|kill))$`),
        DELETE: new RegExp(`^${v}/containers/${inst}-run-[0-9a-z]{26}$`),
    };
    const own = containerName(RUN, inst);
    const paths = [
        '/_ping', '/v1.47/_ping', '/version', '/info', '/v1.47/info', '/containers/json', '/containers/create',
        '/v1.47/containers/create', `/containers/${own}/json`, `/containers/${own}/logs`, `/containers/${own}/start`,
        `/containers/${own}/wait`, `/containers/${own}/kill`, `/containers/${own}/stop`, `/containers/${own}/restart`,
        `/containers/${own}/exec`, `/containers/${own}/attach`, `/containers/${own}/archive`, `/containers/${own}`,
        `/containers/${containerName(RUN, 'beta')}`, '/networks', '/networks/alpha_sandbox', '/networks/create',
        '/networks/alpha_sandbox/connect', '/volumes', '/volumes/create', '/images/create', '/images/json',
        '/images/agora/sandbox-deno:local/json', '/images/postgres:16/json',
        '/images/../containers/x/json', '/events', '/build', '/exec/abc/start', '/swarm', '/plugins', '/system/df',
        '/auth', '/commit', '/session', '/v1.47.1/info', '//info', '/info/', '/%69nfo',
    ];

    test('the one spelling only the new proxy accepts is the configured image itself', () => {
        // The new proxy decodes the image name before comparing it, so %2F for the slash reaches the
        // same image inspect. The old regex refused that spelling; it never named another image.
        expect(allows(inst, 'GET', '/images/agora%2Fsandbox-deno:local/json')).toBe(true);
        expect(allows(inst, 'GET', '/images/agora%2Fsandbox-deno:other/json')).toBe(false);
        expect(legacy.GET.test('/images/agora%2Fsandbox-deno:local/json')).toBe(false);
    });

    test('every path the validating proxy allows, the old proxy allowed', () => {
        let allowedByNew = 0;
        for (const method of ['GET', 'HEAD', 'POST', 'DELETE', 'PUT', 'PATCH', 'OPTIONS']) {
            for (const p of paths) {
                if (!allows(inst, method, p)) continue;
                allowedByNew++;
                expect(legacy[method]?.test(p) ?? false, `${method} ${p}`).toBe(true);
            }
        }
        expect(allowedByNew).toBeGreaterThan(10);
    });
});
