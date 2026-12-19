import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import {
  deriveThreadState, fullObjectIdPattern, openTurn, steerInOpenTurn,
  type AgentStatus, type BranchDiff, type CrewMember, type CrewTurnSettlement, type Ctx, type InputAuthor,
  type Issue, type IssueComment, type IssueState, type Landed, type Provider, type PullRequest, type Registry, type SteerMode,
  type Thread, type Tool, type ToolCtx, type TurnOutcome,
} from '@extendo/contracts';
import type { AgentRuntime, SystemSection } from '@extendo/agent';
import { projectMessages, type SessionStore } from '@extendo/session';
import { GitError, type GitService } from '@extendo/git';
import { crewDiffTool } from './crewDiffTool.js';
import type { ThreadRow, WorkspaceState } from './state.js';
import { verificationForTurn, workerTurnOptions, workerVerificationInstructions } from './workerVerification.js';
import { CODEX } from './codex.js';

export const DEFAULT_MAX_CREW = 4;
export const MAX_WAIT_MS = 120_000;
export const landingInput = z.object({
  expectedHead: z.string().regex(fullObjectIdPattern, 'Provide the full reviewed commit ID'),
  target: z.string().trim().min(1).max(240),
});

/** A worker's turn that ended, as the captain's log records it. */
export interface CrewWake extends CrewTurnSettlement {
  workerId: string;
  workerSessionId: string;
  title: string;
  report: string;
}

export interface CrewWaitResult {
  threadId: string;
  title: string;
  status: AgentStatus;
  outcome?: TurnOutcome;
  report?: string;
  timedOut: boolean;
}

export interface CrewOptions {
  ctx: Ctx;
  workspace: WorkspaceState;
  sessions: SessionStore;
  agent: AgentRuntime;
  git: GitService;
  pullRequests?: { read(input: { cwd: string; branch: string }): Promise<PullRequest | undefined> };
  maxCrew?: number;
}

interface Waiter {
  resolve: (result: CrewWaitResult) => void;
}

const slug = (text: string) => text.normalize('NFKD').replace(/[^\w\s-]/g, '').trim().replace(/\s+/g, '-').slice(0, 40).toLowerCase() || 'worker';

function reportOf(events: ReturnType<SessionStore['replay']>): string | undefined {
  const messages = projectMessages(events);
  const last = messages.findLast((message) => message.role === 'assistant');
  return last?.role === 'assistant' ? last.content.trim() || undefined : undefined;
}

function lastTurnEnd(events: ReturnType<SessionStore['replay']>) {
  return events.findLast((event) => event.type === 'turn/end');
}

function wakesIn(events: ReturnType<SessionStore['replay']>) {
  return events.filter((event) => event.type === 'crew/wake');
}

/**
 * The crew's durable spine. A worker's turn end is written to the captain's own log as a
 * `crew/wake` event, so a completion survives a process restart: on boot the service reads every
 * worker's last turn end and appends the wake the captain's log is missing. Nothing here wakes a
 * captain twice: the wake's workerId and turnId are the idempotency key.
 */
export class CrewService {
  private readonly waiters = new Map<string, Set<Waiter>>();
  private readonly settling = new Map<string, Promise<void>>();
  private readonly creating = new Set<string>();
  private readonly landing = new Set<string>();
  private readonly landingTargets = new Set<string>();
  private readonly maxCrew: number;
  private closed = false;
  private readonly ready: Promise<void>;

  constructor(private readonly options: CrewOptions) {
    this.maxCrew = options.maxCrew ?? DEFAULT_MAX_CREW;
    options.ctx.on('session/event', ({ sessionId, event }) => {
      if (event.type !== 'turn/end' || this.closed) return;
      if (options.workspace.threadBySession(sessionId)?.role !== 'worker') {
        void this.afterTurn(sessionId, event);
        return;
      }
      const current = this.settling.get(sessionId);
      const settled = Promise.resolve(current).then(() => this.afterTurn(sessionId, event));
      this.settling.set(sessionId, settled);
      void settled.then(() => {
        if (this.settling.get(sessionId) !== settled) return;
        this.settling.delete(sessionId);
        if (!this.closed) options.ctx.emit('thread/changed', { sessionId });
      });
    });
    this.ready = this.reconcile();
  }

  /** Waits for the boot reconciliation so a restart's pending wakes land before the server serves. */
  async whenReady(): Promise<void> {
    await this.ready;
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const set of this.waiters.values()) {
      for (const waiter of set) {
        waiter.resolve({ threadId: '', title: '', status: 'idle', timedOut: true });
      }
    }
    this.waiters.clear();
  }

  /** The captain row behind a tool call's session, or a clear refusal. */
  captainFor(sessionId: string): ThreadRow {
    const row = this.options.workspace.threadBySession(sessionId);
    if (!row || row.role !== 'captain') throw new Error('This tool is only available to a captain');
    return row;
  }

  async create(captain: ThreadRow, input: { title: string; brief: string; base?: string }, author: InputAuthor = 'captain'): Promise<CrewMemberSummary & { turnId: string }> {
    if (this.creating.has(captain.id)) throw new GitError('unsafe', 'A worker checkout is already being created for this captain.');
    this.creating.add(captain.id);
    try {
      return await this.createWorker(captain, input, author);
    } finally {
      this.creating.delete(captain.id);
    }
  }

  private async createWorker(captain: ThreadRow, input: { title: string; brief: string; base?: string }, author: InputAuthor) {
    const workers = this.options.workspace.workersOf(captain.id).filter((worker) => !worker.archived);
    if (workers.length >= this.maxCrew) {
      throw new Error(`Crew cap reached: ${this.maxCrew} concurrent workers. Archive a worker or wait for one to finish before starting another.`);
    }
    const project = this.options.workspace.project(captain.projectId);
    if (!project) throw new Error('The captain has no project to start a worker in');
    const worktree = await this.options.git.createWorktree(project.path, { title: input.title, base: input.base ?? captain.branch ?? undefined });
    const row = this.options.workspace.createThread(this.options.sessions, project, {
      title: input.title,
      provider: captain.provider,
      model: captain.model,
      branch: worktree.branch,
      base: worktree.base,
      baseCommit: worktree.baseCommit,
      role: 'worker',
      captainId: captain.id,
    });
    this.options.workspace.setThreadCheckout(row.sessionId, {
      cwd: worktree.path, branch: worktree.branch, worktree: worktree.path, base: worktree.base, baseCommit: worktree.baseCommit,
    });
    this.options.sessions.move(row.sessionId, worktree.path);
    const worker = { ...row, cwd: worktree.path, worktree: worktree.path };
    const handle = this.options.agent.start(row.sessionId, input.brief, workerTurnOptions(worker, author));
    void handle.done.catch((error) => this.options.ctx.logger.warn(`worker ${row.id} failed: ${error instanceof Error ? error.message : String(error)}`));
    return { ...await this.summary(worker), turnId: handle.turnId };
  }

  async list(captain: ThreadRow): Promise<CrewMemberSummary[]> {
    const workers = this.options.workspace.workersOf(captain.id).filter((worker) => !worker.archived);
    return Promise.all(workers.map((worker) => this.summary(worker)));
  }

  async read(captain: ThreadRow, workerId: string, transcript = false): Promise<Record<string, unknown>> {
    const worker = this.worker(captain, workerId);
    const events = this.options.sessions.replay(worker.sessionId);
    const messages = projectMessages(events);
    const summary = await this.summary(worker);
    return {
      ...summary,
      report: summary.report,
      ...(transcript ? { transcript: messages } : {}),
    };
  }

  /**
   * Sends a worker a message. An idle worker starts a turn. A running worker is steered, and the mode
   * says how: `queue` is delivered at its next step boundary, `interrupt` ends the current turn first
   * and starts a new one with the message. The mode is written to the worker's own log either way, so
   * "it was queued" and "its turn was interrupted" are different durable facts, not a UI hint.
   */
  async message(captain: ThreadRow, workerId: string, text: string, mode: SteerMode = 'queue', author: InputAuthor = 'captain') {
    const worker = this.worker(captain, workerId);
    if (worker.archived || this.landing.has(worker.id)) throw new GitError('unsafe', 'This worker is archived or landing');
    if (this.settling.has(worker.sessionId)) throw new GitError('unsafe', 'This worker is still settling its last turn. Wait for the report.');
    const status = this.options.agent.status(worker.sessionId);
    const turnId = openTurn(this.options.sessions.replay(worker.sessionId));
    if (status === 'working' || status === 'waiting') {
      if (mode === 'interrupt') {
        this.options.sessions.append(worker.sessionId, { type: 'crew/steer', data: { workerId: worker.id, mode, text, turnId } });
        const started = await this.options.agent.interrupt(worker.sessionId, text, workerTurnOptions(worker, author));
        void started.done.catch((error) => this.options.ctx.logger.warn(`worker ${worker.id} failed: ${error instanceof Error ? error.message : String(error)}`));
        return { threadId: worker.id, delivered: 'interrupt' as const, turnId: started.turnId };
      }
      if (worker.provider === CODEX) throw new GitError('unsafe', 'Wait for Codex to finish, or stop and replace its turn.');
      if (this.options.agent.steer(worker.sessionId, text, author)) {
        this.options.sessions.append(worker.sessionId, { type: 'crew/steer', data: { workerId: worker.id, mode: 'queue', text, turnId } });
        return { threadId: worker.id, delivered: 'queue' as const, turnId };
      }
    }
    const handle = this.options.agent.start(worker.sessionId, text, workerTurnOptions(worker, author));
    void handle.done.catch((error) => this.options.ctx.logger.warn(`worker ${worker.id} failed: ${error instanceof Error ? error.message : String(error)}`));
    return { threadId: worker.id, delivered: 'turn' as const, turnId: handle.turnId };
  }

  /** The worker's branch against the branch it was cut from: its commits and the merge diff. */
  async diff(captain: ThreadRow, workerId: string): Promise<BranchDiff> {
    const worker = this.worker(captain, workerId);
    if (!worker.branch) throw new Error(`${worker.title} has no branch to review`);
    const project = this.options.workspace.project(captain.projectId);
    const cwd = worker.worktree ?? project?.path ?? worker.cwd;
    return this.options.git.compare(cwd, { base: workerBase(worker), branch: worker.branch, from: worker.baseCommit });
  }

  /**
   * Lands a worker's branch on the branch the crew was cut from. The merge is proven clean before
   * anything moves, so a conflict leaves every branch and worktree where it was; the branch and the
   * worktree stay afterwards, because landing work is not the same as discarding the place it was
   * written in.
   */
  async integrate(captain: ThreadRow, workerId: string, input: z.infer<typeof landingInput>, signal?: AbortSignal): Promise<{ landed: Landed; worker: CrewMemberSummary }> {
    const worker = this.worker(captain, workerId);
    if (!worker.branch) throw new Error(`${worker.title} has no branch to land`);
    const project = this.options.workspace.project(captain.projectId);
    if (!project) throw new Error('The captain has no project to land work in');
    const guard = () => {
      signal?.throwIfAborted();
      const live = this.worker(captain, workerId);
      const target = workerBase(live);
      if (input.target !== target || live.branch !== worker.branch || live.worktree !== worker.worktree) {
        throw new GitError('unsafe', `The landing context changed. Review ${live.title} for ${target} before landing.`, {
          expectedTarget: input.target, actualTarget: target,
        });
      }
      const status = this.options.agent.status(worker.sessionId);
      if (live.archived || status === 'working' || status === 'waiting' || this.settling.has(worker.sessionId)) {
        throw new GitError('unsafe', 'The worker is archived or has not settled. Review again after it finishes.');
      }
    };
    guard();
    const targetKey = `${project.path}\0${input.target}`;
    if (this.landing.has(worker.id) || this.landingTargets.has(targetKey)) {
      throw new GitError('unsafe', 'This worker or target already has a landing in progress');
    }
    this.landing.add(worker.id);
    this.landingTargets.add(targetKey);
    try {
      const result = await this.options.git.integrate(project.path, { ...input, branch: worker.branch, guard });
      const event = this.options.sessions.append(captain.sessionId, {
        type: 'crew/land',
        data: {
          workerId: worker.id, branch: result.branch, target: result.target, head: result.head,
          commit: result.commit, shortCommit: result.shortCommit, mode: result.mode,
        },
      });
      const landed: Landed = { target: result.target, head: result.head, commit: result.commit, shortCommit: result.shortCommit, mode: result.mode, at: event.ts };
      return { landed, worker: await this.summary(worker) };
    } finally {
      this.landing.delete(worker.id);
      this.landingTargets.delete(targetKey);
    }
  }

  async landingStatus(captain: ThreadRow, workerId: string, input: z.infer<typeof landingInput>) {
    const worker = this.worker(captain, workerId);
    const project = this.options.workspace.project(captain.projectId);
    if (!project || input.target !== workerBase(worker)) {
      throw new GitError('unsafe', 'This worker no longer has the reviewed landing target. Check the original target in Git.');
    }
    const target = await this.options.git.targetContains(project.path, input.target, input.expectedHead.toLowerCase());
    const landed = landingsIn(this.options.sessions.replay(captain.sessionId), worker.id)
      .findLast((receipt) => receipt.target === input.target && receipt.head === input.expectedHead.toLowerCase());
    return { ...target, landed, pending: this.landingTargets.has(`${project.path}\0${input.target}`) };
  }

  async archive(captain: ThreadRow, workerId: string): Promise<Record<string, unknown>> {
    const worker = this.worker(captain, workerId);
    if (this.landing.has(worker.id)) throw new GitError('unsafe', 'Wait for the worker’s landing to settle before archiving it');
    this.options.agent.cancel(worker.sessionId);
    this.options.workspace.setThreadArchived(worker.id, true);
    return { threadId: worker.id, archived: true };
  }

  async wait(captain: ThreadRow, threadIds: string[], timeoutMs: number, signal: AbortSignal): Promise<CrewWaitResult[]> {
    const workers = threadIds.map((id) => this.worker(captain, id));
    const pending = workers.filter((worker) => this.options.agent.status(worker.sessionId) === 'working' || this.options.agent.status(worker.sessionId) === 'waiting');
    if (!pending.length) return Promise.all(workers.map((worker) => this.result(worker, false)));
    const finished = new Promise<CrewWaitResult[]>((resolve) => {
      let remaining = pending.length;
      const results: CrewWaitResult[] = [];
      const done = (result: CrewWaitResult) => {
        results.push(result);
        remaining -= 1;
        if (remaining === 0) resolve(results);
      };
      for (const worker of pending) {
        const set = this.waiters.get(worker.id) ?? new Set<Waiter>();
        set.add({ resolve: done });
        this.waiters.set(worker.id, set);
      }
    });
    const timer = delay(timeoutMs).then(() => 'timeout' as const);
    const signalAbort = new Promise<'timeout'>((resolve) => {
      signal.addEventListener('abort', () => resolve('timeout'), { once: true });
    });
    const outcome = await Promise.race([finished, timer, signalAbort]);
    if (Array.isArray(outcome)) return outcome;
    return Promise.all(workers.map((worker) => this.result(worker, true)));
  }

  async issues(captain: ThreadRow): Promise<Issue[]> {
    return this.options.workspace.issues({ captainId: captain.id });
  }

  async createIssue(captain: ThreadRow, input: { title: string; body?: string; state?: IssueState; assigneeId?: string; parentId?: string }): Promise<Issue> {
    const project = this.options.workspace.project(captain.projectId);
    if (!project) throw new Error('The captain has no project to file an issue in');
    return this.options.workspace.createIssue(project, { ...input, captainId: captain.id });
  }

  async updateIssue(captain: ThreadRow, id: string, patch: { title?: string; body?: string; state?: IssueState; assigneeId?: string | null; parentId?: string | null }): Promise<Issue> {
    const issue = this.options.workspace.issue(id);
    if (!issue || issue.captainId !== captain.id) throw new Error(`Unknown issue ${id}`);
    const updated = this.options.workspace.updateIssue(id, patch);
    if (!updated) throw new Error(`Unknown issue ${id}`);
    return updated;
  }

  async readIssue(captain: ThreadRow, id: string): Promise<Record<string, unknown>> {
    const issue = this.options.workspace.issue(id);
    if (!issue || issue.captainId !== captain.id) throw new Error(`Unknown issue ${id}`);
    return { ...issue, comments: this.options.workspace.issueComments(id) };
  }

  async commentIssue(captain: ThreadRow, id: string, body: string): Promise<IssueComment> {
    const issue = this.options.workspace.issue(id);
    if (!issue || issue.captainId !== captain.id) throw new Error(`Unknown issue ${id}`);
    return this.options.workspace.addIssueComment(id, captain.id, body);
  }

  private worker(captain: ThreadRow, workerId: string): ThreadRow {
    const worker = this.options.workspace.thread(workerId);
    if (!worker || worker.captainId !== captain.id) throw new Error(`Unknown worker ${workerId} for this captain`);
    return worker;
  }

  private async summary(worker: ThreadRow): Promise<CrewMemberSummary> {
    const events = this.options.sessions.replay(worker.sessionId);
    const state = deriveThreadState({ events }).state;
    const pullRequest = worker.branch && this.options.pullRequests
      ? await this.options.pullRequests.read({ cwd: worker.cwd, branch: worker.branch }).catch(() => undefined)
      : undefined;
    const openIssue = this.options.workspace.issues({ assigneeId: worker.id }).find((issue) => issue.state !== 'done' && issue.state !== 'canceled');
    const captain = worker.captainId ? this.options.workspace.thread(worker.captainId) : undefined;
    const captainEvents = captain ? this.options.sessions.replay(captain.sessionId) : [];
    const landed = landingsIn(captainEvents, worker.id).at(-1);
    const wake = wakesIn(captainEvents).findLast((event) => event.data.workerId === worker.id);
    const status = this.settling.has(worker.sessionId) ? 'working' : this.options.agent.status(worker.sessionId);
    return {
      threadId: worker.id,
      sessionId: worker.sessionId,
      title: worker.title,
      role: worker.role ?? 'worker',
      status,
      state,
      branch: worker.branch,
      base: worker.base,
      baseCommit: worker.baseCommit,
      worktree: worker.worktree,
      report: worker.report,
      reportAt: worker.reportAt,
      pullRequest,
      issueId: openIssue?.id,
      archived: worker.archived,
      landed,
      approval: this.options.agent.approvals(worker.sessionId)[0],
      latestSettledTurn: wake?.data,
      verification: wake?.data.verification,
      steer: status === 'working' || status === 'waiting' ? steerInOpenTurn(events) : undefined,
    };
  }

  private async result(worker: ThreadRow, timedOut: boolean): Promise<CrewWaitResult> {
    const events = this.options.sessions.replay(worker.sessionId);
    const end = lastTurnEnd(events);
    return {
      threadId: worker.id,
      title: worker.title,
      status: this.options.agent.status(worker.sessionId),
      outcome: end?.type === 'turn/end' ? end.data.outcome : undefined,
      report: reportOf(events),
      timedOut,
    };
  }

  private async afterTurn(sessionId: string, event: { type: 'turn/end'; data: { turnId: string; outcome: TurnOutcome }; ts: string; seq: number }): Promise<void> {
    try {
      await this.recordTurnEnd(sessionId, event);
    } catch (error) {
      if (!this.closed) this.options.ctx.logger.warn(`crew could not record ${sessionId}'s turn end: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async recordTurnEnd(sessionId: string, event: { type: 'turn/end'; data: { turnId: string; outcome: TurnOutcome }; ts: string; seq: number }): Promise<void> {
    if (this.closed) return;
    const row = this.options.workspace.threadBySession(sessionId);
    if (!row) return;
    if (row.role === 'worker') {
      await this.workerTurnEnd(row, event);
      return;
    }
    if (row.role === 'captain') {
      this.deliverWakes(row);
      return;
    }
    const waiters = this.waiters.get(row.id);
    if (waiters) {
      this.waiters.delete(row.id);
      for (const waiter of waiters) void waiter.resolve(await this.result(row, false));
    }
  }

  private async workerTurnEnd(worker: ThreadRow, event: { type: 'turn/end'; data: { turnId: string; outcome: TurnOutcome }; ts: string; seq: number }): Promise<void> {
    const events = this.options.sessions.replay(worker.sessionId);
    const report = reportOf(events.filter(({ data }) => 'turnId' in data && data.turnId === event.data.turnId));
    const settlement: CrewTurnSettlement = {
      turnId: event.data.turnId,
      outcome: event.data.outcome,
      commitResult: 'not-attempted',
      verification: worker.worktree ? verificationForTurn(events, event.data.turnId, worker.worktree) : undefined,
    };
    if (event.data.outcome === 'completed' && worker.worktree) {
      try {
        const commit = await this.options.git.commitAll(worker.worktree, `crew: ${worker.title}`, worker.branch);
        settlement.commitResult = commit ? 'committed' : 'no-changes';
        settlement.head = commit?.sha || undefined;
      } catch (error) {
        settlement.commitResult = 'failed';
        settlement.commitError = error instanceof Error ? error.message : String(error);
        this.options.ctx.logger.warn(`worker ${worker.id} could not commit its worktree: ${settlement.commitError}`);
      }
    }
    if (worker.worktree && worker.branch && !settlement.head) {
      const status = await Promise.resolve().then(() => this.options.git.status(worker.worktree!)).catch(() => undefined);
      if (status?.branch === worker.branch) settlement.head = status?.head;
    }
    if (this.closed) return;
    if (report) this.options.workspace.setThreadReport(worker.sessionId, report, event.ts);
    const captain = worker.captainId ? this.options.workspace.thread(worker.captainId) : undefined;
    if (!captain || captain.role !== 'captain') return;
    const captainEvents = this.options.sessions.replay(captain.sessionId);
    const already = wakesIn(captainEvents).some((wake) => wake.type === 'crew/wake' && wake.data.workerId === worker.id && wake.data.turnId === event.data.turnId);
    if (!already) {
      this.options.sessions.append(captain.sessionId, {
        type: 'crew/wake',
        data: {
          workerId: worker.id,
          workerSessionId: worker.sessionId,
          title: worker.title,
          ...settlement,
          report: report ?? '',
        },
      });
    }
    this.deliverWakes(captain);
    const waiters = this.waiters.get(worker.id);
    if (waiters) {
      this.waiters.delete(worker.id);
      for (const waiter of waiters) void waiter.resolve(await this.result(worker, false));
    }
  }

  private deliverWakes(captain: ThreadRow): void {
    if (this.closed || captain.provider === CODEX) return;
    const { ctx } = this.options;
    if (ctx.has('providers') && !ctx.get<Registry<Provider>>('providers').get(captain.provider)) return;
    const status = this.options.agent.status(captain.sessionId);
    if (status === 'working' || status === 'waiting') return;
    const events = this.options.sessions.replay(captain.sessionId);
    const boundary = lastTurnEnd(events);
    const pending = wakesIn(events).filter((wake) => !boundary || wake.seq > boundary.seq);
    if (!pending.length) return;
    const handle = this.options.agent.start(captain.sessionId, 'A worker finished. Read its report and decide what happens next.', {
      provider: captain.provider,
      model: captain.model,
      interactive: false,
      author: 'system',
    });
    void handle.done.catch((error) => this.options.ctx.logger.warn(`captain ${captain.id} failed to wake: ${error instanceof Error ? error.message : String(error)}`));
  }

  /**
   * Reads every worker's last turn end and appends the wake a captain's log is missing. This is the
   * restart path: a completion that happened before the process died still wakes the captain, once.
   */
  private async reconcile(): Promise<void> {
    const workers = this.options.workspace.threads().filter((row) => row.role === 'worker' && !row.archived);
    for (const worker of workers) {
      const events = this.options.sessions.replay(worker.sessionId);
      const end = lastTurnEnd(events);
      if (!end || end.type !== 'turn/end') continue;
      const report = reportOf(events.filter(({ data }) => 'turnId' in data && data.turnId === end.data.turnId));
      if (report) this.options.workspace.setThreadReport(worker.sessionId, report, end.ts);
      const captain = worker.captainId ? this.options.workspace.thread(worker.captainId) : undefined;
      if (!captain || captain.role !== 'captain') continue;
      const captainEvents = this.options.sessions.replay(captain.sessionId);
      const already = wakesIn(captainEvents).some((wake) => wake.type === 'crew/wake' && wake.data.workerId === worker.id && wake.data.turnId === end.data.turnId);
      if (!already) {
        this.options.sessions.append(captain.sessionId, {
          type: 'crew/wake',
          data: {
            workerId: worker.id,
            workerSessionId: worker.sessionId,
            title: worker.title,
            turnId: end.data.turnId,
            outcome: end.data.outcome,
            report: report ?? '',
            verification: worker.worktree ? verificationForTurn(events, end.data.turnId, worker.worktree) : undefined,
          },
        });
      }
    }
    for (const captain of this.options.workspace.threads().filter((row) => row.role === 'captain' && !row.archived)) {
      this.deliverWakes(captain);
    }
  }
}

export type CrewMemberSummary = CrewMember & { state: Thread['state'] };

/** The branch a worker's own branch was cut from. A worker without one cannot be reviewed or landed. */
function workerBase(worker: ThreadRow): string {
  if (!worker.base) throw new Error(`${worker.title} does not record the branch it was cut from, so there is nothing to compare or land against`);
  return worker.base;
}

/** The landings the captain's log records for one worker, oldest first. */
function landingsIn(events: ReturnType<SessionStore['replay']>, workerId: string): Landed[] {
  return events.flatMap((event) => {
    if (event.type !== 'crew/land' || event.data.workerId !== workerId) return [];
    const { target, head, commit, shortCommit, mode } = event.data;
    return [{ target, head, commit, shortCommit, mode, at: event.ts }];
  });
}

export function crewTools(crew: CrewService): Tool[] {
  const captain = (ctx: ToolCtx): ThreadRow => crew.captainFor(ctx.sessionId);
  const createInput = z.object({ title: z.string().min(1).max(240), brief: z.string().min(1).max(20_000), base: z.string().min(1).max(240).optional() });
  const readInput = z.object({ threadId: z.string().min(1).max(128), transcript: z.boolean().optional() });
  const messageInput = z.object({
    threadId: z.string().min(1).max(128),
    text: z.string().min(1).max(20_000),
    mode: z.enum(['queue', 'interrupt']).optional(),
  });
  const landInput = landingInput.extend({ threadId: z.string().min(1).max(128) });
  const waitInput = z.object({ threadIds: z.array(z.string().min(1).max(128)).min(1).max(20), timeoutMs: z.number().int().min(1).max(MAX_WAIT_MS).optional() });
  const archiveInput = z.object({ threadId: z.string().min(1).max(128) });
  const issueCreateInput = z.object({
    title: z.string().min(1).max(240),
    body: z.string().max(20_000).optional(),
    state: z.enum(['open', 'in-progress', 'needs-you', 'in-review', 'done', 'canceled']).optional(),
    assigneeId: z.string().min(1).max(128).optional(),
    parentId: z.string().min(1).max(128).optional(),
  });
  const issueUpdateInput = z.object({
    id: z.string().min(1).max(128),
    title: z.string().min(1).max(240).optional(),
    body: z.string().max(20_000).optional(),
    state: z.enum(['open', 'in-progress', 'needs-you', 'in-review', 'done', 'canceled']).optional(),
    assigneeId: z.string().min(1).max(128).nullable().optional(),
    parentId: z.string().min(1).max(128).nullable().optional(),
  });
  const issueReadInput = z.object({ id: z.string().min(1).max(128) });
  const issueCommentInput = z.object({ id: z.string().min(1).max(128), body: z.string().min(1).max(20_000) });

  return [
    {
      name: 'crew.create',
      description: 'Start a worker thread in its own git worktree and branch. The worker runs the brief you give it and reports back when its turn ends.',
      readOnly: false,
      input: createInput,
      async execute(input, ctx) {
        const row = await crew.create(captain(ctx), input as z.infer<typeof createInput>);
        return row as unknown as Record<string, unknown>;
      },
    },
    {
      name: 'crew.list',
      description: 'List your crew: each worker’s title, status, branch, worktree, last report, and open pull request.',
      readOnly: true,
      input: z.object({}),
      async execute(_input, ctx) {
        return { crew: await crew.list(captain(ctx)) } as unknown as Record<string, unknown>;
      },
    },
    {
      name: 'crew.read',
      description: 'Read one worker’s latest report, or its whole transcript when transcript is true.',
      readOnly: true,
      input: readInput,
      async execute(input, ctx) {
        const value = input as z.infer<typeof readInput>;
        return crew.read(captain(ctx), value.threadId, value.transcript);
      },
    },
    {
      name: 'crew.message',
      description: 'Send a worker a correction or a new brief. An idle worker starts a new turn. A running worker is steered: mode "queue" delivers it at its next step boundary, mode "interrupt" ends the current turn and starts one with it. The default is queue.',
      readOnly: false,
      input: messageInput,
      async execute(input, ctx) {
        const value = input as z.infer<typeof messageInput>;
        return crew.message(captain(ctx), value.threadId, value.text, value.mode ?? 'queue');
      },
    },
    crewDiffTool(crew),
    {
      name: 'crew.land',
      description: 'Propose landing a worker branch. Provide the full expectedHead and exact target from crew.diff. The person must review and allow that revision once. The branch and its worktree are kept.',
      readOnly: false,
      approval: 'once',
      input: landInput,
      async execute(input, ctx) {
        const value = input as z.infer<typeof landInput>;
        return await crew.integrate(captain(ctx), value.threadId, value, ctx.signal) as unknown as Record<string, unknown>;
      },
    },
    {
      name: 'crew.wait',
      description: 'Wait until the named workers finish or the timeout passes. Use this instead of polling.',
      readOnly: true,
      input: waitInput,
      async execute(input, ctx) {
        const value = input as z.infer<typeof waitInput>;
        return { workers: await crew.wait(captain(ctx), value.threadIds, value.timeoutMs ?? 60_000, ctx.signal) } as unknown as Record<string, unknown>;
      },
    },
    {
      name: 'crew.archive',
      description: 'Archive a worker and cancel its turn. The worker’s branch and worktree stay on disk.',
      readOnly: false,
      input: archiveInput,
      async execute(input, ctx) {
        const value = input as z.infer<typeof archiveInput>;
        return crew.archive(captain(ctx), value.threadId);
      },
    },
    {
      name: 'issue.create',
      description: 'File an issue in your project. Use it when work outlives this turn or needs a person’s decision.',
      readOnly: false,
      input: issueCreateInput,
      async execute(input, ctx) {
        return crew.createIssue(captain(ctx), input as z.infer<typeof issueCreateInput>) as unknown as Record<string, unknown>;
      },
    },
    {
      name: 'issue.update',
      description: 'Change an issue’s title, body, state, assignee, or parent.',
      readOnly: false,
      input: issueUpdateInput,
      async execute(input, ctx) {
        const { id, ...patch } = input as z.infer<typeof issueUpdateInput>;
        return crew.updateIssue(captain(ctx), id, patch) as unknown as Record<string, unknown>;
      },
    },
    {
      name: 'issue.read',
      description: 'Read one issue with its comments.',
      readOnly: true,
      input: issueReadInput,
      async execute(input, ctx) {
        return crew.readIssue(captain(ctx), (input as z.infer<typeof issueReadInput>).id);
      },
    },
    {
      name: 'issue.comment',
      description: 'Add a comment to an issue. The comment is authored by the captain thread.',
      readOnly: false,
      input: issueCommentInput,
      async execute(input, ctx) {
        const value = input as z.infer<typeof issueCommentInput>;
        return crew.commentIssue(captain(ctx), value.id, value.body) as unknown as Record<string, unknown>;
      },
    },
  ];
}

export const captainInstructions = `You are a captain. You direct a crew of workers, each in its own git worktree and branch.

- Delegate work to a worker with crew.create. Give it a title and a complete brief; it starts immediately.
- Use crew.wait to block until a worker finishes. Never poll crew.list in a loop.
- Read a worker's report with crew.read. Review its branch with crew.diff before you land it; ask for the transcript only when the diff and the report are not enough.
- Send a correction or a new brief with crew.message. A running worker takes mode "queue" at its next step, or "interrupt" to end its turn and start over with your message. Do not send a worker a message just to say you are waiting.
- Propose landing finished work with crew.land using the full head and target reported by crew.diff. The person must review that revision and allow it once. Read any refusal and address it instead of retrying.
- File an issue when work outlives this turn or needs a person's decision. Move it through its states as the work moves.
- When you report to the person, say what changed: what a worker shipped, what failed, and what needs them. One short paragraph, not a status table.
- A worker completing wakes you once. If you already have its report, do not ask for it again.`;

export const workerInstructions = `You are a worker on a captain's crew. You own one git worktree and one branch. Make the change in your worktree, verify it, and report what you actually did and what you could not verify. Your turn's final message is your report to the captain.\n\n${workerVerificationInstructions}`;

export function crewPlugin(options: { git: GitService; maxCrew?: number }) {
  return {
    name: 'crew',
    async apply(ctx: Ctx) {
      const workspace = ctx.get<WorkspaceState>('workspace');
      const sessions = ctx.get<SessionStore>('sessions');
      const agent = ctx.get<AgentRuntime>('agent');
      const pullRequests = ctx.has('pullRequests') ? ctx.get<CrewOptions['pullRequests']>('pullRequests') : undefined;
      const crew = new CrewService({ ctx, workspace, sessions, agent, git: options.git, pullRequests, maxCrew: options.maxCrew });
      ctx.provide('crew', crew);
      ctx.onWaterfall('tools/pre-execute', (value, next) => {
        const { call, context } = value;
        if (call.name !== 'crew.create') return next(value);
        const captain = workspace.threadBySession(context.sessionId);
        if (captain?.role !== 'captain') return { ...value, denied: 'Only a captain can create crew workers' };
        const input = call.input;
        if (!input || typeof input !== 'object' || Array.isArray(input) || input.base !== undefined) return next(value);
        if (!captain.branch) return { ...value, denied: 'Select a captain branch before creating a worker' };
        return next({ ...value, call: { ...call, input: { ...input, base: captain.branch } } });
      });
      const registry = ctx.get<Registry<Tool>>('tools');
      for (const tool of crewTools(crew)) registry.register(ctx, tool.name, tool);
      ctx.get<Registry<SystemSection>>('system').register(ctx, 'crew', {
        name: 'crew',
        text: ({ session }) => {
          const role = workspace.threadBySession(session.id)?.role;
          return role === 'captain' ? captainInstructions : role === 'worker' ? workerInstructions : '';
        },
      });
      ctx.effect(() => () => { void crew.close(); });
    },
  };
}
