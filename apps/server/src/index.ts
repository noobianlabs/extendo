import { existsSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getRequestListener } from '@hono/node-server';
import { createCrewApp } from './crewApi.js';
import { createExtensionApp } from './extensionApi.js';
import { createSourceApp } from './gitApi.js';
import { createHttpApp, type HttpOptions } from './http.js';
import { createProviderApp } from './providerApi.js';
import { resolveOriginPolicy } from './origin.js';
import { createRuntime, type Runtime, type RuntimeOptions } from './runtime.js';
import { attachRpc } from './ws.js';

export * from './runtime.js';
export { createHttpApp } from './http.js';
export { createProviderApp } from './providerApi.js';
export * from './origin.js';

export interface ServerOptions extends RuntimeOptions, HttpOptions {
  port?: number;
}

export interface ExtendoServer {
  url: string;
  runtime: Runtime;
  close(): Promise<void>;
}

async function listen(server: Server, port: number): Promise<void> {
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
}

export async function startServer(options: ServerOptions = {}): Promise<ExtendoServer> {
  const runtime = await createRuntime({ ...options, mode: 'web' });
  const candidates = [resolve('apps/web/dist'), fileURLToPath(new URL('../../web/dist', import.meta.url))];
  const webRoot = options.webRoot ?? candidates.find((candidate) => existsSync(resolve(candidate, 'index.html')));
  const policy = resolveOriginPolicy(options);
  const app = createHttpApp(runtime, { ...options, webRoot, origin: policy });
  const plugins = createExtensionApp(runtime.extensions, { origin: policy });
  const source = createSourceApp(runtime, { origin: policy, git: runtime.git });
  const crew = createCrewApp(runtime, { origin: policy });
  const providers = createProviderApp(runtime, { origin: policy });
  const server = createServer(getRequestListener((request) => {
    const { pathname } = new URL(request.url);
    if (pathname === '/api/extensions' || pathname.startsWith('/api/extensions/')) return plugins.fetch(request);
    if (pathname === '/api/git' || pathname.startsWith('/api/git/')) return source.fetch(request);
    if (pathname === '/api/crew' || pathname.startsWith('/api/crew/')) return crew.fetch(request);
    if (pathname === '/api/providers' || pathname.startsWith('/api/providers/')) return providers.fetch(request);
    if (request.method === 'DELETE' && /^\/api\/threads\/[^/]+$/.test(pathname)) return source.fetch(request);
    return app.fetch(request);
  }));
  let closeRpc: (() => Promise<void>) | undefined;
  try {
    closeRpc = attachRpc(server, runtime, policy);
    await listen(server, options.port ?? 4310);
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Could not determine the HTTP listener port');
    let closing: Promise<void> | undefined;
    return {
      url: `http://127.0.0.1:${address.port}`,
      runtime,
      close() {
        closing ??= (async () => {
          await closeRpc?.();
          await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
          await runtime.close();
        })();
        return closing;
      },
    };
  } catch (error) {
    if (server.listening) server.close();
    await closeRpc?.();
    await runtime.close();
    throw error;
  }
}
