import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ApprovalRequest, CrewTurnSettlement, PullRequest } from '@extendo/contracts';
import { SessionStore } from '@extendo/session';
import { expect, it, onTestFinished, vi } from 'vitest';
import { WorkspaceState } from './state.js';
import { ThreadViewer } from './threads.js';

const model = { provider: 'local', model: 'model' };
const baseCommit = 'a'.repeat(40);
const first = 'b'.repeat(40);
const revision = 'c'.repeat(40);

function setup() {
  const dir = mkdtempSync(join(tmpdir(), 'captain-state-'));
  const workspace = new WorkspaceState(dir);
  const sessions = new SessionStore(dir);
  onTestFinished(() => {
    sessions.close();
    workspace.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const project = workspace.openProject(dir);
  const captain = workspace.createThread(sessions, project, { ...model, title: 'Search', role: 'captain', branch: 'main' });
  const pending = new Map<string, ApprovalRequest[]>();
  const agent = {
    status: () => 'idle' as const,
    approvals: (sessionId: string) => pending.get(sessionId) ?? [],
  };
  const read = vi.fn<() => Promise<PullRequest | undefined>>().mockResolvedValue(undefined);
  const viewer = new ThreadViewer({ workspace, sessions, agent, pullRequests: { read }, pullRequestTtlMs: 0 });
  const view = () => viewer.get(captain.sessionId);
  function start(sessionId: string, turnId: string) {
    sessions.append(sessionId, { type: 'turn/start', data: { ...model, turnId } });
  }
  function worker(title: string) {
    const row = workspace.createThread(sessions, project, {
      ...model, title, role: 'worker', captainId: captain.id, baseCommit, branch: 'work', base: 'main',
    });
    const begin = (id: string) => start(row.sessionId, id);
    const end = (turnId: string) => sessions.append(row.sessionId, { type: 'turn/end', data: { turnId, outcome: 'completed' } });
    const wake = (turnId: string, head: string, commitResult: CrewTurnSettlement['commitResult'] = 'committed') =>
      sessions.append(captain.sessionId, { type: 'crew/wake', data: {
        workerId: row.id, workerSessionId: row.sessionId, turnId, title, outcome: 'completed', report: '', head, commitResult,
      } });
    return { ...row, begin, end, wake };
  }
  return { workspace, sessions, project, captain, viewer, view, worker, start, read, pending };
}

function request(sessionId: string): ApprovalRequest {
  return { sessionId, turnId: 'run', stepId: 's', requestId: 'r', call: { id: 'c', name: 'shell', input: {} } };
}

it('projects live approvals, issue resolution and pull requests independently of the captain log', async () => {
  const { view, captain, pending, start, sessions, workspace, project, read } = setup();
  expect(await view()).toMatchObject({ state: 'idle', stateSince: captain.createdAt });
  start(captain.sessionId, 'run');
  const running = await view();
  expect(running?.state).toBe('working');
  sessions.append(captain.sessionId, { type: 'step/start', data: { turnId: 'run', stepId: 's' } });
  expect((await view())?.stateSince).toBe(running?.stateSince);
  pending.set(captain.sessionId, [request(captain.sessionId)]);
  expect(await view()).toMatchObject({ state: 'waiting-approval', stateReason: 'shell' });
  const issue = workspace.createIssue(project, { title: 'Which target?', state: 'needs-you', captainId: captain.id });
  pending.clear();
  expect(await view()).toMatchObject({ state: 'waiting-approval', stateReason: '#1 · Which target?' });
  workspace.updateIssue(issue.id, { state: 'done' });
  expect((await view())?.state).toBe('working');
  sessions.append(captain.sessionId, { type: 'turn/end', data: { turnId: 'run', outcome: 'completed' } });
  expect((await view())?.state).toBe('done');
  read.mockResolvedValue({ state: 'open', draft: false, number: 42, checks: 'failing' } as PullRequest);
  expect(await view()).toMatchObject({ state: 'waiting-review', stateReason: '#42 · checks failing' });
});

it('keeps one decision per worker and all mixed counts even with an idle director and an unchanged sequence', async () => {
  const { view, captain, pending, sessions, worker, viewer, workspace } = setup();
  const done = worker('Tests');
  done.begin('tests');
  done.end('tests');
  expect((await view())?.state).toBe('working');
  done.wake('tests', baseCommit, 'no-changes');
  expect(await view()).toMatchObject({ state: 'done', stateReason: 'Tests · Finished · no changes' });
  const seq = sessions.lastSeq(captain.sessionId);
  const active = worker('Types');
  active.begin('types');
  expect(await view()).toMatchObject({ status: 'idle', state: 'working' });
  const blocked = worker('Parser');
  blocked.begin('run');
  pending.set(blocked.sessionId, [request(blocked.sessionId)]);
  const result = await view();
  expect(result?.state).toBe('waiting-approval');
  expect(result?.stateReason).toContain('1 approval · 1 running · 1 finished');
  const member = result?.crew?.find(({ threadId }) => threadId === blocked.id);
  expect(member).toMatchObject({ approval: request(blocked.sessionId), state: 'waiting-approval' });
  expect(await viewer.get(blocked.sessionId)).toMatchObject({ state: member?.state, stateSince: member?.stateSince });
  workspace.setThreadArchived(blocked.id, true);
  expect((await view())?.stateReason).toContain('1 running · 1 finished');
  expect(await viewer.list()).toHaveLength(3);
  expect(sessions.lastSeq(captain.sessionId)).toBe(seq);
});

it('rechecks approvals and membership after delayed PR reads and notifies on out-of-log changes', async () => {
  const { viewer, view, worker, captain, project, pending, workspace, read } = setup();
  const changed = vi.fn();
  const stop = workspace.onThreadChanged(changed);
  const code = worker('Tests');
  expect(changed).toHaveBeenCalledWith({ projectId: project.id, sessionId: code.sessionId });
  pending.set(code.sessionId, [request(code.sessionId)]);
  const delayed = Promise.withResolvers<undefined>();
  read.mockReturnValueOnce(delayed.promise);
  const projection = view();
  pending.clear();
  const issue = workspace.createIssue(project, { title: 'Target?', captainId: captain.id, state: 'needs-you' });
  expect(changed).toHaveBeenLastCalledWith({ projectId: project.id, sessionId: captain.sessionId });
  delayed.resolve(undefined);
  expect(await projection).toMatchObject({ stateReason: '#1 · Target?', crew: [{ state: 'idle' }] });
  workspace.updateIssue(issue.id, { state: 'done' });
  const removing = viewer.get(code.sessionId);
  workspace.deleteThread(code.id);
  expect(await removing).toBeUndefined();
  expect(changed).toHaveBeenLastCalledWith({ projectId: project.id, sessionId: code.sessionId });
  stop();
  changed.mockClear();
  workspace.setThreadArchived(captain.id, true);
  expect(changed).not.toHaveBeenCalled();
});

it('waits for settlement, distinguishes commit failure and clears only the incoming head that landed', async () => {
  const { view, captain, sessions, worker, viewer } = setup();
  const code = worker('Parser');
  for (const [turn, head, commit] of [['fix', first, 'failed'], ['retry', first, 'committed'], ['revision', revision, 'committed']] as const) {
    code.begin(turn);
    expect(await view()).toMatchObject({ state: 'working', stateReason: 'Parser · 1 worker running' });
    code.end(turn);
    expect((await viewer.get(code.sessionId))?.stateReason).toBe('Settling changes');
    code.wake(turn, head, commit);
    if (commit === 'failed') {
      expect(await view()).toMatchObject({ state: 'failed', stateReason: 'Parser · Commit failed' });
      continue;
    }
    expect((await view())?.state).toBe('waiting-review');
    if (turn === 'retry') {
      sessions.append(captain.sessionId, { type: 'crew/land', data: {
        workerId: code.id, branch: 'work', target: 'main', head, commit: 'd'.repeat(40), shortCommit: 'ddddddd', mode: 'merge',
      } });
      expect((await view())?.state).toBe('done');
      expect((await view())?.crew?.[0]?.landed).toMatchObject({ head, commit: 'd'.repeat(40) });
    }
  }
  expect((await view())?.crew?.[0]?.latestSettledTurn?.head).toBe(revision);
});
