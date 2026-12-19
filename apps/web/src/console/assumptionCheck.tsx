import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { RefObject } from 'react';
import type { BranchDiff, CrewTurnSettlement } from '@extendo/contracts';
import { assumptionEvidence, type AssumptionAnchor } from './assumptionEvidence';
import { RunEvidence } from './workerVerification';
import styles from './console.module.css';

type Evidence = NonNullable<ReturnType<typeof assumptionEvidence>>;

function Checkpoint({ id, anchor, evidence, opener, onClose, onDraft }: {
  id: string; anchor: AssumptionAnchor; evidence: Evidence;
  opener: RefObject<HTMLButtonElement | null>;
  onClose: () => void; onDraft: (body: string) => void;
}) {
  const [prediction, setPrediction] = useState('');
  const [revealed, setRevealed] = useState(false);
  const [drafted, setDrafted] = useState(false);
  const panel = useRef<HTMLElement>(null);
  const field = useRef<HTMLTextAreaElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  useLayoutEffect(() => {
    const section = panel.current;
    const button = opener.current;
    field.current?.focus();
    return () => {
      if (section?.contains(document.activeElement)) button?.focus({ preventScroll: true });
    };
  }, [opener]);
  useLayoutEffect(() => { if (revealed) heading.current?.focus(); }, [revealed]);

  return <section ref={panel} id={id} className={styles.assumptionPanel} aria-label="Assumption checkpoint">
    <label htmlFor={`${id}-prediction`}>What do you predict this change does?</label>
    <textarea ref={field} id={`${id}-prediction`} className={styles.assumptionPrediction}
      rows={2} dir="auto" value={prediction} readOnly={revealed} onChange={(event) => setPrediction(event.target.value)} />
    {revealed && <>
      <h4 ref={heading} tabIndex={-1}>Recorded evidence</h4>
      <p>{evidence.removed ? <>Removed from fork <code dir="ltr">{anchor.fork.slice(0, 7)}</code></>
        : <>Source at revision <code dir="ltr">{anchor.head.slice(0, 7)}</code></>}
        {' · '}<code dir="ltr">{evidence.location}</code></p>
      <pre className={styles.assumptionSource} tabIndex={0} dir="ltr" aria-label="Source excerpt"><code>{evidence.source}</code></pre>
      {evidence.run ? <>
        <p>Recorded during the worker turn. It may not cover this span.</p>
        <RunEvidence run={evidence.run} expanded />
      </>
        : <p>No recorded test result is available for this revision.</p>}
    </>}
    <div className={styles.assumptionActions}>
      {revealed
        ? <button type="button" className={styles.crewAction} aria-disabled={drafted || undefined} onClick={() => {
          if (drafted) return;
          const body = prediction.trim().replace(/[\r\n]+/g, ' ');
          const fork = evidence.removed ? ` · removed from fork ${anchor.fork}` : '';
          onDraft(`${evidence.location}: ${body} · revision ${anchor.head}${fork}`);
          setDrafted(true);
        }}>Draft a correction</button>
        : <button type="button" className={styles.crewAction} disabled={!prediction.trim()}
          onClick={() => setRevealed(true)}>Reveal evidence</button>}
      <button type="button" className={styles.crewAction} onClick={onClose}>Close checkpoint</button>
    </div>
    <p role="status">{drafted && 'Correction drafted in the worker’s message box. Nothing sent.'}</p>
  </section>;
}

export default function AssumptionCheck({ diff, path, settlement, current, onDraft }: {
  diff: BranchDiff; path: string; settlement?: CrewTurnSettlement;
  current: boolean; onDraft: (head: string, body: string) => void;
}) {
  const id = useId();
  const opener = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const anchor = { head: diff.head, fork: diff.mergeBase, path };
  const evidence = useMemo(() => assumptionEvidence(diff, { head: diff.head, fork: diff.mergeBase, path }, settlement),
    [diff, path, settlement]);
  useEffect(() => { if (!current) setOpen(false); }, [current]);
  if (!evidence) return null;
  const expanded = current && open;
  const close = () => { setOpen(false); opener.current?.focus(); };
  return <div className={styles.assumption} onKeyDown={(event) => {
    if (!expanded || event.key !== 'Escape' || event.nativeEvent.isComposing) return;
    event.preventDefault();
    event.stopPropagation();
    close();
  }}>
    <button type="button" ref={opener} className={styles.crewAction} aria-expanded={expanded}
      aria-controls={expanded ? id : undefined} aria-disabled={!current || undefined}
      onClick={() => { if (expanded) close(); else if (current) setOpen(true); }}>Check this assumption</button>
    {expanded && <Checkpoint id={id} anchor={anchor} evidence={evidence} opener={opener} onClose={close}
      onDraft={(body) => onDraft(anchor.head, body)} />}
  </div>;
}
