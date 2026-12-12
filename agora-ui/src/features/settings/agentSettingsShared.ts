import { ApiError } from '../../lib/api';

/** kind 'box': the agora-host inside a box (docs/agent-boxes.md §8.1); listed under Boxes, not here. */
export interface Host { id: string; name: string; createdAt: string; lastSeenAt: string | null; revokedAt: string | null; kind?: 'machine' | 'box' }
export interface Profile {
  id: string; name: string; botId: string; hostId: string; adapter: 'codex' | 'claude' | 'gemini' | 'opencode' | 'omp' | 'devin';
  model: string | null; effort: string | null; workdirAlias: string; workspaceId?: string;
  /** Session limits; null: no limit, the default (docs/agent-limits.md). */
  wakeBudget: number | null; tokenBudget: number | null; runTimeoutSec: number | null;
  toolPresets?: string[]; allowedTools?: string[];
  /** Show the agent's live text and steps in the channel while it runs (docs/live-output.md); on unless false. */
  showLiveOutput?: boolean;
  /** "runs": a headless process per wake, token budgets apply (default). "live": its own interactive CLI in a terminal in its box (docs/planning/live-terminals.md). */
  sessionMode?: 'runs' | 'live';
  /** Reported by the host at start (docs/provider-terms.md); subscription until then. */
  authMode?: 'subscription' | 'api_key' | 'siwc'; apiKeyEnv?: string | null; runApproval?: boolean; authReportedAt?: string | null;
  /** 'siwc' only: whose ChatGPT plan it runs on (docs/codex-chatgpt-plan.md). */
  planOwnerId?: string | null;
  /** Its host is a box (docs/agent-boxes.md §10); otherwise it runs unboxed on a machine. */
  boxed?: boolean; hostMode?: boolean;
}

export const EFFORTS = ['', 'low', 'medium', 'high', 'xhigh'];

/** Class names of the text fields and selects on the agent settings pages. */
export const input = 'min-h-11 md:min-h-9 bg-bg border border-border rounded px-3 py-1.5 text-sm text-text placeholder:text-text-muted/70 focus:outline-none focus:ring-2 focus:ring-primary';

export function errorText(err: unknown): string {
  if (err instanceof ApiError) return err.status === 403 ? 'Only the server owner can do this.' : err.code;
  return 'Request failed';
}
