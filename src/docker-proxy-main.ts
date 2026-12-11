/**
 * Validating Docker socket proxy entrypoint: `node dist/src/docker-proxy-main.js`.
 * Does NOT import `src/config.ts` so it never holds `AGORA_ENCRYPTION_KEY` or DB/Redis creds.
 */
import 'dotenv/config';
import { createDockerProxyServer } from './runtime/docker-proxy';
import { parsePools } from './boxes/boxd/subnets';
import { DEFAULT_BOX_SUBNETS } from './lib/boxes/contract';
import { BOX_IMAGE_VERSION } from './boxes/boxd/version';

const socketPath = process.env.DOCKER_SOCKET_PATH ?? '/var/run/docker.sock';
const host = process.env.DOCKER_PROXY_HOST ?? '0.0.0.0';
const port = Number(process.env.DOCKER_PROXY_PORT ?? 2375);
const allowedImage = process.env.AGORA_SANDBOX_IMAGE ?? 'agora/sandbox-deno:local';
// One name per install, as the runner derives them (src/runner-main.ts): two installs on one
// engine never share a network or act on each other's runs (#126, #209). Read from the
// environment here, not through src/lib/boxes/contract.ts, to keep this process free of the
// app's config and secrets.
const instance = (process.env.AGORA_INSTANCE ?? '').trim() || 'agora';
const allowedNetwork = process.env.AGORA_SANDBOX_NETWORK ?? `${instance}_sandbox`;
const allowRunc = process.env.AGORA_SANDBOX_INSECURE_DEV === '1';

// AGORA_PROXY_MODE=box: boxd's proxy (docs/agent-boxes.md §7.2). It reads boxd's own settings, the
// same variables docker-compose.prod.yml gives boxd, and refuses any create body boxd would not send.
const boxMode = process.env.AGORA_PROXY_MODE === 'box';
const box = boxMode ? {
    instance,
    image: process.env.AGORA_BOX_IMAGE || `agora/box:${BOX_IMAGE_VERSION}`,
    pools: parsePools(process.env.AGORA_BOX_SUBNETS || DEFAULT_BOX_SUBNETS),
    allowRunc: process.env.AGORA_BOX_INSECURE_DEV === '1',
    edgeContainer: process.env.AGORA_EDGE_CONTAINER || `${instance}-box-edge-1`,
} : undefined;

const server = createDockerProxyServer({ socketPath, allowedImage, allowedNetwork, allowRunc: box ? box.allowRunc : allowRunc, instance, box });

server.listen(port, host, () => {
    const mode = box
        ? `box mode, image=${box.image}, edge=${box.edgeContainer}, subnets=${process.env.AGORA_BOX_SUBNETS || DEFAULT_BOX_SUBNETS}, allowRunc=${box.allowRunc}`
        : `runner mode, image=${allowedImage}, network=${allowedNetwork}, allowRunc=${allowRunc}`;
    console.log(`Agora Docker proxy listening on ${host}:${port} (socket=${socketPath}, instance=${instance}, ${mode})`);
});

const shutdown = () => server.close(() => process.exit(0));
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
