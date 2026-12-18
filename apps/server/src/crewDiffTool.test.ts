import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import type { AgentRuntime, SendOptions, TurnHandle } from '@extendo/agent';
import type { AgentStatus, BranchCommit, BranchDiff, Ctx, FileChange, ToolCtx } from '@extendo/contracts';
import { GitService } from '@extendo/git';
import { Context } from '@extendo/kernel';
import { SessionStore } from '@extendo/session';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { CrewService } from './crew.js';
import {
  MAX_COMMITS_LISTED, MAX_CONTENT_BYTES, MAX_FILES_LISTED, StaleReviewError, crewDiffTool,
  type CrewDiffContents, type CrewDiffMetadata, type CrewReviewSource,
} from './crewDiffTool.js';
import { WorkspaceState, type ThreadRow } from './state.js';

const execFileAsync = promisify(execFile);

let directory: string;
let root: string;

beforeEach(() => {
  directory = mkdtempSync(join(tmpdir(), 'extendo-diff-tool-'));
  root = join(directory, 'northstar');
});

afterEach(() => {
  rmSync(directory, { recursive: true, force: true });
});

async function git(cwd: string, args: string[]): Promise<string> {
  const { stdout } = await execFileAsync('git', args, { cwd, encoding: 'utf8' });
  return stdout;
}

function write(cwd: string, path: string, content: string | Uint8Array): void {
  mkdirSync(dirname(join(cwd, path)), { recursive: true });
  writeFileSync(join(cwd, path), content);
}

function fakeAgent(status: AgentStatus = 'idle') {
  return {
    start: (_sessionId: string, _input: string, _options: SendOptions): TurnHandle => ({ turnId: 'turn-fake', done: new Promise(() => {}) }),
    status: () => status,
    cancel: () => {},
    steer: () => true,
    async interrupt() { return { turnId: 'turn-fake-2', done: new Promise(() => {}) } as TurnHandle; },
    approvals: () => [],
    answer: () => true,
  } as unknown as AgentRuntime;
}

interface Bench {
  ctx: Context;
  sessions: SessionStore;
  workspace: WorkspaceState;
  project: ReturnType<WorkspaceState['openProject']>;
  captain: ThreadRow;
  crew: CrewService;
  git: GitService;
}

/** The same real repository and worktree fixture the landing tests use. */
async function bench(): Promise<Bench> {
  mkdirSync(root, { recursive: true, mode: 0o700 });
  write(root, 'src/app.ts', "export const empty = 'No results';\nexport const count = 0;\n");
  write(root, 'src/legacy.ts', 'export const legacy = true;\n');
  await git(root, ['init', '-b', 'main']);
  await git(root, ['config', 'user.email', 'test@extendo.local']);
  await git(root, ['config', 'user.name', 'Extendo Test']);
  await git(root, ['add', '.']);
  await git(root, ['commit', '-m', 'Scaffold the search surface']);

  const ctx = new Context();
  const sessions = new SessionStore(directory, ctx);
  const workspace = new WorkspaceState(directory);
  const project = workspace.openProject(root);
  const service = new GitService();
  const captain = workspace.createThread(sessions, project, { title: 'Run the crew', provider: 'fake', model: 'fake', branch: 'main', role: 'captain' });
  const crew = new CrewService({ ctx, workspace, sessions, agent: fakeAgent(), git: service });
  await crew.whenReady();
  return { ctx, sessions, workspace, project, captain, crew, git: service };
}

/** A worker on a real worktree, with no commit of its own yet. */
async function worker(instance: Bench, title: string): Promise<ThreadRow> {
  const created = await instance.git.createWorktree(root, { title, base: 'main' });
  const row = instance.workspace.createThread(instance.sessions, instance.project, {
    title, provider: 'fake', model: 'fake', branch: created.branch, base: created.base, baseCommit: created.baseCommit, role: 'worker', captainId: instance.captain.id,
  });
  instance.workspace.setThreadCheckout(row.sessionId, {
    cwd: created.path, branch: created.branch, worktree: created.path, base: created.base, baseCommit: created.baseCommit,
  });
  instance.sessions.move(row.sessionId, created.path);
  return instance.workspace.thread(row.id)!;
}

async function commit(instance: Bench, branch: ThreadRow, message: string): Promise<string> {
  await instance.git.commitAll(branch.worktree!, message);
  return (await git(root, ['rev-parse', `refs/heads/${branch.branch}`])).trim();
}

/**
 * The real comparison, plus the branch tip when that comparison does not name it. `BranchDiff.head`
 * is published by the revision-binding seam; until this branch can build on that commit, the fixture
 * stands in for it, and the tool's own "no head" test proves it never invents one.
 */
function reviewed(instance: Bench): CrewReviewSource {
  return {
    captainFor: (sessionId) => instance.crew.captainFor(sessionId),
    async diff(captain, workerId) {
      const comparison = await instance.crew.diff(captain, workerId) as BranchDiff & { head?: string };
      if (comparison.head) return comparison;
      return { ...comparison, head: (await git(root, ['rev-parse', `refs/heads/${comparison.branch}`])).trim() };
    },
  };
}

const toolFor = (instance: Bench) => crewDiffTool(reviewed(instance));

const toolCtx = (sessionId: string): ToolCtx => ({
  ctx: {} as Ctx,
  sessionId,
  turnId: 'turn-1',
  stepId: 'step-1',
  provider: 'fake',
  model: 'fake',
  interactive: false,
  cwd: root,
  signal: new AbortController().signal,
});

const TRUNCATE_A = 'export function truncate(text: string, max: number) {\n  return text.slice(0, max);\n}\n';
const TRUNCATE_B = "export function truncate(text: string, max: number) {\n  if (max <= 0) return '';\n  return text.slice(0, max);\n}\n";

describe('crew.diff through the review tool', () => {
  it('answers metadata with the exact head and never the lines', async () => {
    const instance = await bench();
    const branch = await worker(instance, 'Add truncate');
    write(branch.worktree!, 'src/text.ts', TRUNCATE_A);
    const head = await commit(instance, branch, 'Review A');
    const tool = toolFor(instance);

    const metadata = await tool.execute({ threadId: branch.id }, toolCtx(instance.captain.sessionId)) as CrewDiffMetadata;
    expect(metadata).toMatchObject({
      head,
      shortHead: head.slice(0, 7),
      base: 'main',
      branch: branch.branch,
      mergeBase: (await git(root, ['rev-parse', 'main'])).trim(),
      empty: false,
      commitCount: 1,
      commitsTruncated: false,
      fileCount: 1,
      filesTruncated: false,
      limits: { files: MAX_FILES_LISTED, commits: MAX_COMMITS_LISTED, contentBytes: MAX_CONTENT_BYTES },
    });
    expect(metadata.commits).toMatchObject([{ sha: head, subject: 'Review A' }]);
    expect(metadata.files).toMatchObject([
      { path: 'src/text.ts', status: 'added', sides: { before: 'missing', after: 'present' } },
    ]);
    expect(JSON.stringify(metadata)).not.toContain('slice(0, max)');
    expect(tool.readOnly).toBe(true);
  });

  it('reads A, refuses the stale ask without bytes, and reads B after a fresh review', async () => {
    const instance = await bench();
    const branch = await worker(instance, 'Add truncate');
    write(branch.worktree!, 'src/text.ts', TRUNCATE_A);
    const headA = await commit(instance, branch, 'Review A');
    const tool = toolFor(instance);
    const ctx = toolCtx(instance.captain.sessionId);

    const atA = await tool.execute({ threadId: branch.id, path: 'src/text.ts', expectedHead: headA }, ctx) as CrewDiffContents;
    expect(atA).toMatchObject({ head: headA, path: 'src/text.ts', status: 'added', binary: false, before: null });
    expect(atA.after).toMatchObject({ truncated: false });
    expect(atA.after!.text).toBe(TRUNCATE_A);
    expect(atA.after!.text).not.toContain('max <= 0');

    write(branch.worktree!, 'src/text.ts', TRUNCATE_B);
    const headB = await commit(instance, branch, 'Review B');
    expect(headB).not.toBe(headA);

    const stale = await tool.execute({ threadId: branch.id, path: 'src/text.ts', expectedHead: headA }, ctx).catch((error: unknown) => error);
    expect(stale).toBeInstanceOf(StaleReviewError);
    expect(stale).toMatchObject({ code: 'stale', expectedHead: headA, head: headB });
    expect(String((stale as Error).message)).not.toContain('max <= 0');
    expect(String((stale as Error).message)).not.toContain('slice(0, max)');

    const atB = await tool.execute({ threadId: branch.id, path: 'src/text.ts', expectedHead: headB }, ctx) as CrewDiffContents;
    expect(atB.head).toBe(headB);
    // Both revisions are measured from the fork, where the path did not exist yet; only the head side moves.
    expect(atB).toMatchObject({ status: 'added', before: null });
    expect(atB.after!.text).toBe(TRUNCATE_B);
    expect(atB.after!.text).toContain('max <= 0');

    const reread = await tool.execute({ threadId: branch.id }, ctx) as CrewDiffMetadata;
    expect(reread.head).toBe(headB);
    expect(reread.commitCount).toBe(2);
    expect(reread.commits.map(({ sha }) => sha)).toEqual([headB, headA]);

    // A metadata ask that names a revision is a freshness check too: A is superseded.
    await expect(tool.execute({ threadId: branch.id, expectedHead: headA }, ctx)).rejects.toBeInstanceOf(StaleReviewError);
    expect(await tool.execute({ threadId: branch.id, expectedHead: headB }, ctx)).toMatchObject({ head: headB });
  });

  it('reports an added before side and a deleted after side as missing', async () => {
    const instance = await bench();
    const branch = await worker(instance, 'Add and remove');
    write(branch.worktree!, 'src/added.ts', 'export const added = true;\n');
    rmSync(join(branch.worktree!, 'src/legacy.ts'));
    const head = await commit(instance, branch, 'Add and remove');
    const tool = toolFor(instance);

    const added = await tool.execute({ threadId: branch.id, path: 'src/added.ts', expectedHead: head }, toolCtx(instance.captain.sessionId)) as CrewDiffContents;
    expect(added).toMatchObject({ status: 'added', before: null });
    expect(added.after!.text).toBe('export const added = true;\n');

    const deleted = await tool.execute({ threadId: branch.id, path: 'src/legacy.ts', expectedHead: head }, toolCtx(instance.captain.sessionId)) as CrewDiffContents;
    expect(deleted).toMatchObject({ status: 'deleted', after: null });
    expect(deleted.before!.text).toBe('export const legacy = true;\n');

    const metadata = await tool.execute({ threadId: branch.id }, toolCtx(instance.captain.sessionId)) as CrewDiffMetadata;
    expect(metadata.files).toMatchObject([
      { path: 'src/added.ts', status: 'added', sides: { before: 'missing', after: 'present' } },
      { path: 'src/legacy.ts', status: 'deleted', sides: { before: 'present', after: 'missing' } },
    ]);
  });

  it('bounds an oversized side, says how much it left out, and never splits a line', async () => {
    const instance = await bench();
    const branch = await worker(instance, 'Write a long file');
    const lines = Array.from({ length: 600 }, (_, index) => `export const value${index} = ${index};\n`).join('');
    write(branch.worktree!, 'src/long.ts', lines);
    const head = await commit(instance, branch, 'Write a long file');
    const tool = toolFor(instance);
    const ctx = toolCtx(instance.captain.sessionId);

    const small = await tool.execute({ threadId: branch.id, path: 'src/long.ts', expectedHead: head, maxBytes: 1024 }, ctx) as CrewDiffContents;
    const side = small.after!;
    expect(side.truncated).toBe(true);
    expect(side.bytes).toBeLessThanOrEqual(1024);
    expect(side.totalBytes).toBe(Buffer.byteLength(lines));
    expect(lines.startsWith(side.text)).toBe(true);
    expect(side.text.endsWith('\n')).toBe(true);
    expect(small.limits.contentBytes).toBe(1024);

    const fallback = await tool.execute({ threadId: branch.id, path: 'src/long.ts', expectedHead: head }, ctx) as CrewDiffContents;
    expect(fallback.after).toMatchObject({ truncated: true });
    expect(fallback.after!.bytes).toBeLessThanOrEqual(MAX_CONTENT_BYTES);
    expect(fallback.limits.contentBytes).toBe(MAX_CONTENT_BYTES);
  });

  it('marks a binary path instead of returning its bytes', async () => {
    const instance = await bench();
    const branch = await worker(instance, 'Add a logo');
    write(branch.worktree!, 'assets/logo.bin', Uint8Array.from([0, 1, 2, 3, 255, 0, 80, 78, 71]));
    const head = await commit(instance, branch, 'Add a logo');
    const tool = toolFor(instance);
    const ctx = toolCtx(instance.captain.sessionId);

    const metadata = await tool.execute({ threadId: branch.id }, ctx) as CrewDiffMetadata;
    expect(metadata.files).toMatchObject([{ path: 'assets/logo.bin', status: 'added', binary: true }]);

    const contents = await tool.execute({ threadId: branch.id, path: 'assets/logo.bin', expectedHead: head }, ctx) as CrewDiffContents;
    expect(contents).toMatchObject({ binary: true, before: null, after: null });
  });

  it('refuses traversal, arbitrary and unchanged paths without reading them', async () => {
    const instance = await bench();
    const branch = await worker(instance, 'Add truncate');
    write(branch.worktree!, 'src/text.ts', TRUNCATE_A);
    const head = await commit(instance, branch, 'Review A');
    const tool = toolFor(instance);
    const ctx = toolCtx(instance.captain.sessionId);

    for (const path of ['src/app.ts', '.git/config', 'src/../src/text.ts', '../../etc/passwd', '/etc/passwd']) {
      const error = await tool.execute({ threadId: branch.id, path, expectedHead: head }, ctx).catch((reason: unknown) => reason);
      expect(error).toBeInstanceOf(Error);
      expect(String((error as Error).message)).toMatch(/changed path|project root/);
      expect(String((error as Error).message)).not.toContain('root:x:');
    }
  });

  it('refuses contents without a full reviewed head, and bounds the request itself', async () => {
    const instance = await bench();
    const branch = await worker(instance, 'Add truncate');
    write(branch.worktree!, 'src/text.ts', TRUNCATE_A);
    const head = await commit(instance, branch, 'Review A');
    const tool = toolFor(instance);
    const ctx = toolCtx(instance.captain.sessionId);

    await expect(tool.execute({ threadId: branch.id, path: 'src/text.ts' }, ctx)).rejects.toThrow(/requires expectedHead/);
    await expect(tool.execute({ threadId: branch.id, path: 'src/text.ts', expectedHead: head.slice(0, 7) }, ctx)).rejects.toThrow(/full revision/);
    await expect(tool.execute({ threadId: branch.id, maxBytes: 1024 }, ctx)).rejects.toThrow(/maxBytes/);
    await expect(tool.execute({ threadId: branch.id, path: 'src/text.ts', expectedHead: head, maxBytes: 64 }, ctx)).rejects.toThrow(/between 512 and 16384/);
    expect(tool.input.safeParse({ threadId: branch.id, expectedHead: 'abc1234' }).success).toBe(false);
    expect(tool.input.safeParse({ threadId: branch.id, expectedHead: head, path: 'src/text.ts', maxBytes: 1024 }).success).toBe(true);
  });

  it('refuses a worker of another captain and every non-captain session', async () => {
    const instance = await bench();
    const branch = await worker(instance, 'Add truncate');
    write(branch.worktree!, 'src/text.ts', TRUNCATE_A);
    const head = await commit(instance, branch, 'Review A');
    const otherCaptain = instance.workspace.createThread(instance.sessions, instance.project, {
      title: 'Another captain', provider: 'fake', model: 'fake', branch: 'main', role: 'captain',
    });
    const standalone = instance.workspace.createThread(instance.sessions, instance.project, { title: 'A person', provider: 'fake', model: 'fake' });
    const tool = toolFor(instance);

    await expect(tool.execute({ threadId: branch.id, path: 'src/text.ts', expectedHead: head }, toolCtx(otherCaptain.sessionId))).rejects.toThrow(/Unknown worker/);
    await expect(tool.execute({ threadId: branch.id }, toolCtx(branch.sessionId))).rejects.toThrow(/only available to a captain/);
    await expect(tool.execute({ threadId: branch.id }, toolCtx(standalone.sessionId))).rejects.toThrow(/only available to a captain/);
    expect(await tool.execute({ threadId: branch.id }, toolCtx(instance.captain.sessionId))).toMatchObject({ head });
  });

  it('returns the exact head of an empty branch and refuses its contents', async () => {
    const instance = await bench();
    const branch = await worker(instance, 'Nothing yet');
    const base = (await git(root, ['rev-parse', 'main'])).trim();
    const tool = toolFor(instance);

    const metadata = await tool.execute({ threadId: branch.id }, toolCtx(instance.captain.sessionId)) as CrewDiffMetadata;
    expect(metadata).toMatchObject({ head: base, mergeBase: base, empty: true, commits: [], files: [], fileCount: 0 });
    await expect(tool.execute({ threadId: branch.id, path: 'src/app.ts', expectedHead: base }, toolCtx(instance.captain.sessionId))).rejects.toThrow(/not a changed path/);
  });

  it('fails closed when a comparison does not name the revision it measured', async () => {
    const instance = await bench();
    const branch = await worker(instance, 'Add truncate');
    write(branch.worktree!, 'src/text.ts', TRUNCATE_A);
    await commit(instance, branch, 'Review A');
    const source: CrewReviewSource = {
      captainFor: (sessionId) => instance.crew.captainFor(sessionId),
      async diff(captain, workerId) {
        const { head: _head, ...rest } = await instance.crew.diff(captain, workerId) as BranchDiff & { head?: string };
        // A comparison that predates the published head: the tool must refuse, never guess one.
        return rest as unknown as BranchDiff & { head?: string };
      },
    };

    await expect(crewDiffTool(source).execute({ threadId: branch.id }, toolCtx(instance.captain.sessionId))).rejects.toThrow(/does not name the revision/);
  });

  it('lists bounded commits and files while reporting the true totals', async () => {
    const instance = await bench();
    const files: FileChange[] = Array.from({ length: MAX_FILES_LISTED + 1 }, (_, index) => ({
      path: `src/file-${index}.ts`, before: 'old\n', after: 'new\n', additions: 1, deletions: 1, status: 'modified' as const,
    }));
    const commits: BranchCommit[] = Array.from({ length: MAX_COMMITS_LISTED + 1 }, (_, index) => ({
      sha: index.toString(16).padStart(40, '0'), shortSha: index.toString(16).padStart(7, '0'), subject: `Commit ${index}`, author: 'Extendo Test', at: '2026-12-18T00:00:00Z',
    }));
    const tool = crewDiffTool({
      captainFor: () => instance.captain,
      diff: async () => ({
        base: 'main', branch: 'extendo/many', mergeBase: 'e'.repeat(40), commits, files, empty: false,
        head: 'f'.repeat(40),
      }),
    });

    const metadata = await tool.execute({ threadId: 'worker-any' }, toolCtx(instance.captain.sessionId)) as CrewDiffMetadata;
    expect(metadata).toMatchObject({
      head: 'f'.repeat(40), commitCount: MAX_COMMITS_LISTED + 1, commitsTruncated: true, fileCount: MAX_FILES_LISTED + 1, filesTruncated: true,
    });
    expect(metadata.files).toHaveLength(MAX_FILES_LISTED);
    expect(metadata.commits).toHaveLength(MAX_COMMITS_LISTED);
  });
});
