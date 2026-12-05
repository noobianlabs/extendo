import { describe, expect, it } from 'vitest';
import { providerDefinition, resolveProvider } from './credentials.js';
import { testProvider } from './probe.js';

const SECRET = 'sk-fixture-0123456789abcdef';

function reasoning(id: string, env: NodeJS.ProcessEnv = {}, stored = { apiKey: SECRET }) {
  return resolveProvider(providerDefinition(id)!, env, { ...stored, savedAt: '2026-12-04T00:00:00.000Z' });
}

describe('test connection', () => {
  it('answers for the demo provider without a request and without a key', async () => {
    let called = false;
    const result = await testProvider(resolveProvider(providerDefinition('demo')!, {}, undefined), {
      fetch: (async () => { called = true; return new Response('{}'); }) as typeof globalThis.fetch,
    });
    expect(result).toEqual({ ok: true, model: 'extendo-demo', latencyMs: expect.any(Number) });
    expect(called).toBe(false);
  });

  it('says a provider has no key instead of sending an unauthenticated request', async () => {
    let called = false;
    const result = await testProvider(resolveProvider(providerDefinition('deepseek')!, {}, undefined), {
      fetch: (async () => { called = true; return new Response('{}'); }) as typeof globalThis.fetch,
    });
    expect(result).toMatchObject({ ok: false, error: 'DeepSeek has no key configured' });
    expect(called).toBe(false);
  });

  it('sends one minimal chat request and reports the model that answered', async () => {
    let clock = 1_000;
    const result = await testProvider(reasoning('openai', { OPENAI_BASE_URL: 'https://stub.test/v1/' }), {
      now: () => clock,
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        clock = 1_148;
        expect(String(url)).toBe('https://stub.test/v1/chat/completions');
        expect(init?.method).toBe('POST');
        expect(init?.redirect).toBe('error');
        expect(init?.headers).toEqual({
          authorization: `Bearer ${SECRET}`,
          'content-type': 'application/json',
        });
        expect(JSON.parse(String(init?.body))).toEqual({
          model: 'gpt-5-mini',
          messages: [{ role: 'user', content: 'ping' }],
          stream: false,
        });
        return new Response(JSON.stringify({ model: 'stub-model', choices: [{ message: { content: 'pong' } }] }), {
          status: 200, headers: { 'content-type': 'application/json' },
        });
      }) as typeof globalThis.fetch,
    });
    expect(result).toEqual({ ok: true, model: 'stub-model', latencyMs: 148 });
  });

  it('sends Anthropic its own message shape', async () => {
    const result = await testProvider(reasoning('anthropic'), {
      fetch: (async (url: string | URL | Request, init?: RequestInit) => {
        expect(String(url)).toBe('https://api.anthropic.com/v1/messages');
        expect(init?.headers).toEqual({
          'x-api-key': SECRET, 'anthropic-version': '2023-06-01', 'content-type': 'application/json',
        });
        expect(JSON.parse(String(init?.body))).toEqual({
          model: 'claude-sonnet-4-6', max_tokens: 1, messages: [{ role: 'user', content: 'ping' }],
        });
        return new Response(JSON.stringify({ model: 'claude-sonnet-4-6', content: [{ type: 'text', text: '.' }] }), { status: 200 });
      }) as typeof globalThis.fetch,
    });
    expect(result).toMatchObject({ ok: true, model: 'claude-sonnet-4-6' });
  });

  it('reports the provider refusal honestly and redacts the key from it', async () => {
    const result = await testProvider(reasoning('deepseek'), {
      fetch: (async () => new Response(JSON.stringify({
        error: { message: `Incorrect API key provided: ${SECRET}` },
      }), { status: 401 })) as typeof globalThis.fetch,
    });
    expect(result).toMatchObject({ ok: false, status: 401, error: 'Incorrect API key provided: [redacted]' });
    expect(JSON.stringify(result)).not.toContain(SECRET);
  });

  it('will not call a 200 a success unless a completion came back', async () => {
    const empty = await testProvider(reasoning('openai'), {
      fetch: (async () => new Response('{}', { status: 200 })) as typeof globalThis.fetch,
    });
    expect(empty).toMatchObject({ ok: false, status: 200, error: 'The endpoint answered HTTP 200 without a completion' });

    const noContent = await testProvider(reasoning('anthropic'), {
      fetch: (async () => new Response(JSON.stringify({ type: 'message', content: [] }), { status: 200 })) as typeof globalThis.fetch,
    });
    expect(noContent).toMatchObject({ ok: false, status: 200 });
  });

  it('repeats the provider’s own words when a 200 carries an error instead of a completion', async () => {
    const envelope = await testProvider(reasoning('openai'), {
      fetch: (async () => new Response(JSON.stringify({ error: { message: 'invalid authentication credentials' } }), { status: 200 })) as typeof globalThis.fetch,
    });
    expect(envelope).toMatchObject({ ok: false, status: 200, error: 'invalid authentication credentials' });

    const oversized = await testProvider(reasoning('openai'), {
      fetch: (async () => new Response(JSON.stringify({ model: 'm', choices: [{ message: { content: 'p'.repeat(90_000) } }] }), { status: 200 })) as typeof globalThis.fetch,
    });
    expect(oversized).toMatchObject({
      ok: false, status: 200,
      error: 'The endpoint answered HTTP 200 with more than 64 KB, so the answer could not be checked',
    });
  });

  it('redacts a key the endpoint echoes back as its model name, and bounds what it returns', async () => {
    const echoed = await testProvider(reasoning('openai'), {
      fetch: (async () => new Response(JSON.stringify({
        model: `key=${SECRET}`, choices: [{ message: { content: 'pong' } }],
      }), { status: 200 })) as typeof globalThis.fetch,
    });
    expect(echoed).toMatchObject({ ok: true, model: 'key=[redacted]' });
    expect(JSON.stringify(echoed)).not.toContain(SECRET);

    const long = await testProvider(reasoning('openai'), {
      fetch: (async () => new Response(JSON.stringify({
        model: 'm'.repeat(2_000), choices: [{ message: { content: 'pong' } }],
      }), { status: 200 })) as typeof globalThis.fetch,
    });
    expect(long.ok).toBe(true);
    expect((long.model ?? '').length).toBeLessThanOrEqual(300);

    const oversized = await testProvider(reasoning('openai'), {
      fetch: (async () => new Response(JSON.stringify({
        model: 'stub-model-1', choices: [{ message: { content: 'p'.repeat(200_000) } }],
      }), { status: 200 })) as typeof globalThis.fetch,
    });
    expect(oversized).toMatchObject({ ok: false, status: 200 });

    const flood = await testProvider(reasoning('openai'), {
      fetch: (async () => new Response('x'.repeat(8_000_000), { status: 502 })) as typeof globalThis.fetch,
    });
    expect(flood).toMatchObject({ ok: false, status: 502, error: 'The provider answered HTTP 502' });
  });

  it('reports a status even when the body is not JSON, and a network failure without throwing', async () => {
    const html = await testProvider(reasoning('openai'), {
      fetch: (async () => new Response('<html>gateway</html>', { status: 502 })) as typeof globalThis.fetch,
    });
    expect(html).toMatchObject({ ok: false, status: 502, error: 'The provider answered HTTP 502' });

    const offline = await testProvider(reasoning('openai'), {
      fetch: (async () => { throw new TypeError('fetch failed', { cause: new Error('getaddrinfo ENOTFOUND stub.test') }); }) as typeof globalThis.fetch,
    });
    expect(offline).toMatchObject({ ok: false, error: 'fetch failed: getaddrinfo ENOTFOUND stub.test' });

    const timeout = await testProvider(reasoning('openai'), {
      fetch: (async () => { throw Object.assign(new Error('timed out'), { name: 'TimeoutError' }); }) as typeof globalThis.fetch,
      timeoutMs: 5_000,
    });
    expect(timeout).toMatchObject({ ok: false, error: 'No answer within 5s' });
  });
});
