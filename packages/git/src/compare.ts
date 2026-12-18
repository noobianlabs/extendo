import type { BranchCommit, BranchDiff, FileChange, FileStatus } from '@extendo/contracts';
import type { Exec } from './exec.js';
import { firstLine, GitError } from './errors.js';

const MAX_BYTES = 256 * 1024;
/** `git diff --raw` letters, mapped to the contract's names. */
const LETTERS: Record<string, FileStatus> = {
  A: 'added', M: 'modified', D: 'deleted', T: 'typechange', U: 'conflict',
};

async function blob(exec: Exec, root: string, mode: string, id: string, path: string): Promise<string> {
  if (mode === '000000') return '';
  if (mode === '160000') return `Subproject commit ${id}\n`;
  const result = await exec('git', ['cat-file', 'blob', id], { cwd: root });
  if (result.code !== 0 && !(result.stdout.length >= MAX_BYTES && !result.stderr)) {
    throw new GitError('failed', `Could not read ${path} at object ${id}`);
  }
  return result.stdout;
}

/** Commits on one side of a range, newest first, exactly as `git log` lists them. */
export async function commitsIn(exec: Exec, root: string, range: string): Promise<BranchCommit[]> {
  const result = await exec('git', ['log', '-z', '--format=%H%x00%h%x00%s%x00%an%x00%aI', range], { cwd: root });
  if (result.code !== 0) throw new GitError('failed', firstLine(result.stderr) || `Could not read commits in ${range}`);
  const fields = result.stdout.split('\0');
  const commits: BranchCommit[] = [];
  for (let i = 0; i < fields.length - 1; i += 5) {
    const [sha, shortSha, subject, author, at] = fields.slice(i, i + 5);
    if (!sha || !shortSha || !at) throw new GitError('failed', `Could not read commits in ${range}`);
    commits.push({ sha, shortSha, subject: subject ?? '', author: author ?? '', at });
  }
  return commits;
}

/**
 * A branch measured against the branch it was cut from. The file pairs run from the two branches'
 * merge base, so they are the change a merge would actually bring — not everything the base has
 * done since, and not the branch's whole history against an old base.
 */
export async function compareBranches(
  execute: Exec,
  root: string,
  input: { base: string; branch: string; from?: string },
): Promise<BranchDiff> {
  const exec: Exec = (cmd, args, options) => execute(cmd, args, { ...options, env: { GIT_NO_REPLACE_OBJECTS: '1' } });
  const base = input.base.trim();
  const branch = input.branch.trim();
  const [baseRef, branchRef] = await Promise.all([
    exec('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${base}`], { cwd: root }),
    exec('git', ['rev-parse', '--verify', '--quiet', `refs/heads/${branch}`], { cwd: root }),
  ]);
  if (baseRef.code !== 0) throw new GitError('failed', `There is no branch named ${base} to compare against`);
  if (branchRef.code !== 0) throw new GitError('failed', `There is no branch named ${branch}`);
  // A branch is measured from the commit it was cut at when that is known, so landing it does not
  // erase the review: the merge base would collapse onto the branch tip once the target absorbed it.
  const head = branchRef.stdout.trim();
  const from = input.from?.trim();
  const fork = from
    ? await exec('git', ['rev-parse', '--verify', '--quiet', '--end-of-options', `${from}^{commit}`], { cwd: root })
    : await exec('git', ['merge-base', baseRef.stdout.trim(), head], { cwd: root });
  if (fork.code !== 0) {
    throw new GitError('failed', firstLine(fork.stderr) || (from ? `Could not read recorded fork ${from}` : `${base} and ${branch} have no common commit`));
  }
  const mergeBase = fork.stdout.trim();
  const commits = await commitsIn(exec, root, `${mergeBase}..${head}`);
  if (!commits.length) return { base, branch, head, mergeBase, commits: [], files: [], empty: true };

  const options = ['--no-renames', '--no-ext-diff', '--no-textconv', '--ignore-submodules=none', '-z'];
  const [names, counts] = await Promise.all([
    exec('git', ['diff', '--raw', '--no-abbrev', ...options, mergeBase, head, '--'], { cwd: root }),
    exec('git', ['diff', '--numstat', ...options, mergeBase, head, '--'], { cwd: root }),
  ]);
  if (names.code !== 0 || counts.code !== 0) {
    throw new GitError('failed', firstLine(names.stderr || counts.stderr) || `Could not compare ${mergeBase} with ${head}`);
  }
  const lines = new Map<string, { additions: number; deletions: number; binary: boolean }>();
  for (const line of counts.stdout.split('\0')) {
    const match = /^(\d+|-)\t(\d+|-)\t([\s\S]+)$/.exec(line);
    if (!match) continue;
    const [, added, removed, path] = match;
    lines.set(path!, { additions: Number(added) || 0, deletions: Number(removed) || 0, binary: added === '-' });
  }

  const files: FileChange[] = [];
  const entries = names.stdout.split('\0');
  for (let i = 0; i < entries.length - 1; i += 2) {
    const [fromMode, toMode, fromId, toId, letter] = entries[i]!.slice(1).split(' ');
    const path = entries[i + 1]!;
    if (!fromMode || !toMode || !fromId || !toId || !letter || !path) {
      throw new GitError('failed', `Could not read changed paths at ${head}`);
    }
    const status = LETTERS[letter.charAt(0)] ?? 'modified';
    const change = lines.get(path);
    if (!change) throw new GitError('failed', `Could not read change counts for ${path} at ${head}`);
    const [before, after] = change.binary ? ['', ''] : await Promise.all([
      blob(exec, root, fromMode, fromId, path), blob(exec, root, toMode, toId, path),
    ]);
    const binary = change.binary || before.includes('\0') || after.includes('\0');
    const truncated = !binary && (Buffer.byteLength(before) > MAX_BYTES || Buffer.byteLength(after) > MAX_BYTES);
    files.push({
      path,
      before: binary ? '' : Buffer.from(before).subarray(0, MAX_BYTES).toString(),
      after: binary ? '' : Buffer.from(after).subarray(0, MAX_BYTES).toString(),
      ...change,
      status,
      binary: binary || undefined,
      truncated: truncated || undefined,
    });
  }
  files.sort((left, right) => left.path.localeCompare(right.path));
  return { base, branch, head, mergeBase, commits, files, empty: false };
}
