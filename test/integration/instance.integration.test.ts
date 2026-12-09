process.env.AGORA_SETUP_TOKEN = 'test-setup-token-that-is-at-least-32chars!';

import { describe, test, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import { setupTestApp, cleanDatabase } from '../helpers';
import { buildApp } from '../../src/app';
import { resetInitializedCache } from '../../src/instance/check-initialized';

let ctx: Awaited<ReturnType<typeof setupTestApp>>;

beforeAll(async () => {
    ctx = await setupTestApp();
});
afterAll(async () => { await ctx.close(); });

/** Put the instance into uninitialized state. */
async function setUninitialized() {
    await cleanDatabase(ctx.db);
    await ctx.db.query("UPDATE instance_config SET value = 'false' WHERE key = 'setup_complete'");
    resetInitializedCache();
}

describe('Phase 0 — Instance Bootstrap', () => {

    describe('GET /instance/status', () => {

        test('returns initialized: false for fresh instance', async () => {
            await setUninitialized();

            const res = await ctx.request.get('/instance/status');
            expect(res.status).toBe(200);
            expect(res.body).toMatchObject({
                initialized: false,
                registrationPolicy: 'open',
                instanceName: 'Agora',
            });
        });

        test('returns initialized: true after setup', async () => {
            await cleanDatabase(ctx.db); // seeds setup_complete = 'true'

            const res = await ctx.request.get('/instance/status');
            expect(res.status).toBe(200);
            expect(res.body.initialized).toBe(true);
        });
    });

    describe('POST /instance/setup', () => {

        test('setup with valid token creates admin + server + config', async () => {
            await setUninitialized();

            const res = await ctx.request.post('/instance/setup').send({
                setupToken: 'test-setup-token-that-is-at-least-32chars!',
                username: 'admin',
                email: 'admin@test.com',
                password: 'TestPass123!',
            });

            expect(res.status).toBe(201);
            expect(res.body.user.isInstanceAdmin).toBe(true);
            expect(res.body.user.username).toBe('admin');
            expect(res.body.user.id).toBeDefined();
            expect(res.body.accessToken).toBeDefined();

            // Verify instance is now initialized
            const status = await ctx.request.get('/instance/status');
            expect(status.body.initialized).toBe(true);

            // Verify the admin can access an authenticated endpoint
            // POST /servers is a known route — create a second server to prove auth works
            const servers = await ctx.request
                .post('/servers')
                .set('Authorization', `Bearer ${res.body.accessToken}`)
                .send({ name: 'Auth Test Server' });
            expect(servers.status).toBe(201);
        });

        test('setup without valid token returns 403', async () => {
            await setUninitialized();

            const res = await ctx.request.post('/instance/setup').send({
                setupToken: 'wrong-token-that-is-definitely-not-valid',
                username: 'admin',
                email: 'admin@test.com',
                password: 'TestPass123!',
            });

            expect(res.status).toBe(403);
            expect(res.body.error).toBe('invalid_setup_token');
        });

        test('setup with a token of a different length returns the same 403', async () => {
            await setUninitialized();

            const res = await ctx.request.post('/instance/setup').send({
                setupToken: 'x',
                username: 'admin',
                email: 'admin@test.com',
                password: 'TestPass123!',
            });

            expect(res.status).toBe(403);
            expect(res.body).toEqual({ error: 'invalid_setup_token' });
        });

        test('setup is rate limited: 429 after 10 attempts in a minute', async () => {
            await setUninitialized();
            const { app, db } = await buildApp({
                logger: false,
                jwtSecret: 'test-secret-do-not-use-in-prod',
                dbUrl: process.env.TEST_DATABASE_URL ?? process.env.DATABASE_URL ?? 'postgres://accord:accord@localhost:5432/accord_test',
            });
            try {
                await app.ready();
                const attempt = () => app.inject({
                    method: 'POST',
                    url: '/instance/setup',
                    payload: { setupToken: 'wrong-token-that-is-definitely-not-valid', username: 'admin', email: 'admin@test.com', password: 'TestPass123!' },
                });
                for (let i = 0; i < 10; i++) {
                    const r = await attempt();
                    expect(r.statusCode).toBe(403);
                    expect(r.json()).toEqual({ error: 'invalid_setup_token' });
                }
                expect((await attempt()).statusCode).toBe(429);
            } finally {
                await app.close();
                await db.end().catch(() => {});
            }
        });

        test('second setup call returns 409', async () => {
            await setUninitialized();

            // First setup succeeds
            const first = await ctx.request.post('/instance/setup').send({
                setupToken: 'test-setup-token-that-is-at-least-32chars!',
                username: 'admin',
                email: 'admin@test.com',
                password: 'TestPass123!',
            });
            expect(first.status).toBe(201);

            // Second setup is rejected
            const second = await ctx.request.post('/instance/setup').send({
                setupToken: 'test-setup-token-that-is-at-least-32chars!',
                username: 'admin2',
                email: 'admin2@test.com',
                password: 'TestPass123!',
            });
            expect(second.status).toBe(409);
            expect(second.body.error).toBe('instance_already_initialized');
        });

        test('concurrent setup calls — exactly one succeeds', async () => {
            await setUninitialized();

            const payload = (suffix: string) => ({
                setupToken: 'test-setup-token-that-is-at-least-32chars!',
                username: `admin${suffix}`,
                email: `admin${suffix}@test.com`,
                password: 'TestPass123!',
            });

            // Fire two setup requests in parallel
            const [a, b] = await Promise.all([
                ctx.request.post('/instance/setup').send(payload('1')),
                ctx.request.post('/instance/setup').send(payload('2')),
            ]);

            const statuses = [a.status, b.status].sort();
            // Exactly one 201 and one 409
            expect(statuses).toEqual([201, 409]);

            // The 409 response has the correct error code
            const rejected = a.status === 409 ? a : b;
            expect(rejected.body.error).toBe('instance_already_initialized');
        });

        test('concurrent setup with missing setup_complete row — advisory lock still serializes', async () => {
            await setUninitialized();
            // Delete the setup_complete row to simulate partial migration / data damage
            await ctx.db.query("DELETE FROM instance_config WHERE key = 'setup_complete'");
            resetInitializedCache();

            const payload = (suffix: string) => ({
                setupToken: 'test-setup-token-that-is-at-least-32chars!',
                username: `admin${suffix}`,
                email: `admin${suffix}@test.com`,
                password: 'TestPass123!',
            });

            const [a, b] = await Promise.all([
                ctx.request.post('/instance/setup').send(payload('1')),
                ctx.request.post('/instance/setup').send(payload('2')),
            ]);

            const statuses = [a.status, b.status].sort();
            // Exactly one 201 and one 409 — advisory lock prevents both from succeeding
            expect(statuses).toEqual([201, 409]);
        });

        test('setup with registrationPolicy sets it correctly', async () => {
            await setUninitialized();

            const res = await ctx.request.post('/instance/setup').send({
                setupToken: 'test-setup-token-that-is-at-least-32chars!',
                username: 'admin',
                email: 'admin@test.com',
                password: 'TestPass123!',
                instanceName: 'My Community',
                registrationPolicy: 'invite_only',
            });
            expect(res.status).toBe(201);

            const status = await ctx.request.get('/instance/status');
            expect(status.body.registrationPolicy).toBe('invite_only');
            expect(status.body.instanceName).toBe('My Community');
        });
    });

    describe('auth lock before setup', () => {

        test('POST /auth/register returns 503 when not initialized', async () => {
            await setUninitialized();

            const res = await ctx.request.post('/auth/register').send({
                username: 'blocked',
                email: 'blocked@test.com',
                password: 'TestPass123!',
            });
            expect(res.status).toBe(503);
            expect(res.body.error).toBe('instance_not_initialized');
        });

        test('POST /auth/login returns 503 when not initialized', async () => {
            await setUninitialized();

            const res = await ctx.request.post('/auth/login').send({
                email: 'blocked@test.com',
                password: 'TestPass123!',
            });
            expect(res.status).toBe(503);
            expect(res.body.error).toBe('instance_not_initialized');
        });
    });

    describe('setup token resilience', () => {

        test('getSetupToken returns stable token across calls when data dir is unwritable', async () => {
            const { getSetupToken, resetSetupTokenCache } = await import('../../src/instance/setup-token');

            // Clear any cached token from previous tests
            resetSetupTokenCache();

            // Temporarily unset env var so the module tries to read/write file
            const savedToken = process.env.AGORA_SETUP_TOKEN;
            const savedDataDir = process.env.AGORA_DATA_DIR;
            delete process.env.AGORA_SETUP_TOKEN;
            // Point to a path that cannot be written
            process.env.AGORA_DATA_DIR = process.platform === 'win32'
                ? 'Z:\\nonexistent\\readonly'
                : '/dev/null/readonly'; // ENOTDIR; a /proc path makes recursive mkdirSync spin forever on Linux

            try {
                const token1 = await getSetupToken();
                const token2 = await getSetupToken();

                // Must be valid format
                expect(token1).toMatch(/^[0-9a-f]{64}$/);
                // Must be the SAME token on repeated calls (process-lifetime cache)
                expect(token2).toBe(token1);
            } finally {
                // Restore env and cache
                process.env.AGORA_SETUP_TOKEN = savedToken;
                if (savedDataDir !== undefined) {
                    process.env.AGORA_DATA_DIR = savedDataDir;
                } else {
                    delete process.env.AGORA_DATA_DIR;
                }
                resetSetupTokenCache();
            }
        });

        test('POST /instance/setup succeeds end-to-end with ephemeral token', async () => {
            const { getSetupToken, resetSetupTokenCache } = await import('../../src/instance/setup-token');

            await setUninitialized();

            // Switch to ephemeral token mode: no env var, unwritable data dir
            const savedToken = process.env.AGORA_SETUP_TOKEN;
            const savedDataDir = process.env.AGORA_DATA_DIR;
            delete process.env.AGORA_SETUP_TOKEN;
            process.env.AGORA_DATA_DIR = process.platform === 'win32'
                ? 'Z:\\nonexistent\\readonly'
                : '/dev/null/readonly'; // ENOTDIR; a /proc path makes recursive mkdirSync spin forever on Linux
            resetSetupTokenCache();

            try {
                // Resolve the ephemeral token (same one the route will compare against)
                const ephemeralToken = await getSetupToken();

                // Full end-to-end: POST /instance/setup with the ephemeral token
                const res = await ctx.request.post('/instance/setup').send({
                    setupToken: ephemeralToken,
                    username: 'admin',
                    email: 'admin@test.com',
                    password: 'TestPass123!',
                    instanceName: 'Ephemeral Instance',
                });

                expect(res.status).toBe(201);
                expect(res.body.user.isInstanceAdmin).toBe(true);
                expect(res.body.accessToken).toBeDefined();

                // Verify the instance is fully initialized
                const status = await ctx.request.get('/instance/status');
                expect(status.body.initialized).toBe(true);
                expect(status.body.instanceName).toBe('Ephemeral Instance');
            } finally {
                process.env.AGORA_SETUP_TOKEN = savedToken;
                if (savedDataDir !== undefined) {
                    process.env.AGORA_DATA_DIR = savedDataDir;
                } else {
                    delete process.env.AGORA_DATA_DIR;
                }
                resetSetupTokenCache();
            }
        });
    });

    describe('auth works after setup', () => {

        test('POST /auth/register works after setup', async () => {
            await setUninitialized();

            // Setup the instance first
            await ctx.request.post('/instance/setup').send({
                setupToken: 'test-setup-token-that-is-at-least-32chars!',
                username: 'admin',
                email: 'admin@test.com',
                password: 'TestPass123!',
            });

            // Now registration should work
            const res = await ctx.request.post('/auth/register').send({
                username: 'newuser',
                email: 'newuser@test.com',
                password: 'TestPass123!',
            });
            expect(res.status).toBe(201);
            expect(res.body.user.username).toBe('newuser');
            expect(res.body.accessToken).toBeDefined();
        });

        test('POST /auth/login works after setup with admin creds', async () => {
            await setUninitialized();

            // Setup the instance
            await ctx.request.post('/instance/setup').send({
                setupToken: 'test-setup-token-that-is-at-least-32chars!',
                username: 'admin',
                email: 'admin@test.com',
                password: 'TestPass123!',
            });

            // Login with the admin credentials
            const res = await ctx.request.post('/auth/login').send({
                email: 'admin@test.com',
                password: 'TestPass123!',
            });
            expect(res.status).toBe(200);
            expect(res.body.user.username).toBe('admin');
            expect(res.body.accessToken).toBeDefined();
        });
    });
});
