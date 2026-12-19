import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { cors } from 'hono/cors';
import { HTTPException } from 'hono/http-exception';
import { z } from 'zod';
import { decideOrigin, isAllowedOrigin, resolveOriginPolicy, type OriginPolicy } from './origin.js';
import type { Runtime } from './runtime.js';
import { CODEX } from './codex.js';

const providerId = z.string().trim().min(1).max(64);
const keyInput = z.object({
  apiKey: z.string().min(1).max(512).optional(),
  baseUrl: z.string().max(2048).optional(),
  model: z.string().max(256).optional(),
}).strict();

async function body<T>(read: () => Promise<unknown>, schema: z.ZodType<T>): Promise<T> {
  let value: unknown;
  try { value = await read(); }
  catch { throw new HTTPException(400, { message: 'Expected a JSON request body' }); }
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    // An unrecognised field name is echoed verbatim by zod, and a field name could be anything typed
    // into it; the person only needs to know a field they sent is not one this route accepts.
    const detail = issue
      ? issue.code === 'unrecognized_keys' ? 'Unrecognized field in the request body' : [issue.path.join('.'), issue.message].filter(Boolean).join(': ')
      : '';
    throw new HTTPException(400, { message: detail || 'Invalid request' });
  }
  return parsed.data;
}

export interface ProviderApiOptions {
  origin?: OriginPolicy;
}

/**
 * The Providers panel's HTTP surface. Every route answers with the public provider list — id, name,
 * model, configured state, where the key came from, and the tail the server chose to reveal. No route
 * accepts a key back, echoes one, or returns one; the key exists in the request body once, on the way
 * into the store, and nowhere after that.
 */
export function createProviderApp(runtime: Runtime, options: ProviderApiOptions = {}): Hono {
  const app = new Hono();
  const policy = options.origin ?? resolveOriginPolicy();
  const { providerConfig } = runtime;

  app.use('*', async (c, next) => {
    const decision = decideOrigin({
      host: c.req.header('host') ?? new URL(c.req.url).host,
      origin: c.req.header('origin'),
      'x-forwarded-host': c.req.header('x-forwarded-host'),
      'x-forwarded-proto': c.req.header('x-forwarded-proto'),
    }, policy);
    if (!decision.allowed) return c.json({ error: 'This Extendo server does not accept requests from that origin' }, 403);
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('Referrer-Policy', 'no-referrer');
    c.header('X-Frame-Options', 'DENY');
    c.header('Cache-Control', 'no-store');
    await next();
  });
  app.use('*', cors({ origin: (origin) => isAllowedOrigin(origin, policy) ? origin : null, allowMethods: ['GET', 'PUT', 'DELETE', 'POST', 'OPTIONS'], allowHeaders: ['Content-Type'] }));
  app.use('*', bodyLimit({
    maxSize: 32 * 1024,
    onError: (c) => c.json({ error: 'Request body is too large' }, 413),
  }));
  app.onError((error, c) => {
    if (error instanceof HTTPException) return c.json({ error: error.message }, error.status);
    const message = error instanceof Error ? error.message : 'Extendo could not complete the request';
    return c.json({ error: message }, message.startsWith('Unknown provider') ? 404 : 400);
  });

  function provider(value: string | undefined): string {
    const parsed = providerId.safeParse(value);
    if (!parsed.success) throw new HTTPException(400, { message: 'Invalid provider' });
    if (!runtime.providers().some((info) => info.id === parsed.data)) throw new HTTPException(404, { message: 'Unknown provider' });
    return parsed.data;
  }

  app.get('/api/providers', (c) => c.json(runtime.providers()));

  app.put('/api/providers/:id', async (c) => {
    const target = provider(c.req.param('id'));
    if (target === CODEX) throw new HTTPException(400, { message: 'Manage Codex authentication in the Codex CLI.' });
    const input = await body(() => c.req.json(), keyInput);
    providerConfig.save(target, input);
    return c.json(runtime.providers());
  });

  app.delete('/api/providers/:id', (c) => {
    const target = provider(c.req.param('id'));
    if (target === CODEX) throw new HTTPException(400, { message: 'Manage Codex authentication in the Codex CLI.' });
    providerConfig.remove(target);
    return c.json(runtime.providers());
  });

  /** One real request to the provider, using the key that is already configured. */
  app.post('/api/providers/:id/test', async (c) => {
    const target = provider(c.req.param('id'));
    if (target === CODEX && runtime.codex) return c.json(await runtime.codex.test());
    return c.json(await providerConfig.test(target));
  });

  app.all('/api/providers/*', (c) => c.json({ error: 'Unknown API route' }, 404));
  return app;
}
