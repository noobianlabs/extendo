import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import type { ProviderInfo } from '@extendo/contracts';

export type ChatProviderId = 'anthropic' | 'openai' | 'deepseek';
export type ProviderId = 'demo' | ChatProviderId;

/** What the app keeps for one provider in its own home. Every field but `savedAt` is optional. */
export interface StoredCredential {
  apiKey?: string;
  baseUrl?: string;
  model?: string;
  savedAt: string;
}

export interface ProviderDefinition {
  id: ProviderId;
  name: string;
  /** The model this provider uses when nobody picks another one. */
  model: string;
  /** The endpoint the adapter posts to when nothing overrides it. */
  baseUrl?: string;
  /** The environment variables that win over anything stored. */
  env: { key?: string; baseUrl?: string; model?: string };
  accepts: { apiKey: boolean; baseUrl: boolean; model: boolean };
}

/**
 * Every provider the app can talk to, in the order the panel lists them. Demo comes first because a
 * person with no key configured should meet the thing that already works, and DeepSeek next because
 * it is the one most likely to be brought.
 */
export const providerDefinitions: readonly ProviderDefinition[] = [
  {
    id: 'demo', name: 'Demo', model: 'extendo-demo',
    env: {}, accepts: { apiKey: false, baseUrl: false, model: false },
  },
  {
    id: 'deepseek', name: 'DeepSeek', model: 'deepseek-chat', baseUrl: 'https://api.deepseek.com',
    env: { key: 'DEEPSEEK_API_KEY', baseUrl: 'DEEPSEEK_BASE_URL', model: 'DEEPSEEK_MODEL' },
    accepts: { apiKey: true, baseUrl: true, model: true },
  },
  {
    id: 'openai', name: 'OpenAI compatible', model: 'gpt-5-mini', baseUrl: 'https://api.openai.com/v1',
    env: { key: 'OPENAI_API_KEY', baseUrl: 'OPENAI_BASE_URL', model: 'OPENAI_MODEL' },
    accepts: { apiKey: true, baseUrl: true, model: true },
  },
  {
    id: 'anthropic', name: 'Anthropic', model: 'claude-sonnet-4-6', baseUrl: 'https://api.anthropic.com/v1',
    env: { key: 'ANTHROPIC_API_KEY', model: 'ANTHROPIC_MODEL' },
    accepts: { apiKey: true, baseUrl: false, model: true },
  },
];

export function providerDefinition(id: string): ProviderDefinition | undefined {
  return providerDefinitions.find((definition) => definition.id === id);
}

export function isChatProvider(id: string): id is ChatProviderId {
  return providerDefinitions.some((definition) => definition.id === id && definition.accepts.apiKey);
}

/**
 * A resolved provider: the public shape plus the key it would send. This object never leaves the
 * server — `publicInfo` is the only thing that may cross the API boundary.
 */
export interface ResolvedProvider extends ProviderInfo {
  apiKey?: string;
}

/** The tail of a key, and only a tail: a short key gets nothing back. */
export function keyHint(key: string): string {
  const trimmed = key.trim();
  return trimmed.length >= 12 ? `••••${trimmed.slice(-4)}` : '••••';
}

export function publicInfo({ apiKey: _apiKey, ...info }: ResolvedProvider): ProviderInfo {
  return info;
}

function environment(env: NodeJS.ProcessEnv, name: string | undefined): string | undefined {
  const value = name ? env[name] : undefined;
  return value && value.trim() ? value : undefined;
}

function usable(value: string): boolean {
  try { normalizeKey(value); return true; }
  catch { return false; }
}

/** A key that is not printable ASCII cannot be a header value, whatever the provider would accept. */
function printableAscii(value: string): boolean {
  return /^[\x20-\x7e]+$/.test(value.trim());
}

/**
 * The environment wins over the stored value, field by field. An environment key that cannot be a
 * header value is reported as a problem and never reached for by an adapter, so it cannot surface in
 * a transport error either. An environment value is trimmed like a stored one, because `OPENAI_MODEL=$(cat f)`
 * carries its newline into the request and would read as a bad key later.
 */
export function resolveProvider(
  definition: ProviderDefinition,
  env: NodeJS.ProcessEnv = {},
  stored: StoredCredential | undefined = undefined,
  broken: string | undefined = undefined,
): ResolvedProvider {
  if (!definition.accepts.apiKey) {
    return { id: definition.id, name: definition.name, model: definition.model, configured: true, fields: definition.accepts };
  }
  const fromEnvironment = environment(env, definition.env.key);
  const envUsable = fromEnvironment ? usable(fromEnvironment) : false;
  const storedKey = stored?.apiKey?.trim() || undefined;
  const apiKey = envUsable ? fromEnvironment!.trim() : storedKey;
  const baseUrl = definition.accepts.baseUrl
    ? environment(env, definition.env.baseUrl)?.trim() ?? (stored?.baseUrl?.trim() || undefined) ?? definition.baseUrl
    : undefined;
  const model = environment(env, definition.env.model)?.trim() ?? (stored?.model?.trim() || undefined) ?? definition.model;
  const problem = broken
    ? `The provider key file ${broken}; fix or delete it, and any key stored in it will be used again.`
    : fromEnvironment && !envUsable
      ? `${definition.env.key} is set but is not a usable key (it carries whitespace or control characters)`
        + (storedKey ? '; the stored key is used instead' : '')
      : undefined;
  return {
    id: definition.id,
    name: definition.name,
    model,
    configured: Boolean(apiKey),
    ...(apiKey ? { source: envUsable ? 'environment' as const : 'stored' as const, hint: keyHint(apiKey) } : {}),
    ...(baseUrl ? { baseUrl } : {}),
    fields: definition.accepts,
    ...(definition.env.key ? { env: definition.env.key } : {}),
    ...(problem ? { problem } : {}),
    ...(apiKey ? { apiKey } : {}),
  };
}

export function resolveProviders(
  env: NodeJS.ProcessEnv = {},
  stored: Record<string, StoredCredential> = {},
  broken: string | undefined = undefined,
): ResolvedProvider[] {
  return providerDefinitions.map((definition) => resolveProvider(definition, env, stored[definition.id], broken));
}

/** A key as typed: no surrounding whitespace, nothing that would break an authorization header. */
export function normalizeKey(value: string): string {
  const key = value.trim();
  if (!key) throw new Error('Enter a key');
  if (key.length > 512) throw new Error('That key is too long');
  if (/[\s\u0000-\u001f\u007f]/.test(key)) throw new Error('A key cannot contain spaces or control characters');
  if (!printableAscii(key)) throw new Error('A key must be printable ASCII');
  return key;
}

/** The endpoint as the request will use it: http(s), no credentials in the URL, no trailing slash. */
export function normalizeBaseUrl(value: string): string {
  const raw = value.trim();
  if (!raw) return '';
  let url: URL;
  try { url = new URL(raw); }
  catch { throw new Error('Enter a full base URL, such as https://api.example.com/v1'); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error('The base URL must start with http:// or https://');
  if (url.username || url.password) throw new Error('The base URL cannot carry a username or password');
  if (url.search || url.hash) throw new Error('The base URL cannot carry a query or a fragment');
  const path = url.pathname.replace(/\/+$/, '');
  const normalized = `${url.origin}${path}`;
  if (normalized.length > 2048) throw new Error('That base URL is too long');
  return normalized;
}

export function normalizeModel(value: string): string {
  const model = value.trim();
  if (!model) return '';
  if (model.length > 256) throw new Error('That model identifier is too long');
  if (/[\u0000-\u001f\u007f]/.test(model)) throw new Error('A model identifier cannot contain control characters');
  return model;
}

export interface StoredStore {
  read(): Record<string, StoredCredential>;
}

interface Loaded {
  stored: Record<string, StoredCredential>;
  /** The file exists but cannot be trusted: only a person can fix it, and nothing may overwrite it. */
  broken?: string;
}

/**
 * Provider credentials in the app's own home. The file is written atomically at mode 0600, holds
 * every provider's key, and is read by the server; no route, log or response ever reads it back out.
 */
export class CredentialStore implements StoredStore {
  constructor(readonly file: string) {}

  /**
   * A file that cannot be read or parsed yields nothing usable, and every stored field is re-validated
   * on the way out: a hand-edited endpoint that an adapter would refuse must not reach one, or the app
   * could fail to boot behind a panel that is meant to fix exactly this.
   */
  private load(): Loaded {
    let raw: string;
    try { raw = readFileSync(this.file, 'utf8'); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { stored: {} };
      return { stored: {}, broken: 'it could not be read' };
    }
    let parsed: unknown;
    try { parsed = JSON.parse(raw); }
    catch { return { stored: {}, broken: 'it is not valid JSON' }; }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { stored: {}, broken: 'it is not a JSON object' };
    const stored: Record<string, StoredCredential> = {};
    for (const [id, value] of Object.entries(parsed as Record<string, unknown>)) {
      if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
      const record = value as Record<string, unknown>;
      const field = (key: string) => typeof record[key] === 'string' && record[key] ? record[key] as string : undefined;
      const entry: StoredCredential = { savedAt: typeof record.savedAt === 'string' ? record.savedAt : new Date(0).toISOString() };
      const apiKey = field('apiKey');
      const baseUrl = field('baseUrl');
      const model = field('model');
      if (apiKey && usable(apiKey)) entry.apiKey = apiKey;
      if (baseUrl) {
        try { const normalized = normalizeBaseUrl(baseUrl); if (normalized) entry.baseUrl = normalized; }
        catch {}
      }
      if (model) {
        try { const normalized = normalizeModel(model); if (normalized) entry.model = normalized; }
        catch {}
      }
      stored[id] = entry;
    }
    return { stored };
  }

  read(): Record<string, StoredCredential> {
    return this.load().stored;
  }

  /** Why the file cannot be trusted, when it cannot: the panel says so instead of showing empty rows. */
  broken(): string | undefined {
    return this.load().broken;
  }

  get(id: string): StoredCredential | undefined {
    return this.read()[id];
  }

  save(id: string, credential: Omit<StoredCredential, 'savedAt'>): StoredCredential {
    const stored = this.writable();
    const entry: StoredCredential = { ...credential, savedAt: new Date().toISOString() };
    stored[id] = entry;
    this.write(stored);
    return entry;
  }

  remove(id: string): boolean {
    const stored = this.writable();
    if (!(id in stored)) return false;
    delete stored[id];
    this.write(stored);
    return true;
  }

  /** A file that exists but cannot be parsed must not be overwritten: that would destroy every key in it. */
  private writable(): Record<string, StoredCredential> {
    const loaded = this.load();
    if (loaded.broken) throw new Error(`The provider key file ${this.file} exists but ${loaded.broken}; fix or delete it before saving a key`);
    return loaded.stored;
  }

  private write(stored: Record<string, StoredCredential>): void {
    mkdirSync(dirname(this.file), { recursive: true, mode: 0o700 });
    const temporary = `${this.file}.${randomUUID()}.tmp`;
    try {
      const descriptor = openSync(temporary, 'wx', 0o600);
      try {
        writeFileSync(descriptor, JSON.stringify(stored, null, 2) + '\n');
        fsyncSync(descriptor);
      } finally { closeSync(descriptor); }
      renameSync(temporary, this.file);
    } finally {
      rmSync(temporary, { force: true });
    }
  }
}
