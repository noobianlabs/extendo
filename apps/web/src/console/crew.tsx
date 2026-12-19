import {
  ArrowUpRight, Check, ChevronRight, CircleAlert, CircleCheck, CircleDashed, CircleX, Clock3,
  GitBranch, GitCommitHorizontal, RefreshCw,
} from 'lucide-react';
import { Suspense, lazy, useCallback, useEffect, useId, useRef, useState } from 'react';
import type { FormEvent } from 'react';
import { fullObjectIdPattern, type ApprovalDecision, type ApprovalRequest, type BranchDiff, type CrewMember, type FileChange, type Issue, type IssueState, type SteerMode, type Thread } from '@extendo/contracts';
import { ApiError } from '../api';
import { ConfirmDialog, type ConfirmRequest } from '../studio/dialogs';
import { land, readDiff, readLanding, steer } from '../crew/client';
import { boardLabels, relativeTime } from './board';
import { WorkerVerification } from './workerVerification';
import styles from './console.module.css';

const DiffView = lazy(() => import('../chat/diff'));
const AssumptionCheck = lazy(() => import('./assumptionCheck'));
const number = new Intl.NumberFormat();

const issueLabels: Record<IssueState, string> = {
  open: 'Open',
  'in-progress': 'In progress',
  'needs-you': 'Needs you',
  'in-review': 'In review',
  done: 'Done',
  canceled: 'Canceled',
};

const letter: Record<string, string> = {
  added: 'A', modified: 'M', deleted: 'D', renamed: 'R', copied: 'C', typechange: 'T', conflict: 'U', untracked: '?',
};

function messageOf(error: unknown): string {
  return error instanceof Error && error.message ? error.message : 'Extendo could not complete that action.';
}

/** The conflicting paths a refusal names, so the row can show what git could not settle. */
function conflictPaths(error: unknown): string[] | undefined {
  const detail = error instanceof ApiError ? error.detail : undefined;
  const paths = detail?.paths;
  return Array.isArray(paths) ? paths.filter((path): path is string => typeof path === 'string') : undefined;
}

function StateMark({ member }: { member: CrewMember }) {
  const state = member.state;
  const Icon = state === 'done' ? CircleCheck : state === 'failed' ? CircleX
    : state === 'waiting-approval' ? Clock3 : CircleDashed;
  return <Icon size={13} data-state={state} className={styles.stateMark} aria-hidden="true" />;
}

function nameOf(path: string): { parent: string; name: string } {
  const name = path.split('/').at(-1) ?? path;
  return { parent: path.slice(0, Math.max(0, path.length - name.length)), name };
}

function FileRow({ file, expanded }: { file: FileChange; expanded: boolean }) {
  const { parent, name } = nameOf(file.path);
  return <>
    <span className={styles.crewLetter} data-status={file.status} aria-hidden="true">{letter[file.status] ?? 'M'}</span>
    <span className={styles.crewPath} title={file.path} dir="ltr">
      <span className={styles.crewPathParent}>{parent}</span><span className={styles.crewPathName}>{name}</span>
    </span>
    <span className={styles.crewCounts} data-empty={file.binary ? '' : undefined}>
      {file.binary ? 'binary'
        : <><span className={styles.crewAdd}>+{number.format(file.additions)}</span><span className={styles.crewDelete}>−{number.format(file.deletions)}</span></>}
    </span>
    <ChevronRight className={styles.chevron} size={13} aria-hidden="true" data-open={expanded || undefined} />
  </>;
}

function Commits({ diff }: { diff: BranchDiff }) {
  return <ol className={styles.crewCommits} aria-label="Commits on this branch">
    {diff.commits.map((commit) => <li key={commit.sha}>
      <GitCommitHorizontal size={12} aria-hidden="true" />
      <code className={styles.crewSha} title={commit.sha}>{commit.shortSha}</code>
      <bdi className={styles.crewSubject} dir="auto" title={commit.subject}>{commit.subject}</bdi>
    </li>)}
  </ol>;
}

type Review = {
  diff?: BranchDiff;
  next?: BranchDiff;
  key?: string;
  turnId?: string;
  phase: 'closed' | 'reading' | 'current' | 'moved' | 'failed';
  same?: boolean;
  error?: string;
};

type ApprovalHandler = (sessionId: string, requestId: string, decision: ApprovalDecision) => Promise<void>;

function landingArgs(request?: ApprovalRequest) {
  const input = request?.call.input;
  if (!request?.oneShot || request.call.name !== 'crew.land' || typeof input !== 'object' || !input || Array.isArray(input)) return;
  const { threadId, target, expectedHead } = input as Record<string, unknown>;
  if (typeof threadId !== 'string' || typeof target !== 'string' || typeof expectedHead !== 'string' || !fullObjectIdPattern.test(expectedHead)) return;
  return { threadId, target: target.trim(), expectedHead: expectedHead.toLowerCase() };
}

function Sha({ value }: { value: string }) {
  return <code className={styles.crewSha} dir="ltr" title={value} aria-label={value}>{value.slice(0, 7)}</code>;
}

function FullSha({ value }: { value: string }) {
  return <code dir="ltr">{value.slice(0, 20)}<wbr />{value.slice(20, 40)}<wbr />{value.slice(40)}</code>;
}

function verificationLabel(member: CrewMember, head: string): string {
  const settled = member.latestSettledTurn;
  const evidence = settled?.verification?.at(-1);
  if (settled?.head !== head || !evidence) return 'No verification was recorded for the turn that produced this revision.';
  if (evidence.stale) return 'Files changed after the verification command ran.';
  if (evidence.status === 'passed' && evidence.exitCode === 0) return `${evidence.command} exited 0 during the worker turn.`;
  return `Last verification command: ${evidence.command} (${evidence.status}${evidence.exitCode == null ? '' : `, exit ${evidence.exitCode}`}).`;
}

/** One worker: its branch and report, the review of what it wrote, landing it, and steering it. */
function Worker({ member, now, onOpenThread, connected, landingRequest, onApproval }: {
  member: CrewMember;
  now: number;
  onOpenThread?: (threadId: string) => void;
  connected: boolean;
  landingRequest?: ApprovalRequest;
  onApproval?: ApprovalHandler;
}) {
  const id = useId();
  const state = member.state ?? 'idle';
  const pr = member.pullRequest;
  const seen = relativeTime(member.reportAt, now);
  const running = member.status === 'working' || member.status === 'waiting';
  const settling = state === 'working' && !running;
  const [open, setOpen] = useState(false);
  const [review, setReview] = useState<Review>({ phase: 'closed' });
  const diff = review.diff;
  const [problem, setProblem] = useState<string>();
  const [conflict, setConflict] = useState<string[]>([]);
  const [opened, setOpened] = useState<{ head: string; path: string }>();
  const [landing, setLanding] = useState(false);
  const [receipt, setReceipt] = useState(member.landed);
  const [uncertain, setUncertain] = useState<{ expectedHead: string; target: string }>();
  const [checkingLanding, setCheckingLanding] = useState(false);
  const [answered, setAnswered] = useState<string>();
  const [showReport, setShowReport] = useState(false);
  const [online, setOnline] = useState(() => navigator.onLine);
  const [text, setText] = useState('');
  const [correction, setCorrection] = useState<{ head: string; body: string }>();
  const [mode, setMode] = useState<SteerMode>(member.supportsQueue === false ? 'interrupt' : 'queue');
  const [sending, setSending] = useState(false);
  const [revisionTurn, setRevisionTurn] = useState<{ requested: string; previous?: string }>();
  const [note, setNote] = useState<string>();
  const [confirm, setConfirm] = useState<{ request: ConfirmRequest; key?: string }>();
  const refresh = useRef<AbortController | undefined>(undefined);
  const reachable = connected && online;
  const available = reachable && !member.archived;
  const base = member.base;
  const turnId = member.latestSettledTurn?.turnId;
  const revisionPending = !!revisionTurn && turnId !== revisionTurn.requested && (turnId === undefined || turnId === revisionTurn.previous);
  const revising = running || settling || sending || revisionPending;
  const requested = landingArgs(landingRequest);
  const approval = requested?.threadId === member.threadId ? landingRequest : undefined;
  const reviewKey = JSON.stringify([member.threadId, member.branch, base, member.baseCommit, member.latestSettledTurn?.turnId, member.reportAt, approval?.requestId]);
  const reviewCurrent = available && !revising && open && review.phase === 'current' && review.key === reviewKey;
  const draft = correction?.head === diff?.head && review.phase !== 'moved' ? correction : undefined;
  const message = draft?.body ?? text;
  const draftNeedsReview = !!draft && !reviewCurrent;
  const landedHere = member.landed && (!receipt || member.landed.at >= receipt.at) ? member.landed : receipt;

  const load = useCallback((acceptHead?: string) => {
    refresh.current?.abort();
    const controller = new AbortController();
    refresh.current = controller;
    setConfirm((value) => value?.key ? undefined : value);
    setReview((value) => ({ ...value, phase: 'reading', error: undefined, same: undefined }));
    readDiff(member.threadId, controller.signal)
      .then((value) => {
        if (controller.signal.aborted || refresh.current !== controller) return;
        if (!fullObjectIdPattern.test(value.head) || value.base !== base || value.branch !== member.branch) {
          throw new Error('The worker branch or targets changed. Refresh the crew before reviewing.');
        }
        setReview((previous) => {
          if (previous.diff && previous.diff.head !== value.head && acceptHead !== value.head) {
            return { ...previous, key: reviewKey, next: value, phase: 'moved' };
          }
          return { diff: value, key: reviewKey, phase: 'current', turnId, same: previous.diff?.head === value.head && previous.turnId !== turnId };
        });
      })
      .catch((error: unknown) => {
        if (!controller.signal.aborted && refresh.current === controller) {
          setReview((value) => ({ ...value, phase: 'failed', error: messageOf(error) }));
        }
      });
  }, [member.threadId, member.branch, base, reviewKey, turnId]);

  const checkLanding = useCallback(async (input: { expectedHead: string; target: string }, signal?: AbortSignal) => {
    setCheckingLanding(true);
    try {
      const result = await readLanding(member.threadId, input, signal);
      if (signal?.aborted) return;
      if (result.pending) {
        setProblem('The target still has a landing in progress. Check its status before trying again.');
        return;
      }
      if (result.landed) setReceipt(result.landed);
      if (result.contains && !result.landed) {
        setProblem(`The target contains ${input.expectedHead}, but no landing was recorded. Check Git before taking another action.`);
        return;
      }
      setUncertain(undefined);
      setProblem(result.landed ? undefined : 'The target does not contain that revision. Re-read the branch before deciding again.');
      setReview((previous) => ({ ...previous, phase: 'closed' }));
    } catch (error) {
      if (!signal?.aborted) setProblem(`Could not check the landing: ${messageOf(error)}`);
    } finally {
      if (!signal?.aborted) setCheckingLanding(false);
    }
  }, [member.threadId]);

  useEffect(() => {
    if (!available || !uncertain) return;
    const controller = new AbortController();
    void checkLanding(uncertain, controller.signal);
    return () => controller.abort();
  }, [available, uncertain, checkLanding]);

  useEffect(() => {
    const sync = () => setOnline(navigator.onLine);
    window.addEventListener('online', sync);
    window.addEventListener('offline', sync);
    return () => {
      window.removeEventListener('online', sync);
      window.removeEventListener('offline', sync);
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    if (!available || revising) {
      setReview((value) => value.phase === 'closed' ? value : { ...value, phase: 'closed' });
      setConfirm((value) => value?.key ? undefined : value);
      return;
    }
    load();
    const recheck = () => { if (!document.hidden) load(); };
    window.addEventListener('focus', recheck);
    document.addEventListener('visibilitychange', recheck);
    return () => {
      refresh.current?.abort();
      window.removeEventListener('focus', recheck);
      document.removeEventListener('visibilitychange', recheck);
    };
  }, [open, available, revising, load]);

  useEffect(() => { setOpened(undefined); }, [diff?.head]);
  useEffect(() => { if (correction && !draft) setCorrection(undefined); }, [correction, draft]);
  useEffect(() => { if (revisionTurn && !revisionPending) setRevisionTurn(undefined); }, [revisionTurn, revisionPending]);
  useEffect(() => {
    if (approval) setOpen(true);
  }, [approval?.requestId]);

  const reason = !available ? (reachable ? 'This worker is archived.' : 'Reconnecting. Landing is unavailable offline.')
    : revising ? 'Wait for the worker to finish and re-read the branch.'
    : uncertain ? 'Landing outcome unknown. Check the target and landing log before trying again.'
    : !open ? 'Open the review before landing.'
    : review.phase === 'failed' ? 'The branch could not be read. Re-read it before landing.'
    : review.phase === 'moved' ? 'Review the new revision before landing.'
    : !reviewCurrent ? 'Reading the branch first.'
    : !base ? 'No integration target was recorded.'
    : diff?.empty ? 'Nothing committed to land.'
    : landedHere?.head === diff?.head ? 'This revision is already landed.'
    : landing ? 'Landing is in progress.'
    : undefined;
  const canLand = !reason && !!diff && !!base;
  const expired = !!approval?.expiresAt && Date.parse(approval.expiresAt) <= now;
  const canAnswer = !!approval && !!onApproval && reachable && !expired && answered !== approval.requestId;
  const canAllow = canAnswer && canLand && requested?.expectedHead === diff?.head && requested?.target === base;
  const showsLanding = !landedHere || (!!diff && landedHere.head !== diff.head);

  const integrate = async (expectedHead: string, target: string) => {
    setLanding(true);
    setProblem(undefined);
    setConflict([]);
    try {
      const result = await land(member.threadId, { expectedHead, target });
      setReceipt(result.landed);
      load();
    } catch (error) {
      setProblem(error instanceof ApiError && error.status < 500 ? messageOf(error) : 'The server did not confirm the landing. Check the target and landing log before trying again.');
      setConflict(conflictPaths(error) ?? []);
      if (!(error instanceof ApiError) || error.status >= 500) setUncertain({ expectedHead, target });
      else if (error.code === 'stale-review') load();
      else if (error.code === 'unsafe' && error.detail?.actualTarget) load();
    } finally {
      setLanding(false);
    }
  };

  const answerLanding = async (decision: 'allow' | 'deny') => {
    if (!approval || !onApproval || !canAnswer || (decision === 'allow' && !canAllow)) return;
    setAnswered(approval.requestId);
    setProblem(undefined);
    try {
      await onApproval(approval.sessionId, approval.requestId, decision);
    } catch (error) {
      setProblem(messageOf(error));
    }
  };

  const deliver = async (content: string, how: SteerMode) => {
    if (sending || !available || settling || landing) return;
    refresh.current?.abort();
    setReview((value) => ({ ...value, phase: 'closed' }));
    setSending(true);
    setProblem(undefined);
    setNote(undefined);
    try {
      const result = await steer(member.threadId, content, how);
      if (result.turnId) setRevisionTurn({ requested: result.turnId, previous: turnId });
      setNote(result.delivered === 'interrupt' ? 'Interrupted — the turn ended and a new one started with your message.'
        : result.delivered === 'queue' ? 'Queued — delivered at the worker’s next step.'
        : 'Sent — the worker started a turn with it.');
      setText('');
      setCorrection(undefined);
    } catch (error) {
      setProblem(messageOf(error));
    } finally {
      setSending(false);
    }
  };

  const submit = (event: FormEvent) => {
    event.preventDefault();
    const content = message.trim();
    if (!content || sending || !available || settling || landing || draftNeedsReview) return;
    if (running && mode === 'interrupt') {
      setConfirm({
        request: { title: 'Interrupt the running turn',
        description: <p>The current turn ends now. Anything it already wrote stays in its worktree, uncommitted, and a
          new turn starts with your message. Nothing on the branch is rewritten.</p>,
        confirmLabel: 'Interrupt the turn',
        onConfirm: () => deliver(content, 'interrupt') },
      });
      return;
    }
    void deliver(content, 'queue');
  };

  const files = diff?.files ?? [];
  return <li className={styles.crewMember} data-worker-id={member.threadId} data-open={open || undefined}>
    <div className={styles.crewTop}>
      <StateMark member={member} />
      {onOpenThread
        ? <button type="button" className={styles.crewTitle} aria-label={`Open ${member.title}`} title={`Open ${member.title}`}
          onClick={() => onOpenThread(member.threadId)}><bdi dir="auto">{member.title}</bdi></button>
        : <bdi className={styles.crewTitleText} dir="auto" title={member.title}>{member.title}</bdi>}
      <span className={styles.crewState} data-state={state}>{boardLabels[state] ?? state}</span>
    </div>
    {member.branch && <p className={styles.crewBranch} title={`${member.branch}${base ? ` → ${base}` : ''}`}>
      <GitBranch size={12} aria-hidden="true" />
      <bdi dir="ltr">{member.branch}</bdi>
      {base && <><span aria-hidden="true">→</span><bdi dir="auto">{base}</bdi></>}
    </p>}
    {member.worktree && <p className={styles.crewSeen}><code dir="ltr" title={member.worktree} aria-label={member.worktree}>{nameOf(member.worktree).name}</code></p>}
    {member.report && <>
      {(revising || member.latestSettledTurn?.outcome === 'cancelled') && <p className={styles.crewNote}>Previous report</p>}
      <blockquote id={`${id}-report`} className={styles.crewReport} dir="auto">
        {!showReport && member.report.length > 240 ? `${member.report.slice(0, 240).trimEnd()}…` : member.report}
      </blockquote>
      {member.report.length > 240 && <button type="button" className={styles.crewAction}
        aria-expanded={showReport} aria-controls={`${id}-report`} onClick={() => setShowReport(!showReport)}>
        {showReport ? 'Collapse report' : 'Read full report'}
      </button>}
    </>}
    {member.latestSettledTurn?.commitResult === 'failed' && <p className={styles.crewProblem} role="alert">
      Changes could not be committed: {member.latestSettledTurn.commitError ?? 'Check the worker worktree.'}
    </p>}
    {member.latestSettledTurn?.commitResult === 'no-changes' && <p className={styles.crewNote}>No changes committed in the last turn.</p>}
    {onApproval && <WorkerVerification member={member} onApproval={onApproval} connected={reachable} />}
    <div className={styles.crewMeta}>
      {pr && <a className={styles.crewLink} href={pr.url} target="_blank" rel="noreferrer"
        data-state={pr.checks === 'failing' ? 'failing' : pr.merged ? 'merged' : 'ready'}>
        #{number.format(pr.number)}<ArrowUpRight size={12} aria-hidden="true" />
      </a>}
      {seen && <span className={styles.crewSeen}>Reported {seen}</span>}
      {landedHere && <span className={styles.crewLandedMark} data-mode={landedHere.mode}>
        <Check size={11} aria-hidden="true" />Landed {landedHere.shortCommit}
      </span>}
    </div>
    {member.steer && <p className={styles.crewSteer} data-mode={member.steer.mode} title={member.steer.text}>
      <span className={styles.crewSteerMode}>{member.steer.mode === 'queue' ? 'Queued' : 'Interrupt'}</span>
      <span className={styles.crewSteerText} dir="auto">{member.steer.text}</span>
    </p>}
    <div className={styles.crewActions}>
      <button type="button" className={styles.crewAction} aria-expanded={open} aria-controls={`${id}-diff`}
        onClick={() => {
          refresh.current?.abort();
          setReview((value) => ({ ...value, phase: 'closed' }));
          setOpened(undefined);
          setOpen(!open);
        }}>{open ? 'Hide change' : 'Review change'}</button>
      {base && !approval && showsLanding && <button type="button"
        className={styles.crewPrimary} disabled={!canLand} aria-describedby={reason ? `${id}-landing-block` : undefined}
        onClick={() => {
          if (!canLand || !diff) return;
          const expectedHead = diff.head;
          setConfirm({ key: reviewKey, request: {
            title: `Land ${diff.branch}`,
            description: <>
              <p>Integrate <code dir="ltr">{diff.branch}</code> at <FullSha value={expectedHead} /> into <code dir="ltr">{base}</code>. The worker branch and its worktree are kept.</p>
              <p>{verificationLabel(member, expectedHead)}</p>
            </>,
            confirmLabel: 'Land the branch',
            onConfirm: () => integrate(expectedHead, base),
          } });
        }}>{landing ? 'Landing…' : `Integrate into ${base}`}</button>}
    </div>
    {uncertain && <button type="button" className={styles.crewAction} disabled={!available || checkingLanding}
      onClick={() => void checkLanding(uncertain)}>{checkingLanding ? 'Checking landing…' : 'Check landing status'}</button>}
    {reason && showsLanding && <p id={`${id}-landing-block`} className={styles.crewNote}>{reason}</p>}
    {open && <div className={styles.crewDiff} id={`${id}-diff`} data-state={revising ? 'previous' : review.phase} aria-busy={review.phase === 'reading'}>
      {review.phase === 'reading' && <p className={styles.crewNote} role="status">Reading <bdi dir="ltr">{member.branch}</bdi>…</p>}
      {review.phase === 'failed' && <p className={styles.crewProblem} role="alert">Could not read <bdi dir="ltr">{member.branch}</bdi>. {review.error}</p>}
      {review.phase === 'moved' && diff && review.next && <div className={styles.crewStale}>
        <p role="status">Branch moved <Sha value={diff.head} /> → <Sha value={review.next.head} />.</p>
        <button type="button" className={styles.crewAction} disabled={!available || revising}
          onClick={() => load(review.next?.head)}>Review {review.next.head.slice(0, 7)}</button>
      </div>}
      {review.same && !revising && <p className={styles.crewNote} role="status">No new commit.</p>}
      <div className={styles.crewDiffHead}>
        {diff && <span className={styles.crewReviewHead}>
          {revising || review.phase !== 'current' || review.key !== reviewKey ? 'Previous revision' : 'Reviewing'} <Sha value={diff.head} />
          {' from '}<Sha value={diff.mergeBase} />{' → '}<bdi dir="ltr">{diff.base}</bdi>
        </span>}
        <button type="button" className={styles.crewRefresh} aria-label="Re-read the branch" title="Re-read the branch"
          disabled={!available || revising || landing} onClick={() => load()}><RefreshCw size={12} aria-hidden="true" /></button>
      </div>
      {diff && <details className={styles.crewNote}>
        <summary>Full commit IDs</summary>
        <p>Revision <FullSha value={diff.head} /></p>
        <p>Fork <FullSha value={diff.mergeBase} /></p>
      </details>}
      {diff && diff.empty && <p className={styles.crewEmptyNote}>
        No commits on this branch yet, so there is nothing to diff and nothing to land.
      </p>}
      {diff && !diff.empty && <>
        <p className={styles.crewDiffCount}>{diff.commits.length} commit{diff.commits.length === 1 ? '' : 's'}, {files.length} file{files.length === 1 ? '' : 's'}</p>
        <Commits diff={diff} />
        <ul className={styles.crewFiles}>
          {files.map((file) => {
            const expanded = opened?.head === diff.head && opened.path === file.path;
            const label = `${file.binary ? 'Binary' : `${number.format(file.additions)} added, ${number.format(file.deletions)} removed`}: ${file.path}`;
            return <li key={file.path}>
              <button type="button" className={styles.crewFile} aria-expanded={expanded} aria-label={label}
                onClick={() => setOpened(expanded ? undefined : { head: diff.head, path: file.path })}>
                <FileRow file={file} expanded={expanded} />
              </button>
              {expanded && (file.binary
                ? <p className={styles.crewNote}>A binary file. No line-by-line comparison is available.</p>
                : <>
                  {!file.truncated && <Suspense fallback={null}>
                    <AssumptionCheck key={`${diff.head}:${diff.mergeBase}`} diff={diff} path={file.path}
                      settlement={member.latestSettledTurn} current={reviewCurrent} onDraft={(head, body) => {
                        if (!reviewCurrent || diff.head !== head) return;
                        setCorrection({ head, body: text.trim() ? `${text.trim()} — ${body}` : body });
                      }} />
                  </Suspense>}
                  <Suspense fallback={<p className={styles.crewNote} role="status">Loading diff…</p>}>
                    <div className={styles.crewDiffBody}>
                      {file.truncated && <p className={styles.crewNote}>Only the first 256 KiB of each side is shown. Lines beyond that limit are not compared here.</p>}
                      <DiffView diff={{ path: file.path, before: file.before, after: file.after, additions: file.additions, deletions: file.deletions }} />
                    </div>
                  </Suspense>
                </>)}
            </li>;
          })}
        </ul>
      </>}
    </div>}
    {approval && requested && <div className={styles.crewNote} data-state="waiting-approval">
      <p>The captain proposes landing <bdi dir="ltr">{member.branch}</bdi> at <FullSha value={requested.expectedHead} /> into <bdi dir="ltr">{requested.target}</bdi>. The worktree is kept.</p>
      <p>{verificationLabel(member, requested.expectedHead)}</p>
      {expired && <p role="status">This landing approval expired.</p>}
      {!canAllow && canAnswer && <p>{reason ?? 'This request names a different revision or target. Deny it and ask the captain to propose the current revision.'}</p>}
      {answered === approval.requestId && <p role="status">Answer sent. Waiting for the decision to settle…</p>}
      <div className={styles.crewActions}>
        <button type="button" className={styles.crewAction} disabled={!canAnswer} onClick={() => void answerLanding('deny')}>Deny landing</button>
        <button type="button" className={styles.crewPrimary} disabled={!canAllow} onClick={() => void answerLanding('allow')}>Allow landing once</button>
      </div>
    </div>}
    {landedHere && <p className={styles.crewLanded}>
      <span>Landed {landedHere.head ? <Sha value={landedHere.head} /> : '(incoming revision not recorded)'} → <bdi dir="ltr">{landedHere.target}</bdi> as <Sha value={landedHere.commit} />, {landedHere.mode === 'fast-forward' ? 'fast-forwarded' : 'with a merge commit'}.</span>
      {member.worktree && <span className={styles.crewKept} title={member.worktree}>
        Branch and worktree kept at <code dir="ltr">{member.worktree.split(/[\\/]/).at(-1)}</code>.
      </span>}
    </p>}
    {problem && <div className={styles.crewProblem} role="alert">
      <CircleAlert size={13} aria-hidden="true" />
      <div>
        <p>{problem}</p>
        {conflict.length > 0 && <ul className={styles.crewConflicts} aria-label="Conflicting files">
          {conflict.map((path) => <li key={path}><code dir="ltr">{path}</code></li>)}
        </ul>}
      </div>
    </div>}
    <form className={styles.crewComposer} onSubmit={(event) => void submit(event)}>
      <div className={styles.crewComposerRow}>
        <label className={styles.srOnly} htmlFor={`${id}-message`}>{`Message ${member.title}`}</label>
        <input id={`${id}-message`} className={styles.crewInput} value={message} disabled={sending}
          placeholder={running ? 'Correct it while it runs…' : 'Send a brief or a correction…'}
          onChange={(event) => {
            const body = event.target.value;
            if (draft && body) setCorrection({ ...draft, body });
            else if (draft) { setCorrection(undefined); setText(''); }
            else setText(body);
          }} />
        <button type="submit" className={styles.crewSend} disabled={!available || sending || settling || landing || draftNeedsReview || !message.trim()}
          aria-describedby={draftNeedsReview && !sending ? `${id}-draft-block` : undefined}
          aria-label="Send to worker">{sending ? '…' : running ? (mode === 'interrupt' ? 'Interrupt' : 'Queue') : 'Send'}</button>
      </div>
      {draftNeedsReview && !sending && <p id={`${id}-draft-block`} className={styles.crewNote}>Re-read this revision before sending its drafted correction.</p>}
      {running && member.supportsQueue !== false && <div className={styles.crewModes} role="group" aria-label="How to deliver this message">
        <button type="button" aria-pressed={mode === 'queue'} className={styles.crewMode}
          onClick={() => setMode('queue')} title="Delivered at the worker's next step boundary">Queue</button>
        <button type="button" aria-pressed={mode === 'interrupt'} className={styles.crewMode}
          onClick={() => setMode('interrupt')} title="Ends the current turn and starts one with this message">Interrupt</button>
      </div>}
      {note && <p className={styles.crewNote} role="status">{note}</p>}
    </form>
    <ConfirmDialog request={available && (!confirm?.key || (canLand && !approval && confirm.key === reviewKey)) ? confirm?.request : undefined}
      onClose={() => setConfirm(undefined)} />
  </li>;
}

function IssueRow({ issue }: { issue: Issue }) {
  return <li className={styles.crewIssue} data-issue-id={issue.id} data-state={issue.state}>
    <span className={styles.crewIssueNumber}>#{number.format(issue.number)}</span>
    <div className={styles.crewIssueBody}>
      <bdi className={styles.crewIssueTitle} dir="auto">{issue.title}</bdi>
      {issue.body && <p className={styles.crewIssueText} dir="auto">{issue.body}</p>}
    </div>
    <span className={styles.crewIssueState} data-state={issue.state}>{issueLabels[issue.state]}</span>
  </li>;
}

/** A captain's crew and the issues it filed: what each worker wrote, where it lands, and what needs a person. */
export function CrewPanel({ thread, now, onOpenThread, connected = true, landingRequest, onApproval }: {
  thread?: Thread;
  now: number;
  onOpenThread?: (threadId: string) => void;
  connected?: boolean;
  landingRequest?: ApprovalRequest;
  onApproval?: ApprovalHandler;
}) {
  const crew = thread?.crew ?? [];
  const issues = thread?.issues ?? [];
  if (thread?.role !== 'captain') {
    return <p className={styles.empty}>This thread is not a captain. Open a captain to see its crew.</p>;
  }
  const needsYou = issues.filter((issue) => issue.state === 'needs-you').length;
  return <div className={styles.crew}>
    <section className={styles.group} aria-label="Crew">
      <h3 className={styles.groupHeading}>Crew<span>{crew.length ? `${number.format(crew.length)} worker${crew.length === 1 ? '' : 's'}` : 'none'}</span></h3>
      {crew.length ? <ul className={styles.crewList}>
        {crew.map((member) => <Worker key={member.threadId} member={member} now={now}
          onOpenThread={onOpenThread} connected={connected}
          landingRequest={landingRequest?.sessionId === thread.sessionId ? landingRequest : undefined} onApproval={onApproval} />)}
      </ul> : <p className={styles.empty}>{thread?.provider === 'codex'
        ? 'No workers yet. Write a brief in the composer to start a Codex worker.'
        : 'No workers yet. Describe the task and ask your captain to delegate.'}</p>}
    </section>
    <section className={styles.group} aria-label="Issues">
      <h3 className={styles.groupHeading}>Issues<span>{needsYou ? `${number.format(needsYou)} need you` : issues.length ? number.format(issues.length) : 'none'}</span></h3>
      {issues.length ? <ul className={styles.crewIssues}>
        {issues.map((issue) => <IssueRow key={issue.id} issue={issue} />)}
      </ul> : <p className={styles.empty}>No issues filed. A captain files one when work outlives its turn.</p>}
    </section>
  </div>;
}
