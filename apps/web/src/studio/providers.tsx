import { useEffect, useId, useRef, useState } from 'react';
import { ChevronDown, CircleAlert } from 'lucide-react';
import type { KeyboardEvent } from 'react';
import type { ProviderInfo, ProviderTest } from '@extendo/contracts';
import { api, json } from '../api';
import styles from './dialogs.module.css';

/** One key typed into the panel, straight to the server, which is the only place that keeps it. */
export async function saveProvider(id: string, input: { apiKey?: string; baseUrl?: string; model?: string }): Promise<ProviderInfo[]> {
  return api<ProviderInfo[]>(`/providers/${id}`, json('PUT', input));
}

export async function forgetProvider(id: string): Promise<ProviderInfo[]> {
  return api<ProviderInfo[]>(`/providers/${id}`, { method: 'DELETE' });
}

export async function testProviderConnection(id: string): Promise<ProviderTest> {
  return api<ProviderTest>(`/providers/${id}/test`, { method: 'POST' });
}

/** A sentence about a result, with the parts the substrate measured kept in mono. */
type Feedback = { tone: 'ok' | 'fail' | 'note'; lead?: string; text: string; detail?: string };

function stateLabel(provider: ProviderInfo): { text: string; tone: 'local' | 'environment' | 'stored' | 'none' | 'problem' } {
  if (provider.id === 'demo') return { text: 'Simulated', tone: 'local' };
  if (provider.workerOnly) return { text: provider.configured ? 'CLI login ready' : 'Setup needed', tone: provider.configured ? 'local' : 'none' };
  if (provider.problem && !provider.configured) return { text: 'Key unusable', tone: 'problem' };
  if (provider.source === 'environment') {
    return { text: provider.hint ? `Environment · ${provider.hint}` : 'Environment', tone: 'environment' };
  }
  if (!provider.configured) return { text: 'Not configured', tone: 'none' };
  if (!provider.source) return { text: 'Mounted', tone: 'local' };
  return { text: `Ending ${provider.hint ?? '••••'}`, tone: 'stored' };
}

function failure({ status, error }: ProviderTest): Feedback {
  return status
    ? { tone: 'fail', lead: `HTTP ${status}`, text: error ?? 'The provider refused' }
    : { tone: 'fail', text: error ?? 'No answer' };
}

function message(cause: unknown, fallback: string): string {
  return cause instanceof Error && cause.message ? cause.message : fallback;
}

function Protect({ id, label, placeholder, value, disabled, onChange }: {
  id: string;
  label: string;
  placeholder: string;
  value: string;
  disabled: boolean;
  onChange: (value: string) => void;
}) {
  return <div className={styles.field}>
    <label htmlFor={id}>{label}</label>
    <input id={id} type="password" className={styles.monoInput} dir="ltr" autoComplete="new-password"
      spellCheck={false} autoCapitalize="off" aria-describedby={`${id}-note`}
      placeholder={placeholder} value={value} maxLength={512} disabled={disabled}
      onChange={(event) => onChange(event.target.value)} />
    <p className={styles.help} id={`${id}-note`}>Stored on this machine at mode 0600. Never shown again.</p>
  </div>;
}

function ProviderRow({ provider, open, disabled, onToggle, onProviders }: {
  provider: ProviderInfo;
  open: boolean;
  disabled: boolean;
  onToggle: () => void;
  onProviders: (providers: ProviderInfo[]) => void;
}) {
  const id = useId();
  const panelId = `${id}-panel`;
  const resultRef = useRef<HTMLParagraphElement>(null);
  const [apiKey, setApiKey] = useState('');
  const [baseUrl, setBaseUrl] = useState(provider.baseUrl ?? '');
  const [model, setModel] = useState(provider.model);
  const [busy, setBusy] = useState<'save' | 'test' | 'remove'>();
  const [confirming, setConfirming] = useState(false);
  const [feedback, setFeedback] = useState<Feedback>();
  const [error, setError] = useState('');
  const state = stateLabel(provider);
  const fields = provider.fields ?? { apiKey: false, baseUrl: false, model: false };
  const fromEnvironment = provider.source === 'environment';
  const typed = apiKey.trim();
  const changed = Boolean(typed) || baseUrl !== (provider.baseUrl ?? '') || model !== provider.model;
  const canSave = !busy && changed && (Boolean(typed) || provider.configured) && !fromEnvironment;

  useEffect(() => {
    if (feedback) resultRef.current?.scrollIntoView({ block: 'nearest' });
  }, [feedback]);

  async function run(kind: 'save' | 'test' | 'remove') {
    setBusy(kind);
    setError('');
    try {
      if (kind === 'save') {
        // Only what the person changed: an endpoint or a model that came from the environment must not
        // be written into the store behind their back.
        const next = await saveProvider(provider.id, {
          ...(typed ? { apiKey: typed } : {}),
          ...(fields.baseUrl && baseUrl !== (provider.baseUrl ?? '') ? { baseUrl } : {}),
          ...(fields.model && model !== provider.model ? { model } : {}),
        });
        setApiKey('');
        onProviders(next);
        setFeedback({ tone: 'note', text: 'Saved on this machine. Extendo never reads the key back to you.' });
      } else if (kind === 'remove') {
        onProviders(await forgetProvider(provider.id));
        setApiKey('');
        setFeedback({ tone: 'note', text: 'The stored key was removed.' });
      } else {
        const result = await testProviderConnection(provider.id);
        if (provider.workerOnly) onProviders(await api<ProviderInfo[]>('/providers'));
        setFeedback(result.ok
          ? { tone: 'ok', text: provider.workerOnly ? 'CLI login detected' : result.model ? `Answered by ${result.model}` : 'Answered', detail: `${result.latencyMs} ms` }
          : failure(result));
      }
    } catch (cause) {
      setError(message(cause, 'Extendo could not complete that.'));
    } finally {
      setBusy(undefined);
    }
  }

  /**
   * Enter inside a provider field saves that provider rather than the model form around it. Only a text
   * field is intercepted: a button keeps the Enter the browser gives it, or a keyboard user could not
   * press Test connection. Escape backs out of the confirm instead of closing Settings.
   */
  function keys(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === 'Escape' && confirming) {
      event.preventDefault();
      event.stopPropagation();
      setConfirming(false);
      return;
    }
    if (event.key !== 'Enter' || event.nativeEvent.isComposing) return;
    if (!(event.target instanceof HTMLInputElement)) return;
    event.preventDefault();
    if (canSave) void run('save');
  }

  return <li className={styles.providerRow} data-open={open ? 'true' : undefined}
    data-configured={provider.configured ? 'true' : undefined}>
    <button type="button" className={styles.providerToggle} aria-expanded={open} aria-controls={panelId}
      disabled={disabled} onClick={onToggle}>
      <span className={styles.providerName}>{provider.name}</span>
      <span className={styles.providerState} data-tone={state.tone}>
        <span className={styles.stateDot} aria-hidden="true" />
        <span className={styles.stateText}>{state.text}</span>
      </span>
      <ChevronDown size={14} aria-hidden="true" className={styles.chevron} />
    </button>
    {open && <div className={styles.providerBody} id={panelId} onKeyDown={keys}>
      <p className={styles.providerFacts}>
        {provider.id} · {provider.model}{fields.baseUrl && provider.baseUrl ? ` · ${provider.baseUrl}` : ''}
      </p>
      {provider.problem && <p role="status" className={styles.error}><CircleAlert size={15} />{provider.problem}</p>}
      {provider.id === 'demo'
        ? <p className={styles.help}>Demo is scripted. It cannot edit files or run tests in your project.</p>
        : provider.workerOnly ? <>
          <p className={styles.help}>Uses the existing login on this machine. No API key is stored by Extendo.</p>
          <button type="button" className={styles.testButton} disabled={Boolean(busy)}
            onClick={() => void run('test')}>{busy === 'test' ? 'Checking…' : 'Check CLI login'}</button>
        </>
        : !provider.fields && !provider.source && provider.configured
          ? <p className={styles.help}>Provided by a mounted plugin. This panel does not store a key for it.</p>
          : <>
          {fromEnvironment
            ? <p className={styles.help}>
              Set by <code>{provider.env}</code>{provider.hint ? <>{' '}(ending {provider.hint})</> : null} in the environment of the Extendo server. The environment wins over
              anything stored here, so this key is replaced by restarting the server without that variable.
              {provider.baseUrl ? <> Requests go to <code>{provider.baseUrl}</code>.</> : null}
            </p>
            : <Protect id={`${id}-key`} label={provider.configured ? 'Replace key' : 'API key'}
              placeholder={provider.configured ? 'Paste a new key' : 'Paste a key'} value={apiKey}
              disabled={Boolean(busy) || disabled} onChange={(value) => { setApiKey(value); setError(''); setFeedback(undefined); }} />}
          {fields.baseUrl && !fromEnvironment && <div className={styles.field}>
            <label htmlFor={`${id}-base`}>Base URL</label>
            <input id={`${id}-base`} type="text" className={styles.monoInput} dir="ltr" autoComplete="off"
              spellCheck={false} placeholder={provider.baseUrl} value={baseUrl} maxLength={2048}
              disabled={Boolean(busy) || disabled}
              onChange={(event) => { setBaseUrl(event.target.value); setError(''); setFeedback(undefined); }} />
          </div>}
          {fields.model && !fromEnvironment && <div className={styles.field}>
            <label htmlFor={`${id}-model`}>Model</label>
            <input id={`${id}-model`} type="text" className={styles.monoInput} dir="ltr" autoComplete="off"
              spellCheck={false} placeholder={provider.model} value={model} maxLength={256}
              disabled={Boolean(busy) || disabled}
              onChange={(event) => { setModel(event.target.value); setError(''); setFeedback(undefined); }} />
          </div>}
          <div className={styles.providerActions}>
            {confirming
              ? <>
                <span className={styles.confirmText}>Remove the saved key and endpoint?</span>
                <button type="button" className={styles.destructive} disabled={Boolean(busy)}
                  onClick={() => { setConfirming(false); void run('remove'); }}>Remove</button>
                <button type="button" className={styles.secondary} disabled={Boolean(busy)}
                  onClick={() => setConfirming(false)}>Keep</button>
              </>
              : <>
                {!fromEnvironment && <button type="button" className={styles.secondary} disabled={!canSave}
                  title={changed ? undefined : 'Type a key or change the endpoint first'}
                  onClick={() => void run('save')}>
                  {busy === 'save' ? 'Saving…' : provider.configured ? 'Save changes' : 'Add key'}
                </button>}
                <button type="button" className={styles.testButton} disabled={Boolean(busy) || !provider.configured}
                  title={provider.configured ? 'Make one request to this provider' : 'Add a key before testing it'}
                  onClick={() => void run('test')}>
                  {busy === 'test' ? 'Testing…' : 'Test connection'}
                </button>
                {provider.source === 'stored' && <button type="button" className={styles.removeKey}
                  disabled={Boolean(busy) || disabled} onClick={() => setConfirming(true)}>Remove key</button>}
              </>}
          </div>
        </>}
        {feedback && <p ref={resultRef} className={styles.providerResult}
            data-tone={feedback.tone} role={feedback.tone === 'fail' ? 'alert' : 'status'}>
            <span className={styles.stateDot} aria-hidden="true" />
            <span className={styles.resultText}>
              {feedback.lead && <><span className={styles.resultMono}>{feedback.lead}</span>{' · '}</>}
              {feedback.text}
              {feedback.detail && <>{' · '}<span className={styles.resultMono}>{feedback.detail}</span></>}
            </span>
          </p>}
        {error && <p role="alert" className={styles.error}><CircleAlert size={15} />{error}</p>}
    </div>}
  </li>;
}

/**
 * The API keys section of Settings: every provider with the state it is really in, a place to put a
 * key, and one honest request to prove the key works. Nothing here ever holds a stored key: the
 * fields start empty, the state line shows only the tail the server chose to reveal, and the server
 * answers every write with the public list.
 */
export function ProvidersPanel({ providers, selected, disabled, onProviders }: {
  providers: ProviderInfo[];
  selected: string;
  disabled: boolean;
  onProviders: (providers: ProviderInfo[]) => void;
}) {
  const id = useId();
  const [open, setOpen] = useState<string | undefined>(() =>
    providers.find((provider) => provider.id === selected && provider.id !== 'demo')?.id
    ?? providers.find((provider) => provider.workerOnly)?.id
    ?? providers.find((provider) => provider.id !== 'demo' && !provider.configured)?.id);

  return <section className={styles.providers} aria-labelledby={`${id}-title`}>
    <div className={styles.field}>
      <h3 id={`${id}-title`} className={styles.providerTitle}>Providers · API keys</h3>
      <p className={styles.help}>Connect a CLI login or add an API key. Stored keys stay in this app&apos;s home directory on this machine.</p>
    </div>
    <ul className={styles.providerList}>
      {providers.map((provider) => <ProviderRow key={provider.id} provider={provider} open={open === provider.id}
        disabled={disabled} onProviders={onProviders}
        onToggle={() => setOpen((current) => current === provider.id ? undefined : provider.id)} />)}
    </ul>
  </section>;
}
