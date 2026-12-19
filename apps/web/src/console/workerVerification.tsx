import { useLayoutEffect, useRef, useState } from 'react';
import type { ApprovalDecision, ApprovalRequest, CrewMember, VerificationEvidence } from '@extendo/contracts';
import styles from './console.module.css';

type Answer = (sessionId: string, requestId: string, decision: ApprovalDecision) => Promise<void>;

function TestApproval({ approval, title, connected, onApproval }: {
  approval: ApprovalRequest; title: string; connected: boolean; onApproval: Answer;
}) {
  const lock = useRef(false);
  const actions = useRef<HTMLDivElement>(null);
  const [state, setState] = useState<'waiting' | 'answering' | 'answered'>('waiting');
  const [error, setError] = useState<string>();
  useLayoutEffect(() => {
    const controls = actions.current;
    if (!controls || !connected || state !== 'waiting') return;
    return () => {
      if (controls.contains(document.activeElement)) {
        controls.closest<HTMLElement>('[role="tabpanel"]')?.focus({ preventScroll: true });
      }
    };
  }, [connected, state]);
  const input = approval.call.input;
  if (!input || typeof input !== 'object' || Array.isArray(input) || typeof input.command !== 'string' || !approval.cwd) return null;

  async function answer(decision: 'allow' | 'deny') {
    if (lock.current || !connected) return;
    lock.current = true;
    setState('answering');
    setError(undefined);
    try {
      await onApproval(approval.sessionId, approval.requestId, decision);
      setState('answered');
    } catch (problem) {
      setError(problem instanceof Error ? problem.message : 'The approval could not be answered.');
      setState('waiting');
      lock.current = false;
    }
  }

  return <section aria-label={`Test approval for ${title}`} className={styles.approval}
    aria-busy={state === 'answering'} data-state={state} data-approval-request={approval.requestId}>
    <p className={styles.approvalAsk}><bdi>{title}</bdi> proposes a test command</p>
    <pre className={styles.approvalAsk} dir="ltr" data-verification-command><code>{input.command}</code></pre>
    <p className={styles.approvalAsk}>Working directory: <code><bdi dir="ltr">{approval.cwd}</bdi></code></p>
    {typeof input.timeoutMs === 'number' && <p className={styles.approvalAsk}>Timeout: <code>{input.timeoutMs} ms</code></p>}
    <p className={styles.approvalAsk}>Allow once runs this request as your user. Test code is not sandboxed. Denying runs nothing.</p>
    {state === 'answered' ? <p className={styles.approvalAsk} role="status">Decision recorded</p>
      : <div ref={actions} className={styles.approvalActions}>
        <button className={styles.allowButton} type="button" disabled={!connected || state !== 'waiting'} onClick={() => void answer('allow')}>Allow once</button>
        <button className={styles.crewAction} type="button" disabled={!connected || state !== 'waiting'} onClick={() => void answer('deny')}>Deny</button>
      </div>}
    {!connected && <p className={styles.approvalAsk} role="status">Reconnecting. Answers are disabled.</p>}
    {error && <p className={styles.error} role="alert">{error}</p>}
  </section>;
}

const labels: Record<VerificationEvidence['status'], string> = {
  running: 'Running tests…',
  passed: 'Command exited 0',
  failed: 'Command failed',
  'timed-out': 'Test command timed out',
  cancelled: 'Test command cancelled',
  denied: 'Test command denied',
  expired: 'Test approval expired',
  unknown: 'Test command outcome unknown',
  'not-run': 'No test execution recorded',
};

export function RunEvidence({ run, expanded }: { run: VerificationEvidence; expanded?: boolean }) {
  const label = labels[run.status];
  if (run.status === 'running') return <p className={styles.crewNote} role="status" data-state="running">{label}</p>;
  return <details open={expanded} data-state={run.stale ? 'stale' : run.status} data-verification-result>
    <summary>{run.stale ? `Earlier result · ${label}` : label}{run.truncated ? ' · output truncated' : ''}</summary>
    {run.command && <pre className={styles.approvalAsk} dir="ltr" data-verification-command><code>{run.command}</code></pre>}
    <p className={styles.approvalAsk}>Working directory: <code><bdi dir="ltr">{run.cwd}</bdi></code></p>
    {run.exitCode !== undefined && <p className={styles.approvalAsk}>Exit code: <code>{run.exitCode ?? 'none'}</code></p>}
    {run.stale && <p className={styles.approvalAsk}>The worker changed files or attempted another command after this result.</p>}
    {(['stdout', 'stderr'] as const).map((stream) => run[stream] !== undefined
      ? <details key={stream}>
        <summary><code>{stream}</code>{run[stream] === '' ? ' · empty' : ''}</summary>
        <pre dir="ltr" data-verification-output={stream}><code>{run[stream]}</code></pre>
      </details> : null)}
  </details>;
}

export function WorkerVerification({ member, onApproval, connected = true }: {
  member: CrewMember; onApproval: Answer; connected?: boolean;
}) {
  const approval = member.approval?.oneShot && member.approval.call.name === 'shell' &&
    member.approval.sessionId === member.sessionId ? member.approval : undefined;
  const runs = (member.verification ?? member.latestSettledTurn?.verification ?? []).filter((run) =>
    run.status !== 'running' || run.callId !== approval?.call.id || run.turnId !== approval.turnId);
  return <div data-worker-verification>
    {approval && <TestApproval key={approval.requestId} approval={approval} title={member.title}
      connected={connected} onApproval={onApproval} />}
    {runs.length > 0
      ? <section aria-label={`Test evidence for ${member.title}`} className={styles.crewNote}>
        {runs.map((run, index) => <RunEvidence key={`${run.turnId}:${run.callId}:${index}`} run={run} />)}
        {runs.some((run) => run.exitCode !== undefined) && <p>Measured during the worker turn, not a certification of the commit.</p>}
      </section>
      : !approval && <p className={styles.crewNote}>No test command recorded{member.latestSettledTurn ? ' for this turn' : ''}.</p>}
  </div>;
}
