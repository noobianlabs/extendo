# Providers

The provider boundary is `Provider.stream(request): AsyncIterable<ModelChunk>`. The request carries the selected model, ordered system prompt sections, normalized conversation (including tool calls/results), model-visible JSON Schemas, and an abort signal. Emit text and reasoning deltas incrementally; emit only complete tool calls, with stable unique IDs and JSON arguments. Optionally emit usage, then emit `done` once the provider protocol confirms completion. Throw or emit an error on a failed stream. Use the request signal for both HTTP and stream reads.

| Provider | Key | Configuration |
| --- | --- | --- |
| Demo | None | `extendo-demo`; scripted local responses, no real shell, network, or workspace writes. Use `web --demo` to seed the web demo. |
| Codex CLI | Existing ChatGPT login through `codex login` | The CLI's default OpenAI model, macOS or Linux, worker turns only |
| Anthropic | `ANTHROPIC_API_KEY` | `ANTHROPIC_MODEL` |
| OpenAI compatible | `OPENAI_API_KEY` | `OPENAI_BASE_URL` (including the API path such as `/v1`), `OPENAI_MODEL` |
| DeepSeek | `DEEPSEEK_API_KEY` | `DEEPSEEK_BASE_URL`, `DEEPSEEK_MODEL` |

`EXTENDO_DEMO_DELAY` slows the demo provider's streamed text (milliseconds per fragment). It exists so a scripted end-to-end run can steer a worker while its turn is genuinely running; leave it unset for the normal demo speed. The ACP adapter is a typed runtime stub for a future release.

## Bring your own key (v0.7)

A key no longer needs a shell export and a restart. **Settings → Providers** lists all four providers with the state each one is really in, and lets a person paste a key for DeepSeek, an OpenAI-compatible endpoint (base URL and model included), or Anthropic. Every row offers **Test connection**, which makes one minimal request and reports the model that answered and the round-trip time, or the HTTP status and the provider's own error text — never a fabricated success.

Where a key lives:

- `$EXTENDO_HOME/secrets.json` (default `~/.extendo/secrets.json`), written atomically (temp file, `fsync`, rename) at mode `0600`; `EXTENDO_HOME` itself is created `0700` when Extendo creates it. It holds every provider's key, endpoint, and model.
- A stored key is never returned by any route. `GET /api/providers` reports `configured`, `source` (`environment` or `stored`), and `hint` — the last four characters when the key is long enough to have a tail worth showing, otherwise `••••`. The full value never appears in a response body, a session log, a workspace file, or stdout.
- An environment variable wins over a stored key, field by field. When a key came from the environment the panel says so, names the variable, and hides the key field, so a stored value cannot quietly lose to it. An environment key that could not be a header value (it carries whitespace or control characters) is reported as a problem and never handed to an adapter.
- A refused key is redacted out of whatever the provider echoes back — including a model name, which is also length-capped, and the probe reads at most 64 KB of any response.
- Every value read back from the file is re-validated: an endpoint an adapter would refuse is dropped rather than thrown on at boot, so a hand-edited file cannot stop the app from starting with the panel that would fix it. A file that exists but cannot be parsed is never overwritten — saving a key fails with the file's path instead of destroying the keys already in it.
- Removing a key removes the key only; an endpoint and model the person set are kept, so "not configured" still says where the next request would go. The panel asks before it removes anything.

Routes (`PUT`/`DELETE` answer with the public provider list; the test route answers with `{ ok, model?, latencyMs, status?, error? }`):

```
GET    /api/providers
PUT    /api/providers/:id        { apiKey?, baseUrl?, model? }
DELETE /api/providers/:id
POST   /api/providers/:id/test
```

A thread keeps its own `provider` and `model`, and a crew's workers inherit their captain's. Saving or removing a key mounts or unmounts that adapter on the running kernel, so the next turn uses it without a restart. Without a usable provider, the web workspace directs you to setup; it does not switch to Demo.

Codex CLI runs separately from the model streaming adapters. Extendo verifies the CLI's existing login via `account/read`; it does not import the credentials. Setting Codex as the default selects it for new captains without changing the provider of an open chat. A Codex captain accepts human briefs and starts a fresh, isolated app-server turn for each worker brief or revision. Revisions include a bounded excerpt of the worker's prior conversation from Extendo, most recent messages first when deciding what to keep. The CLI confirms the assigned cwd and dynamic-only tool policy before work starts. Its writes go through the workspace file tools, and test commands run only through Extendo's measured, one-shot approval path. An approved test is still local project code running as your user; worktrees do not sandbox that approved command. Git settlement and reviewed-head integration stay in Extendo.

The test route sends one chat completion with the single message `ping` (Anthropic: one message, `max_tokens: 1`) and a `stream: false` request, and only counts a `2xx` when it carries the completion that was asked for — a `200` with an empty body, a login page, or anything else is reported as "answered HTTP 200 without a completion". The request has no token cap, because no one parameter is accepted by every OpenAI-compatible endpoint, so a test may cost a few output tokens.

## Writing an adapter

Register an adapter from a plugin with `ctx.get<Registry<Provider>>('providers').register(ctx, provider.id, provider)`, then emit `llm/register` with its ID. The local runtime discovers registered providers by ID, so the adapter needs no server-route change. Add deterministic wire-fixture tests like those in `packages/providers/src/index.test.ts`; no paid key is needed to test parsing, cancellation and the request envelope. The built-in chat adapters are re-registered whenever a stored credential changes, which is how a key typed into the panel takes effect without a restart.
