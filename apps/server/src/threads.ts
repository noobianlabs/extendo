import type { AgentRuntime } from '@extendo/agent';
import {
  deriveThreadState, openTurn, projectSubagents, steerInOpenTurn,
  type CrewMember, type CrewTurnSettlement, type Landed, type PullRequest, type SessionEvent, type Subagent, type Thread,
} from '@extendo/contracts';
import type { PullRequestReader } from '@extendo/pullrequests';
import type { SessionStore } from '@extendo/session';
import type { ThreadRow, WorkspaceState } from './state.js';
import { verificationForTurn } from './workerVerification.js';
import { CODEX } from './codex.js';

export interface ThreadViewerOptions {
  workspace: WorkspaceState;
  sessions: SessionStore;
  agent: Pick<AgentRuntime, 'status' | 'approvals'>;
  pullRequests?: PullRequestReader;
  preview?: (thread: ThreadRow) => Thread['preview'];
  pullRequestTtlMs?: number;
}

interface CachedPullRequest {
  at: number;
  branch: string;
  value: Promise<PullRequest | undefined>;
}

interface Log {
  seq: number;
  events: SessionEvent[];
  subagents: Subagent[];
}

function workerHistory(events: SessionEvent[], worker: ThreadRow, log: SessionEvent[]) {
  const end = log.findLast((event) => event.type === 'turn/end');
  const wakes = events.filter((event) => event.type === 'crew/wake' && event.data.workerId === worker.id);
  const wake = wakes.findLast((event) => event.type === 'crew/wake' && event.data.turnId === end?.data.turnId) ?? wakes.at(-1);
  const landing = events.findLast((event) => event.type === 'crew/land' && event.data.workerId === worker.id);
  let settled: CrewTurnSettlement | undefined;
  let landed: Landed | undefined;
  if (wake?.type === 'crew/wake') {
    const { turnId, outcome, head, commitResult, commitError, verification } = wake.data;
    settled = { turnId, outcome, head, commitResult, commitError, verification };
  }
  if (landing?.type === 'crew/land') {
    const { target, head, commit, shortCommit, mode } = landing.data;
    landed = { target, head, commit, shortCommit, mode, at: landing.ts };
  }
  const settling = Boolean(end && end.data.turnId !== settled?.turnId);
  return { settled, settledAt: wake?.ts, landed, baseCommit: worker.baseCommit, settling };
}

export class ThreadViewer {
  private readonly logs = new Map<string, Log>();
  private readonly transitions = new Map<string, Pick<Thread, 'state' | 'stateSince'>>();
  private readonly pullRequests = new Map<string, CachedPullRequest>();
  private readonly ttl: number;

  constructor(private readonly options: ThreadViewerOptions) {
    this.ttl = options.pullRequestTtlMs ?? 20_000;
  }

  async list(projectId?: string): Promise<Thread[]> {
    const rows = this.options.workspace.threads(projectId).filter((row) => !row.archived);
    const snapshots = await Promise.all(rows.map((row) => this.view(row)));
    return snapshots.filter((row): row is Thread => Boolean(row && !row.archived));
  }

  async get(sessionId: string): Promise<Thread | undefined> {
    const row = this.options.workspace.threadBySession(sessionId);
    return row ? this.view(row) : undefined;
  }

  /** Drops cached reads for one thread, or every thread when no session is named. */
  invalidate(sessionId?: string): void {
    if (sessionId) {
      this.logs.delete(sessionId);
      this.pullRequests.delete(sessionId);
      return;
    }
    this.logs.clear();
    this.pullRequests.clear();
  }

  private async view(original: ThreadRow): Promise<Thread | undefined> {
    const { workspace } = this.options;
    const workers = original.role === 'captain' ? workspace.workersOf(original.id).filter((worker) => !worker.archived) : [];
    const prs = await Promise.all([original, ...workers].map((item) => this.pullRequest(item)));
    const row = workspace.thread(original.id);
    if (!row) return;
    const captain = row.role === 'worker' && row.captainId ? workspace.thread(row.captainId) : undefined;
    const history = captain ? workerHistory(this.log(captain).events, row, this.log(row).events) : undefined;
    const crew = row.role === 'captain' ? this.crew(row, new Map(workers.map((item, i) => [item.id, prs[i + 1]]))) : undefined;
    return this.project(row, prs[0], history, crew);
  }

  private project(row: ThreadRow, pullRequest?: PullRequest, history?: ReturnType<typeof workerHistory>, crew?: CrewMember[]): Thread {
    const { workspace, agent } = this.options;
    const { events, subagents } = this.log(row);
    const status = agent.status(row.sessionId);
    const approvals = agent.approvals(row.sessionId);
    const issues = crew ? workspace.issues({ captainId: row.id }) : undefined;
    const derived = deriveThreadState({
      events, subagents, status, approvals, pullRequest, crew, issues, worker: history,
    });
    const previous = this.transitions.get(row.sessionId);
    const stateSince = previous?.state === derived.state ? previous.stateSince
      : previous ? new Date().toISOString() : derived.since ?? new Date().toISOString();
    this.transitions.set(row.sessionId, { state: derived.state, stateSince });
    return {
      ...row,
      status,
      approvals,
      state: derived.state,
      stateSince,
      stateReason: derived.reason,
      subagents,
      pullRequest,
      crew,
      issues,
      preview: this.options.preview?.(row),
    };
  }

  private crew(captain: ThreadRow, prs: Map<string, PullRequest | undefined>): CrewMember[] {
    const captainEvents = this.log(captain).events;
    const workers = this.options.workspace.workersOf(captain.id).filter((worker) => !worker.archived);
    return workers.map((worker) => {
      const { events } = this.log(worker);
      const history = workerHistory(captainEvents, worker, events);
      const view = this.project(worker, prs.get(worker.id), history);
      const issue = this.options.workspace.issues({ assigneeId: worker.id })
        .find((candidate) => candidate.state !== 'done' && candidate.state !== 'canceled');
      const turn = openTurn(events);
      const verifying = turn ?? (history.settling ? events.findLast((event) => event.type === 'turn/end')?.data.turnId : undefined);
      return {
        threadId: view.id,
        sessionId: view.sessionId,
        title: view.title,
        role: view.role ?? 'worker',
        status: view.status,
        state: view.state,
        stateSince: view.stateSince,
        stateReason: view.stateReason,
        approval: view.approvals?.[0],
        latestSettledTurn: history.settled,
        verification: verifying && view.worktree ? verificationForTurn(events, verifying, view.worktree) : history.settled?.verification,
        supportsQueue: worker.provider === CODEX ? false : undefined,
        branch: view.branch,
        base: view.base,
        baseCommit: view.baseCommit,
        worktree: view.worktree,
        report: view.report,
        reportAt: view.reportAt,
        pullRequest: view.pullRequest,
        issueId: issue?.id,
        archived: view.archived,
        landed: history.landed,
        steer: turn ? steerInOpenTurn(events) : undefined,
      };
    });
  }

  private log(row: ThreadRow): Log {
    const seq = this.options.sessions.lastSeq(row.sessionId);
    const cached = this.logs.get(row.sessionId);
    if (cached && cached.seq === seq) return cached;
    const events = this.options.sessions.replay(row.sessionId);
    const next = { seq, events, subagents: projectSubagents(events) };
    this.logs.set(row.sessionId, next);
    return next;
  }

  private async pullRequest(row: ThreadRow): Promise<PullRequest | undefined> {
    const reader = this.options.pullRequests;
    if (!reader || !row.branch) return undefined;
    const cached = this.pullRequests.get(row.sessionId);
    if (cached && cached.branch === row.branch && Date.now() - cached.at < this.ttl) return cached.value;
    const value = reader.read({ cwd: row.cwd, branch: row.branch }).catch(() => undefined);
    this.pullRequests.set(row.sessionId, { at: Date.now(), branch: row.branch, value });
    return value;
  }
}
