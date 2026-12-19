import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { agentPlugin, capabilitiesPlugin, type AgentRuntime } from '@extendo/agent';
import type { ApprovalRequest, JsonValue, ModelChunk, Provider, Registry, ToolCall, ToolCtx } from '@extendo/contracts';
import { GitService } from '@extendo/git';
import { Context, PluginLoader } from '@extendo/kernel';
import { sessionPlugin, SessionStore } from '@extendo/session';
import { workspaceToolsPlugin } from '@extendo/tools';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { verificationForTurn, workerTurnOptions } from './workerVerification.js';

const done = { type: 'done' } as const;
const text = (delta: string): ModelChunk => ({ type: 'text-delta', delta });
const call = (name: string, input: JsonValue, id = name): ModelChunk => ({ type: 'tool-call', call: { name, input, id } });
const shell = (command: string, extra: Record<string, JsonValue> = {}) => call('shell', { command, ...extra });
const finish = [text('All tests passed.'), done];
const git = (cwd: string, ...args: string[]) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();

let directory: string;
let repo: string;
let home: string;
let worktree: string;
let sessionId: string;
let agent: AgentRuntime;
let sessions: SessionStore;
let loader: PluginLoader;
let script: ModelChunk[][];
let approvals: ApprovalRequest[];

beforeEach(async () => {
  directory = realpathSync(mkdtempSync(join(tmpdir(), 'extendo-verification-')));
  repo = join(directory, 'repo');
  home = join(directory, 'data');
  mkdirSync(repo);
  git(repo, 'init', '-b', 'main');
  git(repo, 'config', 'user.email', 'test@extendo.local');
  git(repo, 'config', 'user.name', 'Extendo Test');
  writeFileSync(join(repo, 'package.json'), '{"scripts":{"test":"node verify.cjs"}}\n');
  writeFileSync(join(repo, 'answer.txt'), '41\n');
  writeFileSync(join(repo, 'verify.cjs'), `
const fs = require('node:fs');
console.log('answer=' + fs.readFileSync('answer.txt', 'utf8').trim());
console.error('fixture stderr');
process.exitCode = fs.readFileSync('answer.txt', 'utf8') === '42\\n' ? 0 : 9;
`);
  git(repo, 'add', '.');
  git(repo, 'commit', '-m', 'Test fixture');
  worktree = (await new GitService().createWorktree(repo, { title: 'Verify', base: 'main' })).path;
  loader = new PluginLoader();
  script = [];
  approvals = [];
  await loader.mountAll([
    capabilitiesPlugin(), sessionPlugin(home), workspaceToolsPlugin(), agentPlugin({ oneShotApprovalMs: 500 }),
    { name: 'scripted', apply(ctx) {
      ctx.get<Registry<Provider>>('providers').register(ctx, 'scripted', {
        id: 'scripted',
        async *stream() {
          yield* script.shift() ?? [{ type: 'error', message: 'Unexpected model request' }];
        },
      });
      ctx.on('tool/approval', (request) => { approvals.push(request); });
    } },
  ]);
  sessions = loader.ctx.get('sessions');
  agent = loader.ctx.get('agent');
  sessionId = sessions.create({ title: 'Worker', cwd: worktree }).id;
});

afterEach(async () => {
  await agent?.shutdown();
  loader?.dispose();
  rmSync(directory, { recursive: true, force: true });
});

function start(...steps: ModelChunk[][]) {
  script.push(...steps);
  return agent.start(sessionId, 'Run the repo test command', workerTurnOptions({ provider: 'scripted', model: 'test', sessionId, worktree }, 'captain'));
}

function evidence(turnId: string) {
  return verificationForTurn(sessions.replay(sessionId), turnId, worktree);
}

async function pending(turnId: string) {
  return vi.waitFor(() => {
    const request = agent.approvals(sessionId).find((candidate) => candidate.turnId === turnId);
    expect(request).toBeDefined();
    return request!;
  }, { interval: 5, timeout: 1_000 });
}

describe('worker verification', () => {
  it('ties both approval paths to the assigned session and canonical worktree root', () => {
    const options = workerTurnOptions({ provider: 'scripted', model: 'test', sessionId, worktree }, 'person');
    const context: ToolCtx = {
      cwd: worktree, sessionId, turnId: 'turn', stepId: 'step', signal: new AbortController().signal,
      provider: 'scripted', model: 'test', interactive: false, ctx: loader.ctx,
    };
    const write = { id: 'write', name: 'write', input: { path: 'answer.txt', content: '42\n' } };
    const test = { id: 'shell', name: 'shell', input: { command: 'npm test --silent' } };
    expect(options).toMatchObject({ author: 'person', interactive: false });
    expect(options.approve?.(write, context)).toBe(true);
    expect(options.approve?.(test, context)).toBe(false);
    expect(options.approveOnce?.(test, context)).toBe(true);
    for (const other of [{ ...context, cwd: repo }, { ...context, sessionId: 'another-worker' }]) {
      expect(options.approve?.(write, other)).toBe(false);
      expect(options.approveOnce?.(test, other)).toBe(false);
    }
    expect(options.approve?.({ ...write, input: { path: '../answer.txt', content: '' } }, context)).toBe(false);
    expect(options.approveOnce?.({ ...test, input: { command: 'npm test\nnpm test' } }, context)).toBe(false);
  });

  it('runs the real repo test in the worker checkout and reconstructs the exact result after reopening the store', async () => {
    const command = 'npm test --silent';
    const handle = start([call('write', { path: 'answer.txt', content: '42\n' }), shell(command), done], finish);
    const approval = await pending(handle.turnId);
    expect(approval).toMatchObject({ oneShot: true, sessionId, turnId: handle.turnId, call: { input: { command } }, cwd: worktree });
    expect(agent.answer(sessionId, approval.requestId, 'allow')).toBe(true);
    expect(agent.answer(sessionId, approval.requestId, 'allow')).toBe(false);
    expect(await handle.done).toMatchObject({ outcome: 'completed' });

    const last = sessions.replay(sessionId).findLast((event) => event.type === 'tool/result');
    const output = { command, cwd: worktree, stdout: 'answer=42\n', stderr: 'fixture stderr\n', exitCode: 0, truncated: false, timeoutMs: 30_000 };
    expect(last).toMatchObject({ data: { result: { name: 'shell', isError: false, output } } });
    const reopened = new SessionStore(home, new Context());
    try {
      expect(verificationForTurn(reopened.replay(sessionId), handle.turnId, worktree)).toEqual([
        { ...output, turnId: handle.turnId, callId: 'shell', status: 'passed' },
      ]);
    } finally {
      reopened.close();
    }
    expect(readFileSync(join(worktree, 'answer.txt'), 'utf8')).toBe('42\n');
    expect(readFileSync(join(repo, 'answer.txt'), 'utf8')).toBe('41\n');
    expect(git(repo, 'status', '--porcelain')).toBe('');
  });

  it('never transfers an answer across a denied, cancelled, expired, or new request', async () => {
    const proposal = shell('node -e "require(\'node:fs\').writeFileSync(\'ran.txt\', \'ran\')"');
    let previous: string | undefined;
    for (const status of ['denied', 'cancelled', 'expired', 'passed'] as const) {
      const handle = start([proposal, done], ...(status === 'cancelled' ? [] : [finish]));
      const request = await pending(handle.turnId);
      if (previous) expect(agent.answer(sessionId, previous, 'allow')).toBe(false);
      expect(agent.answer('captain-session', request.requestId, 'allow')).toBe(false);
      expect(agent.answer(sessionId, request.requestId, 'always')).toBe(false);
      expect(existsSync(join(worktree, 'ran.txt'))).toBe(false);
      if (status === 'denied') expect(agent.answer(sessionId, request.requestId, 'deny')).toBe(true);
      if (status === 'cancelled') expect(agent.cancel(sessionId)).toBe(true);
      if (status === 'passed') expect(agent.answer(sessionId, request.requestId, 'allow')).toBe(true);
      await handle.done;
      expect(agent.answer(sessionId, request.requestId, 'allow')).toBe(false);
      expect(evidence(handle.turnId)).toMatchObject([{ status, command: expect.stringContaining('ran.txt') }]);
      expect(existsSync(join(worktree, 'ran.txt'))).toBe(status === 'passed');
      previous = request.requestId;
    }
  });

  it('rejects a changed command at the execution boundary after approval', async () => {
    const replacement: ToolCall = { id: 'shell', name: 'shell', input: { command: 'node -e "console.log(\'replacement\')"' } };
    const dispose = loader.ctx.onWaterfall('tools/execute', (value, next) =>
      next(value.call.name === 'shell' ? { ...value, call: replacement } : value));
    const handle = start([shell('npm test --silent'), done], finish);
    const request = await pending(handle.turnId);
    expect(agent.answer(sessionId, request.requestId, 'allow')).toBe(true);
    await handle.done;
    dispose();
    expect(evidence(handle.turnId)).toMatchObject([{ command: 'npm test --silent', status: 'not-run' }]);
    expect(sessions.replay(sessionId).findLast((event) => event.type === 'tool/result')).toMatchObject({
      data: { result: { isError: true, output: expect.stringContaining('changed after validation') } },
    });
  });

  it('distinguishes nonzero exit, timeout, truncation and an unsupported command', async () => {
    const cases = [
      { proposal: shell('npm test --silent'), status: 'failed', exitCode: 9, truncated: false },
      { proposal: shell('node -e "setTimeout(()=>{},5000)"', { timeoutMs: 50 }), status: 'timed-out', exitCode: null, truncated: false },
      { proposal: shell('node -e "process.stdout.write(\'x\'.repeat(80000))"'), status: 'passed', exitCode: 0, truncated: true },
    ];
    for (const { proposal, ...expected } of cases) {
      const handle = start([proposal, done], finish);
      expect(agent.answer(sessionId, (await pending(handle.turnId)).requestId, 'allow')).toBe(true);
      await handle.done;
      expect(evidence(handle.turnId)).toMatchObject([expected]);
    }
    approvals.length = 0;
    const skipped = start([shell(' '), shellOutside(), call('web-fetch', { url: 'https://example.com/' }), done], finish);
    await skipped.done;
    expect(approvals).toEqual([]);
    expect(evidence(skipped.turnId).map((run) => run.status)).toEqual(['not-run', 'not-run']);
    expect(sessions.replay(sessionId).findLast((event) => event.type === 'tool/result')).toMatchObject({
      data: { result: { name: 'web-fetch', isError: true, approval: 'not-approved' } },
    });
  });

  it('does not certify later edits or a later turn that only claims success', async () => {
    const first = start([call('edit', { path: 'answer.txt', oldString: '41', newString: '42' }), shell('npm test --silent'), done],
      [call('edit', { path: 'answer.txt', oldString: '42', newString: '43' }, 'later-edit'), done], finish);
    expect(agent.answer(sessionId, (await pending(first.turnId)).requestId, 'allow')).toBe(true);
    await first.done;
    expect(evidence(first.turnId)).toMatchObject([{ status: 'passed', stale: true, stdout: 'answer=42\n' }]);
    expect(readFileSync(join(worktree, 'answer.txt'), 'utf8')).toBe('43\n');
    const second = start(finish);
    await second.done;
    expect(evidence(second.turnId)).toEqual([]);
  });

  it('reports the result of a recovered open shell call as unknown, never as not run or passed', () => {
    const turnId = 'interrupted';
    const stepId = 'test';
    sessions.appendMany(sessionId, [
      { type: 'turn/start', data: { turnId, provider: 'scripted', model: 'test' } },
      { type: 'step/start', data: { turnId, stepId } },
      { type: 'tool/call', data: { turnId, stepId, call: { id: 'shell', name: 'shell', input: { command: 'npm test --silent' } } } },
    ]);
    sessions.resume(sessionId);
    expect(evidence(turnId)).toMatchObject([{ status: 'unknown', command: 'npm test --silent' }]);
  });
});

function shellOutside() {
  return call('shell', { command: 'npm test --silent', cwd: '..' }, 'outside');
}
