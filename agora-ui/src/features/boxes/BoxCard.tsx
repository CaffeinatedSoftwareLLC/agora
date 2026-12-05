import { useState, type ReactNode } from 'react';
import type { Channel, Member } from '../../lib/contracts/server';
import { useAuthStore } from '../../stores/authStore';
import { Button } from '../../components/ui/Button';
import { boxApi, boxUpgradeTarget, type Box, type BoxAction, type BoxPatch } from './api';
import {
  ADAPTER_LABEL, INPUT, cliMissingText, LIMITS, LOGIN_LABEL, TOUCH, boxError, daysLeft, domainProblem, loginHint, normalizeDomain, parseRepos,
  resourceProblem, stateChip, buildInfo,
} from './boxRules';
import { LoginDialog } from './LoginDialog';
import { ResetBoxDialog } from './ResetBoxDialog';
import { TerminalControls } from './terminal/TerminalControls';

/**
 * One box in Settings → Agents (docs/agent-boxes.md §9): its state, the owner's lifecycle
 * actions, and what it may reach (allowed domains, repos, auto-allowed pushes and PRs per
 * channel, resources). Members see it read-only; the server enforces the owner rule.
 *
 * `isOwner` is the server's owner, who manages the box. The box's own owner (`box.ownerId`: the
 * server owner unless the box was given to a member) is the one who opens its terminals and sets
 * what it may do without asking.
 */
export function BoxCard({ box, channels, isOwner, members = [], onChange }: {
  box: Box; channels: Channel[]; isOwner: boolean; members?: Member[]; onChange: () => void;
}) {
  const me = useAuthStore(s => s.user?.id);
  // A server from before boxes had owners names none: there the server owner is the owner
  const mine = box.ownerId === undefined ? isOwner : box.ownerId === me;
  const noOwner = box.ownerId === null;
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState('');
  const [dialog, setDialog] = useState<'login' | 'reset' | null>(null);
  const chip = stateChip(box);
  const upgradeTo = boxUpgradeTarget(box);
  const hint = loginHint(box);
  const missingCli = cliMissingText(box);
  const build = buildInfo(box);
  const deleted = !!box.deletedAt || box.desiredState === 'deleted';
  const home = channels.find(c => c.id === box.homeChannelId);

  const run = async (key: string, fn: () => Promise<unknown>) => {
    setBusy(key);
    setError('');
    try {
      await fn();
      onChange();
    } catch (err) {
      setError(boxError(err));
    } finally {
      setBusy(null);
    }
  };
  const act = (action: BoxAction) => run(action, () => boxApi.action(box.id, action));
  const patch = (key: string, body: BoxPatch) => run(key, () => boxApi.update(box.id, body));

  // Giving a box to someone else wipes it, so it asks for the box's name like Reset does
  const giveTo = (ownerId: string) => {
    const who = members.find(m => m.id === ownerId)?.username ?? 'that person';
    const typed = window.prompt(`Give "${box.name}" to ${who}? The box is wiped first: its home folder (repos, files, shell history) and its logins are deleted for good, and what its previous owner allowed is cleared. Type the box name to go on.`);
    if (typed === null) return;
    void patch('owner', { ownerId, confirm: typed.trim() });
  };

  const remove = () => {
    if (!confirm(`Delete box "${box.name}"? Its tokens stop working at once and its container is removed. Its home folder (logins and repos) is kept for 7 days, so you can restore it until then.`)) return;
    void run('delete', () => boxApi.remove(box.id));
  };
  const purge = () => {
    if (!confirm(`Delete "${box.name}" now? Its home folder, with its logins and repos, is removed for good.`)) return;
    void run('purge', () => boxApi.purge(box.id));
  };

  const left = daysLeft(box.volumePurgeAfter);
  const disabled = busy !== null;

  return (
    <li className="rounded border border-border bg-surface px-3 py-2 text-sm" data-testid={`box-${box.name}`}>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
        <span className="font-medium text-text">{box.name}</span>
        <span className="text-xs text-text-muted">{ADAPTER_LABEL[box.adapter] ?? box.adapter}</span>
        <span className={`rounded px-1.5 py-0.5 text-[10px] font-semibold uppercase leading-none ${chip.tone}`} data-testid="box-state">{chip.label}</span>
        <span className="text-xs text-text-muted">{box.imageVersion != null ? `image v${box.imageVersion}` : 'no image yet'}</span>
        {build && !build.stale && <span className="text-xs text-text-muted" data-testid="box-build">· {build.label}</span>}
        {/* The chip already says the login state when that is what's wrong */}
        {!chip.login && (
          <span className="text-xs text-text-muted">
            · {box.auth === 'api_key' ? 'API key' : LOGIN_LABEL[box.loginState] ?? box.loginState}
          </span>
        )}
        {home && <span className="text-xs text-text-muted">· #{home.name}</span>}
        {box.ownerName && <span className="text-xs text-text-muted" data-testid="box-owner">· {mine ? 'yours' : `${box.ownerName}\u2019s`}</span>}
        {noOwner && <span className="text-xs font-semibold text-warn" data-testid="box-no-owner">· no owner</span>}
      </div>
      {noOwner && !deleted && (
        <p className="mt-1 break-words text-xs text-warn" data-testid="box-no-owner-hint">
          This box has no owner: the person it belonged to left this server or their account is closed. Nobody can open its terminals.
          {isOwner ? ' Its requests come to you. Give it to someone, which wipes it, or delete it.' : ''}
        </p>
      )}
      {box.ownerWipePending && !deleted && (
        <p className="mt-1 break-words text-xs text-text-muted" data-testid="box-owner-wipe">
          This box changed hands and is being wiped: a new empty home folder, no logins. Its terminals open when that is done.
        </p>
      )}
      {missingCli && !deleted && (
        <p className="mt-1 break-words text-xs text-danger" data-testid="box-cli-missing">{missingCli}</p>
      )}
      {hint && !missingCli && !deleted && (
        <p className={`mt-1 break-words text-xs ${box.loginState === 'failed' ? 'text-danger' : 'text-warn'}`} data-testid="box-login-hint">{hint}</p>
      )}
      {upgradeTo !== null && !deleted && (
        <p className="mt-1 break-words text-xs text-text-muted" data-testid="box-upgrading">
          Upgrading to box image v{upgradeTo}. Its home folder and logins are kept.
        </p>
      )}
      {build?.stale && upgradeTo === null && (
        <p className="mt-1 break-words text-xs text-warn" data-testid="box-build-stale">
          This box still runs {build.label}. It is rebuilt by itself once its agent is idle, within 15 minutes at most;
          {isOwner ? ' Rebuild does it now.' : ' the server owner can rebuild it now.'} Its home folder and logins are kept.
        </p>
      )}
      {box.lastError && !deleted && upgradeTo === null && (
        <p className="mt-1 break-words text-xs text-danger" data-testid="box-error">Last error: {box.lastError}</p>
      )}

      {deleted ? (
        <div className="mt-2">
          <p className="text-xs text-text-muted">
            Deleted. Its home folder is kept{left !== null ? ` for ${left} more ${left === 1 ? 'day' : 'days'}` : ' for 7 days'}, then removed.
          </p>
          {isOwner && (
            <div className="mt-2 flex flex-col gap-2 md:flex-row">
              <Button variant="secondary" onClick={() => void run('restore', () => boxApi.restore(box.id))} loading={busy === 'restore'} disabled={disabled} className={TOUCH}>Restore</Button>
              <Button variant="danger" onClick={purge} loading={busy === 'purge'} disabled={disabled} className={TOUCH}>Delete now</Button>
            </div>
          )}
        </div>
      ) : (
        <>
          {isOwner && (
            <div className="mt-2 grid grid-cols-2 gap-2 md:flex md:flex-wrap">
              {box.auth === 'subscription' && !missingCli && (
                <Button onClick={() => setDialog('login')} disabled={disabled}>{box.loginState === 'logged_in' ? 'Log in again' : 'Log in'}</Button>
              )}
              {box.desiredState === 'stopped'
                ? <Button variant="secondary" onClick={() => void act('start')} loading={busy === 'start'} disabled={disabled}>Start</Button>
                : <Button variant="secondary" onClick={() => void act('stop')} loading={busy === 'stop'} disabled={disabled}>Stop</Button>}
              <Button variant="secondary" onClick={() => void act('restart')} loading={busy === 'restart'} disabled={disabled || !!box.pendingAction}>Restart</Button>
              <Button variant="secondary" onClick={() => void act('rebuild')} loading={busy === 'rebuild'} disabled={disabled || !!box.pendingAction}
                title="Recreate the container from the current image; keeps the home folder, rotates its tokens">Rebuild</Button>
              <Button variant="danger" onClick={() => setDialog('reset')} disabled={disabled || !!box.pendingAction}>Reset</Button>
              <Button variant="danger" onClick={remove} loading={busy === 'delete'} disabled={disabled}>Delete</Button>
            </div>
          )}
          {(isOwner || mine) && <TerminalControls box={box} onChange={onChange} canManage={isOwner} />}
          <details className="mt-2">
            <summary className="flex min-h-11 md:min-h-8 cursor-pointer select-none items-center text-xs font-semibold text-text-muted">
              Network, repositories and resources
            </summary>
            <div className="mt-1 flex flex-col gap-3 border-t border-border pt-2">
              {isOwner && box.ownerId !== undefined && members.length > 0 && (
                <BoxOwner box={box} members={members} busy={disabled} onSave={giveTo} />
              )}
              <HomeChannel box={box} channels={channels} isOwner={isOwner} busy={disabled} onSave={id => void patch('home', { homeChannelId: id })} />
              <DomainList box={box} isOwner={isOwner} busy={disabled} onSave={allowedDomains => void patch('domains', { allowedDomains })} />
              <RepoList box={box} isOwner={isOwner} busy={disabled} onSave={repos => void patch('repos', { repos })} />
              <Policies box={box} channels={channels} isOwner={mine} busy={disabled}
                onSave={(channelId, p) => void run(`policy:${channelId}`, () => boxApi.setPolicy(box.id, channelId, p))} />
              <Resources key={`${box.cpus}:${box.memoryMb}:${box.pids}`} box={box} isOwner={isOwner} busy={disabled}
                onSave={r => void patch('resources', r)} />
            </div>
          </details>
        </>
      )}
      {error && <p className="mt-2 text-danger" role="alert">{error}</p>}

      {dialog === 'login' && <LoginDialog box={box} onClose={changed => { setDialog(null); if (changed) onChange(); }} />}
      {dialog === 'reset' && <ResetBoxDialog box={box} onClose={() => setDialog(null)} onDone={() => { setDialog(null); onChange(); }} />}
    </li>
  );
}

function SubHeading({ children }: { children: ReactNode }) {
  return <div className="mb-1 text-xs font-semibold text-text-muted">{children}</div>;
}

/** Whose box it is. A box on a subscription login stays with the server owner (the server refuses anything else). */
function BoxOwner({ box, members, busy, onSave }: { box: Box; members: Member[]; busy: boolean; onSave: (id: string) => void }) {
  const fixed = box.auth !== 'api_key';
  return (
    <label className="flex flex-col gap-1 text-xs font-semibold text-text-muted">Owner
      <select className={INPUT} value={box.ownerId ?? ''} disabled={busy || fixed} aria-label={`Owner of ${box.name}`}
        onChange={e => { if (e.target.value && e.target.value !== box.ownerId) onSave(e.target.value); }}>
        {!members.some(m => m.id === box.ownerId) && <option value={box.ownerId ?? ''}>{box.ownerId ? box.ownerName ?? 'Unknown' : 'No owner'}</option>}
        {members.map(m => <option key={m.id} value={m.id}>{m.username}</option>)}
      </select>
      <span className="font-normal">
        {fixed
          ? 'A box on a subscription login is yours: that login is your own account.'
          : 'Only the owner opens this box\u2019s terminals and answers its requests. You keep its settings, Stop, Rebuild and Delete. Giving it to someone else wipes its home folder and logins first.'}
      </span>
    </label>
  );
}

function HomeChannel({ box, channels, isOwner, busy, onSave }: {
  box: Box; channels: Channel[]; isOwner: boolean; busy: boolean; onSave: (id: string) => void;
}) {
  return (
    <label className="flex flex-col gap-1 text-xs font-semibold text-text-muted">Home channel (approval cards and notices)
      <select className={INPUT} value={box.homeChannelId ?? ''} disabled={!isOwner || busy} onChange={e => { if (e.target.value) onSave(e.target.value); }}>
        {!box.homeChannelId && <option value="">None</option>}
        {channels.map(c => <option key={c.id} value={c.id}>#{c.name}</option>)}
      </select>
    </label>
  );
}

/** The edge's allowlist for this box (§4.2): exact names or *.suffix, never an IP or a bare *. */
function DomainList({ box, isOwner, busy, onSave }: { box: Box; isOwner: boolean; busy: boolean; onSave: (d: string[]) => void }) {
  const [entry, setEntry] = useState('');
  const problem = entry.trim() ? domainProblem(entry, box.allowedDomains) : null;
  const add = () => {
    if (!entry.trim() || problem) return;
    onSave([...box.allowedDomains, normalizeDomain(entry)]);
    setEntry('');
  };
  return (
    <div>
      <SubHeading>Allowed domains</SubHeading>
      <ul className="flex flex-wrap gap-1" aria-label={`Allowed domains for ${box.name}`}>
        {box.allowedDomains.length === 0 && <li className="text-xs text-text-muted">None: the box can reach only Agora.</li>}
        {box.allowedDomains.map(d => (
          <li key={d} className="flex items-center gap-1 rounded border border-border bg-bg px-2 font-mono text-xs text-text">
            <span className="break-all">{d}</span>
            {isOwner && (
              <button type="button" className="min-h-11 min-w-11 md:min-h-7 md:min-w-7 text-danger disabled:opacity-50" disabled={busy}
                aria-label={`Remove ${d}`} onClick={() => onSave(box.allowedDomains.filter(x => x !== d))}>×</button>
            )}
          </li>
        ))}
      </ul>
      {isOwner && (
        <form className="mt-2 flex items-start gap-2" onSubmit={e => { e.preventDefault(); add(); }}>
          <div className="flex-1">
            <input className={`${INPUT} font-mono`} value={entry} placeholder="example.com or *.example.com" maxLength={255}
              autoCapitalize="none" spellCheck={false} aria-label={`Add an allowed domain for ${box.name}`} aria-invalid={!!problem}
              onChange={e => setEntry(e.target.value)} />
            {problem && <p className="mt-1 text-xs text-danger">{problem}</p>}
          </div>
          <Button type="submit" variant="secondary" disabled={!entry.trim() || !!problem || busy}>Add</Button>
        </form>
      )}
      <p className="mt-1 text-xs text-text-muted">github.com is reached only through the git broker, so it isn&apos;t listed here.</p>
    </div>
  );
}

function RepoList({ box, isOwner, busy, onSave }: { box: Box; isOwner: boolean; busy: boolean; onSave: (r: string[]) => void }) {
  const [entry, setEntry] = useState('');
  const { repos, bad } = parseRepos(entry);
  const fresh = repos.filter(r => !box.repos.includes(r));
  const problem = bad.length ? `Not owner/repo: ${bad.join(', ')}` : null;
  return (
    <div>
      <SubHeading>Repositories</SubHeading>
      <ul className="flex flex-col gap-1" aria-label={`Repositories for ${box.name}`}>
        {box.repos.length === 0 && <li className="text-xs text-text-muted">None: the agent works in an empty scratch folder.</li>}
        {box.repos.map((r, i) => (
          <li key={r} className="flex items-center justify-between gap-2 font-mono text-xs text-text">
            <span className="break-all">{r}{i === 0 && <span className="ml-2 font-sans text-text-muted">working folder</span>}</span>
            {isOwner && (
              <button type="button" className="min-h-11 min-w-11 md:min-h-7 md:min-w-7 text-danger disabled:opacity-50" disabled={busy}
                aria-label={`Remove ${r}`} onClick={() => onSave(box.repos.filter(x => x !== r))}>×</button>
            )}
          </li>
        ))}
      </ul>
      {isOwner && (
        <form className="mt-2 flex items-start gap-2" onSubmit={e => { e.preventDefault(); if (!problem && fresh.length) { onSave([...box.repos, ...fresh]); setEntry(''); } }}>
          <div className="flex-1">
            <input className={`${INPUT} font-mono`} value={entry} placeholder="owner/repo" maxLength={200} autoCapitalize="none" spellCheck={false}
              aria-label={`Add a repository for ${box.name}`} aria-invalid={!!problem} onChange={e => setEntry(e.target.value)} />
            {problem && <p className="mt-1 text-xs text-danger">{problem}</p>}
          </div>
          <Button type="submit" variant="secondary" disabled={!!problem || fresh.length === 0 || busy}>Add</Button>
        </form>
      )}
    </div>
  );
}

/** Auto-allow pushes / PRs per channel (§5.2): without it, each push and PR asks on a card. */
function Policies({ box, channels, isOwner, busy, onSave }: {
  box: Box; channels: Channel[]; isOwner: boolean; busy: boolean; onSave: (channelId: string, p: { autoPush: boolean; autoPr: boolean }) => void;
}) {
  // The home channel first: that is where the box's agent works
  const ordered = [...channels].sort((a, b) => (a.id === box.homeChannelId ? -1 : b.id === box.homeChannelId ? 1 : 0));
  return (
    <div>
      <SubHeading>Auto-allow without a card</SubHeading>
      {ordered.length === 0 && <p className="text-xs text-text-muted">No channels.</p>}
      <ul className="flex flex-col" aria-label={`Auto-allow for ${box.name}`}>
        {ordered.map(c => {
          const p = box.policies.find(x => x.channelId === c.id) ?? { channelId: c.id, autoPush: false, autoPr: false };
          return (
            <li key={c.id} className="flex flex-wrap items-center gap-x-4 border-b border-border/50 py-1 last:border-0">
              <span className="min-w-[8rem] flex-1 truncate text-text">#{c.name}</span>
              <label className="flex min-h-11 md:min-h-8 items-center gap-2 text-text">
                <input type="checkbox" checked={p.autoPush} disabled={!isOwner || busy} aria-label={`Auto-allow pushes from #${c.name}`}
                  onChange={e => onSave(c.id, { autoPush: e.target.checked, autoPr: p.autoPr })} />
                Pushes
              </label>
              <label className="flex min-h-11 md:min-h-8 items-center gap-2 text-text">
                <input type="checkbox" checked={p.autoPr} disabled={!isOwner || busy} aria-label={`Auto-allow pull requests from #${c.name}`}
                  onChange={e => onSave(c.id, { autoPush: p.autoPush, autoPr: e.target.checked })} />
                Pull requests
              </label>
            </li>
          );
        })}
      </ul>
      <p className="mt-1 text-xs text-text-muted">Pushes to the default branch, tag pushes and branch deletes always ask.</p>
    </div>
  );
}

function Resources({ box, isOwner, busy, onSave }: {
  box: Box; isOwner: boolean; busy: boolean; onSave: (r: { cpus: number; memoryMb: number; pids: number }) => void;
}) {
  const [values, setValues] = useState({ cpus: String(box.cpus), memoryMb: String(box.memoryMb), pids: String(box.pids) });
  const problems = {
    cpus: resourceProblem('cpus', values.cpus),
    memoryMb: resourceProblem('memoryMb', values.memoryMb),
    pids: resourceProblem('pids', values.pids),
  };
  const dirty = values.cpus !== String(box.cpus) || values.memoryMb !== String(box.memoryMb) || values.pids !== String(box.pids);
  const valid = !problems.cpus && !problems.memoryMb && !problems.pids;
  const field = (key: keyof typeof values, label: string) => (
    <label className="flex flex-col gap-1 text-xs text-text-muted">{label}
      <input className={INPUT} type="number" inputMode="decimal" min={LIMITS[key].min} max={LIMITS[key].max} step={LIMITS[key].step}
        value={values[key]} disabled={!isOwner || busy} aria-label={`${label} for ${box.name}`} aria-invalid={!!problems[key]}
        onChange={e => setValues(v => ({ ...v, [key]: e.target.value }))} />
      {problems[key] && <span className="text-danger">{problems[key]}</span>}
    </label>
  );
  return (
    <div>
      <SubHeading>Resources</SubHeading>
      <div className="grid grid-cols-1 gap-2 sm:grid-cols-3">
        {field('cpus', 'CPUs')}
        {field('memoryMb', 'Memory (MB)')}
        {field('pids', 'Processes')}
      </div>
      {isOwner && dirty && (
        <div className="mt-2">
          <Button variant="secondary" disabled={!valid || busy}
            onClick={() => onSave({ cpus: Number(values.cpus), memoryMb: Number(values.memoryMb), pids: Number(values.pids) })}>Save</Button>
        </div>
      )}
    </div>
  );
}
