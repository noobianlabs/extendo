import type {
  AgentStatus, ApprovalRequest, CrewMember, CrewTurnSettlement, Issue, Landed, NoticeMessage,
  PullRequest, SessionEvent, SteerPin, Subagent, SubagentActivity, ThreadState,
} from './index.js';

/**
 * Folds the durable subagent events into the live swarm a thread shows. The events are the only
 * source of truth: a subagent's state, its activity lines and its report all come from the log,
 * so a page reload reconstructs exactly what the console showed.
 */
export function projectSubagents(events: readonly SessionEvent[]): Subagent[] {
  const subagents = new Map<string, Subagent>();
  for (const event of events) {
    switch (event.type) {
      case 'subagent/spawned': {
        const { subagentId, title, role, sessionId } = event.data;
        if (subagents.has(subagentId)) break;
        subagents.set(subagentId, {
          id: subagentId, title, role, sessionId, state: 'queued', activity: [],
          position: event.data.position, parentTurnId: event.data.parentTurnId,
        });
        break;
      }
      case 'subagent/queued': {
        const subagent = subagents.get(event.data.subagentId);
        if (!subagent || subagent.state === 'running') break;
        subagent.state = 'queued';
        break;
      }
      case 'subagent/started': {
        const subagent = subagents.get(event.data.subagentId);
        if (!subagent) break;
        subagent.state = 'running';
        subagent.startedAt ??= event.ts;
        subagent.position = undefined;
        break;
      }
      case 'subagent/activity': {
        const subagent = subagents.get(event.data.subagentId);
        if (!subagent) break;
        const activity = event.data.activity;
        const index = subagent.activity.findIndex(({ id }) => id === activity.id);
        if (index === -1) subagent.activity.push(activity);
        else subagent.activity[index] = activity;
        break;
      }
      case 'subagent/report': {
        const subagent = subagents.get(event.data.subagentId);
        if (!subagent) break;
        const { outcome, report, error } = event.data;
        subagent.state = outcome === 'completed' ? 'done' : outcome === 'failed' ? 'failed' : 'stopped';
        subagent.report = report;
        subagent.error = error;
        subagent.endedAt = event.ts;
        subagent.position = undefined;
        delete subagent.approval;
        break;
      }
      case 'subagent/steered': {
        const subagent = subagents.get(event.data.subagentId);
        if (!subagent || subagent.state !== 'running') break;
        subagent.activity.push({
          id: `steer-${event.seq}`,
          kind: 'note',
          label: event.data.message,
          state: 'done',
          startedAt: event.ts,
          durationMs: 0,
        });
        break;
      }
      case 'subagent/approval': {
        const subagent = subagents.get(event.data.subagentId);
        if (!subagent) break;
        const { requestId, call, oneShot, cwd } = event.data.request;
        subagent.state = 'waiting-approval';
        subagent.approval = { requestId, call, oneShot, cwd };
        break;
      }
      case 'subagent/approval-answered': {
        const subagent = subagents.get(event.data.subagentId);
        if (!subagent || subagent.approval?.requestId !== event.data.requestId) break;
        if (subagent.state === 'waiting-approval') subagent.state = 'running';
        delete subagent.approval;
        break;
      }
    }
  }
  const queued = [...subagents.values()].filter(({ state }) => state === 'queued');
  queued.forEach((subagent, index) => { subagent.position = index + 1; });
  return [...subagents.values()];
}

export interface ThreadStateInput {
  events: readonly SessionEvent[];
  pullRequest?: PullRequest;
  subagents?: Subagent[];
  status?: AgentStatus;
  approvals?: ApprovalRequest[];
  crew?: CrewMember[];
  issues?: Issue[];
  worker?: {
    baseCommit?: string;
    settled?: CrewTurnSettlement;
    settledAt?: string;
    landed?: Landed;
    settling?: boolean;
  };
}

export interface ThreadStateResult {
  state: ThreadState;
  since?: string;
  reason?: string;
}

/** The most recent turn/start that has no turn/end after it. */
export function openTurn(events: readonly SessionEvent[]): string | undefined {
  let open: string | undefined;
  for (const event of events) {
    if (event.type === 'turn/start') open = event.data.turnId;
    else if (event.type === 'turn/end' && event.data.turnId === open) open = undefined;
  }
  return open;
}

/**
 * The durable crew notice one session event projects into a transcript. Both the stored projection
 * and the browser's live fold call this, so a wake or a landing looks the same whether it arrived
 * before the page loaded or while it was open.
 */
export function noticeFor(event: SessionEvent): NoticeMessage | undefined {
  if (event.type === 'crew/wake') {
    const { workerId, title, outcome, report } = event.data;
    return { role: 'notice', id: `wake-${event.seq}`, kind: 'crew-wake', workerId, title, outcome, content: report, at: event.ts };
  }
  if (event.type === 'crew/land') {
    const { workerId, branch, target, head, commit, shortCommit, mode } = event.data;
    return {
      role: 'notice', id: `land-${event.seq}`, kind: 'crew-land', workerId,
      title: `Landed ${branch}`, target, commit, mode, at: event.ts,
      content: `${head ? `${head} → ` : 'Into '}${target} as ${head ? commit : shortCommit}, ${mode === 'fast-forward' ? 'fast-forwarded' : 'merged with a merge commit'}.`,
    };
  }
  return undefined;
}

/** The newest steer a worker's log carries inside the turn that is still open. */
export function steerInOpenTurn(events: readonly SessionEvent[]): SteerPin | undefined {
  const turnId = openTurn(events);
  if (!turnId) return undefined;
  const last = events.filter((event) => event.type === 'crew/steer' && event.data.turnId === turnId).at(-1);
  return last && last.type === 'crew/steer' ? { mode: last.data.mode, text: last.data.text, at: last.ts } : undefined;
}

function reviewReason(pr?: PullRequest) {
  if (!pr || pr.state !== 'open' || pr.draft || pr.merged) return;
  const reason = pr.checks === 'failing' ? 'checks failing' : pr.review === 'changes-requested' ? 'changes requested'
    : pr.checks === 'pending' ? 'checks pending' : pr.review === 'pending' ? 'waiting on review' : undefined;
  return reason && `#${pr.number} · ${reason}`;
}

function workerResult({ settled, settledAt, baseCommit, landed }: NonNullable<ThreadStateInput['worker']>): ThreadStateResult | undefined {
  if (!settled) return;
  const { head, commitResult, commitError, outcome } = settled;
  if (commitResult === 'failed') return { state: 'failed', since: settledAt, reason: `Commit failed${commitError ? `: ${commitError}` : ''}` };
  const stopped = outcome === 'cancelled' ? 'Stopped · changes kept' : undefined;
  if (head && landed?.head === head) {
    return { state: 'done', since: landed.at, reason: stopped ?? `Landed ${head.slice(0, 7)} → ${landed.target}` };
  }
  if (head && baseCommit === head) return { state: 'done', since: settledAt, reason: stopped ?? 'Finished · no changes' };
  if (head && (baseCommit || commitResult === 'committed')) {
    return { state: 'waiting-review', since: settledAt, reason: `${stopped ?? 'Finished'} · review` };
  }
  return { state: 'waiting-review', since: settledAt, reason: 'Change unknown · re-read the branch' };
}

export function deriveThreadState({
  events, pullRequest, subagents, status, approvals = [], crew = [], issues = [], worker,
}: ThreadStateInput): ThreadStateResult {
  const swarm = subagents ?? projectSubagents(events);
  const members = crew.filter((member) => !member.archived);
  const waiting = members.filter((member) => member.approval || member.state === 'waiting-approval');
  const running = members.filter(({ state }) => state === 'working');
  const queued = members.filter(({ state }) => state === 'queued');
  const failed = members.filter(({ state }) => state === 'failed');
  const review = members.filter(({ state }) => state === 'waiting-review');
  const finished = members.filter(({ state }) => state === 'done' || state === 'waiting-review');
  const decisions = issues.filter(({ state }) => state === 'needs-you');
  const children = swarm.filter(({ state }) => state === 'waiting-approval');
  const approvalCount = approvals.length + children.length + waiting.length;
  const counts = [
    approvalCount && `${approvalCount} approval${approvalCount === 1 ? '' : 's'}`,
    decisions.length && `${decisions.length} issue${decisions.length === 1 ? '' : 's'}`,
    running.length && `${running.length} running`, queued.length && `${queued.length} queued`,
    failed.length && `${failed.length} failed`, finished.length && `${finished.length} finished`,
  ].filter(Boolean).join(' · ');
  const result = (state: ThreadState, since?: string, reason?: string): ThreadStateResult => {
    const includeCounts = approvalCount + decisions.length > 1
      || members.some((member) => member.state !== 'idle' && (members.length > 1 || member.state !== state));
    return { state, since, reason: [reason, includeCounts && counts].filter(Boolean).join(' · ') || undefined };
  };
  const memberResult = (state: ThreadState, member: CrewMember, reason: string) =>
    result(state, member.stateSince, `${member.title} · ${reason}`);
  const request = approvals[0];
  if (request) return result('waiting-approval', events.findLast((event) =>
    event.type === 'tool/call' && event.data.call.id === request.call.id)?.ts, request.call.name);
  if (children[0]) {
    const since = events.findLast((event) => event.type === 'subagent/approval' && event.data.subagentId === children[0]?.id)?.ts;
    return result('waiting-approval', since, `${children[0].title} · ${children[0].approval?.call.name ?? 'approval needed'}`);
  }
  if (waiting[0]) return memberResult('waiting-approval', waiting[0], waiting[0].approval?.call.name ?? waiting[0].stateReason ?? 'approval needed');
  if (decisions[0]) return result('waiting-approval', decisions[0].updatedAt, `#${decisions[0].number} · ${decisions[0].title}`);
  const start = events.findLast((event) => event.type === 'turn/start');
  const lastEnd = events.findLast((event) => event.type === 'turn/end');
  const child = swarm.find(({ state }) => state === 'running');
  if (running[0]) return memberResult('working', running[0], members.length === 1 ? '1 worker running' : 'running');
  if (worker?.settling) return result('working', lastEnd?.ts, 'Settling changes');
  if (openTurn(events) || status === 'working' || status === 'waiting') return result('working', start?.ts);
  if (child) return result('working', child.startedAt, `${child.title} · running`);
  if (queued[0]) return memberResult('queued', queued[0], 'queued');
  const next = swarm.find(({ state }) => state === 'queued');
  if (next) return result('queued', events.findLast((event) =>
    event.type === 'subagent/spawned' && event.data.subagentId === next.id)?.ts, `${next.title} · queued`);
  if (failed[0]) return memberResult('failed', failed[0], failed[0].stateReason ?? 'failed');
  if (lastEnd?.data.outcome === 'failed' || status === 'failed') return result('failed', lastEnd?.ts, lastEnd?.data.error ?? 'Turn failed');
  const failure = swarm.find(({ state, parentTurnId }) => state === 'failed' && (!parentTurnId || parentTurnId === lastEnd?.data.turnId));
  if (failure) return result('failed', failure.endedAt, `${failure.title} · ${failure.error ?? 'failed'}`);
  const change = worker && workerResult(worker);
  if (change?.state === 'failed') return change;
  if (review[0]) return memberResult('waiting-review', review[0], review[0].stateReason ?? 'finished · review');
  if (change?.state === 'waiting-review') return change;
  const pr = reviewReason(pullRequest);
  if (pr) return result('waiting-review', lastEnd?.ts, pr);
  if (change) return change;
  if (finished[0]) return memberResult('done', finished[0], finished[0].stateReason ?? 'finished');
  if (lastEnd) return result('done', lastEnd.ts, lastEnd.data.outcome === 'cancelled' ? 'Stopped · changes kept' : undefined);
  return result('idle', events.find((event) => event.type === 'session/created')?.ts);
}

export function subagentCounts(subagents: readonly Subagent[]): Record<'running' | 'queued' | 'waiting' | 'failed' | 'done', number> {
  const counts = { running: 0, queued: 0, waiting: 0, failed: 0, done: 0 };
  for (const subagent of subagents) {
    switch (subagent.state) {
      case 'running': counts.running += 1; break;
      case 'queued': counts.queued += 1; break;
      case 'waiting-approval': counts.waiting += 1; break;
      case 'failed': counts.failed += 1; break;
      case 'done': counts.done += 1; break;
      case 'stopped': break;
    }
  }
  return counts;
}

export function activityDuration(activity: SubagentActivity): string {
  if (activity.durationMs === undefined) return '';
  const seconds = activity.durationMs / 1000;
  return seconds < 10 ? `${seconds.toFixed(1)}s` : `${Math.round(seconds)}s`;
}
