import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { agentPlugin, capabilitiesPlugin, type AgentRuntime } from '@extendo/agent';
import { GitService } from '@extendo/git';
import type { Ctx, Logger, Plugin, Provider, ProviderInfo, Registry, Settings } from '@extendo/contracts';
import { Context, PluginLoader, profileEntries, type PluginCatalog, type Profile } from '@extendo/kernel';
import { CredentialStore, demoToolsPlugin, providersPlugin, type ProviderConfig } from '@extendo/providers';
import { gitPullRequestReader, pullRequestPlugin, scriptedPullRequestReader, type PullRequestReader } from '@extendo/pullrequests';
import { sessionPlugin, type SessionStore } from '@extendo/session';
import { swarmPlugin, type SwarmRuntime } from '@extendo/swarm';
import { workspaceToolsPlugin } from '@extendo/tools';
import { demoPullRequests, seedDemo } from './demo.js';
import { ExtensionWorkshop } from './extensions.js';
import { previewFor } from './preview.js';
import { statePlugin, type WorkspaceState } from './state.js';
import { ThreadViewer } from './threads.js';
import { crewPlugin, type CrewService } from './crew.js';
import { CODEX, CodexWorker } from './codex.js';

export type RuntimeMode = 'web' | 'headless' | 'sdk';

export interface RuntimeOptions {
  mode?: RuntimeMode;
  dataDir?: string;
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  logger?: Logger;
  profile?: Profile;
  plugins?: PluginCatalog;
  seed?: boolean;
  pullRequests?: PullRequestReader;
  git?: GitService;
  codex?: CodexWorker;
  maxCrew?: number;
  /** A fetch for provider calls; a scripted run points it at a local stub. */
  fetch?: typeof globalThis.fetch;
}

export interface Runtime {
  mode: RuntimeMode;
  ctx: Ctx;
  sessions: SessionStore;
  workspace: WorkspaceState;
  agent: AgentRuntime;
  swarm: SwarmRuntime;
  pullRequests: PullRequestReader;
  git: GitService;
  viewer: ThreadViewer;
  crew: CrewService;
  extensions: ExtensionWorkshop;
  providers(): ProviderInfo[];
  settings(): Settings;
  codex?: CodexWorker;
  /** Provider configuration and credentials: what the Providers panel reads and writes. */
  providerConfig: ProviderConfig;
  model(provider: string, model?: string, forCaptain?: boolean): { provider: string; model: string };
  close(): Promise<void>;
}

export const defaultDataDir = (env: NodeJS.ProcessEnv = process.env) => resolve(env.EXTENDO_HOME ?? join(homedir(), '.extendo'));

export function defaultProfile(mode: RuntimeMode): Profile {
  const base = ['capabilities', 'sessions', 'workspace', 'providers', 'workspace-tools', 'demo-tools', 'pull-requests', 'instructions', 'agent', 'crew', 'swarm'];
  return {
    name: `extendo-${mode}`,
    bundles: [
      { name: 'base', rows: base.map((id) => ({ id, plugin: id })) },
      ...(mode === 'web' ? [{ name: 'web', rows: [{ id: 'demo-seed', plugin: 'demo-seed' }] }] : []),
    ],
  };
}

export async function createRuntime(options: RuntimeOptions = {}): Promise<Runtime> {
  const mode = options.mode ?? 'web';
  const dataDir = options.dataDir ?? defaultDataDir(options.env);
  const demo = mode === 'web' && options.seed === true;
  const git = options.git ?? new GitService();
  const codex = mode === 'web' ? options.codex ?? (demo ? undefined : new CodexWorker({ env: options.env })) : undefined;
  const pullRequests = options.pullRequests
    ?? (demo ? scriptedPullRequestReader(demoPullRequests()) : gitPullRequestReader());

  const credentials = new CredentialStore(join(dataDir, 'secrets.json'));
  const loader = new PluginLoader(new Context(options.logger));
  const catalog: PluginCatalog = new Map([
    ['capabilities', capabilitiesPlugin],
    ['sessions', () => sessionPlugin(dataDir)],
    ['workspace', () => statePlugin(dataDir)],
    ['providers', () => providersPlugin({ env: options.env, store: credentials, fetch: options.fetch, demo: demo || mode !== 'web' })],
    ['workspace-tools', workspaceToolsPlugin],
    ['demo-tools', demoToolsPlugin],
    ['pull-requests', () => pullRequestPlugin({ reader: pullRequests })],
    ['swarm', swarmPlugin],
    ['agent', () => agentPlugin({ nativeTurn: (provider) => provider === CODEX ? codex?.turn(async (sessionId) => {
      const workspace = loader.ctx.get<WorkspaceState>('workspace');
      const row = workspace.threadBySession(sessionId);
      const project = row && workspace.project(row.projectId);
      const session = loader.ctx.get<SessionStore>('sessions').get(sessionId);
      if (row?.role !== 'worker' || row.provider !== CODEX || row.archived || !project || !row.branch ||
        !row.worktree || row.worktree !== row.cwd || row.cwd === project.path || session?.cwd !== row.cwd ||
        realpathSync(row.cwd) !== row.cwd ||
        !(await git.worktrees(project.path)).some((tree) => tree.path === row.cwd && tree.branch === row.branch && !tree.main)) {
        throw new Error('Codex can run only in its assigned worker worktree and branch.');
      }
      return row.cwd;
    }) : undefined })],
    ['crew', () => {
      const plugin = crewPlugin({ git, maxCrew: options.maxCrew });
      return { ...plugin, async apply(ctx: Ctx) {
        if (demo) await seedDemo({
          workspace: ctx.get<WorkspaceState>('workspace'), sessions: ctx.get<SessionStore>('sessions'), dataDir,
        });
        return plugin.apply(ctx);
      } };
    }],
    ['instructions', () => ({ name: 'instructions', apply(ctx) {
      ctx.get<Registry<{ name: string; text: (input: { session: { cwd: string } }) => string }>>('system').register(ctx, 'extendo', {
        name: 'extendo',
        text: ({ session }) => `You are Extendo, a local coding assistant. The project is at ${session.cwd}. Read before you edit, keep changes small, and report what you actually verified.`,
      });
    } })],
    ...(mode === 'web' ? [['demo-seed', () => ({ name: 'demo-seed', apply() {} })] as [string, () => Plugin]] : []),
    ...(options.plugins ?? []),
  ] as [string, (config?: import('@extendo/contracts').JsonValue) => Plugin][]);

  try {
    await loader.mountEntries(profileEntries(options.profile ?? defaultProfile(mode), catalog));
    const ctx = loader.ctx;
    const sessions = ctx.get<SessionStore>('sessions');
    const workspace = ctx.get<WorkspaceState>('workspace');
    const agent = ctx.get<AgentRuntime>('agent');
    const swarm = ctx.get<SwarmRuntime>('swarm');
    const extensions = new ExtensionWorkshop({ dir: resolve(dataDir, 'plugins'), loader, ctx, logger: options.logger });
    await extensions.mountInstalled();

    const crew = ctx.get<CrewService>('crew');
    await crew.whenReady();
    if (options.cwd) workspace.openProject(options.cwd);

    await codex?.test();
    const providerConfig = ctx.get<ProviderConfig>('provider-config');
    const providers = (): ProviderInfo[] => {
      const known = providerConfig.list();
      const adapters = ctx.get<Registry<Provider>>('providers').list();
      return [
        ...known,
        ...(codex ? [codex.info()] : []),
        ...adapters.filter(({ id }) => id !== 'demo' && id !== CODEX && !known.some((info) => info.id === id))
          .map(({ id }) => ({ id, name: id, model: id, configured: true })),
      ];
    };
    const settings = () => {
      if (demo || mode !== 'web') return workspace.settings();
      const available = providers().filter(({ configured }) => configured);
      const saved = workspace.settings({ provider: '' });
      if (available.some(({ id }) => id === saved.provider)) return saved;
      return { provider: (available.length === 1 && available[0]?.workerOnly ? available[0].id : '') };
    };
    const viewer = new ThreadViewer({ workspace, sessions, agent, pullRequests, preview: previewFor });
    return {
      mode, ctx, sessions, workspace, agent, swarm, pullRequests, git, viewer, crew, extensions, providers, providerConfig, settings, codex,
      model(provider, model, forCaptain) {
        const info = providers().find(({ id }) => id === provider);
        if (!provider) throw new Error('Connect a provider in Settings → Providers before creating a thread.');
        if (!info) throw new Error('Unknown provider');
        if (provider === CODEX) {
          if (!forCaptain) throw new Error('Codex CLI runs worker turns only. Create a captain to brief a worker directly.');
          if (!info.configured) throw new Error(info.problem);
          return { provider, model: info.model };
        }
        const mounted = ctx.get<Registry<Provider>>('providers').list().some(({ id }) => id === provider);
        if (!info.configured || !mounted) throw new Error(`${info.name} is not configured`);
        return { provider, model: model ?? info.model };
      },
      async close() {
        await agent.shutdown();
        loader.dispose();
      },
    };
  } catch (error) {
    loader.dispose();
    throw error;
  }
}
