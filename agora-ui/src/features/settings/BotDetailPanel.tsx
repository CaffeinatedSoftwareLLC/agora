import { useCallback, useEffect, useState } from 'react';
import { Avatar } from '../../components/ui/Avatar';
import { botApi, serverApi, ApiError } from '../../lib/api';
import type { BotDetail, BotToken } from '../../lib/api';
import type { Channel } from '../../lib/contracts/server';
import { Button } from '../../components/ui/Button';
import { CreateAgentInviteModal } from './CreateAgentInviteModal';
import { CreateTokenModal } from './CreateTokenModal';
import { useAuthStore } from '../../stores/authStore';
import { tokenBadge, type TokenBadgeTone } from './tokenBadge';

const BADGE_TONE: Record<TokenBadgeTone, string> = {
  counts: 'border-online text-online',
  owner: 'border-border text-text-muted',
  never: 'border-border text-text-muted',
};

export function BotDetailPanel({
  botId,
  serverId,
  onDeleted,
  deleteLabel = 'Delete Bot',
}: {
  botId: string;
  serverId: string;
  onDeleted: () => void;
  deleteLabel?: string;
}) {
  const [detail, setDetail] = useState<BotDetail | null>(null);
  const [allChannels, setAllChannels] = useState<Channel[]>([]);
  const [tokens, setTokens] = useState<BotToken[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [showCreateToken, setShowCreateToken] = useState(false);
  const [showInvite, setShowInvite] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const [channelLoading, setChannelLoading] = useState<string | null>(null);
  const [avatarInput, setAvatarInput] = useState('');
  const [avatarSaving, setAvatarSaving] = useState(false);
  const [avatarError, setAvatarError] = useState('');
  const viewerId = useAuthStore(s => s.user?.id);

  const fetchDetail = useCallback(async () => {
    try {
      const [d, channels] = await Promise.all([
        botApi.get(serverId, botId),
        serverApi.getChannels(serverId),
      ]);
      setDetail(d);
      setAvatarInput(d.avatarUrl || '');
      // Only show text channels (type 3) for bot access
      setAllChannels(channels.filter(c => c.channelType === 3));
      if (d.canManageTokens) {
        const t = await botApi.listTokens(serverId, botId);
        setTokens(t);
      }
    } catch (err) {
      setError(err instanceof ApiError ? err.code : 'Failed to load bot details');
    } finally {
      setLoading(false);
    }
  }, [serverId, botId]);

  useEffect(() => { fetchDetail(); }, [fetchDetail]);

  async function handleDelete() {
    if (!confirm('Delete this bot? This cannot be undone.')) return;
    setDeleting(true);
    try {
      await botApi.remove(serverId, botId);
      onDeleted();
    } catch (err) {
      setError(err instanceof ApiError ? err.code : 'Failed to delete bot');
      setDeleting(false);
    }
  }

  async function handleRevokeToken(tokenId: string) {
    try {
      await botApi.revokeToken(serverId, botId, tokenId);
      setTokens(prev => prev.map(t => t.id === tokenId ? { ...t, revokedAt: new Date().toISOString() } : t));
    } catch (err) {
      if (err instanceof ApiError && err.status === 403) {
        // Permissions changed — refetch detail
        fetchDetail();
      }
      setError(err instanceof ApiError ? err.code : 'Failed to revoke token');
    }
  }

  async function handleClearBinding(tokenId: string) {
    try {
      await botApi.clearTokenBinding(serverId, botId, tokenId);
      setTokens(prev => prev.map(t => t.id === tokenId ? { ...t, boundClient: null, boundAt: null, lastRefused: null } : t));
    } catch (err) {
      setError(err instanceof ApiError ? err.code : 'Failed to clear the binding');
    }
  }

  async function toggleDirect(channelId: string, canDirect: boolean) {
    setChannelLoading(channelId);
    setError('');
    try {
      await botApi.setCanDirect(channelId, botId, !canDirect);
      setDetail(await botApi.get(serverId, botId));
    } catch (err) {
      setError(err instanceof ApiError ? err.code : 'Failed to update who may direct');
    } finally {
      setChannelLoading(null);
    }
  }

  async function toggleChannel(channelId: string, hasAccess: boolean) {
    setChannelLoading(channelId);
    try {
      if (hasAccess) {
        await botApi.revokeChannel(channelId, botId);
      } else {
        await botApi.grantChannel(channelId, botId);
      }
      // Refetch detail to get updated channel list
      const d = await botApi.get(serverId, botId);
      setDetail(d);
    } catch (err) {
      setError(err instanceof ApiError ? err.code : 'Failed to update channel access');
    } finally {
      setChannelLoading(null);
    }
  }

  if (loading) {
    return <div className="px-4 py-3 border-t border-border text-text-muted text-sm">Loading...</div>;
  }

  if (error && !detail) {
    return <div className="px-4 py-3 border-t border-border text-danger text-sm">{error}</div>;
  }

  if (!detail) return null;

  const botChannelIds = new Set(detail.channels.map(c => c.id));
  const directChannelIds = new Set(detail.channels.filter(c => c.canDirect).map(c => c.id));
  const activeTokens = tokens.filter(t => !t.revokedAt);
  const revokedTokens = tokens.filter(t => t.revokedAt);

  return (
    <div className="border-t border-border px-4 py-4 flex flex-col gap-5 bg-bg/50">
      {error && <p className="text-danger text-sm">{error}</p>}

      {/* ── Avatar ── */}
      <section>
        <h4 className="text-sm font-semibold text-text mb-2">Avatar</h4>
        <div className="flex items-start gap-3">
          <Avatar userId={botId} username={detail.username} avatarUrl={detail.avatarUrl} className="h-12 w-12 text-sm" />
          <div className="flex-1 min-w-0">
            <input
              type="text"
              value={avatarInput}
              onChange={(e) => { setAvatarInput(e.target.value); setAvatarError(''); }}
              placeholder="data:image/svg+xml;base64,..."
              className="min-h-11 md:min-h-9 w-full px-3 py-1.5 rounded border border-border bg-surface text-text placeholder:text-text-muted/70 text-sm"
            />
            {avatarError && <p className="text-danger text-xs mt-1">{avatarError}</p>}
            <div className="flex gap-2 mt-2">
              <Button
                variant="secondary"
                className="min-h-11 md:min-h-8 !px-3 !py-1 !text-xs"
                loading={avatarSaving}
                onClick={async () => {
                  setAvatarSaving(true);
                  setAvatarError('');
                  try {
                    const res = await botApi.update(serverId, botId, { avatarUrl: avatarInput || null });
                    setDetail(prev => prev ? { ...prev, avatarUrl: res.avatarUrl } : prev);
                  } catch (err) {
                    setAvatarError(err instanceof ApiError ? err.code : 'Failed to save avatar');
                  } finally {
                    setAvatarSaving(false);
                  }
                }}
              >
                Save Avatar
              </Button>
              {detail.avatarUrl && (
                <Button
                  variant="secondary"
                  className="min-h-11 md:min-h-8 !px-3 !py-1 !text-xs"
                  onClick={async () => {
                    setAvatarSaving(true);
                    setAvatarError('');
                    try {
                      const res = await botApi.update(serverId, botId, { avatarUrl: null });
                      setDetail(prev => prev ? { ...prev, avatarUrl: res.avatarUrl } : prev);
                      setAvatarInput('');
                    } catch (err) {
                      setAvatarError(err instanceof ApiError ? err.code : 'Failed to remove avatar');
                    } finally {
                      setAvatarSaving(false);
                    }
                  }}
                >
                  Remove
                </Button>
              )}
            </div>
          </div>
        </div>
      </section>

      {/* ── Channel Access ── */}
      <section>
        <h4 className="text-sm font-semibold text-text mb-2">Channel Access</h4>
        {allChannels.length === 0 ? (
          <p className="text-text-muted text-xs">No text channels found.</p>
        ) : (
          <div className="flex flex-col gap-1">
            {allChannels.map((ch) => {
              const hasAccess = botChannelIds.has(ch.id);
              const isLoading = channelLoading === ch.id;
              return (
                <label
                  key={ch.id}
                  className="min-h-11 md:min-h-9 flex items-center gap-2 px-2 py-1.5 rounded hover:bg-surface-hover cursor-pointer text-sm"
                >
                  <input
                    type="checkbox"
                    checked={hasAccess}
                    disabled={isLoading}
                    onChange={() => toggleChannel(ch.id, hasAccess)}
                    className="accent-primary"
                  />
                  <span className="text-text-muted">#</span>
                  <span className="text-text">{ch.name}</span>
                  {isLoading && <span className="text-text-muted text-xs ml-auto">...</span>}
                  {hasAccess && (
                    <span
                      className="ml-auto flex items-center gap-1 text-xs text-text-muted"
                      title="Lets this bot give other agents instructions in this channel. Only the server owner can change it."
                      onClick={(e) => e.stopPropagation()}
                    >
                      <input
                        type="checkbox"
                        checked={directChannelIds.has(ch.id)}
                        disabled={isLoading}
                        onChange={() => toggleDirect(ch.id, directChannelIds.has(ch.id))}
                        className="accent-primary"
                      />
                      can direct agents
                    </span>
                  )}
                </label>
              );
            })}
          </div>
        )}
      </section>

      {/* ── Acts with its owner's authority (migration 102): the bot's owner or the server owner ── */}
      {detail.canManageTokens && (
        <section className="mb-4">
          <label className="flex min-h-11 md:min-h-8 items-start gap-2 text-sm text-text">
            <input
              type="checkbox"
              className="mt-1"
              checked={detail.actsAsOwner !== false}
              onChange={async (e) => {
                const enabled = e.target.checked;
                try {
                  await botApi.update(serverId, botId, { actsAsOwner: enabled });
                  setDetail(prev => prev ? { ...prev, actsAsOwner: enabled } : prev);
                } catch (err) {
                  setError(err instanceof ApiError ? err.code : 'Could not change this');
                }
              }}
            />
            <span>
              Acts with your authority: its messages can direct your agents and start or resume them as you
              <span className="block text-xs text-text-muted">
                Only for posts on a personal token you made on this bot, and only where you can direct agents. Off: it keeps only its own
                &quot;can direct&quot; setting and the rule that lets it wake your own subscription agents.
              </span>
            </span>
          </label>
        </section>
      )}

      {/* ── Tokens (owner / admin only) ── */}
      {detail.canManageTokens && (
        <section>
          <Button onClick={() => setShowInvite(true)}>Invite Agent</Button>
          {showInvite && <CreateAgentInviteModal serverId={serverId} botId={botId} onClose={() => setShowInvite(false)} onCreated={() => {}} />}
          <div className="flex items-center justify-between mb-2">
            <h4 className="text-sm font-semibold text-text">Tokens</h4>
            <Button
              variant="secondary"
              className="min-h-11 md:min-h-8 !px-3 !py-1 !text-xs"
              onClick={() => setShowCreateToken(true)}
            >
              New Token
            </Button>
          </div>
          {activeTokens.length === 0 && revokedTokens.length === 0 ? (
            <p className="text-text-muted text-xs">No tokens yet.</p>
          ) : (
            <div className="flex flex-col gap-1">
              {activeTokens.map((t) => {
                const badge = tokenBadge(t, viewerId, detail.ownerId);
                return (
                <div key={t.id} className="flex items-center justify-between px-2 py-1.5 rounded bg-surface text-sm" data-testid="bot-token">
                  <div>
                    <span className="text-text">{t.name || 'Unnamed'}</span>
                    {badge && (
                      <span
                        className={`ml-2 inline-flex items-center rounded-full border px-2 text-[11px] leading-5 ${BADGE_TONE[badge.tone]}`}
                        title={badge.title}
                        data-testid="token-badge"
                      >
                        {badge.label}
                      </span>
                    )}
                    <span className="text-text-muted text-xs ml-2">
                      Created {new Date(t.createdAt).toLocaleDateString()}
                    </span>
                    {t.lastUsedAt && (
                      <span className="text-text-muted text-xs ml-2">
                        Last used {new Date(t.lastUsedAt).toLocaleDateString()}
                        {t.lastUsedClient ? ` by ${t.lastUsedClient}` : ''}
                        {t.lastUsedIp ? ` from ${t.lastUsedIp}` : ''}
                      </span>
                    )}
                    {t.boundClient && (
                      <span className="text-text-muted text-xs ml-2" title="Requests from any other client are refused">
                        Bound to {t.boundClient}
                      </span>
                    )}
                    {t.lastRefused && (
                      <span className="block text-danger text-xs">
                        Refused {t.lastRefused.client ? `use by ${t.lastRefused.client}` : 'a use with no client name'}
                        {t.lastRefused.ip ? ` from ${t.lastRefused.ip}` : ''} on {new Date(t.lastRefused.at).toLocaleString()}.
                        If that wasn't you moving this agent, revoke the token.
                      </span>
                    )}
                  </div>
                  <div className="flex shrink-0">
                    {t.boundClient && (
                      <button
                        onClick={() => handleClearBinding(t.id)}
                        className="min-h-11 md:min-h-8 px-2 text-text-muted text-xs hover:underline"
                        title="The next client that uses the token binds it again"
                      >
                        Clear binding
                      </button>
                    )}
                    <button
                      onClick={() => handleRevokeToken(t.id)}
                      className="min-h-11 md:min-h-8 px-2 text-danger text-xs hover:underline"
                    >
                      Revoke
                    </button>
                  </div>
                </div>
                );
              })}
              {revokedTokens.map((t) => (
                <div key={t.id} className="flex items-center px-2 py-1.5 rounded bg-surface text-sm opacity-50">
                  <span className="text-text line-through">{t.name || 'Unnamed'}</span>
                  <span className="text-text-muted text-xs ml-2">Revoked</span>
                </div>
              ))}
            </div>
          )}

          <CreateTokenModal
            serverId={serverId}
            botId={botId}
            isOpen={showCreateToken}
            onClose={() => setShowCreateToken(false)}
            onCreated={async () => {
              const t = await botApi.listTokens(serverId, botId);
              setTokens(t);
            }}
          />
        </section>
      )}

      {/* ── Delete Bot ── */}
      <div className="pt-2 border-t border-border">
        <Button variant="danger" onClick={handleDelete} loading={deleting}>
          {deleteLabel}
        </Button>
      </div>
    </div>
  );
}
