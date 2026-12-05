import { api } from '../../lib/api';

/**
 * Agent box owner API (docs/agent-boxes.md; server: src/routes/boxes.ts). Members may list
 * boxes; everything else is the server owner's, and the server enforces that.
 */

/** The CLIs a box can run (the server's box adapter registry, src/lib/boxes/adapters.ts). */
export type BoxAdapter = 'claude' | 'codex' | 'opencode' | 'omp' | 'devin' | 'gemini';
export type BoxAuth = 'subscription' | 'api_key';
export type BoxState = 'creating' | 'running' | 'stopped' | 'failed' | 'deleted';
export type BoxDesiredState = 'running' | 'stopped' | 'deleted';
export type BoxPendingAction = 'restart' | 'rebuild' | 'reset';
export type BoxLoginState = 'none' | 'pending' | 'logged_in' | 'failed';
export type BoxAction = 'start' | 'stop' | 'restart' | 'rebuild' | 'reset';

/**
 * The box image version a box is waiting to be (or being) upgraded to, or null. boxd upgrades a
 * box on an older image by itself; a box held as failed by the 0.4.2 drift refusal is picked up
 * too. A real drift (a container that is not boxd's) is not an upgrade.
 */
export function boxUpgradeTarget(box: Pick<Box, 'imageVersion' | 'currentImageVersion' | 'state' | 'lastErrorCode' | 'deletedAt' | 'desiredState'>): number | null {
  if (box.deletedAt || box.desiredState === 'deleted') return null;
  if (box.imageVersion == null || box.currentImageVersion == null || box.imageVersion >= box.currentImageVersion) return null;
  if (box.state === 'failed' && box.lastErrorCode !== 'drift_unverified') return null;
  return box.currentImageVersion;
}

export interface BoxPolicy { channelId: string; autoPush: boolean; autoPr: boolean }

export interface Box {
  id: string;
  name: string;
  adapter: BoxAdapter;
  auth: BoxAuth;
  state: BoxState;
  desiredState: BoxDesiredState;
  pendingAction: BoxPendingAction | null;
  generation: number;
  imageVersion: number | null;
  loginState: BoxLoginState;
  homeChannelId: string | null;
  /**
   * Whose box it is: the one person who opens its terminals and decides its requests. null: it has no owner (that
   * person left or their account is gone), nobody opens its terminals and its requests go to the server owner.
   * Older servers leave it out: the server owner.
   */
  ownerId?: string | null;
  ownerName?: string | null;
  /** It changed hands and is being wiped: its terminals stay closed until that is done */
  ownerWipePending?: boolean;
  allowedDomains: string[];
  repos: string[];
  cpus: number;
  memoryMb: number;
  pids: number;
  lastError: string | null;
  /** Why it failed, where the server acts on it: 'drift' or 'drift_unverified' (older servers leave it out) */
  lastErrorCode?: string | null;
  /** Set when the box image was built without this agent's CLI (its download was not available); older servers leave it out */
  cliMissing?: { code: string; detail: string } | null;
  /** The box image version this server builds new boxes on (older servers leave it out) */
  currentImageVersion?: number;
  /**
   * The build of agora-host, agora-mcp and the box scripts its container runs (a hash; null: none
   * recorded), and whether that is this server's current build: false means boxd rebuilds it once
   * its agent is idle, null means it can't be told. Older servers leave both out.
   */
  build?: string | null;
  buildCurrent?: boolean | null;
  lastSeenAt: string | null;
  createdAt: string;
  deletedAt: string | null;
  volumePurgeAfter: string | null;
  policies: BoxPolicy[];
  /** Why the last login failed, while the box's login state is failed (older servers leave it out) */
  loginError?: string | null;
  /** What the login waits on or failed on: domains the edge refuses the box until they're allowed */
  loginBlockedHosts?: string[];
  /** The terminal's limits, the owner's to change (older servers leave them out) */
  terminalIdleMinutes?: number;
  terminalMaxHours?: number;
  terminalRateKbps?: number;
}

export interface CreateBoxBody {
  name: string;
  adapter: BoxAdapter;
  auth?: BoxAuth;
  apiKey?: string;
  homeChannelId: string;
  /** A member of the server to give the box to; the creator when left out */
  ownerId?: string;
  repos?: string[];
  /** Required for an adapter whose BOX_ADAPTER_OPTIONS entry says so (opencode's OpenRouter model ID) */
  model?: string;
}

export interface BoxPatch {
  allowedDomains?: string[];
  repos?: string[];
  cpus?: number;
  memoryMb?: number;
  pids?: number;
  homeChannelId?: string;
  /** Give the box to someone else: this wipes it, so `confirm` must be the box's name */
  ownerId?: string;
  confirm?: string;
  terminalIdleMinutes?: number;
  terminalMaxHours?: number;
  terminalRateKbps?: number;
}

/** The terminal in a box (docs/box-terminal.md; server: src/routes/box-terminal.ts). */
export interface TerminalLimits { idleMinutes: number; maxHours: number; rateKbps: number }
export interface TerminalStatus {
  box: { id: string; name: string; adapter: BoxAdapter };
  /** The box's agora-host speaks the terminal protocol; false: the box needs its update first */
  supported: boolean;
  hostConnected: boolean;
  running: boolean;
  /** False for the server owner looking at a box they gave to someone: they see the record, not the screen (older servers leave it out) */
  canOpen?: boolean;
  /** Why nobody can open it: the box has no owner, or it is being wiped after a change of owner */
  noOwner?: boolean;
  wipePending?: boolean;
  open: { id: string; openedByName: string | null; openedAt: string; mine: boolean } | null;
  /** A run of this agent is working now: a terminal shares the box with it */
  activeRun: boolean;
  limits: TerminalLimits;
}
export interface TerminalSession {
  id: string; openedByName: string | null; state: string; openedAt: string; startedAt: string | null; closedAt: string | null;
  closeReason: string | null; durationSeconds: number | null; bytesIn: number; bytesOut: number;
}

export type LoginStatus = 'requested' | 'claimed' | 'awaiting_user' | 'awaiting_code' | 'code_sent' | 'succeeded' | 'failed' | 'expired' | 'cancelled';

export interface BoxLogin {
  id: string;
  status: LoginStatus;
  verificationUrl: string | null;
  userCode: string | null;
  error: string | null;
  expiresAt: string | null;
  /** Domains the box was refused while this login ran (older servers leave it out) */
  blockedHosts?: string[];
}

export interface GithubCredential { set: boolean; accountLogin: string | null; setAt: string | null }

/** `wildcard`: allow the domain card's `*.<registrable domain>` (the server picks the entry) */
export type EdgeDecision = 'allow' | 'deny' | 'always' | 'wildcard';

export const boxApi = {
  list: (serverId: string) => api.get<{ boxes: Box[] }>(`/servers/${serverId}/boxes`),
  create: (serverId: string, body: CreateBoxBody) => api.post<{ box: Box }>(`/servers/${serverId}/boxes`, body),
  update: (boxId: string, body: BoxPatch) => api.patch<{ box?: Box }>(`/boxes/${boxId}`, body),
  action: (boxId: string, action: BoxAction, confirm?: string) =>
  api.post<unknown>(`/boxes/${boxId}/actions`, confirm === undefined ? { action } : { action, confirm }),
  remove: (boxId: string) => api.delete<unknown>(`/boxes/${boxId}`),
  restore: (boxId: string) => api.post<unknown>(`/boxes/${boxId}/restore`),
  purge: (boxId: string) => api.post<unknown>(`/boxes/${boxId}/purge`),
  setPolicy: (boxId: string, channelId: string, policy: { autoPush: boolean; autoPr: boolean }) =>
  api.put<unknown>(`/boxes/${boxId}/policies/${channelId}`, policy),

  startLogin: (boxId: string) => api.post<{ login: BoxLogin }>(`/boxes/${boxId}/login`),
  getLogin: (boxId: string) => api.get<{ login: BoxLogin | null }>(`/boxes/${boxId}/login`),
  sendLoginCode: (boxId: string, code: string) => api.post<unknown>(`/boxes/${boxId}/login/code`, { code }),
  cancelLogin: (boxId: string) => api.delete<unknown>(`/boxes/${boxId}/login`),

  terminalStatus: (boxId: string) => api.get<TerminalStatus>(`/boxes/${boxId}/terminal`),
  /** A ticket for one terminal: needs the owner's password again; `takeover` ends the terminal open now */
  terminalTicket: (boxId: string, password: string, takeover: boolean) =>
  api.post<{ ticket: string; expiresInSeconds: number; activeRun: boolean }>(`/boxes/${boxId}/terminal/ticket`, takeover ? { password, takeover } : { password }),
  closeTerminal: (boxId: string) => api.delete<unknown>(`/boxes/${boxId}/terminal`),
  terminalSessions: (boxId: string) => api.get<{ sessions: TerminalSession[] }>(`/boxes/${boxId}/terminal/sessions`),

  decideEdgeRequest: (requestId: string, decision: EdgeDecision) =>
  api.post<{ status: string }>(`/box-edge-requests/${requestId}`, { decision }),

  getGithub: (serverId: string) => api.get<GithubCredential>(`/servers/${serverId}/github-credential`),
  setGithub: (serverId: string, token: string) => api.put<{ accountLogin: string | null }>(`/servers/${serverId}/github-credential`, { token }),
  removeGithub: (serverId: string) => api.delete<unknown>(`/servers/${serverId}/github-credential`),

  previewProblemReport: () => api.post<{ report: string }>('/admin/problem-report/preview'),
  sendProblemReport: (report: string) => api.post<{ reportId: string }>('/admin/problem-report/send', { report }),
};
