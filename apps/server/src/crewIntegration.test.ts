import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { agentPlugin, capabilitiesPlugin, type AgentRuntime, type SendOptions, type TurnHandle } from '@extendo/agent';
import type { AgentStatus, ModelChunk, Provider, Registry } from '@extendo/contracts';
import { GitService, nodeExec, type Exec } from '@extendo/git';
import { Context, PluginLoader } from '@extendo/kernel';
import { SessionStore, sessionPlugin } from '@extendo/session';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { crewPlugin, CrewService } from './crew.js';
import { createCrewApp } from './crewApi.js';
import type { Runtime } from './runtime.js';
import { WorkspaceState, type ThreadRow } from './state.js';
import { ThreadViewer } from './threads.js';

const execFileAsync = promisify(execFile);

let directory: string;
let root: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'extendo-landing-'));
  root = join(directory, 'northstar');
});

afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd, encoding: 'utf8' });
  return stdout;
}

function write(cwd: string, path: string, content: string): void {
  mkdirSync(dirname(join(cwd, path)), { recursive: true });
  writeFileSync(join(cwd, path), content, 'utf8');
}

function fakeAgent(status: AgentStatus = 'idle') {
  const cancel = vi.fn();
  const agent = {
    start: (_sessionId: string, _input: string, _options: SendOptions): TurnHandle => ({ turnId: 'turn-fake', done: new Promise(() => {}) }),
    status: () => status,
    cancel,
    steer: () => true,
    async interrupt() { return { turnId: 'turn-fake-2', done: new Promise(() => {}) } as TurnHandle; },
    approvals: () => [],
    answer: () => true,
  };
  return { agent: agent as unknown as AgentRuntime, cancel };
}

interface Bench {
  ctx: Context;
  sessions: SessionStore;
  workspace: WorkspaceState;
  project: ReturnType<WorkspaceState['openProject']>;
  captain: ThreadRow;
  crew: CrewService;
  agent: ReturnType<typeof fakeAgent>;
  git: GitService;
}

/** A real repository with a real worktree per worker, because landing is only proven by git. */
async function bench(exec?: Exec): Promise<Bench> {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  write(root, 'src/app.ts', "export const empty = 'No results';\nexport const count = 0;\nexport const filters = [];\n");
  write(root, 'docs/CHANGELOG.md', '# Changelog\n\n- Search keeps its filters.\n');
  await git(root, ['init', '-b', 'main']);
  await git(root, ['config', 'user.email', 'test@extendo.local']);
  await git(root, ['config', 'user.name', 'Extendo Test']);
  await git(root, ['add', '.']);
  await git(root, ['commit', '-m', 'Scaffold the search surface']);

  const ctx = new Context();
  const sessions = new SessionStore(directory, ctx);
  const workspace = new WorkspaceState(directory);
  const project = workspace.openProject(root);
  const service = new GitService({ exec });
  const captain = workspace.createThread(sessions, project, { title: 'Run the crew', provider: 'fake', model: 'fake', branch: 'main', role: 'captain' });
  const agent = fakeAgent();
  const crew = new CrewService({ ctx, workspace, sessions, agent: agent.agent, git: service });
  await crew.whenReady();
  return { ctx, sessions, workspace, project, captain, crew, agent, git: service };
}

/** A worker on a real worktree, with one commit on its branch. */
async function worker(instance: Bench, title: string, path: string, content: string): Promise<ThreadRow> {
  const created = await instance.git.createWorktree(root, { title, base: 'main' });
  write(created.path, path, content);
  await instance.git.commitAll(created.path, `crew: ${title}`);
  const row = instance.workspace.createThread(instance.sessions, instance.project, {
    title, provider: 'fake', model: 'fake', branch: created.branch, base: created.base, baseCommit: created.baseCommit, role: 'worker', captainId: instance.captain.id,
  });
  instance.workspace.setThreadCheckout(row.sessionId, { cwd: created.path, branch: created.branch, worktree: created.path, base: created.base, baseCommit: created.baseCommit });
  instance.sessions.move(row.sessionId, created.path);
  return instance.workspace.thread(row.id)!;
}

const viewer = (instance: Bench) => new ThreadViewer({ workspace: instance.workspace, sessions: instance.sessions, agent: instance.agent.agent });
const id = async (ref: string) => (await git(root, ['rev-parse', ref])).trim();
const request = (instance: Bench, worker: ThreadRow, body: Record<string, unknown>) => createCrewApp({ ...instance, viewer: viewer(instance) } as unknown as Runtime)
  .request(`http://127.0.0.1/api/crew/${worker.id}/integrate`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
const landings = (instance: Bench) => instance.sessions.replay(instance.captain.sessionId).filter((event) => event.type === 'crew/land');
const accept = async (instance: Bench, worker: ThreadRow) => instance.crew.integrate(instance.captain, worker.id, {
  target: worker.base!, expectedHead: await id(worker.branch!),
});

it('registers one diff tool and requires an exact one-shot approval for crew.land even on a noninteractive turn', async () => {
  const seed = await bench();
  await seed.crew.close();
  const loader = new PluginLoader();
  const steps: ModelChunk[][] = [];
  await loader.mountAll([capabilitiesPlugin(), sessionPlugin(join(directory, 'tool-test')), agentPlugin(), {
    name: 'crew-test-provider',
    apply(ctx) {
      ctx.provide('workspace', seed.workspace);
      ctx.get<Registry<Provider>>('providers').register(ctx, 'fake', {
        id: 'fake', async *stream() { yield* steps.shift() ?? [{ type: 'done' }]; },
      });
    },
  }, crewPlugin({ git: seed.git })]);
  const sessions = loader.ctx.get<SessionStore>('sessions');
  const agent = loader.ctx.get<AgentRuntime>('agent');
  const captain = seed.workspace.createThread(sessions, seed.project, { title: 'Approval test', provider: 'fake', model: 'fake', branch: 'main', role: 'captain' });
  const instance = { ...seed, sessions, captain, crew: loader.ctx.get<CrewService>('crew') };
  try {
    const copy = await worker(instance, 'Request exact revision', 'src/app.ts', 'review A\n');
    const a = await id(copy.branch!);
    const target = await id('main');
    const start = (name: string, input: { threadId: string; target?: string; expectedHead?: string }) => {
      steps.push([{ type: 'tool-call', call: { id: 'request', name, input } }, { type: 'done' }]);
      return agent.start(captain.sessionId, 'Inspect the proposal', { provider: 'fake', model: 'fake', interactive: false, approve: () => true });
    };
    const result = () => sessions.replay(captain.sessionId).findLast((event) => event.type === 'tool/result')?.data.result;
    const pending = async () => {
      await vi.waitFor(() => expect(agent.approvals(captain.sessionId)).toHaveLength(1));
      return agent.approvals(captain.sessionId)[0]!;
    };
    const tools = loader.ctx.get<Registry<{ name: string }>>('tools');
    expect(tools.list().filter(({ name }) => name === 'crew.diff')).toHaveLength(1);
    await start('crew.diff', { threadId: copy.id }).done;
    expect(result()?.output).toMatchObject({ head: a });
    for (const input of [{ threadId: copy.id, target: 'main' }, { threadId: copy.id, target: 'main', expectedHead: a.slice(0, 7) }]) {
      await start('crew.land', input).done;
      expect(result()).toMatchObject({ isError: true, output: expect.stringContaining('expectedHead') });
      expect(agent.approvals(captain.sessionId)).toHaveLength(0);
    }
    const first = start('crew.land', { threadId: copy.id, target: 'main', expectedHead: a });
    const approval = await pending();
    expect(await id('main')).toBe(target);
    expect(landings(instance)).toEqual([]);
    expect(approval).toMatchObject({ oneShot: true, cwd: realpathSync(root), call: { input: { threadId: copy.id, target: 'main', expectedHead: a } } });
    expect(agent.answer(captain.sessionId, approval.requestId, 'always')).toBe(false);

    write(copy.worktree!, 'src/app.ts', 'review B\n');
    await instance.git.commitAll(copy.worktree!, 'Create a new revision while the approval is open');
    const b = await id(copy.branch!);
    expect(agent.answer(captain.sessionId, approval.requestId, 'allow')).toBe(true);
    await first.done;
    expect(result()).toMatchObject({ isError: true, output: expect.stringContaining(b) });
    expect(agent.answer(captain.sessionId, approval.requestId, 'allow')).toBe(false);
    expect(await id('main')).toBe(target);
    expect(landings(instance)).toEqual([]);

    const next = start('crew.land', { threadId: copy.id, target: 'main', expectedHead: b });
    const fresh = await pending();
    expect(fresh.requestId).not.toBe(approval.requestId);
    expect(agent.answer(captain.sessionId, fresh.requestId, 'allow')).toBe(true);
    await next.done;
    expect(result()).toMatchObject({ isError: false, output: { landed: { head: b, commit: b } } });
    expect(await id('main')).toBe(b);
    expect(landings(instance)).toHaveLength(1);
  } finally {
    await instance.crew.close();
    await agent.shutdown();
    loader.dispose();
  }
});

describe('landing a worker branch', () => {
  it('fast-forwards, records the landing on the captain, and keeps the branch and worktree', async () => {
    const instance = await bench();
    const copy = await worker(instance, 'Rework the copy', 'src/app.ts', "export const empty = 'No results for the query';\n");
    const before = (await git(root, ['rev-parse', 'main'])).trim();

    const expectedHead = await id(copy.branch!);
    const { landed } = await accept(instance, copy);
    expect(landed).toMatchObject({ target: 'main', head: expectedHead, mode: 'fast-forward' });
    expect((await git(root, ['rev-parse', 'main'])).trim()).toBe(landed.commit);
    expect(landed.commit).not.toBe(before);
    expect((await git(root, ['log', '-1', '--format=%s', 'main'])).trim()).toBe('crew: Rework the copy');

    const events = instance.sessions.replay(instance.captain.sessionId).filter((event) => event.type === 'crew/land');
    expect(events).toMatchObject([{ data: { workerId: copy.id, branch: copy.branch, target: 'main', head: expectedHead, commit: landed.commit, mode: 'fast-forward' } }]);

    const captain = await viewer(instance).get(instance.captain.sessionId);
    expect(captain?.crew?.[0]?.landed).toMatchObject({ target: 'main', commit: landed.commit, mode: 'fast-forward' });

    // Landed is not discarded: the branch still points at its commit and its worktree is still there.
    expect((await git(root, ['rev-parse', '--verify', `refs/heads/${copy.branch}`])).trim()).toBe(landed.commit);
    expect(existsSync(copy.worktree!)).toBe(true);
    expect((await instance.git.worktrees(root)).map((entry) => entry.path)).toContain(copy.worktree);
    await instance.crew.close();
  });

  it('merges with a real merge commit when the integration branch has moved on', async () => {
    const instance = await bench();
    const changelog = await worker(instance, 'Draft the changelog entry', 'docs/CHANGELOG.md', '# Changelog\n\n- Search keeps its filters.\n- Empty results name the query.\n');
    const copy = await worker(instance, 'Rework the copy', 'src/app.ts', "export const empty = 'No results for the query';\n");

    const first = await accept(instance, changelog);
    const second = await accept(instance, copy);
    expect(first.landed.mode).toBe('fast-forward');
    expect(second.landed.mode).toBe('merge');
    const parents = (await git(root, ['log', '-1', '--format=%P', 'main'])).trim().split(' ');
    expect(parents).toEqual([first.landed.commit, (await git(root, ['rev-parse', copy.branch!])).trim()]);
    expect(second.landed.commit).toBe((await git(root, ['rev-parse', 'main'])).trim());

    const captain = await viewer(instance).get(instance.captain.sessionId);
    expect(captain?.crew?.map((member) => member.landed?.mode)).toEqual(['fast-forward', 'merge']);
    expect(captain?.crew?.find((member) => member.threadId === copy.id)?.landed).toMatchObject({
      head: parents[1], commit: await id('main'), mode: 'merge',
    });
    await instance.crew.close();
  });

  it('refuses a conflicting landing and leaves the target at its original commit', async () => {
    const instance = await bench();
    const copy = await worker(instance, 'Rework the copy', 'src/app.ts', "export const empty = 'No results for the query';\n");
    const layout = await worker(instance, 'Wrap the empty state', 'src/app.ts', "export const empty = 'Nothing found for the query';\n");
    await accept(instance, copy);
    const landed = (await git(root, ['rev-parse', 'main'])).trim();
    const worktrees = (await instance.git.worktrees(root)).length;

    await expect(accept(instance, layout)).rejects.toMatchObject({
      code: 'conflict',
      detail: { paths: ['src/app.ts'] },
    });
    expect((await git(root, ['rev-parse', 'main'])).trim()).toBe(landed);
    expect((await git(root, ['status', '--porcelain']))).toBe('');
    expect((await instance.git.worktrees(root)).length).toBe(worktrees);
    expect(instance.sessions.replay(instance.captain.sessionId).filter((event) => event.type === 'crew/land')).toHaveLength(1);
    expect((await viewer(instance).get(instance.captain.sessionId))?.crew?.find((member) => member.threadId === layout.id)?.landed).toBeUndefined();
    await instance.crew.close();
  });

  it('refuses to land or review a worker that has no branch', async () => {
    const instance = await bench();
    const empty = instance.workspace.createThread(instance.sessions, instance.project, {
      title: 'No branch', provider: 'fake', model: 'fake', role: 'worker', captainId: instance.captain.id,
    });
    await expect(instance.crew.integrate(instance.captain, empty.id, { target: 'main', expectedHead: await id('main') })).rejects.toThrow(/has no branch/);
    await expect(instance.crew.diff(instance.captain, empty.id)).rejects.toThrow(/has no branch/);
    await instance.crew.close();
  });

  it('rejects missing, short, stale or redirected HTTP approvals without mutating Git or recording success', async () => {
    const instance = await bench();
    const copy = await worker(instance, 'Copy pass', 'src/app.ts', 'revision A\n');
    const { head: expectedHead } = await instance.crew.diff(instance.captain, copy.id);
    write(copy.worktree!, 'src/app.ts', 'revision B\n');
    await instance.git.commitAll(copy.worktree!, 'Unseen update');
    const actualHead = await id(copy.branch!);
    const target = await id('main');
    const index = await git(root, ['ls-files', '--stage']);
    const worktrees = await git(root, ['worktree', 'list', '--porcelain']);

    expect((await request(instance, copy, { target: 'main' })).status).toBe(400);
    expect((await request(instance, copy, { target: 'main', expectedHead: expectedHead.slice(0, 7) })).status).toBe(400);
    const stale = await request(instance, copy, { target: 'main', expectedHead });
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ code: 'stale-review', expectedHead, actualHead });
    const redirected = await request(instance, copy, { target: 'other', expectedHead: actualHead });
    expect(redirected.status).toBe(409);
    expect(await redirected.json()).toMatchObject({ code: 'unsafe', expectedTarget: 'other', actualTarget: 'main' });
    expect(await id('main')).toBe(target);
    expect(await id(copy.branch!)).toBe(actualHead);
    expect(await git(root, ['ls-files', '--stage'])).toBe(index);
    expect(await git(root, ['worktree', 'list', '--porcelain'])).toBe(worktrees);
    expect(await git(root, ['status', '--porcelain'])).toBe('');
    expect(landings(instance)).toEqual([]);
    await instance.crew.close();
  });

  it('rejects a ref move inside integration, not only at the HTTP handler', async () => {
    const exec = nodeExec();
    let move: (() => Promise<void>) | undefined;
    const instance = await bench(async (command, args, options) => {
      const result = await exec(command, args, options);
      if (move && args[0] === 'merge-base' && args[1] === '--is-ancestor') {
        const change = move;
        move = undefined;
        await change();
      }
      return result;
    });
    const copy = await worker(instance, 'Copy pass', 'src/app.ts', 'revision A\n');
    const { head: expectedHead } = await instance.crew.diff(instance.captain, copy.id);
    const target = await id('main');
    const index = await git(root, ['ls-files', '--stage']);
    move = async () => {
      write(copy.worktree!, 'src/app.ts', 'revision B\n');
      await instance.git.commitAll(copy.worktree!, 'Race after validation');
    };
    const response = await request(instance, copy, { target: 'main', expectedHead });
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: 'stale-review', expectedHead, actualHead: await id(copy.branch!) });
    expect(await id('main')).toBe(target);
    expect(await git(root, ['ls-files', '--stage'])).toBe(index);
    expect(await git(root, ['status', '--porcelain'])).toBe('');
    expect(landings(instance)).toEqual([]);
    expect(existsSync(copy.worktree!)).toBe(true);
    await instance.crew.close();
  });
});

describe('a worker turn that ends', () => {
  it('commits a completed turn and does not commit an interrupted one', async () => {
    const instance = await bench();
    const copy = await worker(instance, 'Rework the copy', 'src/app.ts', "export const empty = 'No results for the query';\n");
    const head = (await git(copy.worktree!, ['rev-parse', 'HEAD'])).trim();

    instance.sessions.appendMany(copy.sessionId, [
      { type: 'turn/start', data: { turnId: 'turn-cancelled', provider: 'fake', model: 'fake' } },
      { type: 'step/start', data: { turnId: 'turn-cancelled', stepId: 'step-cancelled' } },
      { type: 'assistant/attempt', data: { turnId: 'turn-cancelled', stepId: 'step-cancelled', content: 'Half-written change.', error: 'Turn cancelled' } },
      { type: 'step/end', data: { turnId: 'turn-cancelled', stepId: 'step-cancelled', outcome: 'cancelled' } },
      { type: 'turn/end', data: { turnId: 'turn-cancelled', outcome: 'cancelled', error: 'Turn cancelled' } },
    ]);
    write(copy.worktree!, 'src/partial.ts', 'export const halfWritten = true;\n');
    await vi.waitFor(() => expect(
      instance.sessions.replay(instance.captain.sessionId).filter((event) => event.type === 'crew/wake' && event.data.turnId === 'turn-cancelled'),
    ).toHaveLength(1));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect((await git(copy.worktree!, ['rev-parse', 'HEAD'])).trim()).toBe(head);
    expect((await instance.git.status(copy.worktree!)).files.map((file) => file.path)).toEqual(['src/partial.ts']);

    instance.sessions.appendMany(copy.sessionId, [
      { type: 'turn/start', data: { turnId: 'turn-done', provider: 'fake', model: 'fake' } },
      { type: 'step/start', data: { turnId: 'turn-done', stepId: 'step-done' } },
      { type: 'assistant/message', data: { turnId: 'turn-done', stepId: 'step-done', messageId: 'done-assistant', content: 'The copy is finished.' } },
      { type: 'step/end', data: { turnId: 'turn-done', stepId: 'step-done', outcome: 'completed' } },
      { type: 'turn/end', data: { turnId: 'turn-done', outcome: 'completed' } },
    ]);
    await vi.waitFor(async () => expect((await git(copy.worktree!, ['rev-parse', 'HEAD'])).trim()).not.toBe(head));
    expect((await instance.git.status(copy.worktree!)).files).toEqual([]);
    expect((await git(copy.worktree!, ['log', '-1', '--format=%s'])).trim()).toBe('crew: Rework the copy');
    await instance.crew.close();
  });
});
