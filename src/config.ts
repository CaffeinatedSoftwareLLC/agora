import 'dotenv/config';
import path from 'node:path';

// Validate AGORA_ENCRYPTION_KEY format if explicitly set
const rawEncryptionKey = process.env.AGORA_ENCRYPTION_KEY;
if (rawEncryptionKey && !/^[0-9a-fA-F]{64}$/.test(rawEncryptionKey)) {
    throw new Error('AGORA_ENCRYPTION_KEY must be exactly 64 hex characters');
}

const isProduction = process.env.NODE_ENV === 'production';

// Hard-fail in production if encryption key is missing or the all-zero dev default
if (isProduction && (!rawEncryptionKey || /^0+$/.test(rawEncryptionKey))) {
    throw new Error('AGORA_ENCRYPTION_KEY must be set to a real key in production (64 hex characters, not all zeros)');
}

// Warn in non-test environments if using default key
if (!rawEncryptionKey && process.env.NODE_ENV !== 'test') {
    console.warn('WARNING: Using default AGORA_ENCRYPTION_KEY — set a real key for production');
}

const storageDriver = process.env.STORAGE_DRIVER ?? 'disk';
if (storageDriver !== 'disk' && storageDriver !== 's3') {
    throw new Error('STORAGE_DRIVER must be "disk" or "s3"');
}

/**
 * Origins passkeys may be registered and used from: WEBAUTHN_ORIGINS if set, else the
 * CORS_ORIGIN values plus https://localhost (and the Vite dev server outside production).
 */
function webauthnOrigins(): string[] {
    const list = (v: string | undefined) => (v ?? '').split(',').map(s => s.trim().replace(/\/+$/, '')).filter(Boolean);
    const explicit = list(process.env.WEBAUTHN_ORIGINS);
    if (explicit.length) return explicit;
    const defaults = [...list(process.env.CORS_ORIGIN), 'https://localhost'];
    if (!isProduction) defaults.push('http://localhost:5173', 'http://localhost:3000');
    return [...new Set(defaults)];
}

/**
 * TRUST_PROXY, as Fastify's `trustProxy`: 'true' trusts every X-Forwarded-For hop (a client can
 * write its own leftmost entry, so it is only right when the client address does not matter),
 * a number trusts that many hops from the socket, anything else is a comma-separated list of
 * addresses, CIDR ranges or proxy-addr's names (loopback, linklocal, uniquelocal) of the proxies
 * to believe. The first address on the chain that is not one of them is the client.
 */
export function parseTrustProxy(v: string | undefined): boolean | string[] | ((address: string, hop: number) => boolean) {
    const t = v?.trim().toLowerCase() ?? '';
    if (t === '' || t === 'false' || t === '0') return false;
    if (t === 'true') return true;
    // Fastify 5 treats a bare number as "trust nobody" (lib/request.js, getTrustProxyFn), so a hop
    // count is a function: hop 0 is the socket's peer, hop i the i-th entry from the right of
    // X-Forwarded-For (@fastify/proxy-addr, which calls trust(address, i))
    if (/^\d+$/.test(t)) { const n = Number(t); return (_address, hop) => hop < n; }
    return t.split(/\s*,\s*/).filter(Boolean);
}

export const config = {
    dbUrl: process.env.DATABASE_URL ?? 'postgres://accord:accord@localhost:5432/accord_test',
    testDbUrl: process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL ?? 'postgres://accord:accord@localhost:5432/accord_test',
    redisUrl: process.env.REDIS_URL ?? 'redis://localhost:6379',
    jwtSecret: process.env.JWT_SECRET ?? 'dev-secret-do-not-use-in-prod',
    port: parseInt(process.env.PORT ?? '3000', 10),
    // The port agents on this machine reach the API at. In the Docker install the API listens
    // on 3000 inside its container and compose publishes it on AGORA_API_PORT.
    agentApiPort: parseInt(process.env.AGORA_API_PORT ?? process.env.PORT ?? '3000', 10),
    trustProxy: parseTrustProxy(process.env.TRUST_PROXY),
    // How long one speech/transcription call to a provider may take before it is abandoned
    voiceProviderTimeoutMs: parseInt(process.env.VOICE_PROVIDER_TIMEOUT_MS ?? '60000', 10),
    corsOrigin: process.env.CORS_ORIGIN || undefined,
    // Browser session cookies are Secure. Browsers accept Secure cookies from http://localhost,
    // so dev works; set COOKIE_SECURE=false only to serve the UI over plain HTTP on another host.
    cookieSecure: process.env.COOKIE_SECURE !== 'false',
    // Failed logins per account before a lock, how long it lasts, and attempts per minute instance-wide
    loginLimits: {
        maxFailures: parseInt(process.env.LOGIN_MAX_FAILURES ?? '10', 10),
        lockSeconds: parseInt(process.env.LOGIN_LOCK_MINUTES ?? '15', 10) * 60,
        globalPerMinute: parseInt(process.env.LOGIN_GLOBAL_PER_MINUTE ?? '60', 10),
    },
    // Passkeys (WebAuthn). A passkey is bound to the hostname it was registered on, so
    // every origin the UI is served from must be listed; see docs/api-reference.md.
    webauthn: {
        rpName: process.env.WEBAUTHN_RP_NAME || 'Agora',
        origins: webauthnOrigins(),
    },
    storage: {
        driver: storageDriver,
        /** Disk driver: where blobs are written (a Docker volume in the compose files). */
        dir: path.resolve(process.env.STORAGE_DIR ?? 'data/files'),
        /** S3 driver. The MINIO_* names are read as fallbacks for pre-#32 configs. */
        s3: {
            endpoint: process.env.S3_ENDPOINT ?? process.env.MINIO_ENDPOINT ?? 'http://localhost:9000',
            accessKey: process.env.S3_ACCESS_KEY ?? process.env.MINIO_ROOT_USER ?? '',
            secretKey: process.env.S3_SECRET_KEY ?? process.env.MINIO_ROOT_PASSWORD ?? '',
            bucket: process.env.S3_BUCKET ?? 'agora-files',
            region: process.env.S3_REGION || undefined,
        },
    },
    encryptionKey: Buffer.from(rawEncryptionKey ?? '0'.repeat(64), 'hex'),
};

/** The dev default and the value shipped in .env.prod.example. */
const PLACEHOLDER_JWT_SECRETS = ['dev-secret-do-not-use-in-prod', 'change-me-to-a-random-secret'];

/**
 * Hard-fail in production if the JWT secret is a known placeholder. Called by the
 * API only: the runner and cap-gateway load this module but never sign tokens.
 */
export function assertProductionJwtSecret(): void {
    if (isProduction && PLACEHOLDER_JWT_SECRETS.includes(config.jwtSecret)) {
        throw new Error('JWT_SECRET must be set to a random secret in production');
    }
}
