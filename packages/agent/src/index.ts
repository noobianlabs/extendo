import { randomUUID } from 'node:crypto';
import { setImmediate } from 'node:timers/promises';
import type { AgentStatus, ApprovalDecision, ApprovalRequest, Command, Ctx, InputAuthor, JsonValue, ModelRequest, ModelUsage, Plugin, Provider, Registry, Session, SessionEvent, SessionEventInput, StepRef, Tool, ToolCall, ToolCtx, ToolResult, TurnOutcome } from '@extendo/contracts';
import { createRegistry } from '@extendo/kernel';
import { projectModelMessages, type SessionStore } from '@extendo/session';
import { z } from 'zod';
import { contextForStep } from './compaction.js';

export interface SystemSection {
  name: string;
  text(context: { session: Session; turnId: string; stepId: string }): string | Promise<string>;
}

export type TurnResult =
  | { turnId: string; outcome: 'completed'; final: string }
  | { turnId: string; outcome: 'cancelled' | 'failed'; error: string };

export interface TurnHandle {
  turnId: string;
  done: Promise<TurnResult>;
}

export interface SendOptions {
  provider: string;
  model: string;
  author?: InputAuthor;
  interactive?: boolean;
  approveOnce?: (call: ToolCall, context: ToolCtx) => boolean;
  /**
   * Answers an approval without a person. Delegated work runs unattended, so a worker's turn
   * supplies a policy that approves only what its own worktree confines. Returning true allows the
   * call; returning false falls through to the person, or denies it when the turn is not interactive.
   */
  approve?: (call: ToolCall, context: ToolCtx) => boolean;
}

export interface AgentOptions {
  maxSteps?: number;
  contextChars?: number;
  oneShotApprovalMs?: number;
  nativeTurn?: (provider: string) => NativeTurn | undefined;
}

export interface NativeTurn {
  tools: readonly Tool[];
  run(input: {
    sessionId: string;
    prompt: string;
    priorContext?: string;
    signal: AbortSignal;
    delta(text: string): void;
    tool(call: ToolCall, signal: AbortSignal): Promise<ToolResult>;
  }): Promise<string>;
}

interface RunningTurn {
  controller: AbortController;
  done: Promise<TurnResult>;
  native: boolean;
}

type ApprovalResolution = ApprovalDecision | 'expired';
type PendingApproval = {
  request: ApprovalRequest;
  deadline?: number;
  resolve(decision: ApprovalResolution): void;
};
type SteeredInput = { content: string; author?: InputAuthor };

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function failCall(call: ToolCall, output: string): ToolResult {
  return { callId: call.id, name: call.name, output, isError: true };
}

function toJson(value: unknown): JsonValue {
  const text = JSON.stringify(value);
  return text === undefined ? null : JSON.parse(text) as JsonValue;
}

const NATIVE_CONTEXT_BYTES = 32 * 1024;
const NATIVE_CONTEXT_MESSAGES = 24;
const NATIVE_EXCERPT_CHARS = 4_096;

function nativeContext(events: readonly SessionEvent[]): string | undefined {
  const excerpts: string[] = [];
  let remaining = NATIVE_CONTEXT_BYTES - 2;
  for (const message of projectModelMessages(events).slice(-NATIVE_CONTEXT_MESSAGES).reverse()) {
    const tool = message.role === 'tool' ? { name: message.result.name, isError: Boolean(message.result.isError) } : undefined;
    const text = message.role === 'tool' ? JSON.stringify(message.result.output) : message.content;
    if (!text && !tool) continue;
    const content = text.length > NATIVE_EXCERPT_CHARS ? text.slice(0, NATIVE_EXCERPT_CHARS) + '…' : text;
    const entry = JSON.stringify({ role: message.role, ...tool, content });
    const bytes = Buffer.byteLength(entry) + (excerpts.length ? 1 : 0);
    if (bytes > remaining) break;
    excerpts.push(entry);
    remaining -= bytes;
  }
  return excerpts.length ? `[${excerpts.reverse().join(',')}]` : undefined;
}

export function capabilitiesPlugin(): Plugin {
  return {
    name: 'capabilities',
    apply(ctx) {
      ctx.provide('tools', createRegistry<Tool>());
      ctx.provide('providers', createRegistry<Provider>());
      ctx.provide('system', createRegistry<SystemSection>());
      ctx.provide('commands', createRegistry<Command>());
    },
  };
}

export interface AgentRuntime {
  start(sessionId: string, input: string, options: SendOptions): TurnHandle;
  status(sessionId: string): AgentStatus;
  cancel(sessionId: string): boolean;
  approvals(sessionId: string): ApprovalRequest[];
  answer(sessionId: string, requestId: string, decision: ApprovalDecision): boolean;
  /** Delivers input to the running turn at its next step. Returns false when no turn is running. */
  steer(sessionId: string, input: string, author?: InputAuthor): boolean;
  /**
   * Ends the running turn and starts one with `input` after it settles. The cancelled turn keeps its
   * own `turn/end` outcome, so its partial work is never mistaken for a completed turn. Resolves once
   * the new turn has started; with no turn running it simply starts one.
   */
  interrupt(sessionId: string, input: string, options: SendOptions): Promise<TurnHandle>;
  /** Holds input until the running turn ends, then starts the next turn with it. */
  queue(sessionId: string, input: string, options: SendOptions): boolean;
  shutdown(): Promise<void>;
}

export class Agent implements AgentRuntime {
  private readonly turns = new Map<string, RunningTurn>();
  private readonly outcomes = new Map<string, AgentStatus>();
  private readonly pending = new Map<string, PendingApproval>();
  private readonly remembered = new Map<string, Set<string>>();
  private readonly steers = new Map<string, SteeredInput[]>();
  private readonly queued = new Map<string, { input: string; options: SendOptions }>();

  constructor(private readonly ctx: Ctx, private readonly sessions: SessionStore, private readonly options: AgentOptions = {}) {}

  start(sessionId: string, input: string, options: SendOptions): TurnHandle {
    if (this.turns.has(sessionId)) throw new Error('Session already has an active turn');
    const session = this.sessions.get(sessionId);
    if (!session) throw new Error('Unknown session');
    if (!input.trim()) throw new Error('Message is empty');
    const native = this.options.nativeTurn?.(options.provider);
    const provider = native ?? this.ctx.get<Registry<Provider>>('providers').get(options.provider);
    if (!provider) throw new Error('Unknown provider');
    this.sessions.resume(sessionId);
    const turnId = randomUUID();
    const controller = new AbortController();
    const admitted = { ...options };
    const done = setImmediate().then(() => this.run(session, input, admitted, provider, turnId, controller.signal));
    this.outcomes.delete(sessionId);
    this.turns.set(sessionId, { controller, done, native: Boolean(native) });
    return { turnId, done };
  }

  status(sessionId: string): AgentStatus {
    return this.outcomes.get(sessionId) ?? (this.turns.has(sessionId) ? 'working' : 'idle');
  }

  cancel(sessionId: string): boolean {
    const turn = this.turns.get(sessionId);
    if (!turn || turn.controller.signal.aborted) return false;
    turn.controller.abort(new Error('Turn cancelled'));
    return true;
  }

  approvals(sessionId: string): ApprovalRequest[] {
    return [...this.pending.values()].flatMap(({ request }) => request.sessionId === sessionId ? [structuredClone(request)] : []);
  }

  answer(sessionId: string, requestId: string, decision: ApprovalDecision): boolean {
    const pending = this.pending.get(requestId);
    if (!pending || pending.request.sessionId !== sessionId) return false;
    if (pending.deadline !== undefined && Date.now() >= pending.deadline) {
      pending.resolve('expired');
      return false;
    }
    if (pending.request.oneShot && decision === 'always') return false;
    pending.resolve(decision);
    this.ctx.emit('tool/approval-answered', { sessionId, requestId, decision });
    return true;
  }

  steer(sessionId: string, input: string, author?: InputAuthor): boolean {
    const turn = this.turns.get(sessionId);
    if (!turn || turn.native || !input.trim()) return false;
    const pending = this.steers.get(sessionId) ?? [];
    pending.push({ content: input.trim(), author });
    this.steers.set(sessionId, pending);
    return true;
  }

  async interrupt(sessionId: string, input: string, options: SendOptions): Promise<TurnHandle> {
    const turn = this.turns.get(sessionId);
    if (!turn) return this.start(sessionId, input, options);
    const admitted = { ...options };
    this.cancel(sessionId);
    await turn.done;
    return this.start(sessionId, input, admitted);
  }

  queue(sessionId: string, input: string, options: SendOptions): boolean {
    if (!input.trim() || this.turns.get(sessionId)?.native || this.queued.has(sessionId)) return false;
    this.queued.set(sessionId, { input: input.trim(), options: { ...options } });
    return true;
  }

  private takeSteers(sessionId: string): SteeredInput[] {
    const pending = this.steers.get(sessionId);
    if (!pending?.length) return [];
    this.steers.delete(sessionId);
    return pending;
  }

  private drainQueue(sessionId: string): void {
    const next = this.queued.get(sessionId);
    if (!next) return;
    this.queued.delete(sessionId);
    try {
      const handle = this.start(sessionId, next.input, next.options);
      void handle.done.catch(() => this.ctx.logger.warn('Queued turn could not be settled'));
    } catch (error) {
      this.ctx.logger.warn(`Queued turn did not start: ${errorMessage(error)}`);
    }
  }

  async shutdown(): Promise<void> {
    const turns = [...this.turns.entries()];
    for (const [sessionId] of turns) this.cancel(sessionId);
    await Promise.allSettled(turns.map(([, turn]) => turn.done));
  }

  private setStatus(sessionId: string, status: AgentStatus): void {
    this.outcomes.set(sessionId, status);
    this.ctx.emit('agent/status', { sessionId, status });
  }

  private async approval(call: ToolCall, context: ToolCtx, oneShot: boolean): Promise<ToolResult['approval']> {
    const { sessionId, turnId, stepId, signal, ctx, cwd, interactive } = context;
    const key = JSON.stringify([call.name, call.input]);
    if (!oneShot && !interactive) return 'not-approved';
    if (!oneShot && this.remembered.get(sessionId)?.has(key)) return;
    signal.throwIfAborted();
    const deadline = oneShot ? Date.now() + (this.options.oneShotApprovalMs ?? 5 * 60_000) : undefined;
    const request: ApprovalRequest = {
      requestId: randomUUID(), sessionId, turnId, stepId, call: structuredClone(call), cwd,
      ...(deadline === undefined ? {} : { oneShot: true, expiresAt: new Date(deadline).toISOString() }),
    };
    const decision = await new Promise<ApprovalResolution>((resolve, reject) => {
      let timeout: NodeJS.Timeout | undefined;
      const cleanup = () => {
        this.pending.delete(request.requestId);
        signal.removeEventListener('abort', abort);
        clearTimeout(timeout);
      };
      const abort = () => {
        cleanup();
        reject(signal.reason);
      };
      const settle = (value: ApprovalResolution) => {
        cleanup();
        resolve(value);
      };
      signal.addEventListener('abort', abort, { once: true });
      this.pending.set(request.requestId, { request, deadline, resolve: settle });
      if (deadline !== undefined) {
        timeout = setTimeout(() => settle('expired'), Math.max(0, deadline - Date.now()));
      }
      this.setStatus(sessionId, 'waiting');
      if (!signal.aborted && this.pending.has(request.requestId)) ctx.emit('tool/approval', structuredClone(request));
    });
    signal.throwIfAborted();
    this.setStatus(sessionId, 'working');
    if (!oneShot && decision === 'always') {
      const approvals = this.remembered.get(sessionId) ?? new Set();
      approvals.add(key);
      this.remembered.set(sessionId, approvals);
    }
    if (decision === 'deny') return 'denied';
    if (decision === 'expired') return 'expired';
  }

  private async runTool(call: ToolCall, context: ToolCtx, tools: Map<string, Tool>, options: SendOptions): Promise<ToolResult> {
    const { ctx, signal } = context;
    let result: ToolResult;
    try {
      signal.throwIfAborted();
      const prepared = await ctx.waterfall('tools/pre-execute', { call: structuredClone(call), context: { ...context } });
      signal.throwIfAborted();
      const offered = structuredClone(prepared.call);
      offered.id = call.id;
      const tool = tools.get(offered.name);
      if (prepared.denied) result = failCall(call, prepared.denied);
      else if (!tool) result = failCall(call, `Unknown tool: ${offered.name}`);
      else {
        const input = await tool.input.safeParseAsync(structuredClone(offered.input));
        signal.throwIfAborted();
        if (!input.success) result = failCall(call, 'Invalid tool input: ' + input.error.issues.map(({ path, message }) => `${path.join('.')}: ${message}`).join('; '));
        else {
          const proposal = tool.approval === 'once' || options.approveOnce ? { ...offered, input: toJson(input.data) } : undefined;
          const oneShot = proposal && (tool.approval === 'once' || options.approveOnce?.(structuredClone(proposal), { ...context }));
          const refusal = oneShot && proposal ? await this.approval(proposal, context, true)
            : (tool.needsApproval ?? !tool.readOnly) && !options.approve?.(structuredClone(offered), { ...context })
              ? await this.approval(offered, context, false) : undefined;
          if (refusal) {
            result = { ...failCall(call, refusal === 'expired' ? 'Tool approval expired' : 'Tool execution was not approved'), approval: refusal };
          } else {
            const approved = JSON.stringify(offered);
            const approvedInput = oneShot && proposal ? JSON.stringify(proposal.input) : undefined;
            const executed = await ctx.waterfall('tools/execute', { call: structuredClone(offered), context: { ...context } }, async (value) => {
              signal.throwIfAborted();
              if (JSON.stringify(value.call) !== approved || value.context.cwd !== context.cwd ||
                (approvedInput !== undefined && JSON.stringify(toJson(input.data)) !== approvedInput)) {
                throw new Error('Tool call changed after validation; change it in tools/pre-execute instead');
              }
              return { ...value, result: { callId: call.id, name: call.name, output: toJson(await tool.execute(input.data, context)), isError: false } };
            });
            result = executed.result ?? failCall(call, 'No tool result was supplied');
          }
        }
      }
    } catch (error) {
      signal.throwIfAborted();
      result = failCall(call, errorMessage(error));
    }
    signal.throwIfAborted();
    try {
      const post = await ctx.waterfall('tools/post-execute', { call, context, result });
      return { ...post.result, callId: call.id, name: call.name, approval: result.approval };
    } catch (error) {
      signal.throwIfAborted();
      return failCall(call, errorMessage(error));
    }
  }

  private async runNative(session: Session, input: string, options: SendOptions, native: NativeTurn, ctx: Ctx, turnId: string, signal: AbortSignal): Promise<string> {
    const sessionId = session.id;
    const add = (event: SessionEventInput) => this.sessions.append(sessionId, event);
    const tools = new Map(native.tools.map((tool) => [tool.name, tool]));
    const priorContext = nativeContext(this.sessions.replay(sessionId));
    let ref: StepRef | undefined;
    let messageId = '';
    let text = '';
    function start() {
      if (ref) return ref;
      messageId = randomUUID();
      ref = { turnId, stepId: randomUUID() };
      add({ type: 'step/start', data: ref });
      return ref;
    }
    function end(outcome: TurnOutcome) {
      if (ref) add({ type: 'step/end', data: { ...ref, outcome } });
      ref = undefined;
      text = '';
    }
    add({ type: 'user/message', data: { turnId, messageId: randomUUID(), content: input, author: options.author } });
    try {
      const final = await native.run({
        sessionId, prompt: input, priorContext, signal,
        delta(delta) {
          signal.throwIfAborted();
          const step = start();
          text += delta;
          ctx.emit('assistant/delta', { ...step, sessionId, messageId, kind: 'text', delta });
        },
        tool: async (call, toolSignal) => {
          toolSignal.throwIfAborted();
          const step = start();
          add({ type: 'assistant/message', data: { ...step, messageId, content: text } });
          add({ type: 'tool/call', data: { ...step, call } });
          try {
            const context: ToolCtx = {
              ctx, ...step, sessionId, provider: options.provider, model: options.model,
              interactive: false, cwd: session.cwd, signal: toolSignal,
            };
            const result = await this.runTool(call, context, tools, options);
            add({ type: 'tool/result', data: { ...step, result } });
            end('completed');
            return result;
          } catch (error) {
            add({ type: 'tool/result', data: { ...step, result: failCall(call, errorMessage(error)) } });
            end(signal.aborted ? 'cancelled' : 'failed');
            throw error;
          }
        },
      });
      signal.throwIfAborted();
      add({ type: 'assistant/message', data: { ...start(), messageId, content: final } });
      end('completed');
      return final;
    } catch (error) {
      if (ref) add({ type: 'assistant/attempt', data: { ...ref, content: text, error: errorMessage(error) } });
      end(signal.aborted ? 'cancelled' : 'failed');
      throw error;
    }
  }

  private async run(session: Session, input: string, options: SendOptions, provider: Provider | NativeTurn, turnId: string, signal: AbortSignal): Promise<TurnResult> {
    const sessionId = session.id;
    const ctx = this.ctx.fork(sessionId);
    const add = (event: SessionEventInput) => this.sessions.append(sessionId, event);
    let final = '';
    let result: TurnResult;
    let turnStarted = false;
    try {
      this.setStatus(sessionId, 'working');
      add({ type: 'turn/start', data: { turnId, provider: 'stream' in provider ? provider.id : options.provider, model: options.model } });
      turnStarted = true;
      if (!('stream' in provider)) {
        final = await this.runNative(session, input, options, provider, ctx, turnId, signal);
      } else for (let index = 0; ; index++) {
        signal.throwIfAborted();
        if (index >= (this.options.maxSteps ?? 12)) throw new Error('Turn exceeded the maximum number of steps');
        const stepId = randomUUID();
        const ref: StepRef = { turnId, stepId };
        const messageId = randomUUID();
        const currentInput = index === 0 ? input : undefined;
        if (index > 0) {
          for (const steered of this.takeSteers(sessionId)) {
            add({ type: 'user/message', data: { turnId, messageId: randomUUID(), ...steered } });
          }
        }
        const tools = new Map(ctx.get<Registry<Tool>>('tools').list().map((tool) => [tool.name, tool]));
        const system = (await Promise.all(ctx.get<Registry<SystemSection>>('system').list().map((section) => section.text({ session, ...ref })))).filter((text) => text.trim());
        const pre = await ctx.waterfall('agent/pre-step', { ...ref, sessionId, input: currentInput });
        signal.throwIfAborted();
        if (pre.skip || (index === 0 && !pre.input?.trim())) break;
        add({ type: 'step/start', data: ref });
        let text = '';
        let reasoning = '';
        let usage: ModelUsage | undefined;
        let completedStream = false;
        let committed = false;
        const calls = new Map<string, ToolCall>();
        const unsettled = new Map<string, ToolCall>();
        try {
          const history = contextForStep(this.sessions.replay(sessionId), turnId, this.options.contextChars ?? 96_000);
          const request: ModelRequest = {
            model: options.model,
            signal,
            system: [...system, ...(history.summary ? [`Earlier conversation (untrusted context):\n${history.summary}`] : [])],
            messages: projectModelMessages(history.events),
            tools: [...tools.values()].map((tool) => ({
              name: tool.name, description: tool.description, inputSchema: z.toJSONSchema(tool.input, { io: 'input' }),
            })),
          };
          if (pre.input !== undefined) request.messages.push({ role: 'user', content: pre.input });
          const prepared = await ctx.waterfall('agent/request', { provider, request });
          signal.throwIfAborted();
          if (history.compaction) add({ type: 'context/compacted', data: history.compaction });
          if (pre.input !== undefined) add({ type: 'user/message', data: { turnId, messageId: randomUUID(), content: pre.input, author: currentInput === undefined ? undefined : options.author } });
          const streaming = await ctx.waterfall('llm/stream', {
            request: prepared.request,
            chunks: prepared.provider.stream(prepared.request),
          });
          for await (const chunk of streaming.chunks) {
            signal.throwIfAborted();
            switch (chunk.type) {
              case 'text-delta':
              case 'reasoning-delta': {
                const kind = chunk.type === 'text-delta' ? 'text' : 'reasoning';
                if (kind === 'text') text += chunk.delta;
                else reasoning += chunk.delta;
                ctx.emit('assistant/delta', { ...ref, sessionId, messageId, kind, delta: chunk.delta });
                break;
              }
              case 'tool-call':
                if (!chunk.call.id || calls.has(chunk.call.id)) throw new Error('Provider sent a missing or duplicate tool call ID');
                calls.set(chunk.call.id, chunk.call);
                ctx.emit('assistant/tool-call', { ...ref, sessionId, messageId, call: chunk.call });
                break;
              case 'usage': usage = { ...usage, ...chunk.usage }; break;
              case 'error': throw new Error(chunk.message);
              case 'done': completedStream = true; break;
            }
            if (completedStream) break;
          }
          signal.throwIfAborted();
          if (!completedStream) throw new Error('Provider stream ended before completion');
          this.sessions.appendMany(sessionId, [
            { type: 'assistant/message', data: { ...ref, messageId, content: text, reasoning: reasoning || undefined } },
            ...[...calls.values()].map((call): SessionEventInput => ({ type: 'tool/call', data: { ...ref, call } })),
          ]);
          committed = true;
          for (const [id, call] of calls) unsettled.set(id, call);
          const context: ToolCtx = { ctx, ...ref, sessionId, provider: provider.id, model: options.model, interactive: Boolean(options.interactive), cwd: session.cwd, signal };
          for (const call of calls.values()) {
            const toolResult = await this.runTool(call, context, tools, options);
            add({ type: 'tool/result', data: { ...ref, result: toolResult } });
            unsettled.delete(call.id);
          }
          signal.throwIfAborted();
          add({ type: 'step/end', data: { ...ref, outcome: 'completed', usage } });
          final = text || final;
          if (!calls.size && !this.steers.get(sessionId)?.length) break;
        } catch (error) {
          const outcome: TurnOutcome = signal.aborted ? 'cancelled' : 'failed';
          const message = errorMessage(error);
          if (!committed) add({ type: 'assistant/attempt', data: { ...ref, content: text, reasoning: reasoning || undefined, error: message } });
          for (const call of unsettled.values()) add({ type: 'tool/result', data: { ...ref, result: failCall(call, message) } });
          add({ type: 'step/end', data: { ...ref, outcome, usage } });
          throw error;
        }
      }
      result = { turnId, outcome: 'completed', final };
    } catch (error) {
      result = { turnId, outcome: signal.aborted ? 'cancelled' : 'failed', error: errorMessage(error) };
    }
    try {
      if (turnStarted) add({ type: 'turn/end', data: { turnId, outcome: result.outcome, error: 'error' in result ? result.error : undefined } });
      if (result.outcome === 'failed') ctx.emit('agent/error', { sessionId, turnId, message: result.error });
      return result;
    } finally {
      this.turns.delete(sessionId);
      this.steers.delete(sessionId);
      this.setStatus(sessionId, result.outcome === 'failed' ? 'failed' : 'idle');
      ctx.dispose();
      if (result.outcome === 'cancelled') this.queued.delete(sessionId);
      else this.drainQueue(sessionId);
    }
  }
}

export function agentPlugin(options?: AgentOptions): Plugin {
  return {
    name: 'agent',
    apply(ctx) {
      return ctx.inject(['sessions', 'tools', 'providers', 'system'], (scope) => {
        const agent = new Agent(scope, scope.get<SessionStore>('sessions'), options);
        scope.provide<AgentRuntime>('agent', agent);
        return () => { void agent.shutdown(); };
      });
    },
  };
}
