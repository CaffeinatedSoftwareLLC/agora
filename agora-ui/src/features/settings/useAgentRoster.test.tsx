import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { act, cleanup, renderHook, waitFor } from '@testing-library/react';
import { api, aiApi, botApi, serverApi } from '../../lib/api';
import { boxApi, type Box } from '../boxes/api';
import { boxSettling } from '../boxes/boxRules';
import { useAgentRoster } from './useAgentRoster';

const box = (over: Partial<Box> = {}): Box => ({
  id: 'B'.repeat(26), name: 'builder', adapter: 'claude', auth: 'api_key', state: 'running', desiredState: 'running',
  pendingAction: null, generation: 1, imageVersion: 9, loginState: 'none', homeChannelId: null,
  allowedDomains: [], repos: [], cpus: 2, memoryMb: 4096, pids: 1024,
  lastError: null, lastSeenAt: null, createdAt: '2026-12-01T00:00:00Z', deletedAt: null, volumePurgeAfter: null, policies: [],
  ...over,
});

let boxes: Box[];
let listBoxes: ReturnType<typeof vi.spyOn>;
beforeEach(() => {
  vi.useFakeTimers({ shouldAdvanceTime: true });
  boxes = [box()];
  listBoxes = vi.spyOn(boxApi, 'list').mockImplementation(async () => ({ boxes }) as never);
  vi.spyOn(api, 'get').mockResolvedValue([] as never);
  vi.spyOn(botApi, 'list').mockResolvedValue([] as never);
  vi.spyOn(aiApi, 'listAgents').mockResolvedValue([] as never);
  vi.spyOn(aiApi, 'getConfig').mockResolvedValue({ configured: false } as never);
  vi.spyOn(serverApi, 'getChannels').mockResolvedValue([] as never);
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });

test('a box boxd is working on counts as settling; a settled or deleted one does not', () => {
  expect(boxSettling(box())).toBe(false);
  expect(boxSettling(box({ pendingAction: 'rebuild' }))).toBe(true);
  expect(boxSettling(box({ state: 'creating' }))).toBe(true);
  expect(boxSettling(box({ state: 'stopped', desiredState: 'running' }))).toBe(true);
  expect(boxSettling(box({ loginState: 'pending' }))).toBe(true);
  expect(boxSettling(box({ pendingAction: 'rebuild', deletedAt: '2026-12-02T00:00:00Z' }))).toBe(false);
});

test('the roster reloads by itself while a box has an action pending, and stops when it settles', async () => {
  boxes = [box({ pendingAction: 'rebuild' })];
  const { result } = renderHook(() => useAgentRoster('S'));
  await waitFor(() => expect(result.current.data?.boxes[0].pendingAction).toBe('rebuild'));
  expect(listBoxes).toHaveBeenCalledTimes(1);

  // boxd finishes the rebuild; nobody reloads the page
  boxes = [box()];
  await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
  await waitFor(() => expect(result.current.data?.boxes[0].pendingAction).toBeNull());
  expect(listBoxes).toHaveBeenCalledTimes(2);

  // Settled: no more polling
  await act(async () => { await vi.advanceTimersByTimeAsync(20000); });
  expect(listBoxes).toHaveBeenCalledTimes(2);
});
