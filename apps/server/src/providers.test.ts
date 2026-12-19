import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Provider, ProviderInfo, ProviderTest, Registry, Thread } from '@extendo/contracts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startServer, type ExtendoServer } from './index.js';

/**
 * What a local stand-in for a provider saw, so a test can assert the app sent what it says it sent.
 * No test in this file talks to a real provider; every key here is a fixture.
 */
interface Call { authorization?: string; body?: Record<string, unknown> }
interface Stub {
  url: string;
  calls: Call[];
  /** The key the stub accepts; anything else is refused with an error that echoes the key back. */
  accept: string | undefined;
  /** What a 200 is allowed to carry: a completion, an empty body, or the key echoed as a model name. */
  answer: 'completion' | 'empty' | 'echo-model';
  close(): Promise<void>;
}

async function providerStub(): Promise<Stub> {
  const calls: Call[] = [];
  const state: { accept?: string; answer: 'completion' | 'empty' | 'echo-model' } = { answer: 'completion' };
  const server: Server = createServer(async (request: IncomingMessage, response) => {
    let raw = '';
    for await (const chunk of request) raw += String(chunk);
    const call: Call = { authorization: request.headers.authorization, body: raw ? JSON.parse(raw) as Record<string, unknown> : undefined };
    calls.push(call);
    const key = call.authorization?.replace(/^Bearer /, '');
    if (request.url !== '/v1/chat/completions' || request.method !== 'POST') {
      response.writeHead(404, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message: 'no such route' } }));
      return;
    }
    if (state.accept && key !== state.accept) {
      response.writeHead(401, { 'content-type': 'application/json' })
        .end(JSON.stringify({ error: { message: `Incorrect API key provided: ${key}` } }));
      return;
    }
    if ((call.body as { stream?: boolean } | undefined)?.stream) {
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write('data: ' + JSON.stringify({ choices: [{ delta: { content: 'pong' } }] }) + '\n\n');
      response.write('data: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 1 } }) + '\n\n');
      response.end('data: [DONE]\n\n');
      return;
    }
    if (state.answer === 'empty') {
      response.writeHead(200, { 'content-type': 'application/json' }).end('{}');
      return;
    }
    response.writeHead(200, { 'content-type': 'application/json' })
      .end(JSON.stringify({
        model: state.answer === 'echo-model' ? `key=${key}` : 'stub-model-1',
        choices: [{ message: { role: 'assistant', content: 'pong' }, finish_reason: 'stop' }],
      }));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('stub did not listen');
  return {
    url: `http://127.0.0.1:${address.port}`,
    calls,
    get accept() { return state.accept; },
    set accept(value: string | undefined) { state.accept = value; },
    get answer() { return state.answer; },
    set answer(value: 'completion' | 'empty' | 'echo-model') { state.answer = value; },
    close: () => new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve())),
  };
}

let directory: string;
let server: ExtendoServer;
let stub: Stub;

const KEY = 'sk-fixture-4f2c9d1b8a7e';

beforeEach(async () => {
  directory = mkdtempSync(join(tmpdir(), 'extendo-providers-'));
  stub = await providerStub();
  server = await startServer({ dataDir: directory, port: 0, env: {}, seed: true });
});

afterEach(async () => {
  await server.close();
  await stub.close();
  rmSync(directory, { recursive: true, force: true });
});

async function providers(): Promise<ProviderInfo[]> {
  return await (await fetch(server.url + '/api/providers')).json() as ProviderInfo[];
}

async function put(id: string, body: unknown): Promise<Response> {
  return fetch(`${server.url}/api/providers/${id}`, {
    method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
}

async function testConnection(id: string): Promise<ProviderTest> {
  return await (await fetch(`${server.url}/api/providers/${id}/test`, { method: 'POST' })).json() as ProviderTest;
}

function files(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    return entry.isDirectory() ? files(path) : [path];
  });
}

describe('the Providers panel’s API', () => {
  it('lists every provider and reports the unkeyed ones as unconfigured', async () => {
    const list = await providers();
    expect(list.map(({ id }) => id)).toEqual(['demo', 'deepseek', 'openai', 'anthropic']);
    expect(list.filter(({ configured }) => configured).map(({ id }) => id)).toEqual(['demo']);
    expect(list.find(({ id }) => id === 'deepseek')).toEqual({
      id: 'deepseek', name: 'DeepSeek', model: 'deepseek-chat', configured: false,
      baseUrl: 'https://api.deepseek.com', env: 'DEEPSEEK_API_KEY',
      fields: { apiKey: true, baseUrl: true, model: true },
    });
    expect(list.find(({ id }) => id === 'anthropic')?.fields).toEqual({ apiKey: true, baseUrl: false, model: true });
  });

  it('stores a key at 0600, never echoes it, and keeps it out of the session log and every response', async () => {
    const response = await put('deepseek', { apiKey: KEY });
    expect(response.status).toBe(200);
    const answered = await response.text();
    expect(answered).not.toContain(KEY);

    const stored = JSON.parse(readFileSync(join(directory, 'secrets.json'), 'utf8')) as Record<string, { apiKey: string }>;
    expect(stored.deepseek?.apiKey).toBe(KEY);
    expect(statSync(join(directory, 'secrets.json')).mode & 0o777).toBe(0o600);

    const list = await providers();
    expect(list.find(({ id }) => id === 'deepseek')).toMatchObject({
      configured: true, source: 'stored', hint: `••••${KEY.slice(-4)}`,
    });

    const created = await fetch(server.url + '/api/threads', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ provider: 'deepseek' }),
    });
    expect(created.status).toBe(201);
    const thread = await created.json() as Thread;
    expect(thread).toMatchObject({ provider: 'deepseek', model: 'deepseek-chat' });

    const routes = ['/api/providers', '/api/settings', '/api/threads', '/api/health',
      `/api/sessions/${thread.sessionId}`, `/api/sessions/${thread.sessionId}/events`];
    for (const route of routes) {
      const body = await (await fetch(server.url + route)).text();
      expect(body, `${route} must not carry the key`).not.toContain(KEY);
    }

    const logs = files(join(directory, 'sessions'));
    expect(logs.length).toBeGreaterThan(0);
    for (const file of logs) expect(readFileSync(file, 'utf8')).not.toContain(KEY);

    const leaks = files(directory)
      .filter((file) => file !== join(directory, 'secrets.json'))
      .filter((file) => readFileSync(file, 'latin1').includes(KEY));
    expect(leaks).toEqual([]);
  });

  it('keeps a stored key across a restart and drops the provider back to unconfigured when it is removed', async () => {
    await put('deepseek', { apiKey: KEY });
    await server.close();
    server = await startServer({ dataDir: directory, port: 0, env: {}, seed: true });
    expect((await providers()).find(({ id }) => id === 'deepseek')).toMatchObject({ configured: true, source: 'stored' });

    const removed = await fetch(`${server.url}/api/providers/deepseek`, { method: 'DELETE' });
    expect(removed.status).toBe(200);
    expect(await removed.json() as ProviderInfo[]).toContainEqual(expect.objectContaining({ id: 'deepseek', configured: false }));
    expect(readFileSync(join(directory, 'secrets.json'), 'utf8')).not.toContain(KEY);
    const refused = await fetch(server.url + '/api/threads', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ provider: 'deepseek' }),
    });
    expect(refused.status).toBe(400);
    expect(await refused.json()).toEqual({ error: 'DeepSeek is not configured' });
  });

  it('lets the environment win over a stored key, and sends the environment key', async () => {
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, 'secrets.json'), JSON.stringify({
      deepseek: { apiKey: 'sk-stored-but-overridden-1', savedAt: '2026-12-04T00:00:00.000Z' },
    }), { mode: 0o600 });
    await server.close();
    server = await startServer({
      dataDir: directory, port: 0, seed: true, env: { DEEPSEEK_API_KEY: 'sk-environment-wins-9876', DEEPSEEK_BASE_URL: `${stub.url}/v1` },
    });

    const info = (await providers()).find(({ id }) => id === 'deepseek')!;
    expect(info).toMatchObject({ configured: true, source: 'environment', hint: '••••9876', baseUrl: `${stub.url}/v1` });

    stub.accept = 'sk-environment-wins-9876';
    const result = await testConnection('deepseek');
    expect(result.ok).toBe(true);
    expect(stub.calls.at(-1)?.authorization).toBe('Bearer sk-environment-wins-9876');

    stub.accept = 'sk-stored-but-overridden-1';
    const stored = await testConnection('deepseek');
    expect(stored).toMatchObject({ ok: false, status: 401 });
    expect(JSON.stringify(stored)).not.toContain('sk-stored-but-overridden-1');
  });

  it('runs one real minimal request and reports both a success and a failure', async () => {
    const saved = await put('openai', { apiKey: KEY, baseUrl: `${stub.url}/v1/`, model: 'stub-model' });
    expect(saved.status).toBe(200);
    expect((await providers()).find(({ id }) => id === 'openai')).toMatchObject({
      configured: true, baseUrl: `${stub.url}/v1`, model: 'stub-model',
    });

    stub.accept = KEY;
    const success = await testConnection('openai');
    expect(success).toMatchObject({ ok: true, model: 'stub-model-1' });
    expect(success.latencyMs).toBeGreaterThanOrEqual(0);
    expect(stub.calls.at(-1)?.body).toEqual({ model: 'stub-model', messages: [{ role: 'user', content: 'ping' }], stream: false });

    stub.accept = 'a-different-key';
    const failure = await testConnection('openai');
    expect(failure).toMatchObject({ ok: false, status: 401, error: 'Incorrect API key provided: [redacted]' });
    expect(JSON.stringify(failure)).not.toContain(KEY);
  });

  it('reports an unconfigured provider instead of crashing, and refuses what it cannot store', async () => {
    expect(await testConnection('anthropic')).toEqual({ ok: false, latencyMs: expect.any(Number), error: 'Anthropic has no key configured' });
    expect((await providers()).length).toBe(4);

    expect((await put('anthropic', { apiKey: 'sk-ant-fixture-1', baseUrl: 'https://elsewhere.test' })).status).toBe(400);
    expect(await (await put('demo', { apiKey: KEY })).json()).toEqual({ error: 'Demo needs no key' });
    expect((await put('acp', { apiKey: KEY })).status).toBe(404);
    expect(await (await put('deepseek', { apiKey: 'sk key with spaces' })).json()).toEqual({
      error: 'A key cannot contain spaces or control characters',
    });
    expect(await (await put('deepseek', { apiKey: KEY, baseUrl: 'ftp://example.test' })).json()).toEqual({
      error: 'The base URL must start with http:// or https://',
    });
    expect(await (await put('deepseek', { apiKey: KEY, configured: true })).json()).toEqual({ error: 'Unrecognized field in the request body' });
    expect((await providers()).find(({ id }) => id === 'deepseek')).toMatchObject({ configured: false });
  });

  it('mounts the adapter a stored key makes possible, and streams a real turn through it', async () => {
    const registry = () => server.runtime.ctx.get<Registry<Provider>>('providers').list().map(({ id }) => id);
    expect(registry()).not.toContain('openai');

    await put('openai', { apiKey: KEY, baseUrl: `${stub.url}/v1`, model: 'stub-model' });
    expect(registry()).toContain('openai');

    const created = await fetch(server.url + '/api/threads', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ provider: 'openai' }),
    });
    const thread = await created.json() as Thread;
    const handle = server.runtime.agent.start(thread.sessionId, 'ping', { provider: 'openai', model: 'stub-model', interactive: false });
    const result = await handle.done;
    expect(result.outcome).toBe('completed');
    expect(stub.calls.filter(({ body }) => body?.stream === true)).toHaveLength(1);
    expect(stub.calls[0]?.authorization).toBe(`Bearer ${KEY}`);

    const events = await (await fetch(`${server.url}/api/sessions/${thread.sessionId}/events`)).text();
    expect(events).toContain('turn/end');
    expect(events).not.toContain(KEY);
    expect(readFileSync(join(directory, 'sessions', `${thread.sessionId}.jsonl`), 'utf8')).not.toContain(KEY);

    const removed = await (await fetch(`${server.url}/api/providers/openai`, { method: 'DELETE' })).json() as ProviderInfo[];
    expect(removed.find(({ id }) => id === 'openai')).toMatchObject({ configured: false, baseUrl: 'https://api.openai.com/v1' });
    expect(registry()).not.toContain('openai');
    const refused = await fetch(server.url + '/api/threads', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ provider: 'openai' }),
    });
    expect(await refused.json()).toEqual({ error: 'OpenAI compatible is not configured' });
  });

  it('refuses a 200 that carries no completion, and redacts a model name that echoes the key', async () => {
    await put('openai', { apiKey: KEY, baseUrl: `${stub.url}/v1`, model: 'stub-model' });

    stub.answer = 'empty';
    const empty = await testConnection('openai');
    expect(empty).toMatchObject({ ok: false, status: 200, error: 'The endpoint answered HTTP 200 without a completion' });

    stub.answer = 'echo-model';
    const echoed = await testConnection('openai');
    expect(echoed).toMatchObject({ ok: true, model: 'key=[redacted]' });
    expect(JSON.stringify(echoed)).not.toContain(KEY);
    stub.answer = 'completion';
  });

  it('keeps every other provider when one changes, and never puts the key in an error body', async () => {
    await put('deepseek', { apiKey: KEY });
    await put('openai', { apiKey: `${KEY}-second`, baseUrl: `${stub.url}/v1` });
    const both = await providers();
    expect(both.filter(({ configured }) => configured).map(({ id }) => id)).toEqual(['demo', 'deepseek', 'openai']);

    await put('deepseek', { apiKey: `${KEY}-replaced` });
    const after = await providers();
    expect(after.find(({ id }) => id === 'openai')).toMatchObject({ configured: true, hint: `••••${'second'.slice(-4)}` });
    const stored = JSON.parse(readFileSync(join(directory, 'secrets.json'), 'utf8')) as Record<string, { apiKey: string }>;
    expect(stored.openai?.apiKey).toBe(`${KEY}-second`);
    expect(stored.deepseek?.apiKey).toBe(`${KEY}-replaced`);

    for (const response of [
      await put('deepseek', { apiKey: '' }),
      await put('deepseek', { apiKey: KEY, model: 'x'.repeat(300) }),
      await put('nobody', { apiKey: KEY }),
      await fetch(`${server.url}/api/providers/deepseek/test/extra`, { method: 'POST' }),
    ]) {
      const body = await response.text();
      expect(response.status).toBeGreaterThanOrEqual(400);
      expect(body).not.toContain(KEY);
    }
    expect(await (await put('deepseek', { apiKey: KEY, configured: true })).json()).toEqual({ error: 'Unrecognized field in the request body' });
  });

  it('never writes the key to stdout or the console', async () => {
    const writes: string[] = [];
    const spies = [
      vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown) => { writes.push(String(chunk)); return true; }) as never),
      vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => { writes.push(args.map(String).join(' ')); }),
      vi.spyOn(console, 'info').mockImplementation((...args: unknown[]) => { writes.push(args.map(String).join(' ')); }),
      vi.spyOn(console, 'warn').mockImplementation((...args: unknown[]) => { writes.push(args.map(String).join(' ')); }),
      vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { writes.push(args.map(String).join(' ')); }),
    ];
    try {
      await put('openai', { apiKey: KEY, baseUrl: `${stub.url}/v1` });
      stub.accept = 'nope';
      await testConnection('openai');
    } finally {
      for (const spy of spies) spy.mockRestore();
    }
    expect(writes.join('\n')).not.toContain(KEY);
  });
});
