import type { BoxAdapter } from '../lib/boxes/adapters';
import { LABEL_BOX_BUILD, LABEL_BOX_GENERATION, LABEL_BOX_VERSION } from '../lib/boxes/contract';
import {
    LOADER_ENV, containerEnv, containerSpec, networkSpec, validApiKeyEnv, volumeSpec,
} from '../boxes/boxd/spec';
import { BOX_PREFIX, boxAddress, intToIp, overlaps, parseCidr, type Cidr } from '../boxes/boxd/subnets';

/**
 * What the validating Docker proxy lets boxd do (docs/agent-boxes.md §7.2), box mode.
 *
 * Paths: the same list the path-matching proxy had, for this install's names only.
 * Bodies: `containers/create`, `networks/create`, `volumes/create` and `networks/<n>/connect` are
 * read and must be exactly what boxd sends. The expected body is built by the same functions boxd
 * builds its own with (containerSpec, networkSpec, volumeSpec in src/boxes/boxd/spec.ts), so the
 * two cannot drift: the only things that may differ are what the box row legitimately supplies
 * (the ID, generation and image version, clamped limits, subnet, tokens, the profile and an API key).
 * Anything else in the body (a bind mount, a host namespace, a privilege, a volume driver option)
 * is a refusal. Imports no app config or secret.
 */

export interface BoxProxyOptions {
    /** This install's name (AGORA_INSTANCE) */
    instance: string;
    /** The box image boxd creates containers from (AGORA_BOX_IMAGE) */
    image: string;
    /** The pools box subnets come from (AGORA_BOX_SUBNETS, parsed) */
    pools: Cidr[];
    /** runc instead of runsc: only under AGORA_BOX_INSECURE_DEV=1, as boxd decides it */
    allowRunc: boolean;
    /** The edge container boxd attaches to each box network (AGORA_EDGE_CONTAINER) */
    edgeContainer: string;
}

export type BodyCheck = { ok: true } | { ok: false; error: string };
export type BoxRoute =
    | { allowed: true; validate?: (body: unknown) => BodyCheck; queryName?: string }
    | { allowed: false; reason: string };

const INSTANCE_RE = /^[a-z0-9][a-z0-9_-]{0,62}$/;
const VERSION_PREFIX_RE = /^\/v1\.\d+(?=\/)/;
/** A box ID in a name: the lower-case ULID (Crockford's alphabet) boxContainerName & co. produce */
const ID = '[0-9a-hjkmnp-tv-z]{26}';
const IPV4_RE = /^(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
const BUILD_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const COUNT_RE = /^\d{1,9}$/;
const MAX_VARIABLE_ENV = 16 * 1024;
/** The Env entries whose value belongs to the box row or to boxd's secrets: any string. Every other one is exact. */
const VARIABLE_ENV = new Set(['AGORA_HOST_TOKEN', 'AGORA_RELAY_TOKEN', 'AGORA_BOT_ID', 'AGORA_BOT_TOKEN', 'AGORA_BOX_PROFILE']);

const fail = (error: string): { ok: false; error: string } => ({ ok: false, error });
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** Canonical JSON: object keys sorted, arrays in order. */
function canon(v: unknown): string {
    if (Array.isArray(v)) return `[${v.map(canon).join(',')}]`;
    if (isObj(v)) return `{${Object.keys(v).sort().map(k => `${JSON.stringify(k)}:${canon(v[k])}`).join(',')}}`;
    return JSON.stringify(v) ?? 'null';
}
/**
 * True when some object, at any depth, has two keys equal ignoring case. Docker's Go decoder matches
 * field names without regard to case, so `{"Privileged":false,"privileged":true}` would be read by the
 * proxy as one thing and by Docker as another.
 */
export function hasCaseCollision(v: unknown): boolean {
    if (Array.isArray(v)) return v.some(hasCaseCollision);
    if (!isObj(v)) return false;
    const seen = new Set<string>();
    for (const k of Object.keys(v)) {
        const l = k.toLowerCase();
        if (seen.has(l)) return true;
        seen.add(l);
    }
    return Object.values(v).some(hasCaseCollision);
}

/** What the object looks like after JSON, which is what reaches the proxy (undefined fields vanish). */
const wire = (v: unknown): any => JSON.parse(JSON.stringify(v));

/** The names of the top-level (and HostConfig) fields of `got` that are not what `want` has. */
function differing(got: Record<string, unknown>, want: Record<string, unknown>): string[] {
    const out: string[] = [];
    for (const k of new Set([...Object.keys(got), ...Object.keys(want)])) {
        if (k === 'HostConfig' && isObj(got.HostConfig) && isObj(want.HostConfig)) {
            for (const h of new Set([...Object.keys(got.HostConfig), ...Object.keys(want.HostConfig)])) {
                if (canon(got.HostConfig[h]) !== canon(want.HostConfig[h])) out.push(`HostConfig.${h}`);
            }
        } else if (canon(got[k]) !== canon(want[k])) out.push(k);
    }
    return out;
}

function sameAs(got: Record<string, unknown>, want: Record<string, unknown>, what: string): BodyCheck {
    const d = differing(got, want);
    return d.length === 0 ? { ok: true } : fail(`${what} is not what boxd sends: ${d.slice(0, 6).join(', ')}`);
}

export interface BoxPolicy {
    route(method: string, rawUrl: string): BoxRoute;
    validateContainerCreate(body: unknown, queryName: string | null | undefined): BodyCheck;
    validateNetworkCreate(body: unknown): BodyCheck;
    validateVolumeCreate(body: unknown): BodyCheck;
    validateConnect(body: unknown): BodyCheck;
}

export function createBoxPolicy(opts: BoxProxyOptions): BoxPolicy {
    const { instance } = opts;
    if (!INSTANCE_RE.test(instance)) throw new Error(`Invalid install name "${instance}"`);
    if (!opts.image) throw new Error('Box mode needs the box image');
    if (!opts.edgeContainer) throw new Error('Box mode needs the edge container name');
    if (opts.pools.length === 0) throw new Error('Box mode needs the box subnet pools');

    // The install name has no regex metacharacter but `-`, which is literal outside a class
    const cName = `${instance}-box-${ID}`;
    const nName = `${instance}_box_${ID}`;
    const cRe = new RegExp(`^${instance}-box-(${ID})$`);
    const nRe = new RegExp(`^${instance}_box_(${ID})$`);
    const vRe = new RegExp(`^${instance}-box-(${ID})-home$`);

    /** A /28 inside the pools and no other, in its canonical spelling; null otherwise. */
    const boxSubnet = (s: unknown): string | null => {
        if (typeof s !== 'string') return null;
        const c = parseCidr(s);
        if (!c || c.prefix !== BOX_PREFIX || `${intToIp(c.base)}/${BOX_PREFIX}` !== s) return null;
        // Inside a pool: it overlaps one, and the pool is no smaller
        return opts.pools.some(p => p.prefix <= c.prefix && overlaps(p, c)) ? s : null;
    };

    function validateContainerCreate(body: unknown, queryName: string | null | undefined): BodyCheck {
        if (!isObj(body)) return fail('Container create body must be a JSON object');
        const m = typeof queryName === 'string' ? cRe.exec(queryName) : null;
        if (!m) return fail(`Container name query parameter must match ${instance}-box-<ulid>`);
        if (body.name !== undefined && body.name !== queryName) return fail('Container body name must match query parameter');
        const boxId = m[1].toUpperCase();
        const network = `${instance}_box_${m[1]}`;

        const hc = body.HostConfig;
        if (!isObj(hc)) return fail('HostConfig is required');
        const runtime = hc.Runtime;
        if (runtime !== 'runsc' && !(opts.allowRunc && runtime === 'runc')) {
            return fail(opts.allowRunc ? 'HostConfig.Runtime must be runsc or runc' : 'HostConfig.Runtime must be runsc');
        }

        // The box's own address on its own network fixes the subnet the edge address is derived from
        const eps = isObj(body.NetworkingConfig) && isObj(body.NetworkingConfig.EndpointsConfig) ? body.NetworkingConfig.EndpointsConfig : null;
        const ip = eps && isObj(eps[network]) && isObj((eps[network] as any).IPAMConfig) ? (eps[network] as any).IPAMConfig.IPv4Address : undefined;
        const base = typeof ip === 'string' && IPV4_RE.test(ip) ? parseCidr(`${ip}/${BOX_PREFIX}`) : null;
        const subnet = base ? boxSubnet(`${intToIp(base.base)}/${BOX_PREFIX}`) : null;
        if (!subnet || boxAddress(subnet) !== ip) return fail(`NetworkingConfig must give the box its .3 address in a /28 of the box subnets, on ${network}`);

        // Limits: the values clampLimits can produce
        const { Memory: mem, MemorySwap: swap, PidsLimit: pids, NanoCpus: nano } = hc as Record<string, unknown>;
        const int = (v: unknown, lo: number, hi: number): v is number => typeof v === 'number' && Number.isInteger(v) && v >= lo && v <= hi;
        const MIB = 1024 * 1024;
        if (!int(mem, 512 * MIB, 65536 * MIB) || mem % MIB !== 0 || swap !== mem) return fail('HostConfig.Memory out of bounds');
        if (!int(pids, 64, 16384)) return fail('HostConfig.PidsLimit out of bounds');
        if (!int(nano, 0.25e9, 16e9)) return fail('HostConfig.NanoCpus out of bounds');

        // The three labels that are not constants: generation and image version are counts, the build an ID
        const labels = body.Labels;
        if (!isObj(labels)) return fail('Container Labels are required');
        const gen = labels[LABEL_BOX_GENERATION]; const ver = labels[LABEL_BOX_VERSION]; const build = labels[LABEL_BOX_BUILD];
        if (typeof gen !== 'string' || !COUNT_RE.test(gen) || typeof ver !== 'string' || !COUNT_RE.test(ver)) return fail('Container generation and version labels must be numbers');
        if (build !== undefined && (typeof build !== 'string' || !BUILD_RE.test(build))) return fail('Container build label is invalid');

        // What boxd would send for this row. The tokens and profile are stand-ins: Env is checked below.
        const expected = wire(containerSpec({
            instance, boxId, generation: Number(gen), image: opts.image, imageVersion: Number(ver),
            runtime: runtime as 'runsc' | 'runc', subnet, limits: { cpus: nano / 1e9, memoryMb: mem / MIB, pids },
            hostToken: 'x', relayToken: 'x', botId: 'x', botToken: 'x',
            profile: { name: 'x', adapter: 'x' as BoxAdapter, auth: 'subscription', apiKeyEnv: null, workdirAlias: 'work', repos: [] },
            apiKey: null, build: typeof build === 'string' ? build : null,
        }));
        expected.HostConfig.Memory = mem; expected.HostConfig.MemorySwap = mem;
        expected.HostConfig.PidsLimit = pids; expected.HostConfig.NanoCpus = nano;

        const env = body.Env;
        if (!Array.isArray(env) || env.some(e => typeof e !== 'string')) return fail('Container Env must be a list of strings');
        const wantEnv = containerEnv({
            instance, boxId, generation: Number(gen), image: opts.image, imageVersion: Number(ver), runtime: 'runsc', subnet,
            limits: { cpus: 1, memoryMb: 512, pids: 64 }, hostToken: 'x', relayToken: 'x', botId: 'x', botToken: 'x',
            profile: { name: 'x', adapter: 'x' as BoxAdapter, auth: 'subscription', apiKeyEnv: null, workdirAlias: 'work', repos: [] }, apiKey: null,
        });
        const got = env as string[];
        if (got.length !== wantEnv.length && got.length !== wantEnv.length + 1) return fail('Container Env is not what boxd sends');
        for (let i = 0; i < got.length; i++) {
            const key = got[i].slice(0, Math.max(0, got[i].indexOf('=')));
            if (!key || LOADER_ENV.test(key)) return fail('Container Env sets a loader variable');
            if (i < wantEnv.length) {
                const wantKey = wantEnv[i].slice(0, wantEnv[i].indexOf('='));
                if (key !== wantKey) return fail('Container Env is not what boxd sends');
                if (VARIABLE_ENV.has(key) ? got[i].length > MAX_VARIABLE_ENV : got[i] !== wantEnv[i]) return fail(`Container Env ${key} is not what boxd sends`);
            } else if (!validApiKeyEnv(key)) {
                // The one extra: an api_key profile's provider key, last
                return fail('Container Env has an entry boxd does not send');
            } else if (got[i].length > MAX_VARIABLE_ENV) return fail('Container Env API key is too long');
        }
        expected.Env = body.Env;

        return sameAs(body, expected, 'Container create body');
    }

    function validateNetworkCreate(body: unknown): BodyCheck {
        if (!isObj(body)) return fail('Network create body must be a JSON object');
        const m = typeof body.Name === 'string' ? nRe.exec(body.Name) : null;
        if (!m) return fail(`Network name must match ${instance}_box_<ulid>`);
        const cfg = isObj(body.IPAM) && Array.isArray(body.IPAM.Config) ? body.IPAM.Config : [];
        const subnet = isObj(cfg[0]) ? boxSubnet(cfg[0].Subnet) : null;
        if (!subnet) return fail('Network subnet must be a /28 of the box subnets');
        return sameAs(body, wire(networkSpec(instance, m[1].toUpperCase(), subnet)), 'Network create body');
    }

    function validateVolumeCreate(body: unknown): BodyCheck {
        if (!isObj(body)) return fail('Volume create body must be a JSON object');
        const m = typeof body.Name === 'string' ? vRe.exec(body.Name) : null;
        if (!m) return fail(`Volume name must match ${instance}-box-<ulid>-home`);
        return sameAs(body, wire(volumeSpec(instance, m[1].toUpperCase())), 'Volume create body');
    }

    /** boxd attaches the edge, at its address, and nothing else. */
    function validateConnect(body: unknown): BodyCheck {
        if (!isObj(body) || Object.keys(body).sort().join() !== 'Container,EndpointConfig') return fail('Network connect body is not what boxd sends');
        if (body.Container !== opts.edgeContainer) return fail('Only the edge container may be connected to a box network');
        const ep = body.EndpointConfig;
        const ipam = isObj(ep) ? ep.IPAMConfig : null;
        if (!isObj(ep) || Object.keys(ep).join() !== 'IPAMConfig' || !isObj(ipam) || Object.keys(ipam).join() !== 'IPv4Address') return fail('Network connect EndpointConfig is not what boxd sends');
        const ip = ipam.IPv4Address;
        const c = typeof ip === 'string' && IPV4_RE.test(ip) ? parseCidr(`${ip}/32`) : null;
        if (!c || !opts.pools.some(p => overlaps(p, c))) return fail('Network connect address is outside the box subnets');
        return { ok: true };
    }

    function route(method: string, rawUrl: string): BoxRoute {
        let parsed: URL;
        try { parsed = new URL(rawUrl, 'http://localhost'); } catch { return { allowed: false, reason: 'Malformed request URL' }; }
        const path = parsed.pathname.replace(VERSION_PREFIX_RE, '') || '/';
        const is = (re: string) => new RegExp(`^${re}$`).test(path);
        const deny = (): BoxRoute => ({ allowed: false, reason: `${method} ${path} is not allowed` });

        if (method === 'HEAD') return path === '/_ping' ? { allowed: true } : deny();

        if (method === 'GET') {
            if (['/_ping', '/version', '/info', '/containers/json', '/networks', '/volumes'].includes(path)) return { allowed: true };
            if (is(`/containers/${cName}/json`) || is(`/networks/${nName}`) || is(`/volumes/${cName}-home`)) return { allowed: true };
            if (path.startsWith('/images/') && path.endsWith('/json')) {
                try { if (decodeURIComponent(path.slice('/images/'.length, -'/json'.length)) === opts.image) return { allowed: true }; } catch { /* fall through */ }
                return { allowed: false, reason: 'Image inspect restricted to the box image' };
            }
            return deny();
        }

        if (method === 'POST') {
            // dockerode repeats the body's fields in the query string as well (Docker reads only `name` and
            // `platform` there). So a query key is allowed only when the body has that field: `platform`, or
            // any parameter Docker does read that boxd does not send, is refused.
            const keys = [...new Set(parsed.searchParams.keys())];
            const withQuery = (check: (body: unknown) => BodyCheck) => (body: unknown): BodyCheck => {
                if (!isObj(body)) return fail('Create body must be a JSON object');
                const extra = keys.filter(k => !(k in body));
                return extra.length ? fail(`Request parameter ${extra[0]} is not one boxd sends`) : check(body);
            };
            if (path === '/containers/create') {
                // Exactly one name: with two, this check and Docker could each read a different one
                const names = parsed.searchParams.getAll('name');
                if (names.length !== 1) return { allowed: false, reason: 'Container create needs exactly one name' };
                return { allowed: true, queryName: names[0], validate: withQuery(body => validateContainerCreate(body, names[0])) };
            }
            if (path === '/networks/create') return { allowed: true, validate: withQuery(validateNetworkCreate) };
            if (path === '/volumes/create') return { allowed: true, validate: withQuery(validateVolumeCreate) };
            if (is(`/containers/${cName}/(start|stop|restart|kill)`) || is(`/networks/${nName}/disconnect`)) return { allowed: true };
            if (is(`/networks/${nName}/connect`)) return { allowed: true, validate: validateConnect };
            return deny();
        }

        if (method === 'DELETE') {
            return is(`/containers/${cName}`) || is(`/networks/${nName}`) || is(`/volumes/${cName}-home`) ? { allowed: true } : deny();
        }

        return deny();
    }

    return { route, validateContainerCreate, validateNetworkCreate, validateVolumeCreate, validateConnect };
}
