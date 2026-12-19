import { realpathSync } from 'node:fs';
import { isAbsolute, win32 } from 'node:path';
import type { SendOptions } from '@extendo/agent';
import type { JsonValue, SessionEvent, ToolCall, ToolCtx, ToolResult, VerificationEvidence } from '@extendo/contracts';
import { defaultShellTimeoutMs, workspaceShellInput } from '@extendo/tools';

export const workerVerificationInstructions = `You are a worker on a captain's crew. Make changes only in your assigned Git worktree using the workspace file tools. Run the repository's test command with shell from the worktree root after your final edit. Each request needs the person's approval; submit one exact command, omit cwd (or set it to "."), and do not try another tool to bypass a denial. A test command executes local code; the worktree is not a security sandbox. Report what you actually did and what you could not verify. Your final message is a report, not test evidence.`;

const writeTools = new Set(['write', 'edit', 'demo_edit']);
const object = (value: JsonValue): { [key: string]: JsonValue } =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {};

function testProposal(call: ToolCall) {
  if (call.name !== 'shell') return undefined;
  const args = workspaceShellInput.safeParse(call.input);
  if (!args.success) return undefined;
  const { command, cwd, timeoutMs = defaultShellTimeoutMs } = args.data;
  if (!command.trim() || /[\x00-\x1f\x7f\u2028\u2029]|\p{Bidi_Control}/u.test(command) || (cwd !== undefined && cwd !== '.')) return undefined;
  return { command, timeoutMs };
}

export function workerTurnOptions(
  worker: { provider: string; model: string; sessionId: string; worktree?: string | null },
  author?: SendOptions['author'],
): SendOptions {
  const { provider, model, worktree, sessionId } = worker;
  function inWorker(context: ToolCtx) {
    if (!worktree || context.cwd !== worktree || context.sessionId !== sessionId) return false;
    try { return realpathSync(context.cwd) === context.cwd; } catch { return false; }
  }
  return {
    provider, model, author, interactive: false,
    approve(call, context) {
      if (!writeTools.has(call.name) || !inWorker(context)) return false;
      const { path } = object(call.input);
      return typeof path === 'string' && Boolean(path.trim()) &&
        !isAbsolute(path) && !win32.isAbsolute(path) && !/[:\\\x00-\x1f\x7f]/.test(path) &&
        !path.split('/').includes('..');
    },
    approveOnce: (call, context) => Boolean(testProposal(call)) && inWorker(context),
  };
}

function shellEvidence(evidence: VerificationEvidence, result: ToolResult): VerificationEvidence | undefined {
  if (result.isError) return undefined;
  const { command, cwd, timeoutMs, exitCode, stdout, stderr, timedOut, truncated } = object(result.output);
  if (command !== evidence.command || cwd !== evidence.cwd || timeoutMs !== evidence.timeoutMs ||
    (exitCode !== null && (typeof exitCode !== 'number' || !Number.isInteger(exitCode))) ||
    typeof stdout !== 'string' || typeof stderr !== 'string' || typeof timedOut !== 'boolean' || typeof truncated !== 'boolean') return undefined;
  return { ...evidence, exitCode, stdout, stderr, truncated, status: timedOut ? 'timed-out' : exitCode === 0 ? 'passed' : 'failed' };
}

export function verificationForTurn(events: readonly SessionEvent[], turnId: string, worktree: string): VerificationEvidence[] {
  const calls = new Map<string, ToolCall>();
  const results: { run: VerificationEvidence; seq: number }[] = [];
  const cancelledSteps = new Set<string>();
  let latestChange = 0;
  let settled = false;
  for (const event of events) {
    if (event.type === 'step/end' && event.data.turnId === turnId && event.data.outcome === 'cancelled') {
      cancelledSteps.add(event.data.stepId);
    }
  }
  for (const event of events) {
    if (event.type === 'turn/end' && event.data.turnId === turnId) settled = true;
    if (event.type !== 'tool/call' && event.type !== 'tool/result') continue;
    const { stepId, turnId: owner } = event.data;
    if (owner !== turnId) continue;
    const id = JSON.stringify([stepId, event.type === 'tool/call' ? event.data.call.id : event.data.result.callId]);
    if (event.type === 'tool/call') { calls.set(id, event.data.call); continue; }
    const call = calls.get(id);
    calls.delete(id);
    const { result } = event.data;
    if (call?.name !== result.name) continue;
    if (call.name !== 'shell') {
      const { before, after } = object(result.output);
      if (writeTools.has(call.name) && !result.isError && before !== after) latestChange = event.seq;
      continue;
    }
    const proposal = testProposal(call);
    const args = object(call.input);
    const evidence: VerificationEvidence = {
      turnId, callId: call.id, command: typeof args.command === 'string' ? args.command : '',
      cwd: typeof args.cwd === 'string' && args.cwd !== '.' ? args.cwd : worktree,
      timeoutMs: proposal?.timeoutMs,
      status: result.approval === 'denied' ? 'denied' : result.approval === 'expired' ? 'expired'
        : result.isError && result.output === 'Execution interrupted; outcome unknown' ? 'unknown'
        : !result.approval && result.isError && cancelledSteps.has(stepId) && result.output === 'Turn cancelled'
          ? 'cancelled' : 'not-run',
    };
    const measured = proposal ? shellEvidence(evidence, result) : undefined;
    if (!result.isError || evidence.status === 'unknown' || evidence.status === 'cancelled') latestChange = event.seq;
    results.push({ run: measured ?? (result.isError ? evidence : { ...evidence, status: 'unknown' }), seq: event.seq });
  }
  const evidence = results.map(({ run, seq }): VerificationEvidence =>
    run.exitCode !== undefined && seq < latestChange ? { ...run, stale: true } : run);
  if (!settled) {
    const call = calls.values().next().value;
    const proposal = call && testProposal(call);
    if (proposal) evidence.push({ ...proposal, turnId, callId: call.id, cwd: worktree, status: 'running' });
  }
  return evidence;
}
