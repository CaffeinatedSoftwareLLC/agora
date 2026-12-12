import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { setupTestApp } from '../helpers';

// The registered route table is the API contract: URL prefixes are proxied by
// agora-ui/nginx.conf, so moving handlers between files must not change it.
// Regenerate with `npx vitest run -u` only when an endpoint is added on purpose.
let ctx: Awaited<ReturnType<typeof setupTestApp>>;
beforeAll(async () => { ctx = await setupTestApp(); });
afterAll(async () => { await ctx.close(); });

describe('route table', () => {
    it('registers exactly the known method + URL pairs', async () => {
        const table = ctx.app.printRoutes({ commonPrefix: false });
        await expect(table).toMatchFileSnapshot('../fixtures/route-table.txt');
    });
});
