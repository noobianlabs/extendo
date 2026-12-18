import { subagentCounts, type Thread, type ThreadState } from '@extendo/contracts';

export const boardOrder: ThreadState[] = [
  'waiting-approval', 'working', 'queued', 'waiting-review', 'failed', 'done', 'idle',
];

export const boardLabels: Record<ThreadState, string> = {
  'waiting-approval': 'Waiting on you',
  working: 'Working',
  queued: 'Queued',
  'waiting-review': 'In review',
  failed: 'Failed',
  done: 'Done',
  idle: 'Idle',
};

const statusFallback: Record<Thread['status'], ThreadState> = {
  idle: 'idle', working: 'working', waiting: 'waiting-approval', failed: 'failed',
};

export function threadState(thread: Thread): ThreadState {
  return thread.state ?? statusFallback[thread.status];
}

export function putThread(threads: Thread[], snapshot: Thread): Thread[] {
  if (snapshot.archived) return threads.filter(({ id }) => id !== snapshot.id);
  const index = threads.findIndex(({ id }) => id === snapshot.id);
  return index === -1 ? [...threads, snapshot] : threads.with(index, snapshot);
}

export function syncProject(threads: Thread[], projectId: string, snapshots: Thread[]): Thread[] {
  const rows = new Map(snapshots.filter((item) => item.projectId === projectId && !item.archived).map((item) => [item.id, item]));
  return [...threads.filter((item) => item.projectId !== projectId), ...rows.values()];
}

export function boardSignals(threads: Thread[]) {
  const decisions = new Map<string, string>();
  const settled = new Map<string, string>();
  for (const thread of threads) {
    for (const request of thread.approvals ?? []) decisions.set(request.requestId, `${thread.title} · ${request.call.name}`);
    for (const child of thread.subagents ?? []) {
      if (child.approval) decisions.set(child.approval.requestId, `${child.title} · ${child.approval.call.name}`);
    }
    for (const issue of thread.issues ?? []) {
      if (issue.state === 'needs-you') decisions.set(issue.id, `#${issue.number} · ${issue.title}`);
    }
    for (const member of thread.crew ?? []) {
      if (member.approval) decisions.set(member.approval.requestId, `${member.title} · ${member.approval.call.name}`);
      const turn = member.latestSettledTurn;
      if (turn) {
        const outcome = turn.commitResult === 'failed' || turn.outcome === 'failed' ? 'failed'
          : turn.outcome === 'cancelled' ? 'stopped' : 'finished';
        settled.set(`${member.threadId}:${turn.turnId}`, `${member.title} · ${outcome}`);
      }
    }
  }
  return { decisions, settled };
}

export function groupBoard(threads: Thread[]) {
  const groups = new Map<ThreadState, Thread[]>();
  for (const thread of threads) {
    const state = threadState(thread);
    const rows = groups.get(state) ?? [];
    rows.push(thread);
    groups.set(state, rows);
  }
  return boardOrder.flatMap((state) => {
    const rows = groups.get(state);
    return rows?.length ? [{ state, threads: rows }] : [];
  });
}

const number = new Intl.NumberFormat();
const minutes = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto', style: 'narrow' });

export function elapsed(since: string | undefined, now: number): string | undefined {
  if (!since) return;
  const started = new Date(since).getTime();
  if (!Number.isFinite(started) || started <= 0) return;
  const seconds = Math.max(0, Math.round((now - started) / 1000));
  if (seconds < 60) return `${seconds}s`;
  if (seconds < 3600) return `${Math.round(seconds / 60)}m`;
  return `${Math.round(seconds / 3600)}h`;
}

export function relativeTime(value: string | undefined, now: number): string | undefined {
  if (!value) return;
  const at = new Date(value).getTime();
  if (!Number.isFinite(at) || at <= 0) return;
  const delta = Math.round((at - now) / 60_000);
  if (Math.abs(delta) < 60) return minutes.format(delta, 'minute');
  return minutes.format(Math.round(delta / 60), 'hour');
}

/** The one line under a board title: what the swarm is doing, or what the pull request needs. */
export function threadSummary(thread: Thread): string | undefined {
  if (thread.stateReason) return thread.stateReason;
  const swarm = thread.subagents ?? [];
  const waiting = thread.state === 'waiting-approval' ? 'approval needed' : undefined;
  if (waiting) return waiting;
  if (swarm.length) {
    const counts = subagentCounts(swarm);
    const parts = [
      counts.waiting ? `${counts.waiting} waiting` : undefined,
      counts.running ? `${counts.running} running` : undefined,
      counts.queued ? `${counts.queued} queued` : undefined,
      counts.failed ? `${counts.failed} failed` : undefined,
      counts.done ? `${counts.done} done` : undefined,
    ].filter(Boolean).slice(0, 2);
    return `${number.format(swarm.length)} subagent${swarm.length === 1 ? '' : 's'}${parts.length ? ` · ${parts.join(' · ')}` : ''}`;
  }
  const pr = thread.pullRequest;
  if (pr && thread.state === 'waiting-review') {
    return pr.checks === 'failing' ? `#${pr.number} · checks failing`
      : pr.review === 'changes-requested' ? `#${pr.number} · changes requested`
      : `#${pr.number} · waiting on review`;
  }
  return undefined;
}
