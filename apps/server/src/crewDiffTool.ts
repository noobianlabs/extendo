import { isAbsolute } from 'node:path';
import { z } from 'zod';
import type { BranchCommit, BranchDiff, FileChange, Tool } from '@extendo/contracts';
import type { ThreadRow } from './state.js';

/**
 * The review a captain can read without its worker's worktree. The default answer is metadata: the
 * exact commit the comparison measured, its commits, and each changed path with its counts — never
 * the lines. A contents request names that same commit and one changed path and answers with bounded
 * before/after text taken out of that comparison, so a byte can never come from a later tip.
 */

/** How much of one side of a changed path a contents request may return. */
export const MAX_CONTENT_BYTES = 16_384;
export const MIN_CONTENT_BYTES = 512;
/** How many commits and changed paths one metadata answer lists, with the true totals beside them. */
export const MAX_FILES_LISTED = 100;
export const MAX_COMMITS_LISTED = 50;

/** A full Git object ID: SHA-1's 40 hex digits or SHA-256's 64. Abbreviations are refused. */
const OBJECT_ID = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i;

/**
 * What the tool reads from a crew: the captain behind a tool call's session, and one worker's
 * comparison. `CrewService` satisfies this shape; the optional `head` keeps this branch buildable on
 * `main` before the revision-binding seam's `BranchDiff.head` lands, and the tool fails closed
 * rather than invent one.
 */
export interface CrewReviewSource {
  captainFor(sessionId: string): ThreadRow;
  diff(captain: ThreadRow, workerId: string): Promise<BranchDiff & { head?: string }>;
}

export type SidePresence = 'present' | 'missing';

/** One side of a changed path, bounded: the text, what it cost, and what was left out. */
export interface BoundedSide {
  /** The returned prefix, decoded from complete UTF-8 characters. */
  text: string;
  /** UTF-8 bytes returned. */
  bytes: number;
  /** UTF-8 bytes of the side as the comparison holds it. */
  totalBytes: number;
  /** The returned text is shorter than the comparison's side. */
  truncated: boolean;
}

export interface CrewDiffFile {
  path: string;
  status: FileChange['status'];
  additions: number;
  deletions: number;
  binary?: true;
  /** The Git comparison already capped this file at its own byte bound. */
  comparisonTruncated?: true;
  /** Whether a version of the path exists at each end of the comparison. */
  sides: { before: SidePresence; after: SidePresence };
}

export interface CrewDiffMetadata {
  head: string;
  shortHead: string;
  base: string;
  branch: string;
  mergeBase: string;
  shortMergeBase: string;
  empty: boolean;
  commits: BranchCommit[];
  commitCount: number;
  commitsTruncated: boolean;
  files: CrewDiffFile[];
  fileCount: number;
  filesTruncated: boolean;
  limits: { files: number; commits: number; contentBytes: number };
}

export interface CrewDiffContents {
  head: string;
  shortHead: string;
  base: string;
  branch: string;
  mergeBase: string;
  path: string;
  status: FileChange['status'];
  /** The before text, or null when the path did not exist at the fork, is binary, or was not read. */
  before: BoundedSide | null;
  after: BoundedSide | null;
  binary: boolean;
  comparisonTruncated?: true;
  limits: { contentBytes: number };
}

export type CrewDiffOutput = CrewDiffMetadata | CrewDiffContents;

/** A contents request named a revision other than the one the comparison measured. */
export class StaleReviewError extends Error {
  readonly code = 'stale';

  constructor(readonly expectedHead: string, readonly head: string) {
    super(`You reviewed ${short(expectedHead)}. The branch is now at ${short(head)}. Read review ${short(head)} before asking for its contents.`);
    this.name = 'StaleReviewError';
  }
}

const short = (id: string): string => id.slice(0, 7);

const input = z.object({
  threadId: z.string().min(1).max(128),
  /** The full commit the review rendered. Required with path. */
  expectedHead: z.string().regex(OBJECT_ID).optional(),
  /** One changed path, exactly as the review lists it. */
  path: z.string().min(1).max(2048).optional(),
  /** Bytes of each side to return; capped at 16384. */
  maxBytes: z.number().int().min(MIN_CONTENT_BYTES).max(MAX_CONTENT_BYTES).optional(),
});

export type CrewDiffInput = z.infer<typeof input>;

export function crewDiffTool(crew: CrewReviewSource): Tool<CrewDiffInput, CrewDiffOutput> {
  return {
    name: 'crew.diff',
    description: 'Review a worker branch against the branch it was cut from. With no path it returns the exact head commit, the commits, and each changed path with its counts — no file contents. To read one changed path, pass its path with expectedHead set to that head: the answer is bounded before/after text from that same comparison, a branch that moved is refused with both ids, and no path the review does not list is ever read.',
    readOnly: true,
    input,
    async execute(request, ctx) {
      const captain = crew.captainFor(ctx.sessionId);
      if (request.expectedHead && !OBJECT_ID.test(request.expectedHead)) {
        throw new Error(`expectedHead must be the full revision id (40 or 64 hex digits), not ${request.expectedHead.length} characters.`);
      }
      if (request.path === undefined && request.maxBytes !== undefined) {
        throw new Error('maxBytes applies only to a contents request.');
      }
      if (request.maxBytes !== undefined && (!Number.isInteger(request.maxBytes) || request.maxBytes < MIN_CONTENT_BYTES || request.maxBytes > MAX_CONTENT_BYTES)) {
        throw new Error(`maxBytes must be a whole number between ${MIN_CONTENT_BYTES} and ${MAX_CONTENT_BYTES}.`);
      }
      if (request.path !== undefined && !request.expectedHead) {
        throw new Error('Reading one changed path requires expectedHead: the full revision the review rendered.');
      }

      const comparison = await crew.diff(captain, request.threadId);
      ctx.signal.throwIfAborted();
      const head = (comparison as BranchDiff & { head?: string }).head;
      if (!head) {
        throw new Error('This review does not name the revision it measured, so its contents cannot be tied to a review.');
      }
      if (request.expectedHead && request.expectedHead.toLowerCase() !== head.toLowerCase()) {
        throw new StaleReviewError(request.expectedHead, head);
      }

      const maxBytes = request.maxBytes ?? MAX_CONTENT_BYTES;
      if (request.path === undefined) return metadata(comparison, head, maxBytes);
      const file = comparison.files.find((entry) => entry.path === request.path);
      if (!file) throw notAChangedPath(request.path, comparison.files.length);
      return contents(comparison, file, head, maxBytes);
    },
  };
}

function metadata(diff: BranchDiff, head: string, maxBytes: number): CrewDiffMetadata {
  return {
    head,
    shortHead: short(head),
    base: diff.base,
    branch: diff.branch,
    mergeBase: diff.mergeBase,
    shortMergeBase: short(diff.mergeBase),
    empty: diff.empty,
    commits: diff.commits.slice(0, MAX_COMMITS_LISTED),
    commitCount: diff.commits.length,
    commitsTruncated: diff.commits.length > MAX_COMMITS_LISTED,
    files: diff.files.slice(0, MAX_FILES_LISTED).map(fileMetadata),
    fileCount: diff.files.length,
    filesTruncated: diff.files.length > MAX_FILES_LISTED,
    limits: { files: MAX_FILES_LISTED, commits: MAX_COMMITS_LISTED, contentBytes: maxBytes },
  };
}

function fileMetadata(file: FileChange): CrewDiffFile {
  return {
    path: file.path,
    status: file.status,
    additions: file.additions ?? 0,
    deletions: file.deletions ?? 0,
    ...(file.binary ? { binary: true as const } : {}),
    ...(file.truncated ? { comparisonTruncated: true as const } : {}),
    sides: {
      before: file.status === 'added' ? 'missing' : 'present',
      after: file.status === 'deleted' ? 'missing' : 'present',
    },
  };
}

function contents(diff: BranchDiff, file: FileChange, head: string, maxBytes: number): CrewDiffContents {
  const binary = file.binary === true;
  return {
    head,
    shortHead: short(head),
    base: diff.base,
    branch: diff.branch,
    mergeBase: diff.mergeBase,
    path: file.path,
    status: file.status,
    before: binary || file.status === 'added' ? null : bounded(file.before, maxBytes),
    after: binary || file.status === 'deleted' ? null : bounded(file.after, maxBytes),
    binary,
    ...(file.truncated ? { comparisonTruncated: true as const } : {}),
    limits: { contentBytes: maxBytes },
  };
}

/** A prefix of one side that never splits a UTF-8 character, cut back to a whole line when one fits. */
function bounded(text: string, limit: number): BoundedSide {
  const buffer = Buffer.from(text, 'utf8');
  if (buffer.byteLength <= limit) return { text, bytes: buffer.byteLength, totalBytes: buffer.byteLength, truncated: false };
  const prefix = new TextDecoder('utf-8').decode(buffer.subarray(0, limit), { stream: true });
  const lineBreak = prefix.lastIndexOf('\n');
  const kept = lineBreak > 0 ? prefix.slice(0, lineBreak + 1) : prefix;
  return { text: kept, bytes: Buffer.byteLength(kept), totalBytes: buffer.byteLength, truncated: true };
}

function notAChangedPath(path: string, count: number): Error {
  if (isAbsolute(path) || path.replaceAll('\\', '/').split('/').includes('..')) {
    return new Error('Refused: only changed paths relative to the project root are read, never a path outside it.');
  }
  if (/[\x00-\x1f]/.test(path)) return new Error('Refused: that is not a path the review lists.');
  return new Error(`${path} is not a changed path in this review (${count} changed ${count === 1 ? 'file' : 'files'}). Ask for one of the paths the review lists.`);
}
