import { afterEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { HostsSection, ProfileRow, type Profile } from './AgentSessionsSettings';

afterEach(cleanup);

const profile: Profile = {
  id: 'P', name: 'claude', botId: 'B', hostId: 'H', adapter: 'claude', model: null, effort: null,
  workdirAlias: 'agora', workspaceId: 'primary', wakeBudget: null, tokenBudget: null, runTimeoutSec: null,
  toolPresets: ['dev', 'custom-preset'], allowedTools: ['Bash(cargo:*)'],
};

describe('HostsSection', () => {
  it('lists hosts with their state and offers to create one', () => {
    render(<HostsSection serverId="S" hosts={[
      { id: 'a', name: 'desktop', createdAt: '', lastSeenAt: null, revokedAt: null },
      { id: 'b', name: 'old-laptop', createdAt: '', lastSeenAt: null, revokedAt: '2026-01-01T00:00:00Z' },
    ]} onChange={vi.fn()} onToken={vi.fn()} onError={vi.fn()} />);
    expect(screen.getByText('Hosts')).toBeTruthy();
    expect(screen.getByText('desktop')).toBeTruthy();
    expect(screen.getByText('never connected')).toBeTruthy();
    expect(screen.getByText('revoked')).toBeTruthy();
    expect(screen.getByPlaceholderText('Host name, e.g. my-pc')).toBeTruthy();
    expect(screen.getByText('Create host')).toBeTruthy();
  });

  it('says so when there are no hosts', () => {
    render(<HostsSection serverId="S" hosts={[]} title="Machines" onChange={vi.fn()} onToken={vi.fn()} onError={vi.fn()} />);
    expect(screen.getByText('Machines')).toBeTruthy();
    expect(screen.getByText('No hosts yet.')).toBeTruthy();
  });
});

describe('ProfileRow', () => {
  it('shows the profile, its auth badge and its tool permissions', () => {
    render(<ul><ProfileRow serverId="S" profile={profile} host={undefined} onChange={vi.fn()} onError={vi.fn()} /></ul>);
    expect(screen.getByText('claude')).toBeTruthy();
    expect(screen.getByTestId('auth-claude').textContent).toContain('subscription (owner only)');
    expect(screen.getByText('Tools')).toBeTruthy();
    expect(screen.getByRole('group', { name: 'Tool presets for claude' })).toBeTruthy();
    expect(screen.getByText('Read-only')).toBeTruthy();
    expect(screen.getByText('from host config')).toBeTruthy();
    expect(screen.getByText('Bash(cargo:*)')).toBeTruthy();
    expect(screen.getByPlaceholderText('Always allow, e.g. Bash(cargo:*)')).toBeTruthy();
    expect(screen.getByText('Changes apply from the next wake; no host restart.')).toBeTruthy();
  });
});
