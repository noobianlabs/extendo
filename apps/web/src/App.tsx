import { CircleAlert, FolderOpen, Terminal } from 'lucide-react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import type { AgentStatus, ApprovalDecision, CreateThreadRequest, ExtensionState, LiveTool, Project, ProviderInfo, Settings, Thread } from '@extendo/contracts';
import { api, ApiError, json } from './api';
import { createExtension, loadExtensions, pluginToolOwners, removeExtension, saveExtension } from './extensions';
import { ChatSurface } from './chat';
import { createWorktree } from './git/client';
import { Shell } from './chrome';
import { putThread, syncProject } from './console/board';
import { RunBar } from './console/threadHeader';
import { useNow } from './console/useNow';
import { CommandPalette, Inspector, OpenProjectDialog, SettingsDialog, type InspectorTab } from './studio';
import { CaptainDialog } from './studio/dialogs';
import { stressData, stressMode } from './stress';
import { useSession } from './useSession';
import { Workshop } from './workshop';
import './workshop/workshop.css';

const emptySettings: Settings = { provider: '' };
const emptyExtensions: ExtensionState = { extensions: [], mounts: [] };
const suggestions = [
  'Propose a clearer empty search state',
  'Show how tool approvals work',
  'Say hello',
];
const captainSuggestions = [
  'Delegate a small change to one worker. Ask it to run the project tests and report what changed.',
  'Inspect this repository and propose a plan before making edits.',
];
const providerSetup = <>Install Codex CLI and run <code>codex login</code>, or add an API key in Settings → Providers.</>;

function message(error: unknown): string {
  return error instanceof Error ? error.message : 'Extendo could not complete the action.';
}

function initialTheme(): 'dark' | 'light' {
  try { if (localStorage.getItem('extendo-theme') === 'light') return 'light'; }
  catch {}
  return 'dark';
}

function lastSelection(key: string) {
  try { return localStorage.getItem(`extendo-${key}`) ?? undefined; }
  catch { return undefined; }
}

export function App() {
  const [data, setData] = useState<{ projects: Project[]; threads: Thread[]; providers: ProviderInfo[]; settings: Settings }>({
    projects: [], threads: [], providers: [], settings: emptySettings,
  });
  const [loading, setLoading] = useState(true);
  const [reload, setReload] = useState(0);
  const [failure, setFailure] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [activeProject, setActiveProject] = useState(() => lastSelection('project'));
  const [activeThread, setActiveThread] = useState(() => lastSelection(`thread-${activeProject}`));
  const [captain, setCaptain] = useState<{ title: string; requestId: string }>();
  const [focusBrief, setFocusBrief] = useState<string>();
  const [forcedProvider, setForcedProvider] = useState<Settings>();
  const [palette, setPalette] = useState(false);
  const [preferences, setPreferences] = useState(false);
  const [openProject, setOpenProject] = useState(false);
  const [inspector, setInspector] = useState(() => window.matchMedia('(min-width: 1101px)').matches);
  const [panelTab, setPanelTab] = useState<InspectorTab>('Overview');
  const [merging, setMerging] = useState(false);
  const [extensions, setExtensions] = useState<ExtensionState>(emptyExtensions);
  const [liveTools, setLiveTools] = useState<LiveTool[]>([]);
  const [workshop, setWorkshop] = useState<{ open: boolean; selected?: string }>({ open: false });
  const now = useNow(1000);
  const [theme, setTheme] = useState(initialTheme);
  const pluginTools = useMemo(() => pluginToolOwners(extensions), [extensions]);
  const fixture = useMemo(() => stressMode && stressMode !== 'demo' ? stressData(stressMode) : undefined, []);
  const projects = fixture?.projects ?? data.projects;
  const threads = fixture?.threads ?? data.threads;
  const project = projects.find(({ id }) => id === activeProject) ?? projects[0];
  const projectThreads = threads.filter(({ projectId }) => projectId === project?.id);
  const thread = projectThreads.find(({ id }) => id === activeThread) ?? projectThreads[0];
  const codexCaptain = thread?.role === 'captain' && thread.provider === 'codex';
  const selection = captain ? data.settings
    : (thread?.role !== 'worker' && !codexCaptain ? forcedProvider : undefined)
      ?? (thread ? { provider: thread.provider, model: thread.model } : data.settings);
  const provider = data.providers.find(({ id }) => id === selection.provider);
  const demoProvider = data.providers.find(({ id, configured }) => id === 'demo' && configured);
  const needsSetup = !data.providers.some(({ configured }) => configured);
  const workerOnly = !needsSetup && !data.providers.some(({ configured, workerOnly }) => configured && !workerOnly);
  const providerLabel = selection.provider === 'demo' ? 'Demo (simulated)' : provider?.name ?? selection.provider;
  const setThreadStatus = useCallback((sessionId: string, status: AgentStatus) => {
    setData((current) => ({
      ...current,
      threads: current.threads.map((item) => item.sessionId === sessionId && item.status !== status ? { ...item, status } : item),
    }));
  }, []);
  const onThread = useCallback((snapshot: Thread) => {
    setData((current) => ({ ...current, threads: putThread(current.threads, snapshot) }));
  }, []);
  const onThreads = useCallback((projectId: string, snapshots: Thread[]) => {
    setData((current) => ({ ...current, threads: syncProject(current.threads, projectId, snapshots) }));
  }, []);
  const onMutationThread = useCallback((snapshot: Thread) => {
    setData((current) => {
      if (current.threads.find(({ id }) => id === snapshot.id) !== thread) return current;
      return { ...current, threads: putThread(current.threads, snapshot) };
    });
  }, [thread]);
  const { view, socket } = useSession(thread?.sessionId, setThreadStatus, onThread, Boolean(fixture), onThreads);
  const status = view.status ?? thread?.status ?? 'idle';
  const waitingSubagents = thread?.subagents?.filter(({ state }) => state === 'waiting-approval').length ?? 0;
  const messages = fixture?.messages ?? view.messages;
  const tokenLabel = view.tokens ? new Intl.NumberFormat().format(view.tokens) + ' tokens' : undefined;
  const usageLabel = selection.provider === 'demo' ? [tokenLabel, '$0.00'].filter(Boolean).join(' · ') : tokenLabel;
  const isLoading = !fixture && loading;
  const connected = Boolean(fixture) || (view.connected && !view.loading);
  const [lastConnected, setLastConnected] = useState<string>();
  useEffect(() => {
    if (connected || view.loading) setLastConnected(connected ? thread?.sessionId : undefined);
  }, [connected, view.loading, thread?.sessionId]);
  const landingRequest = view.approvals.find((request) => request.call.name === 'crew.land');
  const reviewProps = { connected, landingRequest };
  useEffect(() => {
    if (!project || fixture || loading) return;
    setActiveProject(project.id);
    setActiveThread(thread?.id);
    try {
      localStorage.setItem('extendo-project', project.id);
      if (thread) localStorage.setItem(`extendo-thread-${project.id}`, thread.id);
    } catch {}
  }, [project?.id, thread?.id, fixture, loading]);
  useEffect(() => {
    if (focusBrief && !captain) setFocusBrief(undefined);
  }, [focusBrief, captain]);
  useEffect(() => {
    const overlay = window.matchMedia('(max-width: 1100px)');
    const closeOnShrink = () => { if (overlay.matches) setInspector(false); };
    overlay.addEventListener('change', closeOnShrink);
    return () => overlay.removeEventListener('change', closeOnShrink);
  }, []);
  const toggleInspector = useCallback(() => setInspector((open) => {
    setWorkshop((current) => ({ ...current, open: false }));
    return !open;
  }), []);

  const refreshExtensions = useCallback(async () => {
    const next = await loadExtensions();
    setExtensions(next.state);
    setLiveTools(next.tools);
    return next.state;
  }, []);

  useEffect(() => {
    if (fixture) return;
    const controller = new AbortController();
    const options = { signal: controller.signal };
    setLoading(true);
    setFailure(undefined);
    void Promise.all([
      api<Project[]>('/projects', options), api<Thread[]>('/threads', options),
      api<ProviderInfo[]>('/providers', options), api<Settings>('/settings', options),
      loadExtensions(),
    ]).then(([projects, threads, providers, settings, plugins]) => {
      if (controller.signal.aborted) return;
      setData({ projects, threads, providers, settings });
      setExtensions(plugins.state);
      setLiveTools(plugins.tools);
      setLoading(false);
    }).catch((error: unknown) => {
      if (controller.signal.aborted) return;
      setFailure(message(error));
      setLoading(false);
    });
    return () => controller.abort();
  }, [reload, fixture]);
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    try { localStorage.setItem('extendo-theme', theme); }
    catch {}
  }, [theme]);

  const selectThread = useCallback((id: string) => {
    const item = threads.find((thread) => thread.id === id);
    if (!item) return;
    setActiveProject(item.projectId);
    setActiveThread(id);
    setForcedProvider(undefined);
    setNotice(undefined);
  }, [threads]);

  const cancelTurn = useCallback(() => {
    if (!thread || !socket.current) return;
    void socket.current.call('cancel', { sessionId: thread.sessionId }).catch((error: unknown) => setNotice(message(error)));
  }, [thread?.sessionId, socket]);

  useEffect(() => {
    const handle = (event: KeyboardEvent) => {
      if (document.querySelector('dialog[open]')) return;
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setPalette((open) => !open);
      }
      if (event.key === 'Escape' && !event.defaultPrevented && !document.querySelector('[aria-modal="true"]') &&
        !palette && !preferences && !openProject && (status === 'working' || status === 'waiting')) {
        event.preventDefault();
        cancelTurn();
      }
    };
    window.addEventListener('keydown', handle);
    return () => window.removeEventListener('keydown', handle);
  }, [cancelTurn, palette, preferences, openProject, status]);

  const newCaptain = () => {
    if (fixture) return;
    if (!project) { setOpenProject(true); return; }
    let draft = { title: '', requestId: crypto.randomUUID() };
    try {
      const saved = JSON.parse(sessionStorage.getItem(`captain-draft-${project.id}`) ?? 'null');
      if (typeof saved?.title === 'string' && typeof saved.requestId === 'string') {
        draft = { title: saved.title, requestId: saved.requestId };
      }
    } catch {}
    setCaptain(draft);
  };
  const createCaptain = async (expectedBranch: string) => {
    if (!project || !captain) throw new Error('Open the project again before creating a captain.');
    const input: CreateThreadRequest & { expectedBranch: string; requestId: string } = {
      projectId: project.id, ...captain, ...selection, model: selection.model ?? provider?.model, expectedBranch, role: 'captain',
    };
    let created: Thread | undefined;
    try {
      created = await api<Thread>('/threads', json('POST', input));
    } catch (error) {
      if (error instanceof ApiError && error.status < 500 && error.status !== 409) throw error;
      const rows = await api<Thread[]>(`/threads?projectId=${encodeURIComponent(project.id)}`).catch(() => undefined);
      if (!rows) throw new Error('Could not confirm creation. Reconnect and check the board before trying again.');
      created = rows.find(({ id, role }) => id === captain.requestId && role === 'captain');
      if (!created) {
        if (error instanceof ApiError && error.status === 409) throw error;
        throw new Error('The server did not confirm creation. This captain is not on the board. Check the connection and retry.');
      }
    }
    if (!created || created.role !== 'captain' || created.projectId !== project.id) throw new Error('Could not confirm this captain. Check the project board.');
    onThread(created);
    setFocusBrief(created.id);
    setActiveThread(created.id);
    setForcedProvider(undefined);
    setNotice(undefined);
    setPanelTab('Crew');
    setInspector(window.matchMedia('(min-width: 1101px)').matches);
    try { sessionStorage.removeItem(`captain-draft-${project.id}`); } catch {}
  };
  const createThread = async (worktree = false) => {
    if (fixture) return;
    if (!project) { setOpenProject(true); return; }
    if (needsSetup) { setPreferences(true); return; }
    try {
      const created = await api<Thread>('/threads', json('POST', { projectId: project.id }));
      onThread(created);
      setActiveThread(created.id);
      setForcedProvider(undefined);
      setNotice(undefined);
      if (!worktree) return;
      try {
        const moved = await createWorktree(created.sessionId);
        setData((current) => ({
          ...current,
          threads: current.threads.map((item) => item.id === moved.thread.id ? moved.thread : item),
        }));
        setNotice(`This thread runs in its own worktree on ${moved.branch}.`);
      } catch (error) {
        setNotice(`The thread started in the shared checkout: ${message(error)}`);
      }
    } catch (error) { setNotice(message(error)); }
  };
  const forgetThread = useCallback((id: string) => {
    setData((current) => ({ ...current, threads: current.threads.filter((item) => item.id !== id) }));
    setActiveThread((current) => current === id ? undefined : current);
    setNotice(undefined);
  }, []);
  const saveProject = async (path: string) => {
    const created = await api<Project>('/projects', json('POST', { path }));
    setData((current) => ({
      ...current,
      projects: current.projects.some(({ id }) => id === created.id) ? current.projects : [...current.projects, created],
    }));
    setActiveProject(created.id);
    setActiveThread(lastSelection(`thread-${created.id}`));
    setForcedProvider(undefined);
    setNotice(undefined);
  };
  const saveSettings = async (settings: Settings) => {
    const saved = await api<Settings>('/settings', json('PUT', settings));
    setData((current) => ({ ...current, settings: saved }));
    if (!captain && !data.providers.some(({ id, workerOnly }) => id === saved.provider && workerOnly)) setForcedProvider(saved);
  };
  const updateProviders = (providers: ProviderInfo[]) => {
    setData((current) => ({ ...current, providers }));
    void api<Settings>('/settings').then((settings) => setData((current) => ({ ...current, settings }))).catch(() => {});
  };
  const send = async (content: string) => {
    if (fixture) throw new Error('Switch to Demo data to send messages.');
    if (!thread || !connected || !socket.current) throw new Error('Reconnect before sending this message.');
    await socket.current.call('send-message', { sessionId: thread.sessionId, content, ...selection });
    if (thread.role === 'worker' || codexCaptain) return;
    setData((current) => ({ ...current, threads: current.threads.map((item) => item.id === thread.id
      ? { ...item, provider: selection.provider, model: selection.model ?? provider?.model ?? selection.provider } : item) }));
  };
  const steerSubagent = async (subagentId: string, message: string) => {
    if (!thread || !socket.current) throw new Error('Reconnect before steering.');
    const result = await socket.current.call('subagent-steer', { sessionId: thread.sessionId, subagentId, message });
    if (!result.steered) throw new Error('That subagent is no longer running.');
  };
  const stopSubagent = async (subagentId: string) => {
    if (!thread || !socket.current) throw new Error('Reconnect before stopping a subagent.');
    await socket.current.call('subagent-stop', { sessionId: thread.sessionId, subagentId });
  };
  const mergePullRequest = async () => {
    if (!thread || !socket.current) return;
    setMerging(true);
    setNotice(undefined);
    try {
      const result = await socket.current.call('pull-request-merge', { sessionId: thread.sessionId });
      if (result.pullRequest) setData((current) => ({ ...current, threads: current.threads.map((item) =>
        item.id === thread.id ? { ...item, pullRequest: result.pullRequest } : item) }));
    } catch (error) {
      setNotice(message(error));
    } finally {
      setMerging(false);
    }
  };
  const openWorkshop = useCallback((id?: string) => {
    setWorkshop({ open: true, selected: id });
    setInspector(false);
  }, []);
  const createPlugin = async (name: string) => {
    const created = await createExtension({ name });
    setExtensions(created.state);
    await refreshExtensions();
    setWorkshop({ open: true, selected: created.extension.id });
  };
  const savePlugin = async (id: string, source: string) => {
    const saved = await saveExtension(id, source);
    setExtensions(saved.state);
    await refreshExtensions();
    return { ok: !saved.extension.error, error: saved.extension.error };
  };
  const deletePlugin = async (id: string) => {
    setExtensions(await removeExtension(id));
    await refreshExtensions();
    setWorkshop((current) => ({ ...current, selected: current.selected === id ? undefined : current.selected }));
  };
  const togglePreview = () => {
    if (thread?.preview) {
      setPanelTab('Preview');
      setInspector(true);
      return;
    }
    toggleInspector();
    setPanelTab('Overview');
  };
  const answerFor = async (sessionId: string, requestId: string, decision: ApprovalDecision) => {
    if (!connected || !socket.current) throw new Error('Reconnect before answering.');
    const result = await socket.current.call('answer-approval', { sessionId, requestId, decision });
    if (!result.accepted) throw new Error('That approval request is no longer pending.');
  };
  const answer = async (requestId: string, decision: ApprovalDecision) => {
    if (!thread) throw new Error('Reconnect before answering.');
    await answerFor(thread.sessionId, requestId, decision);
  };
  const showPanel = (tab: InspectorTab) => {
    setWorkshop((current) => ({ ...current, open: false }));
    setPanelTab(tab);
    setInspector(true);
  };
  const showCrew = () => {
    showPanel('Crew');
    const input = landingRequest?.call.input;
    const landingId = input && typeof input === 'object' && 'threadId' in input ? input.threadId : undefined;
    const member = thread?.crew?.find((worker) => landingId ? worker.threadId === landingId : worker.state === thread.state);
    const issue = thread?.issues?.find(({ state }) => state === 'needs-you');
    requestAnimationFrame(() => {
      const row = member ? document.querySelector(`[data-worker-id="${CSS.escape(member.threadId)}"]`)
        : issue && document.querySelector(`[data-issue-id="${CSS.escape(issue.id)}"]`);
      row?.scrollIntoView({ block: 'nearest' });
    });
  };
  const showReason = () => {
    if (landingRequest) return showCrew();
    if (view.approvals.length) {
      const card = document.querySelector<HTMLElement>('main [data-approval="true"]');
      card?.scrollIntoView({ block: 'center' });
      card?.querySelector<HTMLButtonElement>('button:not(:disabled)')?.focus({ preventScroll: true });
      return;
    }
    if (waitingSubagents) return showPanel('Subagents');
    if (thread?.role === 'captain') return showCrew();
    showPanel(thread?.subagents?.length ? 'Subagents' : 'Changes');
  };

  return <>
    <Shell projects={projects} threads={threads} providers={data.providers.filter(({ workerOnly }) => !workerOnly)} selection={selection} workerOnly={workerOnly}
      onSelectModel={(next, model) => setForcedProvider({ provider: next, model })}
      projectId={project?.id} thread={thread} providerLabel={providerLabel}
      loading={isLoading} now={now} rightOpen={inspector} onToggleRight={toggleInspector} usageLabel={thread ? usageLabel : undefined}
      onOpenWorkshop={() => openWorkshop()} workshopOpen={workshop.open}
      onSelectProject={(id) => { setActiveProject(id); setActiveThread(lastSelection(`thread-${id}`)); setForcedProvider(undefined); setNotice(undefined); }}
      onNewCaptain={newCaptain} onShowReason={showReason}
      onSelectThread={selectThread} onNewThread={() => { void createThread(); }} onOpenProject={() => setOpenProject(true)}
      onOpenPalette={() => setPalette(true)} onOpenSettings={() => setPreferences(true)} labels={fixture?.labels}
      rail={<Inspector key={thread?.id} thread={thread} project={project} status={status} messages={messages} now={now}
        tab={panelTab} onTabChange={setPanelTab} onClose={toggleInspector} {...reviewProps}
        onSteer={steerSubagent} onStop={stopSubagent} onApproval={answerFor}
        revision={view.revision} onThread={onMutationThread} onDeleted={forgetThread} onOpenThread={selectThread} />}>
      <div className="extendo-main" data-workshop={workshop.open ? 'open' : undefined}
        style={workshop.open ? { paddingInlineEnd: 'var(--workshop-inset)' } : undefined}>
        {notice && <div className="extendo-notice" role="alert"><CircleAlert size={14} aria-hidden="true" />{notice}<button type="button" onClick={() => setNotice(undefined)}>Dismiss</button></div>}
        {thread && !connected && lastConnected === thread.sessionId && <div className="extendo-notice" role="status">Reconnecting… Showing the last known state.</div>}
        {thread && <RunBar thread={thread} previewOpen={inspector && panelTab === 'Preview'}
          merging={merging} onMerge={() => { void mergePullRequest(); }} onTogglePreview={togglePreview} />}
        {thread || isLoading ? (
          <ChatSurface key={thread?.id ?? 'loading'} title={thread?.title} messages={messages} draft={view.draft} approvals={view.approvals} status={status}
            loading={isLoading || (!fixture && view.loading)} error={view.error} providerLabel={providerLabel} connected={connected}
            needsProvider={Boolean(thread && !provider?.configured)} onSend={send} onCancel={cancelTurn} onApproval={answer}
            providerSetup={providerSetup} dispatchWorker={codexCaptain} canSteer={thread?.provider !== 'codex'}
            subagents={thread?.subagents ?? []} waitingSubagents={waitingSubagents}
            onOpenReview={showCrew} sessionId={thread?.sessionId} focusComposer={Boolean(thread && !captain && focusBrief === thread.id)}
            onOpenSubagents={() => showPanel('Subagents')}
            onSubagentApproval={answerFor}
            onOpenSettings={() => setPreferences(true)} onOpenPalette={() => setPalette(true)}
            onSelectDemo={demoProvider && (() => setForcedProvider({ provider: 'demo', model: demoProvider.model }))}
            suggestions={codexCaptain ? [] : thread?.role === 'captain' ? captainSuggestions : suggestions}
            liveTools={liveTools} pluginTools={pluginTools} pluginCount={extensions.extensions.length}
            onOpenWorkshop={() => openWorkshop()} />
        ) : (
          <section className="extendo-home" aria-label="Workspace">
            {failure ? <><CircleAlert size={25} /><h1>Can’t reach Extendo</h1><p>{failure}</p><button onClick={() => setReload((value) => value + 1)}>Try again</button></>
              : project ? <><Terminal size={25} /><h1>Start work in <bdi>{project.name}</bdi></h1>
                <p><bdi dir="ltr">{project.path}</bdi></p>
                {needsSetup ? <><p>{providerSetup}</p><button onClick={() => setPreferences(true)}>Connect a provider</button></>
                  : <><button onClick={newCaptain}>New captain</button>
                    {!workerOnly && <button onClick={() => { void createThread(); }}>New thread</button>}</>}</>
                : <><FolderOpen size={25} /><h1>Open a project</h1><p>Choose a local folder. Your threads and changes stay on this machine.</p>
                  <button onClick={() => setOpenProject(true)}>Open folder</button>
                  {needsSetup && <><p>{providerSetup}</p><button onClick={() => setPreferences(true)}>Connect a provider</button></>}</>}
          </section>
        )}
      </div>
    </Shell>
    <CommandPalette open={palette} threads={projectThreads} onSelectThread={selectThread} onClose={() => setPalette(false)} commands={[
      { id: 'captain', title: 'New captain', description: 'Direct workers on their own branches', run: newCaptain },
      ...(!workerOnly ? [
        { id: 'new', title: 'New thread', description: 'Start a conversation in this project', run: () => { void createThread(); } },
        { id: 'worktree', title: 'New thread in its own worktree', description: 'Give the thread its own branch and checkout', run: () => { void createThread(true); } },
      ] : []),
      { id: 'project', title: 'Open project folder', run: () => setOpenProject(true) },
      { id: 'inspector', title: inspector ? 'Hide workspace inspector' : 'Show workspace inspector', description: 'Plan, changes, and terminal', run: toggleInspector },
      { id: 'settings', title: 'Settings', description: 'Model and appearance', run: () => setPreferences(true) },
      { id: 'workshop', title: 'Open the workshop', description: 'Write a plugin and hot-load it into this session', run: () => openWorkshop() },
    ]} />
    {captain && project && !preferences && <CaptainDialog project={project} title={captain.title}
      onTitle={(title) => {
        setCaptain({ ...captain, title });
        try { sessionStorage.setItem(`captain-draft-${project.id}`, JSON.stringify({ ...captain, title })); } catch {}
      }}
      provider={provider} model={selection.model ?? provider?.model}
      onSettings={() => setPreferences(true)} onCreate={createCaptain} onClose={() => setCaptain(undefined)} />}
    <SettingsDialog open={preferences} settings={data.settings} providers={data.providers} theme={theme} onTheme={setTheme}
      onSave={saveSettings} onProviders={updateProviders}
      onClose={() => setPreferences(false)} />
    <OpenProjectDialog open={openProject} onSave={saveProject} onClose={() => setOpenProject(false)} />
    <Workshop open={workshop.open} state={extensions} tools={liveTools} selected={workshop.selected}
      onSelect={(id) => setWorkshop((current) => ({ ...current, selected: id }))}
      onCreate={createPlugin} onSave={savePlugin} onRemove={deletePlugin}
      onClose={() => setWorkshop((current) => ({ ...current, open: false }))} />
    {import.meta.env.DEV && stressMode && <nav className="extendo-stress" aria-label="UI test data">
      {[['demo', 'Demo data'], ['worst', 'Worst case'], ['empty', 'Empty'], ['one', 'One']].map(([key, label]) =>
        <a key={key} href={'?data=' + key} aria-current={stressMode === key ? 'page' : undefined}>{label}</a>)}
    </nav>}
  </>;
}
