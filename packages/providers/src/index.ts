import type { Plugin, Provider, ProviderInfo, ProviderTest, Registry } from '@extendo/contracts';
import { anthropicProvider } from './anthropic.js';
import {
  isChatProvider, normalizeBaseUrl, normalizeKey, normalizeModel, providerDefinition, providerDefinitions,
  publicInfo, resolveProvider, resolveProviders,
  type ChatProviderId, type ResolvedProvider, type StoredCredential, type StoredStore,
} from './credentials.js';
import { demoProvider } from './demo.js';
import { deepSeekProvider, openAIProvider } from './openai.js';
import { testProvider } from './probe.js';
export * from './anthropic.js';
export * from './credentials.js';
export * from './demo.js';
export * from './openai.js';
export * from './probe.js';

export const acpProvider: Provider = {
  id: 'acp',
  async *stream() { throw new Error('ACP is not implemented in v0.1'); },
};

export function providerInfos(env: NodeJS.ProcessEnv = process.env, stored: Record<string, StoredCredential> = {}): ProviderInfo[] {
  return resolveProviders(env, stored).map(publicInfo);
}

/** A key, endpoint or model the person typed into the Providers panel. An omitted field is unchanged. */
export interface ProviderInput {
  apiKey?: string;
  baseUrl?: string;
  model?: string;
}

export interface ProviderConfig {
  /** Every provider with its configured state. Never carries a key. */
  list(): ProviderInfo[];
  /** One provider with the key its adapter would send. Server-side only. */
  resolve(id: string): ResolvedProvider;
  save(id: string, input: ProviderInput): ProviderInfo[];
  remove(id: string): ProviderInfo[];
  test(id: string, signal?: AbortSignal): Promise<ProviderTest>;
}

export interface CredentialSink extends StoredStore {
  get(id: string): StoredCredential | undefined;
  save(id: string, credential: Omit<StoredCredential, 'savedAt'>): StoredCredential;
  remove(id: string): boolean;
}

export interface ProvidersOptions {
  env?: NodeJS.ProcessEnv;
  /** Where a key typed in the app is kept. Without one the panel can only report the environment. */
  store?: CredentialSink;
  fetch?: typeof globalThis.fetch;
}

/** A demo turn normally streams quickly; a scripted run can slow it to steer a turn while it runs. */
function demoDelay(env: NodeJS.ProcessEnv): { delay?: number } {
  const value = Number(env.EXTENDO_DEMO_DELAY ?? '');
  return Number.isFinite(value) && value > 0 ? { delay: value } : {};
}

export function providersPlugin(options: ProvidersOptions = {}): Plugin {
  const env = options.env ?? process.env;
  return {
    name: 'providers',
    apply(ctx) {
      const registry = ctx.get<Registry<Provider>>('providers');
      registry.register(ctx, 'demo', demoProvider(demoDelay(env)));

      const disposers = new Map<ChatProviderId, () => void>();

      function resolve(id: string): ResolvedProvider {
        const definition = providerDefinition(id);
        if (!definition) throw new Error('Unknown provider');
        return resolveProvider(definition, env, options.store?.get(id));
      }

      function adapter(provider: ResolvedProvider): Provider | undefined {
        if (!provider.apiKey) return undefined;
        switch (provider.id) {
          case 'anthropic': return anthropicProvider({ apiKey: provider.apiKey, fetch: options.fetch });
          case 'openai': return openAIProvider({ apiKey: provider.apiKey, baseUrl: provider.baseUrl, fetch: options.fetch });
          case 'deepseek': return deepSeekProvider({ apiKey: provider.apiKey, baseUrl: provider.baseUrl, fetch: options.fetch });
          default: return undefined;
        }
      }

      /** Reconciles the registry with what is configured now: a new key mounts, a removed one unmounts. */
      function sync(): void {
        for (const definition of providerDefinitions) {
          if (!isChatProvider(definition.id)) continue;
          disposers.get(definition.id)?.();
          disposers.delete(definition.id);
          let provider: Provider | undefined;
          try { provider = adapter(resolve(definition.id)); }
          catch (error) {
            ctx.logger.warn(`provider ${definition.id} could not be prepared: ${error instanceof Error ? error.message : String(error)}`);
            continue;
          }
          if (!provider) continue;
          disposers.set(provider.id as ChatProviderId, registry.register(ctx, provider.id, provider));
          ctx.emit('llm/register', { id: provider.id });
        }
      }

      const list = () => resolveProviders(env, options.store?.read() ?? {}).map(publicInfo);

      const config: ProviderConfig = {
        list,
        resolve,
        save(id, input) {
          const definition = providerDefinition(id);
          if (!definition) throw new Error('Unknown provider');
          if (!definition.accepts.apiKey) throw new Error(`${definition.name} needs no key`);
          if (!options.store) throw new Error('This Extendo server has nowhere to keep a key');
          const record: Omit<StoredCredential, 'savedAt'> = { ...options.store.get(id) };
          delete (record as Partial<StoredCredential>).savedAt;
          if (input.apiKey !== undefined) record.apiKey = normalizeKey(input.apiKey);
          if (input.baseUrl !== undefined) {
            if (!definition.accepts.baseUrl) throw new Error(`${definition.name} has no base URL to set`);
            const baseUrl = normalizeBaseUrl(input.baseUrl);
            if (baseUrl) record.baseUrl = baseUrl;
            else delete record.baseUrl;
          }
          if (input.model !== undefined) {
            const model = normalizeModel(input.model);
            if (model) record.model = model;
            else delete record.model;
          }
          if (!record.apiKey) throw new Error('Enter a key');
          options.store.save(id, record);
          sync();
          return list();
        },
        remove(id) {
          if (!providerDefinition(id)) throw new Error('Unknown provider');
          const existing = options.store?.get(id);
          if (existing && (existing.baseUrl || existing.model)) {
            options.store?.save(id, {
              ...(existing.baseUrl ? { baseUrl: existing.baseUrl } : {}),
              ...(existing.model ? { model: existing.model } : {}),
            });
          } else {
            options.store?.remove(id);
          }
          sync();
          return list();
        },
        test(id, signal) {
          return testProvider(resolve(id), { fetch: options.fetch, signal });
        },
      };

      sync();
      ctx.provide('provider-config', config);
    },
  };
}
