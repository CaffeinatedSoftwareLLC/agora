import http, { type IncomingMessage, type ServerResponse } from 'node:http';
import { HARD_CEILINGS } from './limits';
import { createBoxPolicy, hasCaseCollision, type BodyCheck, type BoxProxyOptions } from './docker-box-policy';

/**
 * Validating Docker socket proxy for the sandbox runner.
 *
 * Unlike a path-only proxy, this inspects `POST /containers/create` JSON bodies
 * and enforces every sandbox-isolation-spec §5 invariant before forwarding to
 * `/var/run/docker.sock`. Even a compromised runner cannot launch privileged,
 * host-mounted, host-networked, or runc (in prod) containers.
 */

export interface DockerProxyOptions {
    socketPath?: string;
    allowedImage: string;
    allowedNetwork: string;
    allowRunc: boolean;
    /** This install's name (AGORA_INSTANCE). Run containers are `<instance>-run-<ulid>` and carry `agora.instance=<instance>` (#126). */
    instance?: string;
    /**
     * Box mode (boxd's proxy, docs/agent-boxes.md §7.2): the box paths and the body checks of
     * docker-box-policy.ts replace the runner's. allowedImage and allowedNetwork are not used.
     */
    box?: BoxProxyOptions;
}

const DEFAULT_INSTANCE = 'agora';
/** An install name as Compose accepts it (src/runtime/container-spec.ts) */
const INSTANCE_RE = /^[a-z0-9][a-z0-9_-]{0,62}$/;

function instanceOf(instance: string | undefined): string {
    const name = instance ?? DEFAULT_INSTANCE;
    if (!INSTANCE_RE.test(name)) throw new Error(`Invalid install name "${name}"`);
    return name;
}

/** `<instance>-run-<ulid>`: the only container names this proxy acts on. The install name has no regex metacharacter but `-`, which is literal here. */
function runName(instance: string): string {
    return `${instance}-run-[0-9a-z]{26}`;
}
const VERSION_PREFIX_RE = /^\/v1\.\d+(?=\/)/;
const EXTRA_HOST_RE = /^[a-zA-Z0-9.-]+:(?:25[0-5]|2[0-4]\d|1?\d?\d)(?:\.(?:25[0-5]|2[0-4]\d|1?\d?\d)){3}$/;
const MAX_CREATE_BODY_BYTES = 512 * 1024;
const SANDBOX_USER = '65532:65532';
/**
 * Exactly the fields the runner's create body has (src/runtime/container-spec.ts buildContainerSpec),
 * matched case-sensitively. Docker matches field names ignoring case, so a key the validator does not
 * look for under its exact name (`binds`) would still be applied; anything outside this list is refused.
 */
const RUNNER_TOP_KEYS = new Set([
    'name', 'Image', 'Cmd', 'Env', 'User', 'WorkingDir', 'AttachStdin', 'AttachStdout', 'AttachStderr', 'OpenStdin', 'Tty',
    'NetworkDisabled', 'Labels', 'HostConfig',
]);
const RUNNER_HOST_KEYS = new Set([
    'Runtime', 'NetworkMode', 'Privileged', 'ReadonlyRootfs', 'Tmpfs', 'Binds', 'Mounts', 'CapDrop', 'CapAdd', 'SecurityOpt',
    'PidsLimit', 'Memory', 'MemorySwap', 'NanoCpus', 'Ulimits', 'LogConfig', 'AutoRemove', 'RestartPolicy', 'PortBindings',
    'PublishAllPorts', 'Devices', 'IpcMode', 'PidMode', 'UsernsMode', 'ExtraHosts',
]);

function fail(error: string): { ok: false; error: string } {
    return { ok: false, error };
}

function isEmptyArray(val: unknown): boolean {
    return val === undefined || val === null || (Array.isArray(val) && val.length === 0);
}

function isEmptyObject(val: unknown): boolean {
    return val === undefined || val === null
        || (typeof val === 'object' && !Array.isArray(val) && Object.keys(val).length === 0);
}

function parseLogSizeBytes(val: unknown): number | null {
    if (typeof val !== 'string') return null;
    const m = /^(\d+)([kmg])?$/i.exec(val.trim());
    if (!m) return null;
    const n = Number(m[1]);
    if (!Number.isSafeInteger(n) || n <= 0) return null;
    const unit = (m[2] ?? '').toLowerCase();
    const mul = unit === 'g' ? 1024 ** 3 : unit === 'm' ? 1024 ** 2 : unit === 'k' ? 1024 : 1;
    return n * mul;
}

function parseTmpfsSizeMb(opts: string): number | null {
    const parts = opts.split(',').map(p => p.trim());
    if (!parts.includes('noexec') || !parts.includes('nosuid') || !parts.includes('nodev')) {
        return null;
    }
    const sizePart = parts.find(p => p.startsWith('size='));
    if (!sizePart) return null;
    const m = /^size=(\d+)m$/.exec(sizePart);
    if (!m) return null;
    const mb = Number(m[1]);
    return Number.isSafeInteger(mb) && mb > 0 ? mb : null;
}

export function validateContainerCreate(
    body: unknown,
    opts: { allowedImage: string; allowedNetwork: string; allowRunc: boolean; queryName?: string | null; instance?: string },
): { ok: true } | { ok: false; error: string } {
    const instance = instanceOf(opts.instance);
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return fail('Container create body must be a JSON object');
    }
    const spec = body as Record<string, unknown>;

    if (hasCaseCollision(body)) return fail('Container create body has two keys that differ only in case');
    const stray = Object.keys(spec).find(k => !RUNNER_TOP_KEYS.has(k));
    if (stray) return fail(`Container create field ${stray} is not one the runner sends`);
    const strayHost = spec.HostConfig && typeof spec.HostConfig === 'object' && !Array.isArray(spec.HostConfig)
        ? Object.keys(spec.HostConfig).find(k => !RUNNER_HOST_KEYS.has(k)) : undefined;
    if (strayHost) return fail(`HostConfig.${strayHost} is not a field the runner sends`);
    // The same for each nested object the runner's body has (a lower-case `name` would still be read as Name)
    const hcObj = spec.HostConfig as Record<string, unknown> | undefined;
    if (hcObj && typeof hcObj === 'object' && !Array.isArray(hcObj)) {
        const nestedKeys = (v: unknown, allowed: string[], what: string) => {
            if (v === undefined || v === null) return null;
            if (typeof v !== 'object' || Array.isArray(v)) return `${what} must be an object`;
            const k = Object.keys(v).find(x => !allowed.includes(x));
            return k ? `${what}.${k} is not a field the runner sends` : null;
        };
        const log = hcObj.LogConfig as Record<string, unknown> | undefined;
        const problems = [
            nestedKeys(hcObj.RestartPolicy, ['Name'], 'HostConfig.RestartPolicy'),
            nestedKeys(log, ['Type', 'Config'], 'HostConfig.LogConfig'),
            log && typeof log === 'object' ? nestedKeys(log.Config, ['max-size', 'max-file', 'compress'], 'HostConfig.LogConfig.Config') : null,
            ...(Array.isArray(hcObj.Ulimits) ? hcObj.Ulimits : hcObj.Ulimits === undefined ? [] : [null])
                .map((u, i) => u === null ? 'HostConfig.Ulimits must be a list' : nestedKeys(u, ['Name', 'Soft', 'Hard'], `HostConfig.Ulimits[${i}]`)),
        ].filter((x): x is string => !!x);
        if (problems.length) return fail(problems[0]);
    }

    if (!opts.queryName || !new RegExp(`^${runName(instance)}$`).test(opts.queryName)) {
        return fail(`Container name query parameter must match ${instance}-run-<ulid>`);
    }
    if (spec.name !== undefined && spec.name !== opts.queryName) {
        return fail('Container body name must match query parameter');
    }
    // A run container says whose it is: the runner removes leftovers by name, and an operator
    // tells two installs on one engine apart by this label
    const labels = spec.Labels as Record<string, unknown> | undefined;
    if (!labels || typeof labels !== 'object' || Array.isArray(labels)
        || labels['agora.managed'] !== 'runtime' || labels['agora.instance'] !== instance) {
        return fail(`Container Labels must set agora.managed=runtime and agora.instance=${instance}`);
    }
    if (spec.Image !== opts.allowedImage) {
        return fail(`Container Image must be ${opts.allowedImage}`);
    }
    if (spec.User !== SANDBOX_USER) {
        return fail(`Container User must be ${SANDBOX_USER}`);
    }
    if (spec.AttachStdin || spec.AttachStdout || spec.AttachStderr || spec.OpenStdin || spec.Tty) {
        return fail('Interactive/attached container streams are forbidden');
    }
    if (!isEmptyObject(spec.Volumes)) {
        return fail('Container Volumes are forbidden');
    }
    if (spec.NetworkingConfig !== undefined && spec.NetworkingConfig !== null) {
        const nc = spec.NetworkingConfig as Record<string, unknown>;
        if (typeof nc !== 'object' || Array.isArray(nc) || !isEmptyObject(nc.EndpointsConfig)) {
            return fail('Container NetworkingConfig.EndpointsConfig is forbidden');
        }
    }

    const hc = spec.HostConfig as Record<string, unknown> | undefined;
    if (!hc || typeof hc !== 'object' || Array.isArray(hc)) {
        return fail('HostConfig is required');
    }

    const runtime = hc.Runtime;
    if (runtime !== 'runsc' && !(opts.allowRunc && runtime === 'runc')) {
        return fail(opts.allowRunc
            ? 'HostConfig.Runtime must be runsc or runc'
            : 'HostConfig.Runtime must be runsc');
    }
    if (hc.NetworkMode !== opts.allowedNetwork) {
        return fail(`HostConfig.NetworkMode must be ${opts.allowedNetwork}`);
    }
    if (hc.Privileged !== false) {
        return fail('HostConfig.Privileged must be false');
    }
    if (hc.ReadonlyRootfs !== true) {
        return fail('HostConfig.ReadonlyRootfs must be true');
    }

    if (!Array.isArray(hc.CapDrop) || hc.CapDrop.length !== 1 || hc.CapDrop[0] !== 'ALL') {
        return fail('HostConfig.CapDrop must be ["ALL"]');
    }
    if (!isEmptyArray(hc.CapAdd)) {
        return fail('HostConfig.CapAdd must be empty');
    }
    if (!Array.isArray(hc.SecurityOpt) || !hc.SecurityOpt.includes('no-new-privileges')) {
        return fail('HostConfig.SecurityOpt must include no-new-privileges');
    }
    for (const s of hc.SecurityOpt) {
        if (typeof s !== 'string' || s.includes('unconfined') || s.includes('label=disable')) {
            return fail('Insecure SecurityOpt entry rejected');
        }
    }

    if (!isEmptyArray(hc.Binds) || !isEmptyArray(hc.Mounts) || !isEmptyArray(hc.Devices)
        || !isEmptyArray(hc.VolumesFrom) || !isEmptyArray(hc.Links)) {
        return fail('HostConfig Binds, Mounts, Devices, VolumesFrom, and Links are forbidden');
    }
    if (!isEmptyObject(hc.PortBindings) || hc.PublishAllPorts) {
        return fail('Port publishing is forbidden');
    }
    if (hc.PidMode || hc.UsernsMode || hc.UTSMode || hc.CgroupnsMode) {
        return fail('Host namespace sharing (Pid/Userns/UTS/Cgroupns) is forbidden');
    }
    if (hc.IpcMode !== undefined && hc.IpcMode !== '' && hc.IpcMode !== 'private') {
        return fail('HostConfig.IpcMode must be private or empty');
    }

    // Host-level fields: the host daemon applies them, not gVisor. The runner sets none of them
    // (container-spec.ts). Ulimits (the runner sets nofile) and Entrypoint are left as they are: an
    // entrypoint gives a compromised runner nothing it does not already have.
    if (hc.CgroupParent !== undefined && hc.CgroupParent !== null && hc.CgroupParent !== '') {
        return fail('HostConfig.CgroupParent is forbidden');
    }
    if (!isEmptyObject(hc.Sysctls)) {
        return fail('HostConfig.Sysctls is forbidden');
    }
    if (!isEmptyArray(hc.GroupAdd) || !isEmptyArray(hc.DeviceRequests) || !isEmptyArray(hc.DeviceCgroupRules)) {
        return fail('HostConfig GroupAdd, DeviceRequests, and DeviceCgroupRules are forbidden');
    }
    const restart = hc.RestartPolicy as Record<string, unknown> | undefined | null;
    if (restart !== undefined && restart !== null
        && (typeof restart !== 'object' || Array.isArray(restart) || (restart.Name !== undefined && restart.Name !== '' && restart.Name !== 'no'))) {
        return fail('HostConfig.RestartPolicy must be empty or "no"');
    }

    const maxMem = HARD_CEILINGS.memoryMb * 1024 * 1024;
    if (typeof hc.Memory !== 'number' || !Number.isInteger(hc.Memory) || hc.Memory <= 0 || hc.Memory > maxMem) {
        return fail('HostConfig.Memory out of bounds');
    }
    if (hc.MemorySwap !== hc.Memory) {
        return fail('HostConfig.MemorySwap must equal HostConfig.Memory');
    }

    const maxNanoCpus = HARD_CEILINGS.cpus * 1e9;
    if (typeof hc.NanoCpus !== 'number' || !Number.isInteger(hc.NanoCpus) || hc.NanoCpus <= 0 || hc.NanoCpus > maxNanoCpus) {
        return fail('HostConfig.NanoCpus out of bounds');
    }
    if (typeof hc.PidsLimit !== 'number' || !Number.isInteger(hc.PidsLimit) || hc.PidsLimit <= 0 || hc.PidsLimit > HARD_CEILINGS.pidsLimit) {
        return fail('HostConfig.PidsLimit out of bounds');
    }

    if (!hc.Tmpfs || typeof hc.Tmpfs !== 'object' || Array.isArray(hc.Tmpfs)) {
        return fail('HostConfig.Tmpfs is required');
    }
    for (const [mount, rawOpts] of Object.entries(hc.Tmpfs as Record<string, unknown>)) {
        if (mount !== '/scratch' && mount !== '/tmp') {
            return fail(`Tmpfs mount ${mount} is not allowed`);
        }
        if (typeof rawOpts !== 'string') {
            return fail(`Tmpfs options for ${mount} must be a string`);
        }
        const sizeMb = parseTmpfsSizeMb(rawOpts);
        if (sizeMb === null || sizeMb > HARD_CEILINGS.scratchMb) {
            return fail(`Tmpfs options for ${mount} must set noexec,nosuid,nodev and bounded size`);
        }
    }

    if (hc.ExtraHosts !== undefined) {
        if (!Array.isArray(hc.ExtraHosts) || hc.ExtraHosts.length > 1
            || hc.ExtraHosts.some(h => typeof h !== 'string' || !EXTRA_HOST_RE.test(h))) {
            return fail('HostConfig.ExtraHosts is invalid');
        }
    }

    const logCfg = hc.LogConfig as Record<string, unknown> | undefined;
    if (!logCfg || logCfg.Type !== 'local' || !logCfg.Config || typeof logCfg.Config !== 'object') {
        return fail('HostConfig.LogConfig must use bounded local driver');
    }
    const lc = logCfg.Config as Record<string, unknown>;
    const maxLogBytes = parseLogSizeBytes(lc['max-size']);
    if (maxLogBytes === null || maxLogBytes > 10 * 1024 * 1024 || lc['max-file'] !== '1') {
        return fail('HostConfig.LogConfig must cap max-size <= 10m and max-file = 1');
    }

    return { ok: true };
}

function stripApiVersion(pathname: string): string {
    return pathname.replace(VERSION_PREFIX_RE, '') || '/';
}

export function isAllowedDockerRequest(
    method: string,
    rawUrl: string,
    opts: Pick<DockerProxyOptions, 'allowedImage' | 'allowedNetwork' | 'instance'>,
): { allowed: true; isCreate?: boolean; queryName?: string | null } | { allowed: false; reason: string } {
    const run = runName(instanceOf(opts.instance));
    let parsed: URL;
    try {
        parsed = new URL(rawUrl, 'http://localhost');
    } catch {
        return { allowed: false, reason: 'Malformed request URL' };
    }
    const path = stripApiVersion(parsed.pathname);

    if (method === 'HEAD' && path === '/_ping') return { allowed: true };

    if (method === 'GET') {
        if (path === '/_ping' || path === '/version' || path === '/info') return { allowed: true };
        // No container list: the runner addresses its runs by name and finds leftovers from
        // its own database, so one install never sees another's containers (#126)
        if (new RegExp(`^/containers/${run}/(json|logs)$`).test(path)) return { allowed: true };
        if (path === `/networks/${opts.allowedNetwork}`) return { allowed: true };
        if (path.startsWith('/images/') && path.endsWith('/json')) {
            const encoded = path.slice('/images/'.length, -'/json'.length);
            try {
                if (decodeURIComponent(encoded) === opts.allowedImage) return { allowed: true };
            } catch { /* fall through */ }
            return { allowed: false, reason: 'Image inspect restricted to configured sandbox image' };
        }
        return { allowed: false, reason: `GET ${path} is not allowed` };
    }

    if (method === 'POST') {
        if (path === '/containers/create') {
            // Exactly one name: with two, this check and Docker could each read a different one
            const names = parsed.searchParams.getAll('name');
            if (names.length !== 1) return { allowed: false, reason: 'Container create needs exactly one name' };
            return { allowed: true, isCreate: true, queryName: names[0] };
        }
        if (new RegExp(`^/containers/${run}/(start|wait|kill)$`).test(path)) return { allowed: true };
        return { allowed: false, reason: `POST ${path} is not allowed` };
    }

    if (method === 'DELETE') {
        if (new RegExp(`^/containers/${run}$`).test(path)) return { allowed: true };
        return { allowed: false, reason: `DELETE ${path} is not allowed` };
    }

    return { allowed: false, reason: `${method} ${path} is not allowed` };
}

function sendJson(res: ServerResponse, status: number, body: Record<string, unknown>) {
    const payload = JSON.stringify(body);
    res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
    res.end(payload);
}

function readBodyCapped(req: IncomingMessage, maxBytes: number): Promise<Buffer> {
    return new Promise((resolve, reject) => {
        const chunks: Buffer[] = [];
        let total = 0;
        let settled = false;
        req.on('data', (chunk: Buffer) => {
            if (settled) return;
            total += chunk.length;
            if (total > maxBytes) {
                settled = true;
                req.destroy();
                reject(new Error('body_too_large'));
                return;
            }
            chunks.push(chunk);
        });
        req.on('end', () => {
            if (!settled) { settled = true; resolve(Buffer.concat(chunks)); }
        });
        req.on('error', (err) => {
            if (!settled) { settled = true; reject(err); }
        });
    });
}

export function createDockerProxyServer(opts: DockerProxyOptions): http.Server {
    const socketPath = opts.socketPath ?? '/var/run/docker.sock';
    const boxPolicy = opts.box ? createBoxPolicy(opts.box) : null;

    return http.createServer(async (req, res) => {
        const method = (req.method ?? 'GET').toUpperCase();
        const rawUrl = req.url ?? '/';
        const route: { allowed: true; isCreate?: boolean; queryName?: string | null; validate?: (body: unknown) => BodyCheck } | { allowed: false; reason: string } =
            boxPolicy ? boxPolicy.route(method, rawUrl) : isAllowedDockerRequest(method, rawUrl, opts);
        if (!route.allowed) {
            sendJson(res, 403, { message: `Forbidden by Agora Docker proxy: ${route.reason}` });
            return;
        }

        let bodyBuf: Buffer | undefined;
        const needsBody = route.isCreate || !!route.validate;
        if (needsBody) {
            try {
                bodyBuf = await readBodyCapped(req, MAX_CREATE_BODY_BYTES);
            } catch (err) {
                const tooLarge = err instanceof Error && err.message === 'body_too_large';
                sendJson(res, tooLarge ? 413 : 400, { message: tooLarge ? 'Create body too large' : 'Failed to read body' });
                return;
            }
            let parsedBody: unknown;
            try {
                parsedBody = JSON.parse(bodyBuf.toString('utf8'));
            } catch {
                sendJson(res, 400, { message: 'Invalid JSON in container create request' });
                return;
            }
            // Docker's decoder merges duplicate objects and ignores case; this one keeps the last duplicate and is exact
            const check = hasCaseCollision(parsedBody) ? { ok: false as const, error: 'Request body has two keys that differ only in case' } : route.validate ? route.validate(parsedBody) : validateContainerCreate(parsedBody, {
                allowedImage: opts.allowedImage,
                allowedNetwork: opts.allowedNetwork,
                allowRunc: opts.allowRunc,
                queryName: route.queryName,
                instance: opts.instance,
            });
            if (!check.ok) {
                sendJson(res, 403, { message: `Forbidden by Agora Docker proxy: ${check.error}` });
                return;
            }
            // Forward what was checked, not the bytes received: with a duplicate key JSON.parse keeps the last copy
            // while Docker's decoder merges them, so the original bytes could carry fields this check never saw
            bodyBuf = Buffer.from(JSON.stringify(parsedBody), 'utf8');
        }

        const headers = { ...req.headers };
        delete headers.host;
        if (bodyBuf !== undefined) {
            headers['content-length'] = String(bodyBuf.length);
            delete headers['transfer-encoding'];
        }

        // Forward the URL as this proxy parsed it, not as it arrived, so Docker cannot read a
        // path or query differently from the check above (the check passed, so it parses)
        const checked = new URL(rawUrl, 'http://localhost');
        const upstream = http.request({
            socketPath,
            path: checked.pathname + checked.search,
            method,
            headers,
        }, (upRes) => {
            res.writeHead(upRes.statusCode ?? 502, upRes.headers);
            upRes.pipe(res);
        });

        upstream.on('error', (err) => {
            if (!res.headersSent) sendJson(res, 502, { message: `Docker socket error: ${err.message}` });
            else res.destroy();
        });

        if (bodyBuf !== undefined) {
            upstream.end(bodyBuf);
        } else {
            req.pipe(upstream);
        }
    });
}
