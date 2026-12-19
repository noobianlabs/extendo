import { Chunk } from '@codemirror/merge';
import { Text } from '@codemirror/state';
import type { BranchDiff, CrewTurnSettlement } from '@extendo/contracts';

export type AssumptionAnchor = { head: string; fork: string; path: string };

export function assumptionEvidence(diff: BranchDiff, anchor: AssumptionAnchor, settlement?: CrewTurnSettlement) {
  if (diff.head !== anchor.head || diff.mergeBase !== anchor.fork) return;
  const file = diff.files.find(({ path }) => path === anchor.path);
  if (!file || file.binary || file.truncated) return;
  const before = Text.of(file.before.split('\n'));
  const after = Text.of(file.after.split('\n'));
  const [hunk] = Chunk.build(before, after, { scanLimit: 500 });
  if (!hunk) return;
  const removed = hunk.fromB >= Math.min(hunk.toB, after.length);
  const [doc, start, end] = removed ? [before, hunk.fromA, hunk.toA] : [after, hunk.fromB, hunk.toB];
  if (start >= end || start >= doc.length) return;
  const startLine = doc.lineAt(start).number;
  const endLine = doc.lineAt(Math.min(end, doc.length) - 1).number;
  const location = `${file.path}:${startLine}${endLine === startLine ? '' : `–${endLine}`}`;
  const settledHere = settlement?.head === anchor.head && settlement.outcome === 'completed' &&
    (settlement.commitResult === 'committed' || settlement.commitResult === 'no-changes');
  const run = settledHere ? settlement.verification?.at(-1) : undefined;
  return {
    location, removed, source: doc.sliceString(start, end),
    run: run?.turnId === settlement?.turnId && run?.status !== 'running' ? run : undefined,
  };
}
