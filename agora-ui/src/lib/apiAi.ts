import { ApiError, api, sessionHeaders } from './apiClient';

// ─── AI Config API ───

export interface AIConfig {
  configured: boolean;
  /** Legacy provider name ('claude' for Anthropic); prefer `adapter`. */
  provider?: string | null;
  adapter?: string | null;
  providerId?: string | null;
  model?: string | null;
  botId?: string | null;
  systemPrompt?: string | null;
  maxContext?: number;
  enabled?: boolean;
  createdAt?: string;
  updatedAt?: string;
}

export interface AIUsageStats {
  total_requests: number;
  total_input_tokens: number;
  total_output_tokens: number;
  avg_latency_ms: number;
  error_count: number;
}

export type AICapability = 'chat' | 'search' | 'image' | 'tts' | 'video' | 'decide' | 'stt';

export interface AIAdapter {
  id: string;
  label: string;
  capabilities: AICapability[];
  requiresApiKey: boolean;
  supportsBaseUrl: boolean;
  /** Needs an account ID besides the key (Cloudflare Workers AI). */
  requiresAccountId?: boolean;
  defaultBaseUrl: string;
  defaultModels: Partial<Record<AICapability, string>>;
  /** When set for a capability, the only valid "model" values (e.g. Tavily's search depths). */
  modelChoices?: Partial<Record<AICapability, string[]>>;
}

export interface AIProvider {
  id: string;
  adapter: string;
  label: string;
  baseUrl: string | null;
  /** Set for adapters that need one (Cloudflare). Not a secret. */
  accountId?: string | null;
  hasApiKey: boolean;
  enabled: boolean;
  capabilities: AICapability[];
  createdAt: string;
  updatedAt: string;
}

export interface AIRouteLimits {
  dailyRequestLimit: number | null;
  dailyTokenLimit: number | null;
  dailyCostLimitMicros: number | null;
  inputPriceMicrosPerMtok: number | null;
  outputPriceMicrosPerMtok: number | null;
}

export interface AIRoute extends AIRouteLimits {
  capability: AICapability;
  providerId: string;
  providerLabel: string;
  adapter: string;
  model: string;
  enabled: boolean;
  updatedAt: string;
}

export interface AICapabilityUsage {
  /** `model_agents`: every model agent's calls, on their own row. */
  /** `agent`: hosted agents' runs (boxes and agent hosts), priced from the model price table. */
  capability: AICapability | 'model_agents' | 'agent';
  requests: number;
  inputTokens: number;
  outputTokens: number;
  costMicros: number | null;
  errors: number;
  today: { requests: number; tokens: number; costMicros: number | null };
}

export type AIConnectionResult = { ok: boolean; error?: string };

/** Tools a model agent can be given (src/ai/model-agent-tools.ts). */
export const MODEL_AGENT_TOOLS = [
  'read_history', 'post_message', 'file_search', 'file_read',
  'task_list', 'receipt_list', 'task_create', 'task_update', 'canvas_publish', 'runtime_exec',
] as const;
export type ModelAgentTool = typeof MODEL_AGENT_TOOLS[number];

/** A server-hosted model agent: its own bot, provider and model (docs/model-agents.md). */
export interface ModelAgent {
  id: string;
  botId: string;
  name: string;
  providerId: string;
  providerLabel: string;
  adapter: string;
  model: string;
  systemPrompt: string | null;
  tools: ModelAgentTool[];
  maxSteps: number;
  maxOutputTokens: number;
  dailyRequestLimit: number | null;
  dailyTokenLimit: number | null;
  dailyCostLimitMicros: number | null;
  inputPriceMicrosPerMtok: number | null;
  outputPriceMicrosPerMtok: number | null;
  enabled: boolean;
  runtimeAccess: 'none' | 'approval' | 'auto';
  channelCount: number;
  today: { requests: number; tokens: number; costMicros: number | null };
  createdAt: string;
  updatedAt: string;
}

/** How model agents are budgeted: with @assistant on the Chat route (`shared`), or in their own pool. */
export interface ModelAgentBudget {
  mode: 'shared' | 'separate';
  dailyRequestLimit: number | null;
  dailyTokenLimit: number | null;
  dailyCostLimitMicros: number | null;
  today: { requests: number; tokens: number; costMicros: number | null };
}

export interface ModelAgentInput {
  providerId?: string;
  model?: string;
  systemPrompt?: string | null;
  tools?: ModelAgentTool[];
  maxSteps?: number;
  maxOutputTokens?: number;
  dailyRequestLimit?: number | null;
  dailyTokenLimit?: number | null;
  dailyCostLimitMicros?: number | null;
  inputPriceMicrosPerMtok?: number | null;
  outputPriceMicrosPerMtok?: number | null;
  enabled?: boolean;
}

/** One audited change to the server's AI settings (providers, routes, assistant). */
export interface AIChange {
  id: string;
  action: 'ai_provider_create' | 'ai_provider_update' | 'ai_provider_delete' | 'ai_route_update' | 'ai_route_delete' | 'ai_assistant_update' | 'ai_decision_update' | 'ai_voice_update'
    | 'ai_tag_create' | 'ai_tag_update' | 'ai_tag_delete' | 'ai_tag_retag'
    | 'ai_agent_create' | 'ai_agent_update' | 'ai_agent_delete' | 'ai_agent_budget_update';
  targetType: string;
  targetId: string | null;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- free-form audit JSON, read field by field in ChangesSection
  changes: Record<string, any>;
  createdAt: string;
  actor: { id: string; username: string; bot: boolean } | null;
}

// ─── Voice in and out (docs/voice.md) ───

/** Where speech is turned into text (input) or text into speech (output) for a member. */
export type VoiceEngine = 'server' | 'browser' | 'off';

export interface AIVoiceSettings {
  voiceInputEnabled: boolean;
  /** Without a Transcription route: let browsers recognise speech themselves (Chrome/Safari send audio to Google/Apple). */
  browserSttFallback: boolean;
  maxRecordingSeconds: number;
  sttLanguage: string | null;
  readAloudEnabled: boolean;
  /** Read replies with the server's Speech route (also used by audio overviews). */
  readAloudServer: boolean;
  browserTtsFallback: boolean;
  readAloudVoice: string | null;
  readAloudMaxChars: number;
}

export type AIVoiceRouteState =
  | { configured: true; enabled: boolean; provider: string; adapter: string; model: string }
  | { configured: false; enabled: false; provider: null; adapter: null; model: null };

export interface AIVoiceView extends AIVoiceSettings {
  routes: { stt: AIVoiceRouteState; tts: AIVoiceRouteState };
  engines: { input: VoiceEngine; output: VoiceEngine };
  warnings: string[];
}

/** What a member's client uses in a channel. */
export interface ChannelVoice {
  input: VoiceEngine;
  output: VoiceEngine;
  maxRecordingSeconds: number;
  language: string | null;
  maxChars: number;
}

export const voiceApi = {
  getSettings: (serverId: string) =>
    api.get<AIVoiceView>(`/servers/${serverId}/ai/voice`),

  patchSettings: (serverId: string, data: Partial<AIVoiceSettings>) =>
    api.patch<AIVoiceView>(`/servers/${serverId}/ai/voice`, data),

  forChannel: (channelId: string) =>
    api.get<ChannelVoice>(`/channels/${channelId}/voice`),

  /** Send a recorded clip; the server passes it to its Transcription route. */
  transcribe: async (channelId: string, clip: Blob): Promise<string> => {
    const res = await fetch(`/channels/${channelId}/voice/transcribe`, {
      method: 'POST',
      headers: { ...sessionHeaders('POST'), 'Content-Type': clip.type || 'audio/webm' },
      credentials: 'same-origin',
      body: clip,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new ApiError(res.status, data.error || 'transcription_failed');
    return data.text ?? '';
  },

  /** A message voiced by the server's Speech route (MP3). */
  speech: async (channelId: string, messageId: string): Promise<Blob> => {
    const res = await fetch(`/channels/${channelId}/messages/${messageId}/speech`, {
      method: 'POST',
      headers: sessionHeaders('POST'),
      credentials: 'same-origin',
    });
    if (!res.ok) {
      const data = await res.json().catch(() => ({}));
      throw new ApiError(res.status, data.error || 'speech_failed');
    }
    return res.blob();
  },
};

/** What a decision model can be used for. Each is switched on separately. */
export type AIDecisionUse = 'routing' | 'search_screening' | 'file_tagging' | 'file_ranking';

interface AIDecisionUseSettings {
  enabled: boolean;
  /** Percent of the decide capability's daily budget this use may spend; 0 switches it off. */
  sharePct: number;
  dailyRequests: number | null;
}

export interface AIDecisionSettings {
  uses: Record<AIDecisionUse, AIDecisionUseSettings>;
  routingMinConfidence: number;
  screeningFlagThreshold: number;
  screeningSuspectThreshold: number;
  screeningStrict: boolean;
  tagThreshold: number;
  /** The decide capability route, as configured under Capabilities. */
  route: { configured: boolean; enabled: boolean; provider: string | null; adapter: string | null; model: string | null };
  today: Record<AIDecisionUse, { requests: number; tokens: number; errors: number }>;
  warnings: string[];
}

export type AIDecisionSettingsPatch = Partial<Pick<AIDecisionSettings,
  'routingMinConfidence' | 'screeningFlagThreshold' | 'screeningSuspectThreshold' | 'screeningStrict' | 'tagThreshold'>> & {
  uses?: Partial<Record<AIDecisionUse, Partial<AIDecisionUseSettings>>>;
};

/** A file tag: a yes/no question a decision model answers about each uploaded text file. */
export interface AIFileTag {
  id: string;
  name: string;
  instructions: string;
  criteriaTrue: string | null;
  criteriaFalse: string | null;
  /** Goes up whenever the name, instructions or criteria change; older results are then stale. */
  revision: number;
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export interface AITaggingQueue {
  pending: number;
  running: number;
  done: number;
  skipped: number;
  failed: number;
  /** Tagged files whose results predate a tag change. */
  stale: number;
}

export type AIFileTagInput = { name: string; instructions: string; criteriaTrue?: string | null; criteriaFalse?: string | null; enabled?: boolean };

export interface FileSearchItem {
  trustedByOwner?: boolean;
  trustedBy?: string;
  trustedAt?: string;
  id: string;
  name: string;
  mime: string;
  size: number;
  url: string;
  messageId: string | null;
  uploadedAt: string;
  tags: { name: string; probability: number; stale?: true }[];
  tagging: 'none' | 'pending' | 'running' | 'done' | 'skipped' | 'failed';
  partial: boolean;
  score: number;
  ranked: boolean;
  injectionWarning: boolean;
}

export interface FileSearchResult {
  query: string | null;
  tag: string | null;
  results: FileSearchItem[];
  ranking: { status: 'ranked' | 'coarse'; reason?: string; model?: string };
}

export const fileSearchApi = {
  /** Files in a channel, best match first; with no query, newest first. */
  search: (channelId: string, opts: { q?: string; tag?: string; limit?: number } = {}) => {
    const params = new URLSearchParams();
    if (opts.q) params.set('q', opts.q);
    if (opts.tag) params.set('tag', opts.tag);
    if (opts.limit) params.set('limit', String(opts.limit));
    const qs = params.toString();
    return api.get<FileSearchResult>(`/channels/${channelId}/files/search${qs ? `?${qs}` : ''}`);
  },

  /** The tag names members can filter by. */
  tagNames: (serverId: string) =>
    api.get<{ id: string; name: string }[]>(`/servers/${serverId}/file-tags`),
};

/** A channel's project context and verify command (docs/project-context.md). */
export const aiApi = {
  listTags: (serverId: string) =>
    api.get<{ tags: AIFileTag[]; max: number; queue: AITaggingQueue }>(`/servers/${serverId}/ai/tags`),

  createTag: (serverId: string, data: AIFileTagInput) =>
    api.post<AIFileTag>(`/servers/${serverId}/ai/tags`, data),

  updateTag: (serverId: string, tagId: string, data: Partial<AIFileTagInput>) =>
    api.patch<AIFileTag>(`/servers/${serverId}/ai/tags/${tagId}`, data),

  deleteTag: (serverId: string, tagId: string) =>
    api.delete<{ deleted: true }>(`/servers/${serverId}/ai/tags/${tagId}`),

  retagFiles: (serverId: string, includeFailed = false) =>
    api.post<{ created: number; requeued: number; retried: number; queue: AITaggingQueue }>(`/servers/${serverId}/ai/tags/retag`, { includeFailed }),

  getDecisions: (serverId: string) =>
    api.get<AIDecisionSettings>(`/servers/${serverId}/ai/decisions`),

  patchDecisions: (serverId: string, data: AIDecisionSettingsPatch) =>
    api.patch<AIDecisionSettings>(`/servers/${serverId}/ai/decisions`, data),

  getConfig: (serverId: string) =>
    api.get<AIConfig>(`/servers/${serverId}/ai-config`),

  updateConfig: (serverId: string, data: { provider: string; model: string; apiKey: string; systemPrompt?: string | null; maxContext?: number }) =>
    api.put<AIConfig>(`/servers/${serverId}/ai-config`, data),

  patchConfig: (serverId: string, data: { enabled?: boolean; systemPrompt?: string | null; maxContext?: number }) =>
    api.patch<{ enabled: boolean; systemPrompt: string | null; maxContext: number }>(`/servers/${serverId}/ai-config`, data),

  createAssistant: (serverId: string) =>
    api.post<{ botId: string }>(`/servers/${serverId}/ai-config/assistant`),

  testConnection: (serverId: string, data: { provider: string; model: string; apiKey: string }) =>
    api.post<AIConnectionResult>(`/servers/${serverId}/ai-config/test`, data),

  getUsage: (serverId: string, days?: number) =>
    api.get<AIUsageStats>(`/servers/${serverId}/ai-config/usage${days ? `?days=${days}` : ''}`),

  // ─── Provider registry ───

  listAdapters: (serverId: string) =>
    api.get<AIAdapter[]>(`/servers/${serverId}/ai/adapters`),

  listProviders: (serverId: string) =>
    api.get<AIProvider[]>(`/servers/${serverId}/ai/providers`),

  createProvider: (serverId: string, data: { adapter: string; label?: string; apiKey?: string; baseUrl?: string | null; accountId?: string }) =>
    api.post<AIProvider>(`/servers/${serverId}/ai/providers`, data),

  updateProvider: (serverId: string, providerId: string, data: { label?: string; apiKey?: string | null; baseUrl?: string | null; accountId?: string; enabled?: boolean }) =>
    api.patch<AIProvider>(`/servers/${serverId}/ai/providers/${providerId}`, data),

  deleteProvider: (serverId: string, providerId: string) =>
    api.delete<{ deleted: true }>(`/servers/${serverId}/ai/providers/${providerId}`),

  testProvider: (serverId: string, providerId: string, model?: string, capability?: AICapability) =>
    api.post<AIConnectionResult>(`/servers/${serverId}/ai/providers/${providerId}/test`, {
      ...(model ? { model } : {}), ...(capability ? { capability } : {}),
    }),

  listRoutes: (serverId: string) =>
    api.get<AIRoute[]>(`/servers/${serverId}/ai/routes`),

  putRoute: (serverId: string, capability: AICapability, data: { providerId: string; model: string; enabled?: boolean } & Partial<AIRouteLimits>) =>
    api.put<AIRoute>(`/servers/${serverId}/ai/routes/${capability}`, data),

  deleteRoute: (serverId: string, capability: AICapability) =>
    api.delete<{ deleted: true }>(`/servers/${serverId}/ai/routes/${capability}`),

  listAgents: (serverId: string) =>
    api.get<ModelAgent[]>(`/servers/${serverId}/ai/agents`),

  createAgent: (serverId: string, data: ModelAgentInput & { name: string; providerId: string; model: string; channelIds?: string[] }) =>
    api.post<ModelAgent>(`/servers/${serverId}/ai/agents`, data),

  updateAgent: (serverId: string, agentId: string, data: ModelAgentInput) =>
    api.patch<ModelAgent>(`/servers/${serverId}/ai/agents/${agentId}`, data),

  deleteAgent: (serverId: string, agentId: string) =>
    api.delete<{ deleted: true }>(`/servers/${serverId}/ai/agents/${agentId}`),

  getAgentBudget: (serverId: string) =>
    api.get<ModelAgentBudget>(`/servers/${serverId}/ai/agent-budget`),

  updateAgentBudget: (serverId: string, data: Partial<Omit<ModelAgentBudget, 'today'>>) =>
    api.patch<ModelAgentBudget>(`/servers/${serverId}/ai/agent-budget`, data),

  listChanges: (serverId: string, limit = 20) =>
    api.get<AIChange[]>(`/servers/${serverId}/ai/changes?limit=${limit}`),

  getCapabilityUsage: (serverId: string, days = 30) =>
    api.get<{ days: number; capabilities: AICapabilityUsage[] }>(`/servers/${serverId}/ai/usage?days=${days}`),

  // Instance-admin setting
  getInstanceAISettings: () =>
    api.get<{ allowPrivateBaseUrls: boolean }>('/admin/settings/ai'),

  setAllowPrivateBaseUrls: (allowPrivateBaseUrls: boolean) =>
    api.patch<{ allowPrivateBaseUrls: boolean }>('/admin/settings/ai', { allowPrivateBaseUrls }),
};

// ─── Sandboxed runtime API ───
