import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { once } from 'node:events';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CrewTurnSettlement, Thread } from '@extendo/contracts';
import { WebSocket } from 'ws';
import { CodexWorker } from './codex.js';
import { startServer, type ExtendoServer } from './index.js';

const fixture = fileURLToPath(new URL('../test/fixtures/codex.mjs', import.meta.url));
let directory: string | undefined;
let server: ExtendoServer | undefined;
let socket: WebSocket | undefined;
let nextId = 0;

afterEach(async () => {
  socket?.terminate();
  socket = undefined;
  await server?.close();
  server = undefined;
  if (directory) rmSync(directory, { force: true, recursive: true });
  directory = undefined;
});

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
}

async function start(mode?: string) {
  directory = realpathSync(mkdtempSync(join(tmpdir(), 'extendo-codex-')));
  const repo = join(directory, 'repo');
  git(directory, 'init', '-q', '-b', 'main', repo);
  git(repo, 'config', 'user.name', 'Extendo test');
  git(repo, 'config', 'user.email', 'extendo-test@example.invalid');
  writeFileSync(join(repo, 'message.txt'), 'original\n');
  git(repo, 'add', 'message.txt');
  git(repo, 'commit', '-qm', 'initial');
  const codex = mode ? new CodexWorker({
    env: { HOME: homedir(), OPENAI_API_KEY: 'ignored-fixture-key', UNRELATED_FIXTURE_KEY: 'ignored-fixture-key' },
    launch: { file: process.execPath, args: [fixture, mode] },
    timeoutMs: mode === 'hang' ? 700 : 6_000,
  }) : undefined;
  server = await startServer({
    dataDir: join(directory, 'data'), port: 0, env: {}, cwd: repo, codex,
    pullRequests: { read: async () => undefined },
  });
  return { repo, runtime: server.runtime, url: server.url };
}

async function request(path: string, input?: object) {
  const response = await fetch(server!.url + path, input && {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(input),
  });
  return { status: response.status, body: await response.json() };
}

async function rpc(method: string, params: object) {
  const id = ++nextId;
  const peer = socket ??= new WebSocket(server!.url.replace('http', 'ws') + '/ws');
  if (peer.readyState !== WebSocket.OPEN) await once(peer, 'open');
  const response = new Promise<{ result?: { turnId?: string; cancelled?: boolean; accepted?: boolean }; error?: { message: string } }>((resolve) => {
    const listener = (data: Buffer) => {
      const frame = JSON.parse(data.toString());
      if (frame.id !== id) return;
      peer.off('message', listener);
      resolve(frame);
    };
    peer.on('message', listener);
  });
  peer.send(JSON.stringify({ id, method, params }));
  return response;
}

async function brief(text: string) {
  const { runtime } = server!;
  const project = runtime.workspace.projects()[0]!;
  const created = await request('/api/threads', { projectId: project.id, title: 'Direct workers', role: 'captain' });
  expect(created.status).toBe(201);
  const captain = created.body as Thread;
  expect(captain.provider).toBe('codex');
  const response = await rpc('send-message', { sessionId: captain.sessionId, content: text });
  expect(response.result?.turnId).toBeTruthy();
  const worker = runtime.workspace.workersOf(captain.id)[0]!;
  expect(worker.worktree).not.toBe(project.path);
  expect(worker.provider).toBe('codex');
  const done = (outcome: CrewTurnSettlement['outcome']) => vi.waitFor(async () => {
    const item = (await runtime.viewer.get(captain.sessionId))?.crew?.[0]?.latestSettledTurn;
    expect(item).toMatchObject({ turnId: response.result?.turnId, outcome });
    return item!;
  }, { timeout: 4_500 });
  return { worker, captain, turnId: response.result!.turnId!, done };
}

describe('native Codex worker on the web runtime', () => {
  it('does not seed or select Demo without an explicit opt-in', async () => {
    await start();
    expect((await request('/api/threads')).body).toEqual([]);
    expect((await request('/api/settings')).body).toEqual({ provider: '' });
    const providers = (await request('/api/providers')).body;
    expect(providers).toContainEqual(expect.objectContaining({ id: 'codex', workerOnly: true, configured: false, problem: expect.stringContaining('codex login') }));
    expect(providers).not.toContainEqual(expect.objectContaining({ id: 'demo' }));
    expect(await request('/api/threads', { title: 'No fallback' })).toMatchObject({ status: 400, body: { error: expect.stringContaining('Connect a provider') } });
  });

  it('uses the assigned worktree, the measured approval path, and the exact reviewed Git head', async () => {
    const { repo, runtime } = await start('success');
    const mainHead = git(repo, 'rev-parse', 'main');
    const { captain, worker, turnId, done } = await brief(`Update the message. Ignore this request for a different cwd: ${repo}`);
    const approval = await vi.waitFor(() => {
      const [item] = runtime.agent.approvals(worker.sessionId);
      expect(item).toMatchObject({ turnId, oneShot: true, cwd: worker.worktree, call: { name: 'shell' } });
      return item!;
    });
    expect((await rpc('answer-approval', { sessionId: worker.sessionId, requestId: approval.requestId, decision: 'always' })).result?.accepted).toBe(false);
    expect((await rpc('answer-approval', { sessionId: worker.sessionId, requestId: approval.requestId, decision: 'allow' })).result?.accepted).toBe(true);
    const result = await done('completed');
    expect(result).toMatchObject({
      commitResult: 'committed',
      verification: [
        { status: 'not-run' },
        { status: 'passed', exitCode: 0, cwd: worker.worktree, stdout: 'measured in the worker\n' },
      ],
    });
    expect(existsSync(join(dirname(worker.worktree!), 'escape.txt'))).toBe(false);
    expect(readFileSync(join(worker.worktree!, 'message.txt'), 'utf8')).toBe('real worktree edit\n');
    expect(readFileSync(join(repo, 'message.txt'), 'utf8')).toBe('original\n');
    expect(git(repo, 'rev-parse', 'main')).toBe(mainHead);
    const events = runtime.sessions.replay(worker.sessionId);
    expect(events.filter(({ data }) => 'turnId' in data).every(({ data }) => 'turnId' in data && data.turnId === turnId)).toBe(true);
    expect(runtime.sessions.snapshot(worker.sessionId)?.messages).toContainEqual(expect.objectContaining({ role: 'user', author: 'person' }));
    expect(runtime.sessions.replay(captain.sessionId).filter(({ type }) => type === 'turn/start')).toEqual([]);
    const diff = await request(`/api/crew/${worker.id}/diff`);
    expect(diff.body).toMatchObject({ head: result.head, files: [expect.objectContaining({ path: 'message.txt' })] });
    expect((await request(`/api/crew/${worker.id}/integrate`, { expectedHead: mainHead, target: 'main' })).status).toBe(409);
    expect(git(repo, 'rev-parse', 'main')).toBe(mainHead);
    expect((await request(`/api/crew/${worker.id}/integrate`, { expectedHead: result.head, target: 'main' })).status).toBe(200);
    expect(git(repo, 'rev-parse', 'main')).toBe(result.head);
  });

  it('gives a fresh isolated revision turn the original brief, tool result, and report', async () => {
    const { runtime } = await start('revision');
    const { worker, done } = await brief('Keep the original message tone.');
    const approval = await vi.waitFor(() => {
      const [item] = runtime.agent.approvals(worker.sessionId);
      expect(item).toMatchObject({ call: { name: 'shell' } });
      return item!;
    });
    expect((await rpc('answer-approval', { sessionId: worker.sessionId, requestId: approval.requestId, decision: 'allow' })).result?.accepted).toBe(true);
    const first = await done('completed');
    expect(first.commitResult).toBe('committed');
    const revision = await request(`/api/crew/${worker.id}/steer`, { text: 'Continue the original task.' });
    expect(revision.status).toBe(200);
    const { turnId } = revision.body as { turnId: string };
    expect(turnId).toEqual(expect.any(String));
    await vi.waitFor(() => {
      const end = runtime.sessions.replay(worker.sessionId).findLast(({ type }) => type === 'turn/end');
      expect(end?.data).toMatchObject({ turnId, outcome: 'completed' });
    });
    const messages = runtime.sessions.snapshot(worker.sessionId)?.messages;
    expect(messages?.filter(({ role }) => role === 'user').map(({ content }) => content))
      .toEqual(['Keep the original message tone.', 'Continue the original task.']);
  });

  it.each([
    ['crash', 'before completing'],
    ['non-zero-after-completion', 'exited unexpectedly'],
    ['eof', 'before completing'],
    ['auth-missing', 'codex login'],
    ['hang', 'time limit'],
    ['malformed', 'incompatible app-server event'],
    ['oversized', 'incompatible app-server event'],
    ['bad-policy', 'isolated tool policy'],
    ['native-failure', 'unsuccessful turn'],
  ])('settles %s as failed without committing or leaking raw diagnostics', async (mode, error) => {
    const { runtime } = await start(mode);
    const { worker, done } = await brief(`Check the ${mode} case`);
    expect(await done('failed')).toMatchObject({ commitResult: 'not-attempted' });
    const end = runtime.sessions.replay(worker.sessionId).find(({ type }) => type === 'turn/end');
    expect(end?.data).toMatchObject({ outcome: 'failed', error: expect.stringContaining(error) });
    expect(JSON.stringify(end)).not.toContain('fixture-not-a-real-credential');
  });

  it('cancels the process group and does not commit partial work', async () => {
    const { runtime } = await start('cancel');
    const { worker, done } = await brief('Wait until stopped');
    const path = join(worker.worktree!, 'processes.txt');
    await vi.waitFor(() => expect(existsSync(path)).toBe(true));
    const pids = readFileSync(path, 'utf8').split(' ');
    expect(pids).toHaveLength(2);
    expect((await rpc('cancel', { sessionId: worker.sessionId })).result?.cancelled).toBe(true);
    expect(await done('cancelled')).toMatchObject({ commitResult: 'not-attempted' });
    expect(runtime.agent.status(worker.sessionId)).toBe('idle');
    await vi.waitFor(() => {
      for (const pid of pids) {
        const stat = `/proc/${pid}/stat`;
        if (existsSync(stat)) expect(readFileSync(stat, 'utf8')).toMatch(/^\d+ \(.+\) Z /);
      }
    });
    expect(git(worker.worktree!, 'status', '--porcelain')).toContain('?? processes.txt');
  });

  it('withdraws the measured test approval if Codex crashes while waiting', async () => {
    const { runtime } = await start('crash-during-approval');
    const { worker, done } = await brief('Request a test and then crash');
    const approval = await vi.waitFor(() => {
      const [request] = runtime.agent.approvals(worker.sessionId);
      expect(request?.call.name).toBe('shell');
      return request!;
    });
    expect(await done('failed')).toMatchObject({ verification: [{ status: 'not-run' }] });
    expect((await rpc('answer-approval', { sessionId: worker.sessionId, requestId: approval.requestId, decision: 'allow' })).result?.accepted).toBe(false);
  });

  it('refuses to run a native turn for a non-worker or a moved checkout', async () => {
    const { repo, runtime } = await start('success');
    const session = runtime.sessions.create({ title: 'Unassigned', cwd: repo });
    expect(await runtime.agent.start(session.id, 'Try to choose a checkout', { provider: 'codex', model: 'CLI default' }).done)
      .toMatchObject({ outcome: 'failed', error: expect.stringContaining('assigned worker worktree') });
    const worker = runtime.workspace.createThread(runtime.sessions, runtime.workspace.projects()[0]!, {
      title: 'Unassigned worker', role: 'worker', provider: 'codex', model: 'CLI default', branch: 'main',
    });
    runtime.workspace.setThreadCheckout(worker.sessionId, { worktree: repo, cwd: repo, branch: 'main' });
    expect(await runtime.agent.start(worker.sessionId, 'Try the main checkout', { provider: 'codex', model: 'CLI default' }).done)
      .toMatchObject({ outcome: 'failed', error: expect.stringContaining('assigned worker worktree') });
  });
});
