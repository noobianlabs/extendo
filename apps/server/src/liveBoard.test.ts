import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Provider, Registry, RpcRequest, RpcServerFrame, Thread, Tool } from '@extendo/contracts';
import { afterEach, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { z } from 'zod';
import { startServer, type ExtendoServer } from './index.js';

let directory: string;
let server: ExtendoServer | undefined;
const sockets = new Set<WebSocket>();

afterEach(async () => {
  for (const socket of sockets) socket.terminate();
  sockets.clear();
  await server?.close();
  server = undefined;
  rmSync(directory, { recursive: true, force: true });
});

async function connect(server: ExtendoServer) {
  const ws = new WebSocket(server.url.replace('http', 'ws') + '/ws', { origin: server.url });
  sockets.add(ws);
  const frames: RpcServerFrame[] = [];
  ws.on('message', (raw) => { frames.push(JSON.parse(String(raw)) as RpcServerFrame); });
  await once(ws, 'open');
  return {
    frames,
    send: (request: RpcRequest) => ws.send(JSON.stringify(request)),
    async disconnect() {
      const closed = once(ws, 'close');
      ws.terminate();
      await closed;
      sockets.delete(ws);
    },
  };
}

function latestSnapshots(frames: RpcServerFrame[]): Map<string, Thread> {
  const byId = new Map<string, Thread>();
  for (const frame of frames) {
    if (!('event' in frame)) continue;
    if (frame.event === 'threads/snapshot') {
      for (const [id, row] of byId) if (row.projectId === frame.data.projectId) byId.delete(id);
      for (const row of frame.data.threads) byId.set(row.id, row);
    } else if (frame.event === 'thread/updated') {
      const { thread } = frame.data;
      if (thread.archived) byId.delete(thread.id);
      else byId.set(thread.id, thread);
    }
  }
  return byId;
}

const transcript = (frames: RpcServerFrame[]) => frames.flatMap((frame) =>
  'event' in frame && frame.event === 'session/event' ? [frame.data] : [],
);

it('publishes worker and captain rows on a captain-only subscription and reconciles reports, approvals and membership', async () => {
  directory = mkdtempSync(join(tmpdir(), 'extendo-live-board-'));
  const local = join(directory, 'repo');
  const otherDir = join(directory, 'other');
  mkdirSync(local);
  mkdirSync(otherDir);
  const git = (...args: string[]) => execFileSync('git', args, { cwd: local, stdio: 'pipe' });
  git('init', '-b', 'main');
  git('config', 'user.name', 'Extendo fixture');
  git('config', 'user.email', 'fixture@example.test');
  git('commit', '--allow-empty', '-m', 'Start fixture');
  server = await startServer({ dataDir: join(directory, 'state'), port: 0, seed: false, env: {} });
  const { agent, crew, ctx, workspace, sessions } = server.runtime;
  const project = workspace.openProject(local);
  const otherProject = workspace.openProject(otherDir);
  const select = { provider: 'board', model: 'board' };
  const captain = workspace.createThread(sessions, project, { ...select, role: 'captain', title: 'Captain', branch: 'main' });
  const unrelated = workspace.createThread(sessions, otherProject, { ...select, title: 'Another project' });
  let finish = () => {};
  const held = new Promise<void>((resolve) => { finish = resolve; });
  const execute = vi.fn(async () => { await held; return 'Test result'; });
  ctx.get<Registry<Tool>>('tools').register(ctx, 'board_test', {
    name: 'board_test', description: 'Run a test fixture', input: z.object({ command: z.string() }), approval: 'once',
    async execute(_input, { signal }) {
      return Promise.race([execute(), new Promise((_, reject) => {
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      })]);
    },
  });
  ctx.get<Registry<Provider>>('providers').register(ctx, select.provider, {
    id: select.provider,
    async *stream(request) {
      if (request.messages.at(-1)?.role === 'tool') yield { type: 'text-delta', delta: 'Test work completed.' };
      else if (request.messages.filter((message) => message.role === 'user').at(-1)?.content === 'Run the local fixture') {
        yield { type: 'tool-call', call: { id: 'test-call', name: 'board_test', input: { command: 'pnpm test' } } };
      } else yield { type: 'text-delta', delta: 'Only in this conversation' };
      yield { type: 'done' };
    },
  });

  const watching = await connect(server);
  const cursor = sessions.lastSeq(captain.sessionId);
  watching.send({ id: 1, method: 'subscribe', params: { sessionId: captain.sessionId, afterSeq: cursor } });
  await vi.waitFor(() => expect([...latestSnapshots(watching.frames).keys()]).toEqual([captain.id]));
  const first = await crew.create(captain, { title: 'First worker', brief: 'Run the local fixture' });
  await agent.start(unrelated.sessionId, 'Only in the other project', { ...select, author: 'person' }).done;
  await vi.waitFor(() => {
    const updates = watching.frames.flatMap((frame) => 'event' in frame && frame.event === 'thread/updated' ? [frame.data.thread] : []);
    expect(updates).toContainEqual(expect.objectContaining({ id: first.threadId, projectId: project.id, status: 'waiting' }));
    expect(updates).toContainEqual(expect.objectContaining({ id: captain.id, crew: [
      expect.objectContaining({ threadId: first.threadId, status: 'waiting' }),
    ] }));
  });
  expect(latestSnapshots(watching.frames).has(unrelated.id)).toBe(false);
  expect(transcript(watching.frames).every(({ sessionId }) => sessionId === captain.sessionId)).toBe(true);
  const request = agent.approvals(first.sessionId)[0]!;
  const worktree = workspace.thread(first.threadId)?.worktree;
  expect(worktree).toBeTruthy();
  expect(worktree).not.toBe(local);
  expect(request).toMatchObject({ oneShot: true, cwd: worktree, call: { input: { command: 'pnpm test' } } });
  watching.send({ id: 2, method: 'answer-approval', params: { sessionId: first.sessionId, requestId: request.requestId, decision: 'always' } });
  await vi.waitFor(() => expect(watching.frames).toContainEqual({ id: 2, result: { accepted: false } }));
  expect(execute).not.toHaveBeenCalled();
  watching.send({ id: 3, method: 'answer-approval', params: { sessionId: first.sessionId, requestId: request.requestId, decision: 'allow' } });
  await vi.waitFor(() => expect(watching.frames).toContainEqual({ id: 3, result: { accepted: true } }));
  await watching.disconnect();
  finish();
  await vi.waitFor(() => expect(sessions.replay(captain.sessionId)).toContainEqual(expect.objectContaining({
    type: 'crew/wake', data: expect.objectContaining({ workerId: first.threadId, report: 'Test work completed.' }),
  })));
  await crew.archive(captain, first.threadId);
  const second = await crew.create(captain, { title: 'Second worker', brief: 'Run the local fixture' });
  await vi.waitFor(() => expect(agent.status(second.sessionId)).toBe('waiting'));

  const resumed = await connect(server);
  resumed.send({ id: 4, method: 'subscribe', params: { sessionId: captain.sessionId, afterSeq: cursor } });
  await vi.waitFor(() => {
    const snapshots = latestSnapshots(resumed.frames);
    expect(new Set(snapshots.keys())).toEqual(new Set([captain.id, second.threadId]));
    expect(snapshots.get(second.threadId)?.status).toBe('waiting');
    expect(snapshots.get(captain.id)?.crew?.map(({ threadId }) => threadId)).toEqual([second.threadId]);
  });
  const received = transcript(resumed.frames);
  expect(received.filter(({ event }) => event.type === 'crew/wake')).toHaveLength(1);
  expect(received.every(({ sessionId }) => sessionId === captain.sessionId)).toBe(true);
  expect(new Set(received.map(({ event }) => event.seq)).size).toBe(received.length);

  resumed.send({ id: 5, method: 'unsubscribe', params: { sessionId: captain.sessionId } });
  resumed.send({ id: 6, method: 'subscribe', params: { sessionId: second.sessionId } });
  const secondRequest = agent.approvals(second.sessionId)[0]!;
  await vi.waitFor(() => expect(resumed.frames).toContainEqual(expect.objectContaining({
    id: 6, result: expect.objectContaining({ approvals: [secondRequest] }),
  })));
  const switchStart = resumed.frames.findIndex((frame) => 'id' in frame && frame.id === 6);
  resumed.send({ id: 7, method: 'answer-approval', params: { sessionId: second.sessionId, requestId: request.requestId, decision: 'allow' } });
  resumed.send({ id: 8, method: 'answer-approval', params: { sessionId: second.sessionId, requestId: secondRequest.requestId, decision: 'deny' } });
  await vi.waitFor(() => {
    expect(resumed.frames).toContainEqual({ id: 7, result: { accepted: false } });
    expect(resumed.frames).toContainEqual({ id: 8, result: { accepted: true } });
    expect(transcript(resumed.frames.slice(switchStart))).toContainEqual(expect.objectContaining({
      sessionId: second.sessionId, event: expect.objectContaining({ type: 'turn/end' }),
    }));
  });
  expect(transcript(resumed.frames.slice(switchStart)).every(({ sessionId }) => sessionId === second.sessionId)).toBe(true);
  expect(execute).toHaveBeenCalledTimes(1);
});
