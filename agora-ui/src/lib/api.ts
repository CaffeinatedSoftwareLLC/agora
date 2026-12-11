import type {
  CreateServerResponse,
  Channel,
  Member,
  InviteResponse,
  JoinServerResponse,
  ServerAccess,
} from './contracts/server';

import { ApiError, api, getAuthHeaders, sessionHeaders } from './apiClient';
export * from './apiClient';
export * from './apiAi';

export const serverApi = {
  createServer: (name: string) =>
    api.post<CreateServerResponse>('/servers', { name }),

  createChannel: (serverId: string, name: string, channelType: number) =>
    api.post<Channel>(`/servers/${serverId}/channels`, { name, channelType }),

  createInvite: (serverId: string) =>
    api.post<InviteResponse>(`/servers/${serverId}/invites`),

  joinServer: (code: string) =>
    api.post<JoinServerResponse>(`/invites/${code}`),

  getMembers: (serverId: string) =>
    api.get<Member[]>(`/servers/${serverId}/members`),

  getChannels: (serverId: string) =>
    api.get<Channel[]>(`/servers/${serverId}/channels`),

  getAccess: (serverId: string) =>
    api.get<ServerAccess>(`/servers/${serverId}/access`),
};


export async function uploadFile(channelId: string, file: File): Promise<{
  id: string; name: string; mime: string; size: number;
  width: number | null; height: number | null; url: string;
}> {
  const formData = new FormData();
  formData.append('channel_id', channelId);
  formData.append('file', file);

  // DO NOT set Content-Type — browser sets it with boundary for FormData
  const res = await fetch('/files/upload', {
    method: 'POST',
    headers: sessionHeaders('POST'),
    credentials: 'same-origin',
    body: formData,
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, data.error || 'upload_failed');
  return data;
}


// ─── Bot accounts API (the account behind an agent) ───

export interface Bot {
  id: string;
  username: string;
  ownerId: string | null;
  createdAt: string;
  avatarUrl?: string | null;
  /** Set while an admin has paused the bot (read-only). */
  pausedAt?: string | null;
  pausedReason?: string | null;
  runtimeAccess?: RuntimeAccess;
  /** Acts with its owner's authority on a personal token the owner made (migration 102, docs/provider-terms.md). Default on. */
  actsAsOwner?: boolean;
}

export interface BotDetail extends Bot {
  canManageTokens: boolean;
  /** canDirect: the bot may give agents instructions in that channel (set by the server owner) */
  channels: { id: string; name: string; channelType: number; canDirect?: boolean }[];
}

export interface ChannelAgent { id: string; username: string; inChannel: boolean }
export interface ChannelAgentPage { bots: ChannelAgent[]; hasMore: boolean; nextCursor: string | null }

export interface BotToken {
  id: string;
  name: string | null;
  lastUsedAt: string | null;
  createdAt: string;
  revokedAt: string | null;
  /** The MCP client the token is bound to (#39); any other client is refused. */
  boundClient?: string | null;
  boundAt?: string | null;
  lastUsedClient?: string | null;
  lastUsedIp?: string | null;
  lastUsedUserAgent?: string | null;
  /** The last refused use: another client, or none, with a bound token. */
  lastRefused?: { at: string; client: string | null; ip: string | null } | null;
  /**
   * What minted it (migration 090): 'personal' (New Token), 'invite' (a redeemed agent invite),
   * 'host' (an agent host's config), 'box', 'model' (a model agent's server-side token).
   */
  purpose?: 'personal' | 'invite' | 'host' | 'box' | 'model';
  /** Who minted it; null when no person is on record (Agora made it, or it predates migration 090). */
  createdBy?: string | null;
  createdByName?: string | null;
  /**
   * An agent posting with this token counts as you for the plan-owner rule's owner bots
   * (docs/provider-terms.md): a live token on your own bot that no other person made.
   */
  countsAsYou?: boolean;
}

export interface CreateTokenResponse {
  tokenId: string;
  token: string;
  name: string | null;
}

/** A channel's loop guard limits; null: that guard is off (the default). */
export interface ChannelBotConfig {
  channelId: string;
  maxBotHops: number | null;
  maxThreadBotHops: number | null;
}

export const botApi = {
  channelAgents: (channelId: string, options: { all?: boolean; query?: string; after?: string; limit?: number } = {}) => {
    const params = new URLSearchParams();
    if (options.all) params.set('all', 'true');
    if (options.query) params.set('q', options.query);
    if (options.after) params.set('after', options.after);
    if (options.limit) params.set('limit', String(options.limit));
    const query = params.toString();
    return api.get<ChannelAgentPage>(`/channels/${channelId}/bots${query ? `?${query}` : ''}`);
  },
  list: (serverId: string) =>
    api.get<Bot[]>(`/servers/${serverId}/bots`),

  get: (serverId: string, botId: string) =>
    api.get<BotDetail>(`/servers/${serverId}/bots/${botId}`),

  setPaused: (serverId: string, botId: string, paused: boolean, reason?: string) =>
    api.patch<{ id: string; pausedAt: string | null; pausedReason: string | null }>(
      `/servers/${serverId}/bots/${botId}/pause`,
      reason ? { paused, reason } : { paused },
    ),

  create: (serverId: string, username: string) =>
    api.post<Bot & { bot: true; serverId: string }>(`/servers/${serverId}/bots`, { username }),

  update: (serverId: string, botId: string, data: { username?: string; avatarUrl?: string | null; actsAsOwner?: boolean }) =>
    api.patch<{ id: string; username: string; avatarUrl: string | null; actsAsOwner?: boolean }>(`/servers/${serverId}/bots/${botId}`, data),

  remove: (serverId: string, botId: string) =>
    api.delete<{ deleted: true }>(`/servers/${serverId}/bots/${botId}`),

  createToken: (serverId: string, botId: string, name?: string) =>
    api.post<CreateTokenResponse>(`/servers/${serverId}/bots/${botId}/tokens`, { name }),

  listTokens: (serverId: string, botId: string) =>
    api.get<BotToken[]>(`/servers/${serverId}/bots/${botId}/tokens`),

  revokeToken: (serverId: string, botId: string, tokenId: string) =>
    api.delete<{ revoked: true }>(`/servers/${serverId}/bots/${botId}/tokens/${tokenId}`),

  clearTokenBinding: (serverId: string, botId: string, tokenId: string) =>
    api.delete<{ cleared: true }>(`/servers/${serverId}/bots/${botId}/tokens/${tokenId}/binding`),

  grantChannel: (channelId: string, botId: string) =>
    api.post<{ botId: string; channelId: string }>(`/channels/${channelId}/bots/${botId}`),

  revokeChannel: (channelId: string, botId: string) =>
    api.delete<{ removed: true }>(`/channels/${channelId}/bots/${botId}`),

  /** Only the server owner may change this */
  setCanDirect: (channelId: string, botId: string, canDirect: boolean) =>
    api.put<{ botId: string; channelId: string; canDirect: boolean }>(`/channels/${channelId}/bots/${botId}/direct`, { canDirect }),

  /** Loop guard limits; null turns a guard off. Needs ManageBots. */
  updateChannelBotConfig: (channelId: string, data: { maxBotHops?: number | null; maxThreadBotHops?: number | null }) =>
    api.patch<ChannelBotConfig>(`/channels/${channelId}/bot-config`, data),

  /** After the loop guard fires: reset its counter and post a notice that wakes the agents. Needs ManageBots. */
  resumeLoopGuard: (channelId: string, threadId?: string) =>
    api.post<{ messageId: string; scope: 'channel' | 'thread'; threadId: string | null; limit: number }>(
      `/channels/${channelId}/loop-guard/resume`, threadId ? { threadId } : {}),
};

export interface ChannelProject {
  channelId: string;
  instructions: string;
  version: number;
  files: { id: string; name: string; mime: string; size: number }[];
  verify: { command: string; maxRetries: number } | null;
  updatedAt: string | null;
  updatedBy: string | null;
  /** The viewer may change instructions and files (the owner and directors). */
  canEdit: boolean;
  /** The viewer may set the verify command (the server owner). */
  canEditVerify: boolean;
}

export const projectApi = {
  get: (channelId: string) => api.get<ChannelProject>(`/channels/${channelId}/project`),
  /** Either field may be left out; fileIds replaces the pinned list, in order. */
  update: (channelId: string, change: { instructions?: string; fileIds?: string[] }) =>
    api.put<ChannelProject>(`/channels/${channelId}/project`, change),
  /** command null turns verify off. */
  setVerify: (channelId: string, command: string | null, maxRetries?: number) =>
    api.put<ChannelProject>(`/channels/${channelId}/project/verify`, { command, ...(maxRetries === undefined ? {} : { maxRetries }) }),
};

export type ArtifactKind = 'html' | 'markdown' | 'mermaid' | 'svg';
export interface ArtifactSummary {
  id: string; title: string; kind: ArtifactKind; latestVersion: number | null;
  updatedAt: string; createdByUsername: string | null;
}
interface ArtifactVersionInfo {
  version: number; messageId: string; threadId: string | null; authorUsername: string | null; authorBot: boolean;
  title: string; kind: ArtifactKind; size: number; createdAt: string;
}
export interface ArtifactDetail { id: string; title: string; kind: ArtifactKind; latestVersion: number | null; versions: ArtifactVersionInfo[] }
export interface ArtifactVersion { artifactId: string; version: number; title: string; kind: ArtifactKind; content: string; authorUsername: string | null; createdAt: string }

/** Canvas artifacts (docs/canvas-and-preview.md). Posting one goes through the message routes. */
export const canvasApi = {
  list: (channelId: string) => api.get<{ artifacts: ArtifactSummary[] }>(`/channels/${channelId}/artifacts?limit=50`),
  get: (channelId: string, artifactId: string) => api.get<ArtifactDetail>(`/channels/${channelId}/artifacts/${artifactId}`),
  version: (channelId: string, artifactId: string, version: number) =>
    api.get<ArtifactVersion>(`/channels/${channelId}/artifacts/${artifactId}/versions/${version}`),
};


export type RuntimeAccess = 'none' | 'approval' | 'auto';

export interface RuntimeRunInfo {
  id: string;
  status: string;
  capabilities: string[];
  timeProfile: string;
  limits: Record<string, number>;
  gate: { decision: string | null; reason: string | null; source: string | null };
  stdout: string | null;
  stderr: string | null;
  codeExpiresAt: string | null;
  codePrunedAt: string | null;
}

export const runtimeApi = {
  get: (runId: string) => api.get<RuntimeRunInfo>(`/runtime/runs/${runId}`),

  /** Plain-text code download (410 once pruned by retention). */
  code: async (runId: string): Promise<string> => {
    const res = await fetch(`/runtime/runs/${runId}/code`, { headers: getAuthHeaders(), credentials: 'same-origin' });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new ApiError(res.status, data.error || 'unknown_error');
    }
    return res.text();
  },

  approve: (runId: string) => api.post<{ id: string; status: string }>(`/runtime/runs/${runId}/approve`),
  deny: (runId: string) => api.post<{ id: string; status: string }>(`/runtime/runs/${runId}/deny`),

  setBotAccess: (serverId: string, botId: string, access: RuntimeAccess) =>
    api.patch<{ id: string; runtimeAccess: RuntimeAccess }>(`/servers/${serverId}/bots/${botId}/runtime`, { access }),
};

// ─── Role Management API ───

import type { Role, ChannelOverrides as ChannelOverridesType } from './contracts/roles';

export const roleApi = {
  list: (serverId: string) =>
    api.get<Role[]>(`/servers/${serverId}/roles`),

  create: (serverId: string, data: { name: string; color?: string; hoist?: boolean; permissions?: string; mentionable?: boolean }) =>
    api.post<Role>(`/servers/${serverId}/roles`, data),

  update: (serverId: string, roleId: string, data: Record<string, unknown>) =>
    api.patch<Role>(`/servers/${serverId}/roles/${roleId}`, data),

  remove: (serverId: string, roleId: string) =>
    api.delete<{ deleted: true }>(`/servers/${serverId}/roles/${roleId}`),

  assignRole: (serverId: string, userId: string, roleId: string) =>
    api.put<{ assigned: true }>(`/servers/${serverId}/members/${userId}/roles/${roleId}`),

  removeRole: (serverId: string, userId: string, roleId: string) =>
    api.delete<{ removed: true }>(`/servers/${serverId}/members/${userId}/roles/${roleId}`),

  // Channel overrides
  getOverrides: (channelId: string) =>
    api.get<ChannelOverridesType>(`/channels/${channelId}/overrides`),

  upsertRoleOverride: (channelId: string, roleId: string, data: { allow: string; deny: string }) =>
    api.put(`/channels/${channelId}/overrides/roles/${roleId}`, data),

  removeRoleOverride: (channelId: string, roleId: string) =>
    api.delete(`/channels/${channelId}/overrides/roles/${roleId}`),

  upsertMemberOverride: (channelId: string, userId: string, data: { allow: string; deny: string }) =>
    api.put(`/channels/${channelId}/overrides/members/${userId}`, data),

  removeMemberOverride: (channelId: string, userId: string) =>
    api.delete(`/channels/${channelId}/overrides/members/${userId}`),
};
