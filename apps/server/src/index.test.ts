import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { once } from 'node:events';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import type { ApprovalRequest, Provider, ProviderInfo, Registry, RpcRequest, RpcResponse, RpcServerFrame, SessionSnapshot, Thread } from '@extendo/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { startServer, type ExtendoServer } from './index.js';

let directory: string;
let server: ExtendoServer;
let sockets: WebSocket[];

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'extendo-server-'));
  const webRoot = join(directory, 'web');
  mkdirSync(join(webRoot, 'assets'), { recursive: true });
  writeFileSync(join(webRoot, 'index.html'), '<!doctype html><p>Extendo fixture</p>');
  writeFileSync(join(webRoot, 'assets', 'sample.js'), 'console.log("fixture");');
  server = await startServer({ dataDir: directory, port: 0, env: {}, webRoot, seed: true });
  sockets = [];
});

afterEach(async () => {
  for (const socket of sockets) socket.terminate();
  await server.close();
  rmSync(directory, { recursive: true, force: true });
});

async function connect() {
  const ws = new WebSocket(server.url.replace('http', 'ws') + '/ws', { origin: server.url });
  sockets.push(ws);
  await once(ws, 'open');
  const frames: RpcServerFrame[] = [];
  ws.on('message', (raw) => { frames.push(JSON.parse(String(raw)) as RpcServerFrame); });
  const send = (request: RpcRequest) => ws.send(JSON.stringify(request));
  return { send, frames };
}

async function firstThread() {
  const response = await fetch(server.url + '/api/threads');
  const threads = await response.json() as Thread[];
  expect(threads[0]?.title).toBe('Make empty search results useful');
  return threads[0]!;
}

describe('Extendo transport', () => {
  it('lists mounted providers after the built-ins without changing built-in configuration', async () => {
    const { ctx, providerConfig } = server.runtime;
    const builtins = providerConfig.list();
    ctx.get<Registry<Provider>>('providers').register(ctx, 'local-plugin', {
      id: 'local-plugin', async *stream() { yield { type: 'done' }; },
    });
    const response = await fetch(server.url + '/api/providers');
    expect(response.status).toBe(200);
    const providers = await response.json() as ProviderInfo[];
    expect(providers).toEqual([...builtins, { id: 'local-plugin', name: 'local-plugin', model: 'local-plugin', configured: true }]);
    expect(providers.find(({ id }) => id === 'openai')?.configured).toBe(false);
    expect(providers.find(({ id }) => id === 'demo')?.configured).toBe(true);
  });

  it('creates only the requested role on a usable branch, without an initial turn or duplicate submission', async () => {
    const repo = join(directory, 'project');
    mkdirSync(repo);
    const post = (path: string, value: unknown) => fetch(server.url + '/api/' + path, {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(value),
    });
    const project = await (await post('projects', { path: repo })).json() as { id: string };
    expect((await post('projects', { path: repo + '/.' })).status).toBe(201);
    const root = realpathSync(repo);
    expect(server.runtime.workspace.projects().filter(({ path }) => path === root)).toHaveLength(1);
    const input = { projectId: project.id, role: 'captain', title: 'Ship search', requestId: randomUUID() };
    const create = (extra = {}) => post('threads', { ...input, ...extra });
    expect((await create()).status).toBe(400);
    expect(await (await post('threads', { projectId: project.id })).json()).toMatchObject({ role: 'standalone', state: 'idle' });
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo });
    git('init', '-q', '-b', 'release/search');
    git('config', 'user.email', 'test@extendo.local');
    git('config', 'user.name', 'Extendo Test');
    expect((await create()).status).toBe(400);
    git('commit', '-q', '--allow-empty', '-m', 'Initial commit');
    expect(await (await fetch(`${server.url}/api/projects/${project.id}/captain-base`)).json()).toEqual({ branch: 'release/search' });
    expect((await create({ role: 'worker' })).status).toBe(400);
    expect((await create({ projectId: 'other' })).status).toBe(404);
    expect((await create({ provider: 'unknown' })).status).toBe(400);
    expect((await create({ expectedBranch: 'main' })).status).toBe(409);
    git('checkout', '-q', '--detach');
    expect((await create()).status).toBe(400);
    git('checkout', '-q', 'release/search');
    const requests = await Promise.all([create(), create()]);
    expect(requests.map(({ status }) => status).sort()).toEqual([201, 409]);
    const captain = await requests.find(({ status }) => status === 201)!.json() as Thread;
    expect(captain).toMatchObject({
      id: input.requestId, role: 'captain', branch: 'release/search', state: 'idle', crew: [], issues: [], cwd: root,
    });
    expect(server.runtime.sessions.lastSeq(captain.sessionId)).toBe(1);
    expect(await server.runtime.viewer.list(project.id)).toHaveLength(2);
  });

  it('serves health, static files, seeded thread history, and rejects untrusted origins', async () => {
    expect(await (await fetch(server.url + '/api/health')).json()).toEqual({ ok: true });
    expect(await (await fetch(server.url)).text()).toContain('Extendo fixture');
    expect(await (await fetch(server.url + '/assets/sample.js')).text()).toContain('console.log');
    expect((await fetch(server.url + '/api/missing')).status).toBe(404);
    expect((await fetch(server.url + '/api/threads', { headers: { Origin: 'https://example.test' } })).status).toBe(403);
    const thread = await firstThread();
    const snapshot = await (await fetch(server.url + '/api/sessions/' + thread.sessionId)).json() as SessionSnapshot;
    expect(snapshot.messages.some((message) => message.role === 'assistant' && message.tools.some(({ call }) => call.name === 'demo_edit'))).toBe(true);
    expect((await (await fetch(`${server.url}/api/sessions/${thread.sessionId}/events?afterSeq=${snapshot.lastSeq}`)).json())).toEqual({ events: [], lastSeq: snapshot.lastSeq });
  });

  it('replays after a cursor, streams a new turn, and answers an actual approval', async () => {
    const { sessionId } = await firstThread();
    const { send, frames } = await connect();
    const afterSeq = server.runtime.sessions.lastSeq(sessionId) - 1;
    send({ id: 1, method: 'subscribe', params: { sessionId, afterSeq } });
    await vi.waitFor(() => expect(frames[1]).toMatchObject({ event: 'session/event', data: { event: { seq: afterSeq + 1 } } }));
    send({ id: 2, method: 'send-message', params: { sessionId, content: 'Try the demo patch' } });
    await vi.waitFor(() => expect(frames).toContainEqual(expect.objectContaining({ event: 'assistant/delta' })));
    const started = frames.find((frame): frame is Extract<RpcResponse<'send-message'>, { result: unknown }> =>
      'id' in frame && frame.id === 2 && 'result' in frame,
    );
    expect(started).toBeDefined();
    const approval = await vi.waitFor(() => {
      const entry = frames.find((frame) => 'event' in frame && frame.event === 'tool/approval');
      expect(entry).toBeDefined();
      return (entry as { data: ApprovalRequest }).data;
    }, 5000);
    const resumed = await connect();
    send({ id: 3, method: 'answer-approval', params: { sessionId, requestId: 'not-pending', decision: 'allow' } });
    resumed.send({ id: 6, method: 'subscribe', params: { sessionId, afterSeq: server.runtime.sessions.lastSeq(sessionId) } });
    await vi.waitFor(() => expect(resumed.frames[0]).toMatchObject({ id: 6, result: { status: 'waiting', approvals: [approval] } }));
    resumed.send({ id: 4, method: 'answer-approval', params: { sessionId, requestId: approval.requestId, decision: 'allow' } });
    await vi.waitFor(() => {
      expect(frames).toContainEqual({ id: 3, result: { accepted: false } });
      expect(resumed.frames).toContainEqual({ id: 4, result: { accepted: true } });
      expect(frames).toContainEqual(expect.objectContaining({ event: 'session/event', data: expect.objectContaining({
        event: expect.objectContaining({ type: 'turn/end', data: expect.objectContaining({ turnId: started?.result.turnId, outcome: 'completed' }) }),
      }) }));
    }, 5000);
    expect(server.runtime.sessions.snapshot(sessionId).messages.at(-1)).toMatchObject({ content: expect.stringContaining('The empty state now names the query') });
  }, 12_000);

  it('cancels a running stream and emits the durable cancelled turn', async () => {
    const { sessionId } = await firstThread();
    const { send, frames } = await connect();
    send({ id: 1, method: 'subscribe', params: { sessionId, afterSeq: server.runtime.sessions.lastSeq(sessionId) } });
    send({ id: 2, method: 'send-message', params: { sessionId, content: 'Cancel this demonstration' } });
    await vi.waitFor(() => expect(frames).toContainEqual(expect.objectContaining({ event: 'assistant/delta' })));
    send({ id: 3, method: 'cancel', params: { sessionId } });
    await vi.waitFor(() => {
      expect(frames).toContainEqual({ id: 3, result: { cancelled: true } });
      expect(frames).toContainEqual(expect.objectContaining({ event: 'session/event', data: expect.objectContaining({
        event: expect.objectContaining({ type: 'turn/end', data: expect.objectContaining({ outcome: 'cancelled' }) }),
      }) }));
    });
  });
});
