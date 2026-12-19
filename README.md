# Extendo

A local-first coding workspace built around a typed plugin kernel. Requires Node 24 and pnpm. Try the opt-in demo without a model account or API key.

```sh
pnpm install
pnpm dev
```

Open **http://127.0.0.1:5173**. A fresh home has no sample threads. To try the Northstar UI demo, use `pnpm dev --demo`. Open the audit thread and send *Run the three tracks in parallel* to try delegation and approvals. Demo reads, edits, checks, and pull requests are simulated, and none of them touch your files.

For the built application:

```sh
pnpm build
pnpm test
node packages/cli/dist/index.js web --port 4310
node packages/cli/dist/index.js web --demo --port 4310
node packages/cli/dist/index.js headless "say hello" --provider demo
```

Opening a project attaches a local directory. The demo workspace is a real git repository with a bare
`origin` under `~/.extendo`, real branches, and one worktree per seeded thread, so the Changes tab shows
actual git state rather than a picture of it.

The Changes tab in the right panel is the working tree of the checkout the active thread is in: branch,
upstream, ahead/behind, files grouped staged/changes/untracked, a diff per file, stage and unstage,
commit with a message, push, and open a pull request. A thread can run in its own `git worktree` on its
own branch — from the command palette ("New thread in its own worktree"), or from the worktree row in
that panel — so two threads never edit one checkout. Removing a worktree or deleting a thread first asks
a confirmation that names the uncommitted files it would destroy.

A captain thread directs a crew. `crew.create` starts a worker in its own worktree and branch, and the
worker's report comes back as a note in the captain's own conversation. The **Crew** tab is where the
captain's work gets read and landed: open a worker to see its branch's commits and the real merge diff
per file against the branch it was cut from, land that branch on that base without a force anywhere (a
conflict is refused with its paths and nothing moves; a target that has not advanced is fast-forwarded
rather than padded with a merge commit), and steer a worker that is still running — `Queue` delivers at
its next step, `Interrupt` ends the turn and starts one with your message.

Extendo never force-pushes, and never stages `.env`-style paths, private keys, or credential files
unless you say so twice. Pushing needs a remote named `origin`; opening a pull request needs `gh`
installed and signed in, and when either is missing the panel says what is missing instead of offering a
button that cannot work. The web console reads existing pull requests through `gh` when it runs against
a real repository, and a failed read leaves the card out rather than blocking the thread.

Bring your own model from inside the app. **Settings → Providers** lists DeepSeek, any OpenAI-compatible
endpoint (base URL, model, and key), and Anthropic, with the state each one is really in. Paste a key,
press **Test connection**, and the panel makes one real request and reports the model that answered and
how long it took, or the provider's own refusal. A key lives in `$EXTENDO_HOME/secrets.json` at mode
0600, is never returned by any route, never written to a session log, and never printed; the panel only
ever shows its last four characters. An environment variable (`DEEPSEEK_API_KEY`,
`OPENAI_API_KEY`, `ANTHROPIC_API_KEY`) still wins over a stored key, and the panel says so when it does.

On macOS or Linux, install Codex CLI 0.179.0 or later and run `codex login` on the machine running Extendo.
In **Settings → Providers**, check the Codex login and select **Codex CLI**. Create a captain in a Git
project, then send a brief to start a worker in its own worktree. You brief workers directly in this
mode; there is no separate Codex captain process. Codex can request workspace tools and the existing
one-shot test approval. It cannot run its own shell or change Git state. In Crew, use **Interrupt**
to replace a running Codex turn, and review the exact commit before integrating it.

Extendo listens on loopback, stores workspace and session data under `~/.extendo` unless `EXTENDO_HOME`
is set, and stores provider keys only in that home directory, never in a workspace. Shell commands run as
your user and are not sandboxed. Review every write or shell approval before allowing it.

## Running behind a proxy or tunnel

Extendo accepts a request only when its `Host` is loopback and its `Origin` is absent, matches that host, or is in an allowlist. A tunnel or preview proxy that rewrites `Host` (Cloudflare Tunnel, ngrok, a sandbox preview proxy) therefore needs the public origin the browser uses:

```sh
# the exact origin the browser sends, comma-separated when there are several
EXTENDO_ALLOWED_ORIGINS=https://extendo.example.com node packages/cli/dist/index.js web --port 4310

# the same through the CLI
node packages/cli/dist/index.js web --port 4310 --allow-origin https://extendo.example.com

# add this when the proxy also rewrites Host and forwards x-forwarded-host
EXTENDO_TRUST_PROXY=1 node packages/cli/dist/index.js web --port 4310 --allow-origin https://extendo.example.com
```

`--allow-origin` and `EXTENDO_ALLOWED_ORIGINS` take exact origins only, as `scheme://host[:port]`; wildcards and paths are ignored. With `EXTENDO_TRUST_PROXY=1` (or `--trust-proxy`) Extendo trusts `x-forwarded-host` and `x-forwarded-proto` when it checks the origin, so a public origin that matches the forwarded host is accepted. Without it those headers are ignored, so a loopback-only server cannot be spoofed. A rejected request is logged at debug level with its host, origin, and forwarded host. `pnpm dev` keeps working as before: the Vite dev origins are always allowed.

See [Architecture](docs/ARCHITECTURE.md), [Plugins](docs/PLUGINS.md), [Providers](docs/PROVIDERS.md), and [Web workspace](docs/UI.md).
