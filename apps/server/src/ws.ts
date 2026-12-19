import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocket, WebSocketServer } from 'ws';
import { rpcRequestSchema, type InputAuthor, type RpcEventName, type RpcId, type RpcServerFrame, type SteerMode } from '@extendo/contracts';
import { decideOrigin, describeOrigin, resolveOriginPolicy, type OriginPolicy } from './origin.js';
import type { Runtime } from './runtime.js';
import { CODEX } from './codex.js';

const liveEvents = ['session/event', 'agent/status', 'agent/error', 'assistant/delta', 'assistant/tool-call', 'tool/approval', 'tool/approval-answered', 'pull-request/updated'] as const satisfies readonly RpcEventName[];

/**
 * Wires the browser client to the runtime: session-scoped live events, coalesced thread snapshots
 * for the status board, and the steering, stopping, and merging the console needs.
 */
export function attachRpc(server: Server, runtime: Runtime, policy: OriginPolicy = resolveOriginPolicy()): () => Promise<void> {
  const { sessions, workspace, agent, swarm, viewer, crew } = runtime;
  const wss = new WebSocketServer({ noServer: true, maxPayload: 512 * 1024 });
  const subscriptions = new Map<WebSocket, Map<string, string | undefined>>();
  const requestedBoards = new Map<WebSocket, Set<string>>();
  const changedMembership = new Set<string>();
  const dirty = new Map<string, { projectId?: string }>();
  let scheduled: NodeJS.Timeout | undefined;
  let publishing = false;
  let closed = false;

  function send(peer: WebSocket, frame: RpcServerFrame) {
    if (peer.readyState !== WebSocket.OPEN) return;
    if (peer.bufferedAmount > 4 * 1024 * 1024) {
      peer.close(1013, 'Reconnect and resubscribe');
      return;
    }
    peer.send(JSON.stringify(frame));
  }

  const listeners = liveEvents.map((name) => runtime.ctx.on(name, (data) => {
    for (const [peer, listening] of subscriptions) {
      if (listening.has(data.sessionId)) send(peer, { event: name, data } as RpcServerFrame);
    }
    if (name !== 'assistant/delta' && name !== 'assistant/tool-call' && name !== 'agent/error') refresh(data.sessionId);
  }));
  function threadChanged({ sessionId, projectId }: { sessionId: string; projectId?: string }) {
    if (projectId && !workspace.threadBySession(sessionId)) changedMembership.add(projectId);
    refresh(sessionId, projectId);
  }
  listeners.push(
    runtime.ctx.on('thread/changed', threadChanged),
    runtime.ctx.on('thread/updated', ({ thread }) => refresh(thread.sessionId, thread.projectId)),
  );
  if ('onThreadChanged' in workspace && typeof workspace.onThreadChanged === 'function') {
    listeners.push(workspace.onThreadChanged(threadChanged) as () => void);
  }

  function watchesProject(peer: WebSocket, projectId: string) {
    return [...(subscriptions.get(peer)?.values() ?? [])].includes(projectId);
  }

  function requestBoard(peer: WebSocket, projectId: string) {
    const projects = requestedBoards.get(peer) ?? new Set<string>();
    projects.add(projectId);
    requestedBoards.set(peer, projects);
    schedule();
  }

  async function publish() {
    const batches = new Map<string, { targets: Set<string>; reconcile: Set<WebSocket> }>();
    function batch(projectId: string) {
      let value = batches.get(projectId);
      if (!value) {
        value = { targets: new Set(), reconcile: new Set() };
        batches.set(projectId, value);
      }
      return value;
    }
    for (const [sessionId, hint] of dirty) {
      const row = workspace.threadBySession(sessionId);
      const projectId = row?.projectId ?? hint.projectId;
      if (!projectId || !row) continue;
      const { targets } = batch(projectId);
      targets.add(sessionId);
      if (row.captainId) {
        const captain = workspace.thread(row.captainId);
        if (captain?.projectId === projectId) targets.add(captain.sessionId);
      }
    }
    for (const [peer, projects] of requestedBoards) {
      for (const projectId of projects) batch(projectId).reconcile.add(peer);
    }
    for (const projectId of changedMembership) {
      for (const peer of subscriptions.keys()) {
        if (watchesProject(peer, projectId)) batch(projectId).reconcile.add(peer);
      }
    }
    dirty.clear();
    requestedBoards.clear();
    changedMembership.clear();

    await Promise.all([...batches].map(async ([projectId, { targets, reconcile }]) => {
      if (![...subscriptions.keys()].some((peer) => watchesProject(peer, projectId))) return;
      try {
        const threads = reconcile.size ? await viewer.list(projectId) : [];
        const listed = new Map(threads.map((thread) => [thread.sessionId, thread]));
        const snapshots = await Promise.all([...targets].map((id) => listed.get(id) ?? viewer.get(id)));
        if (closed) return;
        if ([...dirty.values()].some((hint) => hint.projectId === projectId) || changedMembership.has(projectId)) {
          for (const peer of reconcile) if (watchesProject(peer, projectId)) requestBoard(peer, projectId);
          for (const id of targets) refresh(id, projectId);
          return;
        }
        for (const peer of subscriptions.keys()) {
          if (!watchesProject(peer, projectId)) continue;
          if (reconcile.has(peer)) send(peer, { event: 'threads/snapshot', data: { projectId, threads } });
          for (const thread of snapshots) {
            if (thread) send(peer, { event: 'thread/updated', data: { thread } });
          }
        }
      } catch (error) {
        runtime.ctx.logger.warn(`Could not read project board ${projectId}: ${String(error)}`);
        for (const peer of subscriptions.keys()) {
          if (watchesProject(peer, projectId)) peer.close(1013, 'Reconnect and resubscribe');
        }
      }
    }));
  }

  function schedule() {
    if (closed || publishing || scheduled) return;
    scheduled = setTimeout(() => {
      scheduled = undefined;
      publishing = true;
      void publish().catch((error) => runtime.ctx.logger.warn(`Could not refresh thread board: ${String(error)}`)).finally(() => {
        publishing = false;
        if (dirty.size || requestedBoards.size || changedMembership.size) schedule();
      });
    }, 120);
  }

  function refresh(sessionId: string, projectId = workspace.threadBySession(sessionId)?.projectId) {
    dirty.set(sessionId, { projectId });
    schedule();
  }

  const upgrade = (request: IncomingMessage, socket: Duplex, head: Buffer) => {
    const decision = decideOrigin(request.headers, policy);
    if (request.url?.split('?')[0] !== '/ws' || !decision.allowed) {
      if (request.url?.split('?')[0] === '/ws') runtime.ctx.logger.debug(`Rejected /ws upgrade from ${describeOrigin(decision)}`);
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    wss.handleUpgrade(request, socket, head, (peer) => wss.emit('connection', peer, request));
  };
  server.on('upgrade', upgrade);

  wss.on('connection', (peer) => {
    const listening = new Map<string, string | undefined>();
    subscriptions.set(peer, listening);
    const forget = () => { subscriptions.delete(peer); requestedBoards.delete(peer); };
    peer.on('close', forget);
    peer.on('error', forget);
    peer.on('message', async (raw, binary) => {
      let value: unknown;
      let id: RpcId | null = null;
      const fail = (code: string, message: string) => send(peer, { id, error: { code, message } });
      if (binary) return fail('INVALID_REQUEST', 'Text frames only');
      try { value = JSON.parse(String(raw)); } catch { return fail('INVALID_JSON', 'Expected a JSON object'); }
      const parsed = rpcRequestSchema.safeParse(value);
      if (!parsed.success) return fail('INVALID_REQUEST', 'Unknown method or parameters');
      const request = parsed.data;
      id = request.id;
      const sessionId = request.params.sessionId;
      try {
        switch (request.method) {
          case 'subscribe': {
            const thread = workspace.threadBySession(sessionId);
            const fallbackProject = request.params.projectId;
            const projectId = thread?.projectId ?? (fallbackProject && workspace.project(fallbackProject) ? fallbackProject : undefined);
            listening.set(sessionId, projectId);
            send(peer, { id, result: { lastSeq: sessions.lastSeq(sessionId), status: agent.status(sessionId), approvals: agent.approvals(sessionId), projectId } });
            for (const event of sessions.replay(sessionId, request.params.afterSeq)) send(peer, { event: 'session/event', data: { sessionId, event } });
            if (projectId) requestBoard(peer, projectId);
            return;
          }
          case 'unsubscribe': {
            listening.delete(sessionId);
            send(peer, { id, result: { ok: true } });
            return;
          }
          case 'send-message': {
            const thread = workspace.threadBySession(sessionId);
            if (thread?.archived) return fail('FAILED', 'This thread is archived');
            const mode = request.params.mode ?? 'auto';
            const text = request.params.content;
            if (thread?.role === 'captain' && thread.provider === CODEX) {
              runtime.model(CODEX, undefined, true);
              const title = text.split(/\r?\n/, 1)[0]!.trim().slice(0, 80);
              const worker = await crew.create(thread, { title, brief: text }, 'person');
              send(peer, { id, result: { mode: 'started', turnId: worker.turnId } });
              refresh(sessionId);
              return;
            }
            if (thread?.role === 'worker') {
              const captain = thread.captainId ? workspace.thread(thread.captainId) : undefined;
              if (!captain || captain.archived) return fail('FAILED', 'This worker has no active captain');
              const deliver: (director: NonNullable<typeof captain>, workerId: string, content: string, mode: SteerMode, author: InputAuthor) => ReturnType<typeof crew.message> = crew.message.bind(crew);
              const result = await deliver(captain, thread.id, text, 'queue', 'person');
              send(peer, { id, result: {
                mode: result.delivered === 'queue' ? mode === 'queue' ? 'queued' : 'steered' : 'started',
                turnId: typeof result.turnId === 'string' ? result.turnId : undefined,
              } });
              refresh(sessionId);
              return;
            }
            const settings = runtime.settings();
            const provider = request.params.provider ?? thread?.provider ?? settings.provider;
            const model = request.params.model ?? (thread?.provider === provider ? thread.model : settings.provider === provider ? settings.model : undefined);
            const selection = runtime.model(provider, model);
            if (thread && (thread.provider !== selection.provider || thread.model !== selection.model)) {
              workspace.updateThreadModel(sessionId, selection.provider, selection.model);
            }
            const status = agent.status(sessionId);
            const running = status === 'working' || status === 'waiting';
            if (mode === 'steer' || (mode === 'auto' && running)) {
              if (agent.steer(sessionId, text, 'person')) {
                send(peer, { id, result: { mode: 'steered' } });
                refresh(sessionId);
                return;
              }
            }
            const options = { ...selection, interactive: true, author: 'person' as const };
            if (running) {
              if (!agent.queue(sessionId, text, options)) return fail('FAILED', 'A message is already queued');
              send(peer, { id, result: { mode: 'queued' } });
              refresh(sessionId);
              return;
            }
            const handle = agent.start(sessionId, text, options);
            send(peer, { id, result: { mode: 'started', turnId: handle.turnId } });
            refresh(sessionId);
            return;
          }
          case 'cancel': {
            send(peer, { id, result: { cancelled: agent.cancel(sessionId) } });
            refresh(sessionId);
            return;
          }
          case 'answer-approval': {
            const accepted = agent.answer(sessionId, request.params.requestId, request.params.decision);
            send(peer, { id, result: { accepted } });
            refresh(sessionId);
            return;
          }
          case 'subagent-steer': {
            const steered = swarm.steer(sessionId, request.params.subagentId, request.params.message);
            send(peer, { id, result: { steered } });
            refresh(sessionId);
            return;
          }
          case 'subagent-stop': {
            const stopped = swarm.stop(sessionId, request.params.subagentId);
            send(peer, { id, result: { stopped } });
            refresh(sessionId);
            return;
          }
          case 'pull-request-merge': {
            const thread = workspace.threadBySession(sessionId);
            const reader = runtime.pullRequests;
            if (!thread?.branch || typeof reader.merge !== 'function') {
              return fail('UNSUPPORTED', 'This thread cannot be merged from Extendo');
            }
            const merged = await reader.merge(thread.branch, thread.cwd);
            if (!merged) return fail('FAILED', 'The pull request could not be merged');
            viewer.invalidate(sessionId);
            send(peer, { id, result: { merged: true, pullRequest: merged } });
            refresh(sessionId);
            return;
          }
        }
      } catch (error) {
        fail('FAILED', error instanceof Error ? error.message : 'Extendo could not complete the request');
      }
    });
  });

  return () => new Promise<void>((resolve) => {
    closed = true;
    clearTimeout(scheduled);
    for (const dispose of listeners) dispose();
    server.off('upgrade', upgrade);
    for (const peer of wss.clients) peer.terminate();
    wss.close(() => resolve());
  });
}
