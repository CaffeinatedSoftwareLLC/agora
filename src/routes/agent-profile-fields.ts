import { allowedToolsSchema, toolPresetsSchema } from '../lib/agent-permissions';
import { MODEL_PATTERN } from '../lib/boxes/service';
import { LIMIT_SCHEMA } from '../lib/agent-budget-notice';
import { LENGTH_ID_SCHEMA } from './shared';

/**
 * `hostModeAck: true` is the owner's tick on "Run unboxed on this machine" (§10). A profile on a
 * machine host always runs unboxed, so creating one, or moving one to another machine host, needs
 * it (omitted or `false` is refused). The profile is host mode, which makes it owner-only whatever
 * its auth; the agent_profiles trigger (migration 081) also forces host_mode from the host's kind.
 */
export const hostModeAck = { type: 'boolean' } as const;

export const profileFields = {
    name: { type: 'string', pattern: '^[a-z0-9][a-z0-9_-]*$', minLength: 1, maxLength: 32 },
    botId: LENGTH_ID_SCHEMA,
    hostId: LENGTH_ID_SCHEMA,
    // gemini, opencode and omp: hosted over ACP with an API key only; devin over ACP on the owner's login (agora-host src/acp/)
    adapter: { type: 'string', enum: ['codex', 'claude', 'gemini', 'opencode', 'omp', 'devin'] },
    // As agora-host's claim schema accepts it (src/lib/boxes/service.ts MODEL_PATTERN): anything else never wakes
    model: { type: ['string', 'null'], minLength: 1, maxLength: 64, pattern: MODEL_PATTERN },
    effort: { type: ['string', 'null'], enum: ['low', 'medium', 'high', 'xhigh', null] },
    workdirAlias: { type: 'string', pattern: '^[A-Za-z0-9_-]+$', minLength: 1, maxLength: 64 },
    workspaceId: { type: 'string', pattern: '^[a-z0-9][a-z0-9_-]{0,63}$' },
    // Session limits: a positive integer, or null for no limit (the default)
    wakeBudget: LIMIT_SCHEMA,
    tokenBudget: LIMIT_SCHEMA,
    runTimeoutSec: LIMIT_SCHEMA,
    // Tool presets and always-allowed rules (#73); the host reads them at every claim
    toolPresets: toolPresetsSchema,
    allowedTools: allowedToolsSchema,
    // Show the agent's live text and steps in the channel while it runs (default on)
    showLiveOutput: { type: 'boolean' },
    sessionMode: { type: 'string', enum: ['runs', 'live'] },
    hostModeAck,
} as const;
