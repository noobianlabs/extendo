import type { ProviderTest } from '@extendo/contracts';
import type { ResolvedProvider } from './credentials.js';

export interface ProbeOptions {
  fetch?: typeof globalThis.fetch;
  signal?: AbortSignal;
  timeoutMs?: number;
  now?: () => number;
}

const ANTHROPIC_ENDPOINT = 'https://api.anthropic.com/v1/messages';
/** Enough for any provider's error envelope and a small completion; the rest is not read. */
const MAX_BODY = 64 * 1024;
const MAX_MESSAGE = 300;

function text(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

/** The provider's own words about a refusal, from the shapes chat and messages APIs use. */
function failureMessage(body: unknown, status: number): string {
  if (body && typeof body === 'object') {
    const record = body as Record<string, unknown>;
    const error = record.error;
    const nested = error && typeof error === 'object' ? text((error as Record<string, unknown>).message) : text(error);
    const direct = text(record.message) ?? text(record.detail);
    const message = nested ?? direct;
    if (message) return message;
  }
  return `The provider answered HTTP ${status}`;
}

function redact(value: string, key: string | undefined): string {
  const trimmed = key ? value.split(key).join('[redacted]') : value;
  return trimmed.length > MAX_MESSAGE ? `${trimmed.slice(0, MAX_MESSAGE - 1)}…` : trimmed;
}

function networkMessage(error: unknown, timeoutMs: number): string {
  if (error instanceof Error) {
    if (error.name === 'TimeoutError' || error.name === 'AbortError') return `No answer within ${Math.round(timeoutMs / 1000)}s`;
    const cause = error.cause instanceof Error ? error.cause.message : undefined;
    return cause ? `${error.message}: ${cause}` : error.message;
  }
  return String(error);
}

/** Reads at most `MAX_BODY`, so a misbehaving endpoint cannot make this route buffer its whole answer. */
async function readBody(response: Response): Promise<string> {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let body = '';
  let size = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      body += decoder.decode(next.value, { stream: true });
      if (size >= MAX_BODY) break;
    }
    body += decoder.decode();
  } finally {
    try { await reader.cancel(); } catch {}
    reader.releaseLock();
  }
  return body.slice(0, MAX_BODY);
}

/** A 2xx only counts if it carries the completion the endpoint was asked for. */
function completed(anthropic: boolean, body: unknown): boolean {
  if (!body || typeof body !== 'object') return false;
  const record = body as Record<string, unknown>;
  if (anthropic) return Array.isArray(record.content) && record.content.length > 0;
  return Array.isArray(record.choices) && record.choices.length > 0;
}

/**
 * One real, minimal request to the provider, and exactly what came back: the model that answered and
 * how long the round trip took, or the HTTP status and the provider's own error text. Nothing here
 * invents a success — a 200 without a completion is a failure — and the key is redacted out of anything
 * the provider echoes back, including the model name it reports.
 */
export async function testProvider(provider: ResolvedProvider, options: ProbeOptions = {}): Promise<ProviderTest> {
  const now = options.now ?? Date.now;
  const started = now();
  const elapsed = () => Math.max(0, Math.round(now() - started));
  if (provider.id === 'demo') return { ok: true, model: provider.model, latencyMs: elapsed() };
  if (!provider.apiKey) {
    return { ok: false, latencyMs: elapsed(), error: provider.problem ?? `${provider.name} has no key configured` };
  }
  const timeoutMs = options.timeoutMs ?? 20_000;
  const timeout = AbortSignal.timeout(timeoutMs);
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
  const request = options.fetch ?? globalThis.fetch;
  const anthropic = provider.id === 'anthropic';
  try {
    const endpoint = anthropic ? ANTHROPIC_ENDPOINT : `${(provider.baseUrl ?? '').replace(/\/+$/, '')}/chat/completions`;
    const response = await request(endpoint, {
      method: 'POST',
      redirect: 'error',
      signal,
      headers: anthropic
        ? { 'x-api-key': provider.apiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' }
        : { authorization: `Bearer ${provider.apiKey}`, 'content-type': 'application/json' },
      body: JSON.stringify(anthropic
        ? { model: provider.model, max_tokens: 1, messages: [{ role: 'user', content: 'ping' }] }
        : { model: provider.model, messages: [{ role: 'user', content: 'ping' }], stream: false }),
    });
    const raw = await readBody(response);
    let body: unknown;
    try { body = JSON.parse(raw); }
    catch { body = raw.trim().slice(0, MAX_MESSAGE); }
    if (!response.ok) {
      return {
        ok: false, status: response.status, latencyMs: elapsed(),
        error: redact(failureMessage(body, response.status), provider.apiKey),
      };
    }
    if (!completed(anthropic, body)) {
      return {
        ok: false, status: response.status, latencyMs: elapsed(),
        error: redact(`The endpoint answered HTTP ${response.status} without a completion`, provider.apiKey),
      };
    }
    const answered = body && typeof body === 'object' ? text((body as Record<string, unknown>).model) : undefined;
    return {
      ok: true,
      ...(answered ? { model: redact(answered, provider.apiKey) } : {}),
      latencyMs: elapsed(),
    };
  } catch (error) {
    return { ok: false, latencyMs: elapsed(), error: redact(networkMessage(error, timeoutMs), provider.apiKey) };
  }
}
