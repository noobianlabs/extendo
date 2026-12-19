import type { Thread } from '@extendo/contracts';
import { describe, expect, it } from 'vitest';
import { boardSignals, groupBoard, putThread, syncProject, threadSummary } from './board';

const captain: Thread = {
  id: 'director', sessionId: 'one', projectId: 'app', title: 'Ship it', role: 'captain', cwd: '/repo',
  status: 'idle', state: 'idle', createdAt: '2026-01-01', provider: 'local', model: 'local',
};
const worker: Thread = {
  ...captain, id: 'code', title: 'Code', sessionId: 'two', role: 'worker', captainId: captain.id, state: 'working',
};

describe('board snapshots', () => {
  it('inserts once, replaces instead of retaining stale optional fields, and removes archived workers', () => {
    const inserted = putThread([captain], { ...worker, stateReason: 'Parser · shell' });
    expect(inserted.map(({ id }) => id)).toEqual(['director', 'code']);
    expect(putThread(inserted, worker)).toEqual([captain, worker]);
    expect(putThread(inserted, { ...worker, archived: true })).toEqual([captain]);
  });

  it('reconciles one project on reconnect and keeps server state and reason above runtime status', () => {
    const other = { ...captain, id: 'third', projectId: 'lib' };
    const next = { ...captain, state: 'working' as const, stateReason: 'Code · 1 worker running' };
    const rows = syncProject([captain, worker, other], 'app', [next, next, other]);
    expect(rows).toEqual([other, next]);
    expect(groupBoard(rows).map(({ state }) => state)).toEqual(['working', 'idle']);
    expect(threadSummary(next)).toBe('Code · 1 worker running');
  });

  it('counts the worker and captain copies of the same decision and settlement once', () => {
    const approval = { requestId: 'ask', sessionId: 'two', turnId: 't', stepId: 's', call: { name: 'shell', id: 'c', input: {} } };
    const crew = [{ ...worker, threadId: worker.id, role: 'worker' as const, approval,
      latestSettledTurn: { turnId: 'earlier', outcome: 'completed' as const } }];
    const signals = boardSignals([{ ...captain, crew }, { ...worker, approvals: [approval] }]);
    expect([...signals.decisions]).toEqual([['ask', 'Code · shell']]);
    expect([...signals.settled.values()]).toEqual(['Code · finished']);
  });
});
