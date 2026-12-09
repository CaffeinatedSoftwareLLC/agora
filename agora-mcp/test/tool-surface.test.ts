import { describe, expect, it } from 'vitest';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { registerResources, registerTools } from '../src/tools.js';
import { CursorTracker } from '../src/cursor.js';

/**
 * The tool surface is the contract with agents: names, descriptions and input schemas are model input.
 * This snapshot must not change in a refactor; the registration order is pinned separately.
 */
async function surface() {
    const api = { getMe: async () => ({ id: 'self', username: 'agent', serverId: 's', bot: true,
        channels: [{ id: 'ch1', name: 'general', channelType: 3 }] }), getCursors: async () => [] } as any;
    const server = new McpServer({ name: 'agora', version: '0.0.0' });
    registerTools(server, api, new CursorTracker(api), { defaultChannel: 'general' });
    registerResources(server, api);
    const client = new Client({ name: 'surface-test', version: '0.0.0' });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
    const tools = (await client.listTools()).tools;
    const resources = (await client.listResources()).resources;
    const templates = (await client.listResourceTemplates()).resourceTemplates;
    await client.close();
    return { tools, resources, templates };
}

describe('tool surface', () => {
    it('lists the same tools, schemas and resources as before', async () => {
        const { tools, resources, templates } = await surface();
        const byName = [...tools].sort((a, b) => a.name.localeCompare(b.name))
            .map(t => ({ name: t.name, description: t.description, inputSchema: t.inputSchema }));
        expect({ tools: byName, resources, resourceTemplates: templates }).toMatchSnapshot();
    });
    it('registers the tools in the same order', async () => {
        const { tools } = await surface();
        expect(tools.map(t => t.name)).toMatchSnapshot();
    });
});
