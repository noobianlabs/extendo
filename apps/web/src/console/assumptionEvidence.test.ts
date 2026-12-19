import { describe, expect, it } from 'vitest';
import type { BranchDiff, CrewTurnSettlement, FileChange, VerificationEvidence } from '@extendo/contracts';
import { assumptionEvidence } from './assumptionEvidence';

const head = 'a'.repeat(40);
const fork = 'f'.repeat(40);
const path = 'src/answer.ts';
const file: FileChange = {
  path, before: '// Answer\r\nexport const answer = 41;\r\n// End\r\n',
  after: '// Answer\r\nexport const answer = 42;\r\n// End\r\n',
  additions: 1, deletions: 1, status: 'modified',
};
const diff: BranchDiff = { base: 'main', branch: 'worker', head, mergeBase: fork, commits: [], files: [file], empty: false };
const anchor = { head, fork, path };
const run: VerificationEvidence = {
  turnId: 'turn', callId: 'test', command: 'npm test', cwd: '/worktree',
  status: 'failed', exitCode: 9, stdout: 'recorded stdout\n', stderr: 'recorded stderr\n',
};
const settlement: CrewTurnSettlement = { head, turnId: run.turnId, outcome: 'completed', commitResult: 'committed', verification: [run] };

describe('Crew assumption evidence', () => {
  it('reveals an exact span of the reviewed diff and the original test result', () => {
    const evidence = assumptionEvidence(diff, anchor, settlement);
    expect(evidence).toEqual({ location: `${path}:2`, removed: false, source: 'export const answer = 42;\r\n', run });
    expect(evidence?.run).toBe(run);
  });

  it('uses an exact fork span for a deletion, not an invented line on the new side', () => {
    const removed = { ...file, after: '// Answer\r\n// End\r\n', additions: 0 };
    expect(assumptionEvidence({ ...diff, files: [removed] }, anchor)).toMatchObject({
      location: `${path}:2`, removed: true, source: 'export const answer = 41;\r\n',
    });
  });

  it('keeps the full line range and exact text of a multiline change', () => {
    const expanded = { ...file, after: '// Answer\r\nexport const answer = 42;\r\nexport const next = 43;\r\n// End\r\n' };
    expect(assumptionEvidence({ ...diff, files: [expanded] }, anchor)).toMatchObject({
      location: `${path}:2–3`, removed: false, source: 'export const answer = 42;\r\nexport const next = 43;\r\n',
    });
  });

  it('does not resolve an anchor on another head, fork, or path', () => {
    expect(assumptionEvidence({ ...diff, head: 'b'.repeat(40) }, anchor, settlement)).toBeUndefined();
    expect(assumptionEvidence({ ...diff, mergeBase: 'e'.repeat(40) }, anchor, settlement)).toBeUndefined();
    expect(assumptionEvidence(diff, { ...anchor, path: 'another.ts' }, settlement)).toBeUndefined();
  });

  it('does not pass off another revision or turn’s result as evidence', () => {
    const other = 'b'.repeat(40);
    expect(assumptionEvidence({ ...diff, head: other }, { ...anchor, head: other }, settlement)?.run).toBeUndefined();
    expect(assumptionEvidence(diff, anchor, { ...settlement, turnId: 'another-turn' })?.run).toBeUndefined();
    expect(assumptionEvidence(diff, anchor)?.run).toBeUndefined();
  });

  it('does not attach results from a cancelled or uncommitted turn that fell back to the branch head', () => {
    expect(assumptionEvidence(diff, anchor, { ...settlement, outcome: 'cancelled' })?.run).toBeUndefined();
    expect(assumptionEvidence(diff, anchor, { ...settlement, commitResult: 'failed' })?.run).toBeUndefined();
  });

  it('does not fabricate spans for binary, incomplete, or unchanged text', () => {
    for (const unavailable of [{ ...file, binary: true }, { ...file, truncated: true }, { ...file, after: file.before }]) {
      expect(assumptionEvidence({ ...diff, files: [unavailable] }, anchor)).toBeUndefined();
    }
  });
});
