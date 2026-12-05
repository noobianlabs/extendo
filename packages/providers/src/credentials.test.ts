import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  CredentialStore, keyHint, normalizeBaseUrl, normalizeKey, normalizeModel, providerDefinition, providerInfos,
  resolveProvider, type StoredCredential,
} from './index.js';

let directory: string;

beforeEach(() => { directory = mkdtempSync(join(tmpdir(), 'extendo-credentials-')); });
afterEach(() => { rmSync(directory, { recursive: true, force: true }); });

const definition = (id: string) => providerDefinition(id)!;
const SECRET = 'sk-fixture-0123456789abcdef';

describe('the credential store', () => {
  it('writes a key to its own file at mode 0600 and reads it back', () => {
    const store = new CredentialStore(join(directory, 'home', 'secrets.json'));
    store.save('deepseek', { apiKey: SECRET, baseUrl: 'https://api.deepseek.com', model: 'deepseek-chat' });
    const file = join(directory, 'home', 'secrets.json');
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({ deepseek: { apiKey: SECRET } });
    expect(store.get('deepseek')?.apiKey).toBe(SECRET);
    expect(store.get('anthropic')).toBeUndefined();
  });

  it('keeps the other providers when one is replaced or removed', () => {
    const store = new CredentialStore(join(directory, 'secrets.json'));
    store.save('anthropic', { apiKey: 'sk-ant-fixture-1' });
    store.save('deepseek', { apiKey: SECRET });
    store.save('deepseek', { apiKey: 'sk-fixture-replaced-0123' });
    expect(store.get('anthropic')?.apiKey).toBe('sk-ant-fixture-1');
    expect(store.get('deepseek')?.apiKey).toBe('sk-fixture-replaced-0123');
    expect(store.remove('anthropic')).toBe(true);
    expect(store.remove('anthropic')).toBe(false);
    expect(store.read()).toEqual({ deepseek: expect.objectContaining({ apiKey: 'sk-fixture-replaced-0123' }) });
  });

  it('treats a missing or corrupt file as nothing stored rather than failing to boot', () => {
    const file = join(directory, 'secrets.json');
    expect(new CredentialStore(file).read()).toEqual({});
    writeFileSync(file, 'not json at all');
    expect(new CredentialStore(file).read()).toEqual({});
    writeFileSync(file, JSON.stringify({ deepseek: 'nonsense', openai: { apiKey: 'sk-ok' } }));
    expect(new CredentialStore(file).read()).toEqual({ openai: expect.objectContaining({ apiKey: 'sk-ok' }) });
  });
});

describe('a hand-edited key file', () => {
  const file = () => join(directory, 'secrets.json');

  it('drops an endpoint an adapter would refuse, so a bad file cannot stop the app booting', () => {
    writeFileSync(file(), JSON.stringify({ openai: { apiKey: SECRET, baseUrl: '::::', savedAt: '2026-12-04T00:00:00.000Z' } }), { mode: 0o600 });
    const stored = new CredentialStore(file()).read();
    expect(stored.openai).toMatchObject({ apiKey: SECRET });
    expect(stored.openai?.baseUrl).toBeUndefined();
    expect(providerInfos({}, stored).find(({ id }) => id === 'openai')).toMatchObject({
      configured: true, baseUrl: 'https://api.openai.com/v1',
    });
  });

  it('refuses to overwrite a file it cannot parse, and leaves every key in it alone', () => {
    writeFileSync(file(), '{ "deepseek": { "apiKey": "sk-kept-0123456789" }, }', { mode: 0o600 });
    const store = new CredentialStore(file());
    expect(store.read()).toEqual({});
    expect(() => store.save('openai', { apiKey: SECRET })).toThrow(/exists but it is not valid JSON; fix or delete it/);
    expect(() => store.remove('deepseek')).toThrow(/fix or delete it/);
    expect(readFileSync(file(), 'utf8')).toContain('sk-kept-0123456789');
  });

  it('fixes the permissions of a file it replaces', () => {
    writeFileSync(file(), '{}', { mode: 0o644 });
    chmodSync(file(), 0o644);
    new CredentialStore(file()).save('deepseek', { apiKey: SECRET });
    expect(statSync(file()).mode & 0o777).toBe(0o600);
  });
});

describe('resolving a provider', () => {
  it('trims an environment endpoint and model, so a stray newline is not read as a bad key', () => {
    const provider = resolveProvider(definition('openai'), {
      OPENAI_API_KEY: SECRET, OPENAI_BASE_URL: ' https://stub.test/v1 \n', OPENAI_MODEL: ' gpt-4o\n',
    }, undefined);
    expect(provider).toMatchObject({ configured: true, baseUrl: 'https://stub.test/v1', model: 'gpt-4o' });
  });

  it('reports a broken key file on every provider instead of showing rows as unconfigured', () => {
    const provider = resolveProvider(definition('deepseek'), {}, { apiKey: SECRET, savedAt: '' }, 'it is not valid JSON');
    expect(provider).toMatchObject({ configured: true, problem: expect.stringContaining('The provider key file it is not valid JSON') });
    expect(provider.problem).not.toContain(SECRET);
  });

  it('refuses to reach for an environment key that cannot be a header value', () => {
    const provider = resolveProvider(definition('openai'), { OPENAI_API_KEY: 'sk-bad\nHeader-Injection: 1' }, undefined);
    expect(provider).toMatchObject({ configured: false, problem: expect.stringContaining('OPENAI_API_KEY is set but is not a usable key') });
    expect(provider.apiKey).toBeUndefined();
    const withStored = resolveProvider(definition('openai'), { OPENAI_API_KEY: 'sk bad' }, { apiKey: SECRET, savedAt: '' });
    expect(withStored).toMatchObject({ configured: true, source: 'stored', apiKey: SECRET, problem: expect.stringContaining('stored key is used instead') });
  });

  const stored: StoredCredential = { apiKey: SECRET, baseUrl: 'https://stored.test/v1', model: 'stored-model', savedAt: '2026-12-04T00:00:00.000Z' };

  it('reports an unconfigured provider instead of inventing one', () => {
    const provider = resolveProvider(definition('deepseek'), {}, undefined);
    expect(provider).toMatchObject({ id: 'deepseek', configured: false, model: 'deepseek-chat', baseUrl: 'https://api.deepseek.com', env: 'DEEPSEEK_API_KEY' });
    expect(provider.apiKey).toBeUndefined();
    expect(provider.hint).toBeUndefined();
    expect(provider.source).toBeUndefined();
  });

  it('uses a stored key and reveals only its tail', () => {
    const provider = resolveProvider(definition('deepseek'), {}, stored);
    expect(provider).toMatchObject({ configured: true, source: 'stored', baseUrl: 'https://stored.test/v1', model: 'stored-model' });
    expect(provider.apiKey).toBe(SECRET);
    expect(provider.hint).toBe('••••cdef');
    expect(keyHint('short')).toBe('••••');
  });

  it('lets the environment win over a stored value, field by field', () => {
    const provider = resolveProvider(definition('openai'), {
      OPENAI_API_KEY: 'sk-environment-wins-9876', OPENAI_MODEL: 'env-model',
    }, stored);
    expect(provider).toMatchObject({ configured: true, source: 'environment', apiKey: 'sk-environment-wins-9876', model: 'env-model' });
    expect(provider.baseUrl).toBe('https://stored.test/v1');
    const both = resolveProvider(definition('openai'), { OPENAI_BASE_URL: 'https://env.test/v1' }, stored);
    expect(both.baseUrl).toBe('https://env.test/v1');
  });

  it('never hands a key to the public shape', () => {
    expect(providerInfos({}, { deepseek: stored })).toEqual([
      { id: 'demo', name: 'Demo', model: 'extendo-demo', configured: true, fields: { apiKey: false, baseUrl: false, model: false } },
      expect.objectContaining({ id: 'deepseek', configured: true, source: 'stored', hint: '••••cdef', env: 'DEEPSEEK_API_KEY' }),
      expect.objectContaining({ id: 'openai', configured: false }),
      expect.objectContaining({ id: 'anthropic', configured: false }),
    ]);
    expect(JSON.stringify(providerInfos({}, { deepseek: stored }))).not.toContain(SECRET);
  });
});

describe('validating what a person types', () => {
  it('accepts a key, a model, and an http endpoint without its trailing slash', () => {
    expect(normalizeKey(`  ${SECRET}\n`)).toBe(SECRET);
    expect(normalizeModel(' deepseek-reasoner ')).toBe('deepseek-reasoner');
    expect(normalizeBaseUrl('https://api.example.test/v1/')).toBe('https://api.example.test/v1');
    expect(normalizeBaseUrl('http://127.0.0.1:11434/v1')).toBe('http://127.0.0.1:11434/v1');
    expect(normalizeBaseUrl('')).toBe('');
  });

  it('refuses a key with whitespace and an endpoint that is not a plain http(s) URL', () => {
    expect(() => normalizeKey('sk with space')).toThrow(/spaces/);
    expect(() => normalizeKey('sk-key-with-\u2026')).toThrow(/printable ASCII/);
    expect(() => normalizeKey('   ')).toThrow(/Enter a key/);
    expect(() => normalizeBaseUrl('ftp://example.test')).toThrow(/http/);
    expect(() => normalizeBaseUrl('https://user:pass@example.test')).toThrow(/username or password/);
    expect(() => normalizeBaseUrl('not a url')).toThrow(/full base URL/);
  });
});
