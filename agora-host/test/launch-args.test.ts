import { afterEach, describe, expect, it } from 'vitest';
import { dirname } from 'node:path';
import { prepare } from '../src/adapters.js';
import { claim, config, tempDir } from './helpers.js';
import { git } from '../src/workspaces.js';

/** The exact arguments each CLI gets on a machine, so a refactor of prepare() cannot change one unseen. */
const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const c of cleanups.splice(0).reverse()) await c(); });
async function setup() {
    const t = await tempDir(); cleanups.push(t.cleanup);
    await git(t.dir, ['init']);
    await git(t.dir, ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', 'commit', '--allow-empty', '-m', 'fixture']);
    return { c: config(t.dir), delivery: claim() };
}
const MCP = (tools: string) => `mcp_servers={agora={command=${JSON.stringify(process.execPath)},args=${JSON.stringify([`${process.cwd()}`, '--no-presence']).replace(JSON.stringify(process.cwd()), 'ENTRY')},env_vars=["AGORA_INSTANCE","AGORA_BOT_TOKEN","AGORA_DEFAULT_CHANNEL"],required=true,tools={${tools}}}}`;
const NO_SECRETS = ['AGORA_BOT_TOKEN', 'ACCESS_TOKEN', 'CODEX_API_KEY'].flatMap(n => ['-c', `shell_environment_policy.filters.${n}="exclude"`]);
const WINDOWS = process.platform === 'win32' ? ['-c', 'windows.sandbox="elevated"'] : [];
const norm = (args: string[], runDir: string, entry: string) => args.map(a => a.split(runDir).join('<run>').split(JSON.stringify(entry).slice(1, -1)).join('ENTRY'));

describe('exact CLI arguments on a machine', () => {
    it('Codex exec: sandbox, shell filters, network and live search, model, effort, resume', async () => {
        const { c, delivery } = await setup();
        delivery.profile.allowedTools = ['write', 'network', 'web_search']; delivery.session.nativeSessionId = '12345678-1234-1234-1234-123456789abc';
        const launch = await prepare(c, delivery); cleanups.push(launch.cleanup);
        const runDir = dirname(launch.env.TMPDIR!);
        const tools = 'chat_history={approval_mode="approve"},chat_send={approval_mode="approve"},thread_start={approval_mode="approve"}';
        expect(norm(launch.args, runDir, c.mcp.entrypoint)).toEqual(['exec', '--ignore-user-config', '-s', 'workspace-write', '-c', 'approval_policy="never"', '-c', MCP(tools).replace(/args=\[[^\]]*\]/, `args=["ENTRY","--no-presence"]`),
            ...NO_SECRETS, '-c', 'sandbox_workspace_write.network_access=true', '-c', 'web_search="live"', ...WINDOWS,
            '-m', 'gpt-6.1-sol', '-c', 'model_reasoning_effort="high"', 'resume', '12345678-1234-1234-1234-123456789abc', '--json', '--output-schema', `<run>${launch.args.at(-2)!.slice(runDir.length)}`, '-']);
    });
    it('Claude: every switch in order', async () => {
        const { c, delivery } = await setup();
        c.profiles.builder.adapter = 'claude'; c.profiles.builder.caps.maxBudgetUsd = 1.5;
        delivery.profile.adapter = 'claude'; delivery.profile.model = 'sonnet'; delivery.profile.effort = 'high';
        delivery.session.nativeSessionId = '12345678-1234-1234-1234-123456789abc';
        const launch = await prepare(c, delivery); cleanups.push(launch.cleanup);
        const runDir = dirname(launch.env.TMPDIR!);
        expect(norm(launch.args, runDir, c.mcp.entrypoint)).toEqual(['-p', '--output-format', 'stream-json', '--verbose', '--include-partial-messages', '--permission-mode', 'manual', '--permission-prompts', 'none',
            '--strict-mcp-config', '--mcp-config', '<run>' + launch.args[launch.args.indexOf('--mcp-config') + 1].slice(runDir.length), '--model', 'sonnet', '--effort', 'high',
            '--json-schema', '{"type":"object","properties":{"summary":{"type":"string"}},"required":["summary"],"additionalProperties":false}',
            '--allowedTools', 'mcp__agora__chat_history,mcp__agora__chat_send,mcp__agora__thread_start', '--max-budget-usd', '1.5', '--resume', '12345678-1234-1234-1234-123456789abc']);
    });
});
