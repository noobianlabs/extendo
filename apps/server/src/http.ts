import { Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { cors } from 'hono/cors';
import { HTTPException } from 'hono/http-exception';
import { serveStatic } from '@hono/node-server/serve-static';
import { z } from 'zod';
import type { Runtime } from './runtime.js';
import { renderPreview } from './preview.js';
import { decideOrigin, describeOrigin, isAllowedOrigin, resolveOriginPolicy, type OriginPolicy } from './origin.js';

const selection = z.string().trim().min(1).max(256);
const title = z.string().trim().min(1).max(240);
const projectInput = z.object({ path: z.string().trim().min(1).max(4096), name: title.optional() });
const threadInput = z.object({
  projectId: selection.optional(), title: title.optional(), provider: selection.optional(), model: selection.optional(),
  role: z.enum(['standalone', 'captain']).optional(),
  expectedBranch: z.string().min(1).optional(), requestId: z.string().uuid().optional(),
});
const settingsInput = z.object({ provider: selection, model: selection.optional() });

async function body<T>(read: () => Promise<unknown>, schema: z.ZodType<T>): Promise<T> {
  let value: unknown;
  try { value = await read(); }
  catch { throw new HTTPException(400, { message: 'Expected a JSON request body' }); }
  const parsed = schema.safeParse(value);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new HTTPException(400, { message: issue ? `${issue.path.join('.')}: ${issue.message}` : 'Invalid request' });
  }
  return parsed.data;
}

export interface HttpOptions {
  webRoot?: string;
  devOrigins?: string[];
  allowedOrigins?: string[];
  trustProxy?: boolean;
  env?: NodeJS.ProcessEnv;
  origin?: OriginPolicy;
}

export function createHttpApp(runtime: Runtime, options: HttpOptions = {}): Hono {
  const app = new Hono();
  const { workspace, sessions } = runtime;
  const captainBase = async (path: string) => {
    try { return await runtime.git.baseBranch(path); }
    catch {
      throw new HTTPException(400, { message: 'Check out a local Git branch with a first commit, or start a standalone thread.' });
    }
  };
  const policy = options.origin ?? resolveOriginPolicy(options);

  app.use('*', async (c, next) => {
    const decision = decideOrigin({
      host: c.req.header('host') ?? new URL(c.req.url).host,
      origin: c.req.header('origin'),
      'x-forwarded-host': c.req.header('x-forwarded-host'),
      'x-forwarded-proto': c.req.header('x-forwarded-proto'),
    }, policy);
    if (!decision.allowed) {
      runtime.ctx.logger.debug(`Rejected ${c.req.method} ${c.req.path} from ${describeOrigin(decision)}`);
      return c.json({ error: 'This Extendo server does not accept requests from that origin' }, 403);
    }
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('Referrer-Policy', 'no-referrer');
    c.header('X-Frame-Options', 'DENY');
    await next();
  });
  app.use('/api/*', cors({ origin: (origin) => isAllowedOrigin(origin, policy) ? origin : null, allowMethods: ['GET', 'POST', 'PUT', 'OPTIONS'], allowHeaders: ['Content-Type'] }));
  app.use('/api/*', bodyLimit({
    maxSize: 512 * 1024,
    onError: (c) => c.json({ error: 'Request body is too large' }, 413),
  }));
  app.onError((error, c) => {
    if (error instanceof HTTPException) return c.json({ error: error.message }, error.status);
    runtime.ctx.logger.error(`HTTP request failed: ${error.name}`);
    return c.json({ error: 'Extendo could not complete the request' }, 500);
  });

  app.get('/api/health', (c) => c.json({ ok: true }));
  app.get('/api/projects', (c) => c.json(workspace.projects()));
  app.post('/api/projects', async (c) => {
    const input = await body(() => c.req.json(), projectInput);
    try { return c.json(workspace.openProject(input.path, input.name), 201); }
    catch { return c.json({ error: 'That local directory could not be opened. Check its path and read permissions.' }, 400); }
  });
  app.get('/api/projects/:id/captain-base', async (c) => {
    const project = workspace.project(c.req.param('id'));
    if (!project) return c.json({ error: 'Open the project again before creating a captain.' }, 404);
    return c.json({ branch: await captainBase(project.path) });
  });
  app.get('/api/threads', async (c) => c.json(await runtime.viewer.list(c.req.query('projectId'))));
  app.post('/api/threads', async (c) => {
    const input = await body(() => c.req.json(), threadInput);
    const captain = input.role === 'captain';
    const project = input.projectId ? workspace.project(input.projectId) : captain ? undefined : workspace.projects()[0];
    if (!project) return c.json({ error: 'Open a project before creating a thread' }, 404);
    const branch = captain ? await captainBase(project.path) : undefined;
    if (input.expectedBranch && input.expectedBranch !== branch) {
      return c.json({ error: 'The checked-out branch changed. Re-read the branch before creating a captain.' }, 409);
    }
    if (input.requestId && workspace.thread(input.requestId)) {
      return c.json({ error: 'This request already created a thread. Check the board before trying again.' }, 409);
    }
    const settings = runtime.settings();
    const available = runtime.providers();
    const saved = available.find(({ id }) => id === settings.provider);
    const defaultChat = available.find(({ configured, workerOnly }) => configured && !workerOnly);
    const provider = input.provider ?? (captain || (saved && !saved.workerOnly) ? settings.provider : defaultChat?.id ?? '');
    let model;
    try {
      model = runtime.model(provider, input.model ?? (settings.provider === provider ? settings.model : undefined), captain);
    } catch (error) {
      return c.json({ error: error instanceof Error ? error.message : 'Check the provider and model in Settings.' }, 400);
    }
    const created = workspace.createThread(sessions, project, {
      ...model, role: input.role, branch, title: input.title ?? (captain ? 'New captain' : 'New thread'),
    }, input.requestId);
    return c.json(await runtime.viewer.get(created.sessionId), 201);
  });
  app.get('/api/sessions/:id', (c) => {
    const id = c.req.param('id');
    if (!sessions.get(id)) return c.json({ error: 'Unknown session' }, 404);
    return c.json(sessions.snapshot(id));
  });
  app.get('/api/sessions/:id/events', (c) => {
    const id = c.req.param('id');
    if (!sessions.get(id)) return c.json({ error: 'Unknown session' }, 404);
    const afterSeq = Number(c.req.query('afterSeq') ?? 0);
    if (!Number.isSafeInteger(afterSeq) || afterSeq < 0) return c.json({ error: 'Invalid event cursor' }, 400);
    return c.json({ events: sessions.replay(id, afterSeq), lastSeq: sessions.lastSeq(id) });
  });
  app.get('/api/settings', (c) => c.json(runtime.settings()));
  app.put('/api/settings', async (c) => {
    const input = await body(() => c.req.json(), settingsInput);
    if (!runtime.providers().some(({ id }) => id === input.provider)) return c.json({ error: 'Unknown provider' }, 400);
    return c.json(workspace.saveSettings(input));
  });

  app.get('/api/preview/:sessionId', (c) => {
    const sessionId = c.req.param('sessionId');
    const thread = workspace.threadBySession(sessionId);
    if (!thread) return c.text('Unknown thread', 404);
    c.header('X-Frame-Options', 'SAMEORIGIN');
    c.header('Content-Security-Policy', "frame-ancestors 'self'");
    const theme = c.req.query('theme');
    return c.html(renderPreview(thread, sessions.replay(sessionId), theme === 'light' || theme === 'dark' ? theme : undefined));
  });
  app.all('/api/*', (c) => c.json({ error: 'Unknown API route' }, 404));
  if (options.webRoot) {
    app.use('/assets/*', serveStatic({ root: options.webRoot }));
    app.get('/favicon.svg', serveStatic({ root: options.webRoot }));
    app.get('*', serveStatic({ root: options.webRoot, path: 'index.html' }));
  }
  app.get('/', (c) => c.text('Extendo is running. Build apps/web to serve the browser workspace.', 503));
  return app;
}
