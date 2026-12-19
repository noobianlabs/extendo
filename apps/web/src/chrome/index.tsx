import type { ProviderInfo } from '@extendo/contracts';
import {
  ChevronLeft, ChevronRight, ChevronsUpDown, CircleCheck, CircleX, Clock3, Command, Cpu, Folder,
  FolderOpen, GitBranch, Merge, MessagesSquare, PanelLeft, PanelLeftClose, PanelRight, Plus, Puzzle,
  Search, Settings, Users, X, type LucideIcon,
} from 'lucide-react';
import {
  useEffect, useId, useLayoutEffect, useMemo, useRef, useState,
  type KeyboardEvent, type ReactNode, type RefObject,
} from 'react';
import type { Project, Thread } from '@extendo/contracts';
import { boardLabels, boardSignals, elapsed, groupBoard, threadState, threadSummary } from '../console/board';
import { ModelPicker } from '../console/modelPicker';
import board from '../console/console.module.css';
import './shell.css';

const defaultLabels = {
  newThread: 'New thread',
  commands: 'Command palette',
  threads: 'Threads',
  filterThreads: 'Filter threads',
  settings: 'Settings',
  openProject: 'Open folder',
};

export type ShellLabels = { [K in keyof typeof defaultLabels]: string };

export interface ShellProps {
  projects: Project[];
  threads: Thread[];
  providers: ProviderInfo[];
  workerOnly?: boolean;
  selection: { provider: string; model?: string };
  onSelectModel: (provider: string, model: string) => void;
  projectId?: string;
  thread?: Thread;
  providerLabel: string;
  loading: boolean;
  now: number;
  rightOpen: boolean;
  onToggleRight: () => void;
  onSelectProject: (id: string) => void;
  onSelectThread: (id: string) => void;
  onNewThread: () => void;
  onNewCaptain: () => void;
  onShowReason: () => void;
  onOpenProject: () => void;
  onOpenPalette: () => void;
  onOpenSettings: () => void;
  onOpenWorkshop: () => void;
  workshopOpen: boolean;
  children: ReactNode;
  rail: ReactNode;
  labels?: Partial<ShellLabels>;
  usageLabel?: string;
}

const pageSize = 40;
const countFormat = new Intl.NumberFormat();
const dateFormat = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric' });
const dateYearFormat = new Intl.DateTimeFormat(undefined, { month: 'short', day: 'numeric', year: 'numeric' });
const fullDateFormat = new Intl.DateTimeFormat(undefined, { dateStyle: 'long', timeStyle: 'short' });
const relativeDateFormat = new Intl.RelativeTimeFormat(undefined, { numeric: 'auto' });

const projectName = (project: Project) => project.name?.trim() || 'Untitled project';
const threadName = (thread: Thread) => thread.title?.trim() || 'Untitled thread';
const roleName = (thread?: Thread) => thread?.role === 'captain' ? 'Captain' : thread?.role === 'worker' ? 'Worker' : undefined;
const normalizeSearch = (value: string) => value.normalize('NFKD').replace(/\p{Mark}/gu, '').toLocaleLowerCase();

function formatThreadDate(value: string, now: number) {
  const date = new Date(value);
  if (!value || !Number.isFinite(date.getTime()) || date.getTime() === 0) return;
  const today = new Date(now);
  const isToday = date.toDateString() === today.toDateString();
  return {
    short: isToday ? relativeDateFormat.format(0, 'day')
      : (date.getFullYear() === today.getFullYear() ? dateFormat : dateYearFormat).format(date),
    full: fullDateFormat.format(date),
  };
}

function useMediaQuery(query: string) {
  const [matches, setMatches] = useState(() => typeof window !== 'undefined' && window.matchMedia(query).matches);
  useEffect(() => {
    const media = window.matchMedia(query);
    const update = () => setMatches(media.matches);
    update();
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, [query]);
  return matches;
}

function useDrawerFocus(
  open: boolean,
  initial: RefObject<HTMLElement | null>,
  opener: RefObject<HTMLButtonElement | null>,
) {
  const previouslyOpen = useRef(false);
  const trigger = useRef<HTMLButtonElement | null>(null);
  useLayoutEffect(() => {
    if (open && !previouslyOpen.current && initial.current) {
      trigger.current = document.activeElement instanceof HTMLButtonElement ? document.activeElement : null;
      const node = initial.current;
      (node.matches('button') ? node : drawerFocusables(node)[0] ?? node).focus({ preventScroll: true });
    }
    if (!open && previouslyOpen.current && !document.activeElement?.closest('dialog[open]')) {
      const target = trigger.current?.isConnected && !trigger.current.disabled ? trigger.current : opener.current;
      target?.focus({ preventScroll: true });
      trigger.current = null;
    }
    previouslyOpen.current = open;
  }, [open, initial, opener]);
}

function drawerFocusables(panel: HTMLElement) {
  return Array.from(panel.querySelectorAll<HTMLElement>(
    'button, a[href], input:not([type="hidden"]), select, textarea, [tabindex], [contenteditable="true"]',
  )).filter(element => element.tabIndex >= 0 && !element.matches(':disabled') &&
    !element.closest('[inert]') && element.getClientRects().length > 0 &&
    getComputedStyle(element).visibility === 'visible');
}

function onDrawerKeyDown(event: KeyboardEvent<HTMLElement>, close: () => void) {
  if (event.defaultPrevented || event.nativeEvent.isComposing || document.querySelector('dialog[open]')) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    event.stopPropagation();
    close();
    return;
  }
  if (event.key !== 'Tab') return;
  const focusable = drawerFocusables(event.currentTarget);
  const first = focusable[0];
  const last = focusable.at(-1);
  if (!first || !last) {
    event.preventDefault();
  } else if (event.shiftKey && (document.activeElement === first || document.activeElement === event.currentTarget)) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && document.activeElement === last) {
    event.preventDefault();
    first.focus();
  }
}

function Icon({ icon: Glyph, size = 15 }: { icon: LucideIcon; size?: number }) {
  return <Glyph size={size} className="extendo-chrome-icon" aria-hidden="true" />;
}

function Mark() {
  return (
    <svg width="19" height="19" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true">
      <path d="M2.75 3.5h15l-2.7 2.75H5.5v2.4h9.55l-2.7 2.7H5.5v2.4h9.55l-2.7 2.75h-9.6z" />
      <path d="M15.75 13.75h2.75v2.75h-2.75z" />
    </svg>
  );
}

/**
 * A path shortened to its last few segments, so a tight header still shows the project name
 * instead of a fragment like "/.no…". The full path stays in the title and for screen readers.
 */
function elidePath(path: string, budget = 20): string {
  const separator = path.includes('\\') ? '\\' : '/';
  const segments = path.split(/[\\/]+/).filter(Boolean);
  if (segments.length < 2) return path;
  const kept: string[] = [];
  let length = 0;
  for (let index = segments.length - 1; index >= 0; index -= 1) {
    const segment = segments[index]!;
    const next = length + segment.length + (kept.length ? 1 : 0);
    if (kept.length && next > budget) break;
    kept.unshift(segment);
    length = next;
  }
  const tail = kept.join(separator);
  return kept.length < segments.length ? `…${separator}${tail}` : path;
}

function PathText({ path }: { path: string }) {
  return (
    <bdi className="extendo-chrome-ellipsis extendo-chrome-mono" title={path} dir="ltr">
      <span className="extendo-chrome-sr-only">{path}</span>
      <span aria-hidden="true">{elidePath(path)}</span>
    </bdi>
  );
}

function ProjectPicker({
  projects, project, label, onSelect, onOpen,
}: {
  projects: Project[];
  project?: Project;
  label: string;
  onSelect: (id: string) => void;
  onOpen: () => void;
}) {
  const [open, setOpen] = useState(false);
  const menuId = useId();
  const picker = useRef<HTMLDivElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);

  useLayoutEffect(() => {
    if (open) {
      (panel.current?.querySelector<HTMLButtonElement>('[aria-current="true"]') ??
        panel.current?.querySelector<HTMLButtonElement>('button'))?.focus({ preventScroll: true });
      panel.current?.querySelector('[aria-current="true"]')?.scrollIntoView({ block: 'nearest' });
    }
  }, [open]);

  useEffect(() => {
    if (!open) return;
    function outside(event: PointerEvent) {
      if (event.target instanceof Node && !picker.current?.contains(event.target)) setOpen(false);
    }
    document.addEventListener('pointerdown', outside);
    return () => document.removeEventListener('pointerdown', outside);
  }, [open]);

  function onKeyDown(event: KeyboardEvent<HTMLDivElement>) {
    if (!projects.length) return;
    if (event.key === 'Escape' && open) {
      event.preventDefault();
      event.stopPropagation();
      setOpen(false);
      trigger.current?.focus();
      return;
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    event.preventDefault();
    if (!open) {
      setOpen(true);
      return;
    }
    const options = Array.from(panel.current?.querySelectorAll('button') ?? []);
    const index = options.findIndex(option => option === document.activeElement);
    const next = event.key === 'ArrowDown' ? Math.min(index + 1, options.length - 1) : Math.max(index - 1, 0);
    options[next]?.focus();
  }

  const title = project ? projectName(project) : projects.length ? 'Choose a project' : label;
  return (
    <div
      className="extendo-chrome-project"
      ref={picker}
      onKeyDown={onKeyDown}
      onBlur={event => {
        if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false);
      }}
    >
      <button
        className="extendo-chrome-project-trigger"
        type="button"
        ref={trigger}
        title={title}
        aria-label={project ? `Switch project, current: ${title}` : title}
        aria-expanded={projects.length ? open : undefined}
        aria-controls={open && projects.length ? menuId : undefined}
        onClick={() => projects.length ? setOpen(value => !value) : onOpen()}
      >
        <span className="extendo-chrome-project-emblem">
          <Icon icon={projects.length ? Folder : FolderOpen} size={15} />
        </span>
        <span className="extendo-chrome-project-text">
          <bdi className="extendo-chrome-ellipsis">{title}</bdi>
          {project?.path?.trim() && <PathText path={project.path} />}
        </span>
        {!!projects.length && <span className="extendo-chrome-project-chevron"><Icon icon={ChevronsUpDown} size={13} /></span>}
      </button>
      {open && projects.length > 0 && (
        <div className="extendo-chrome-project-menu" id={menuId} ref={panel} role="group" aria-label="Projects">
          <div className="extendo-chrome-project-options">
            {projects.map(item => (
              <button
                className="extendo-chrome-project-option"
                type="button"
                key={item.id}
                title={item.path ? `${projectName(item)} · ${item.path}` : projectName(item)}
                aria-current={item.id === project?.id ? 'true' : undefined}
                onClick={() => {
                  setOpen(false);
                  trigger.current?.focus({ preventScroll: true });
                  onSelect(item.id);
                }}
              >
                <Icon icon={Folder} size={14} />
                <span className="extendo-chrome-project-text">
                  <bdi className="extendo-chrome-ellipsis">{projectName(item)}</bdi>
                  {item.path?.trim() && <PathText path={item.path} />}
                </span>
              </button>
            ))}
          </div>
          <button type="button" className="extendo-chrome-add-project" title={label} onClick={() => {
            setOpen(false);
            onOpen();
          }}>
            <Icon icon={Plus} size={15} />
            <span className="extendo-chrome-ellipsis" dir="auto">{label}</span>
          </button>
        </div>
      )}
    </div>
  );
}

function ThreadList({
  threads, project, activeId, loading, labels, now, onSelect, searchRef,
}: {
  threads: Thread[];
  project?: Project;
  activeId?: string;
  loading: boolean;
  labels: ShellLabels;
  now: number;
  onSelect: (id: string) => void;
  searchRef: RefObject<HTMLInputElement | null>;
}) {
  const [query, setQuery] = useState('');
  const [pageOverride, setPageOverride] = useState<{ page: number; activeId?: string }>();
  const [focusedId, setFocusedId] = useState<string>();
  const headingId = useId();
  const listRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const list = listRef.current;
    if (!project || !list || loading) return;
    const key = `extendo-board-${project.id}`;
    try {
      const saved = JSON.parse(sessionStorage.getItem(key) ?? 'null');
      if (saved) {
        list.scrollTop = saved.top;
        if (saved.focus && document.activeElement === document.body) {
          getRows().find((row) => row.dataset.threadRow === saved.focus)?.focus({ preventScroll: true });
        }
      }
    } catch {}
    const remember = () => {
      const focus = getRows().find((row) => row === document.activeElement)?.dataset.threadRow;
      try { sessionStorage.setItem(key, JSON.stringify({ top: list.scrollTop, focus })); } catch {}
    };
    window.addEventListener('pagehide', remember);
    return () => {
      window.removeEventListener('pagehide', remember);
      remember();
    };
  }, [project?.id, loading]);
  const indexed = useMemo(() => threads
    .filter(item => item.projectId === project?.id)
    .map(item => ({ item, search: normalizeSearch(`${threadName(item)} ${item.branch ?? ''} ${roleName(item) ?? ''}`) })),
  [threads, project?.id]);
  const words = useMemo(() => normalizeSearch(query).trim().split(/\s+/u).filter(Boolean), [query]);
  const filtered = useMemo(() => words.length
    ? indexed.filter(entry => words.every(word => entry.search.includes(word)))
    : indexed, [indexed, words]);
  const lastPage = Math.max(0, Math.ceil(filtered.length / pageSize) - 1);
  const activeIndex = filtered.findIndex(({ item }) => item.id === activeId);
  const activePage = Math.floor(Math.max(0, activeIndex) / pageSize);
  const page = pageOverride && pageOverride.activeId === activeId
    ? Math.min(lastPage, pageOverride.page)
    : activePage;
  const start = page * pageSize;
  const visible = filtered.slice(start, start + pageSize);
  const tabId = [focusedId, activeId].find(id => visible.some(({ item }) => item.id === id)) ?? visible[0]?.item.id;

  function getRows() {
    return Array.from(listRef.current?.querySelectorAll<HTMLButtonElement>('[data-thread-row]') ?? []);
  }

  function moveRowFocus(event: KeyboardEvent<HTMLUListElement>) {
    if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return;
    const rows = getRows();
    const index = rows.findIndex(row => row === document.activeElement);
    if (index < 0) return;
    event.preventDefault();
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? rows.length - 1
      : event.key === 'ArrowDown' ? Math.min(index + 1, rows.length - 1) : Math.max(index - 1, 0);
    rows[next]?.focus();
  }

  function updateQuery(value: string) {
    setQuery(value);
    setPageOverride(value.trim() ? { page: 0, activeId } : undefined);
    setFocusedId(undefined);
    listRef.current?.scrollTo({ top: 0 });
  }

  function goToPage(next: number) {
    setPageOverride({ page: next, activeId });
    setFocusedId(undefined);
    listRef.current?.scrollTo({ top: 0 });
  }

  return (
    <section className="extendo-chrome-threads" aria-labelledby={headingId}>
      <div className="extendo-chrome-thread-heading">
        <h2 id={headingId} className="extendo-chrome-ellipsis" title={labels.threads} dir="auto">{labels.threads}</h2>
        {project && !loading && <span className="extendo-chrome-count" aria-live="polite">{countFormat.format(filtered.length)}</span>}
      </div>
      {project && (
        <div className="extendo-chrome-thread-filter">
          <Icon icon={Search} size={14} />
          <input
            ref={searchRef}
            type="search"
            placeholder={labels.filterThreads}
            aria-label={labels.filterThreads}
            value={query}
            dir="auto"
            onChange={event => updateQuery(event.target.value)}
            onKeyDown={event => {
              if (event.nativeEvent.isComposing) return;
              if (event.key === 'Escape' && query) {
                event.preventDefault();
                event.stopPropagation();
                updateQuery('');
              } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                const rows = getRows();
                const row = event.key === 'ArrowDown' ? rows[0] : rows.at(-1);
                if (row) {
                  event.preventDefault();
                  row.focus();
                }
              }
            }}
          />
          {query && (
            <button type="button" className="extendo-chrome-clear" aria-label="Clear thread filter" onClick={() => {
              updateQuery('');
              searchRef.current?.focus();
            }}>
              <Icon icon={X} size={13} />
            </button>
          )}
        </div>
      )}
      <div className="extendo-chrome-thread-scroll" ref={listRef} aria-busy={loading}>
        {visible.length > 0 ? (
          <ul className="extendo-chrome-thread-list" onKeyDown={moveRowFocus}>
            {groupBoard(visible.map(({ item }) => item)).flatMap(({ state, threads: rows }) => {
              const total = filtered.filter(({ item }) => threadState(item) === state).length;
              return [
                <li key={`heading-${state}`} className={board.boardGroup}>
                  <h3 className={board.boardHeading} id={`${headingId}-${state}`}>
                    {boardLabels[state]}<span>{countFormat.format(total)}</span>
                  </h3>
                </li>,
                ...rows.map((item) => {
                  const title = threadName(item);
                  const state = threadState(item);
                  const date = formatThreadDate(item.createdAt, now);
                  const summary = threadSummary(item);
                  const since = elapsed(item.stateSince ?? item.updatedAt, now);
                  const pr = item.pullRequest;
                  const role = roleName(item);
                  const details = [title, role, boardLabels[state], summary, since, item.branch, date?.full].filter(Boolean).join(' · ');
                  return (
                    <li key={item.id}>
                      <button
                        type="button"
                        data-thread-row={item.id}
                        data-state={state}
                        aria-current={item.id === activeId ? 'page' : undefined}
                        tabIndex={item.id === tabId ? 0 : -1}
                        className="extendo-chrome-thread-row"
                        title={details}
                        aria-label={details}
                        onFocus={() => setFocusedId(item.id)}
                        onClick={() => onSelect(item.id)}
                      >
                        <span className={board.boardDot} data-state={state} aria-hidden="true" />
                        <span className="extendo-chrome-thread-label">
                          <span className="extendo-chrome-ellipsis extendo-chrome-thread-title">
                            {role && <span className="extendo-chrome-role">{role} · </span>}<bdi>{title}</bdi>
                          </span>
                          <span className="extendo-chrome-thread-meta">
                            <span>{summary ?? boardLabels[state]}</span>
                            {since && <><span className="extendo-chrome-meta-dot">·</span><span>{since}</span></>}
                            {!since && date && <><span className="extendo-chrome-meta-dot">·</span>
                              <time dateTime={item.createdAt} title={date.full}>{date.short}</time></>}
                          </span>
                        </span>
                        {pr && <span className={board.rowPull} title={`#${pr.number} · ${pr.merged ? 'merged' : pr.checks}`}>
                          {pr.merged ? <Merge size={11} aria-hidden="true" />
                            : pr.checks === 'passing' ? <CircleCheck size={11} aria-hidden="true" />
                            : pr.checks === 'failing' ? <CircleX size={11} aria-hidden="true" />
                            : <Clock3 size={11} aria-hidden="true" />}
                          #{pr.number}
                        </span>}
                      </button>
                    </li>
                  );
                }),
              ];
            })}
          </ul>
        ) : (
          <div className="extendo-chrome-list-empty" role="status">
            {loading ? 'Loading threads…' : !project ? 'Open a project to start a thread.'
              : words.length ? 'No threads match your filter.' : 'No threads yet.'}
          </div>
        )}
      </div>
      {lastPage > 0 && (
        <div className="extendo-chrome-page">
          <span aria-live="polite">
            {countFormat.format(start + 1)}–{countFormat.format(Math.min(start + pageSize, filtered.length))} of {countFormat.format(filtered.length)}
          </span>
          <button type="button" className="extendo-chrome-icon-button" title="Previous page" aria-label="Previous page"
            aria-disabled={page === 0} onClick={() => page > 0 && goToPage(page - 1)}>
            <span className="extendo-chrome-page-arrow"><Icon icon={ChevronLeft} size={14} /></span>
          </button>
          <button type="button" className="extendo-chrome-icon-button" title="Next page" aria-label="Next page"
            aria-disabled={page === lastPage} onClick={() => page < lastPage && goToPage(page + 1)}>
            <span className="extendo-chrome-page-arrow"><Icon icon={ChevronRight} size={14} /></span>
          </button>
        </div>
      )}
    </section>
  );
}

export function Shell({
  projects, threads, providers, workerOnly, selection, onSelectModel,
  projectId, thread, providerLabel, loading, now, rightOpen, onToggleRight,
  onSelectProject, onSelectThread, onNewThread, onNewCaptain, onShowReason, onOpenProject, onOpenPalette, onOpenSettings,
  onOpenWorkshop, workshopOpen,
  children, rail, labels: overrides, usageLabel,
}: ShellProps) {
  const labels = { ...defaultLabels, ...overrides };
  const [collapsed, setCollapsed] = useState(false);
  const [mobileNavOpen, setMobileNavOpen] = useState(false);
  const mobile = useMediaQuery('(max-width: 760px)');
  const railOverlay = useMediaQuery('(max-width: 1100px)');
  const navModal = mobile && mobileNavOpen;
  const railModal = rightOpen && railOverlay && !navModal;
  const project = projects.find(item => item.id === (projectId ?? thread?.projectId));
  const signals = useMemo(() => boardSignals(threads.filter((row) => row.projectId === project?.id)), [threads, project?.id]);
  const previous = useRef<{ projectId?: string; signals: typeof signals } | undefined>(undefined);
  const [announcement, setAnnouncement] = useState<{ key: number; text: string }>({ key: 0, text: '' });
  useEffect(() => {
    const before = previous.current?.projectId === project?.id ? previous.current?.signals : undefined;
    previous.current = loading ? undefined : { projectId: project?.id, signals };
    if (!before || loading) return;
    const additions = [
      ...Array.from(signals.decisions, ([id, text]) => !before.decisions.has(id) && `Waiting on you: ${text}`),
      ...Array.from(signals.settled, ([id, text]) => !before.settled.has(id) && text),
    ].filter(Boolean);
    if (additions.length) setAnnouncement(({ key }) => ({ key: key + 1, text: additions.join('. ') }));
  }, [signals, loading, project?.id]);
  const waiting = signals.decisions.size;
  const count = waiting ? <span className="extendo-chrome-wait-count" aria-hidden="true">{waiting}</span> : null;
  const countLabel = waiting ? `, ${waiting} waiting on you` : '';
  const sidebarId = useId();
  const railId = useId();
  const navOpener = useRef<HTMLButtonElement>(null);
  const navClose = useRef<HTMLButtonElement>(null);
  const railOpener = useRef<HTMLButtonElement>(null);
  const railPane = useRef<HTMLElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const focusSearch = useRef(false);
  const isApple = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/u.test(navigator.platform);

  useDrawerFocus(navModal, navClose, navOpener);
  useDrawerFocus(railModal, railPane, railOpener);
  useEffect(() => {
    if (!mobile) setMobileNavOpen(false);
  }, [mobile]);
  useLayoutEffect(() => {
    if (!collapsed && focusSearch.current) {
      focusSearch.current = false;
      (searchRef.current ?? navClose.current)?.focus();
    }
  }, [collapsed]);

  function closeNav() {
    if (navModal) setMobileNavOpen(false);
  }

  const title = thread ? threadName(thread) : project ? projectName(project) : 'Extendo';
  const role = roleName(thread);
  const reason = thread && threadSummary(thread);
  const path = thread?.cwd?.trim() || project?.path?.trim();
  const branch = thread?.branch?.trim();
  const model = thread?.model?.trim();
  const provider = providerLabel?.trim();
  const rightToggleLabel = rightOpen ? 'Hide workspace panel' : 'Show workspace panel';
  const navToggleLabel = mobile ? 'Close navigation' : collapsed ? 'Expand sidebar' : 'Collapse sidebar';

  return (
    <div
      className="extendo-chrome"
      data-collapsed={collapsed && !mobile}
      data-nav-open={navModal}
      data-right-open={rightOpen}
    >
      <div role="status" className="extendo-chrome-sr-only"><span key={announcement.key}>{announcement.text}</span></div>
      {(navModal || railModal) && (
        <div className="extendo-chrome-scrim" aria-hidden="true"
          onClick={() => navModal ? closeNav() : onToggleRight()} />
      )}
      <aside
        className="extendo-chrome-sidebar"
        id={sidebarId}
        role={navModal ? 'dialog' : undefined}
        aria-modal={navModal ? true : undefined}
        aria-label={navModal ? 'Extendo navigation' : 'Projects and threads'}
        inert={railModal || (mobile && !navModal) ? true : undefined}
        onKeyDown={navModal ? event => onDrawerKeyDown(event, () => closeNav()) : undefined}
      >
        <div className="extendo-chrome-brand">
          <div className="extendo-chrome-wordmark"><Mark /><span>Extendo</span></div>
          <button
            type="button" className="extendo-chrome-icon-button extendo-chrome-nav-close"
            ref={navClose} title={navToggleLabel} aria-label={navToggleLabel}
            onClick={() => mobile ? closeNav() : setCollapsed(value => !value)}
          >
            <span className="extendo-chrome-collapse-glyph"><Icon icon={mobile ? X : PanelLeftClose} size={16} /></span>
            <span className="extendo-chrome-expand-glyph"><Mark /></span>
          </button>
        </div>
        <div className="extendo-chrome-sidebar-top">
          <ProjectPicker
            projects={projects} project={project} label={labels.openProject}
            onSelect={id => { closeNav(); onSelectProject(id); }}
            onOpen={() => { closeNav(); onOpenProject(); }}
          />
          {!workerOnly && <button
            className="extendo-chrome-new"
            type="button"
            disabled={!project || loading}
            title={!project ? 'Open a project to start a thread' : labels.newThread}
            aria-label={labels.newThread}
            onClick={() => { closeNav(); onNewThread(); }}
          >
            <Icon icon={Plus} size={16} />
            <span className="extendo-chrome-action-label extendo-chrome-ellipsis" dir="auto">{labels.newThread}</span>
          </button>}
          <button className={workerOnly ? 'extendo-chrome-new' : 'extendo-chrome-command'} type="button" disabled={!project || loading}
            title="New captain" aria-label="New captain" onClick={() => { closeNav(); onNewCaptain(); }}>
            <Icon icon={Users} size={15} />
            <span className="extendo-chrome-action-label extendo-chrome-ellipsis">New captain</span>
          </button>
          <button
            className="extendo-chrome-command"
            type="button"
            title={labels.commands}
            aria-label={labels.commands}
            aria-keyshortcuts={isApple ? 'Meta+K' : 'Control+K'}
            onClick={() => { closeNav(); onOpenPalette(); }}
          >
            <Icon icon={Command} size={15} />
            <span className="extendo-chrome-action-label extendo-chrome-ellipsis" dir="auto">{labels.commands}</span>
            <kbd aria-hidden="true" className="extendo-chrome-shortcut">{isApple ? '⌘ K' : 'Ctrl K'}</kbd>
          </button>
          <button
            className="extendo-chrome-icon-button extendo-chrome-expand-threads"
            type="button"
            title={labels.threads}
            aria-label={labels.threads + countLabel}
            onClick={() => { focusSearch.current = true; setCollapsed(false); }}
          >
            <Icon icon={MessagesSquare} size={17} />{count}
          </button>
        </div>
        <ThreadList
          key={project?.id ?? ''}
          threads={threads}
          project={project}
          activeId={thread?.id}
          loading={loading}
          labels={labels}
          now={now}
          searchRef={searchRef}
          onSelect={id => { closeNav(); onSelectThread(id); }}
        />
        <div className="extendo-chrome-sidebar-footer">
          <button
            className="extendo-chrome-settings"
            type="button"
            title={provider ? `${labels.settings} · ${provider}` : labels.settings}
            aria-label={provider ? `${labels.settings} · ${provider}` : labels.settings}
            onClick={() => { closeNav(); onOpenSettings(); }}
          >
            <span className="extendo-chrome-settings-leading"><Icon icon={Settings} size={16} /></span>
            <span className="extendo-chrome-action-label extendo-chrome-ellipsis" dir="auto">{labels.settings}</span>
          </button>
          {selection.provider !== 'codex' && <ModelPicker providers={providers} selection={selection} onSelect={(next) => {
            onSelectModel(next.provider, next.model);
            closeNav();
          }} />}
        </div>
      </aside>
      <div className="extendo-chrome-workspace">
        <header className="extendo-chrome-header" inert={navModal || railModal ? true : undefined}>
          <div className="extendo-chrome-header-inner">
          <button
            className="extendo-chrome-icon-button extendo-chrome-mobile-nav"
            type="button"
            ref={navOpener}
            title="Open navigation"
            aria-label={waiting ? 'Open board' + countLabel : 'Open navigation'}
            aria-expanded={navModal}
            aria-controls={sidebarId}
            onClick={() => setMobileNavOpen(true)}
          >
            <Icon icon={PanelLeft} size={17} />{count}
          </button>
          <div className="extendo-chrome-context">
            <h1 className="extendo-chrome-ellipsis" title={title}>
              {role && <span className="extendo-chrome-role">{role} · </span>}<bdi>{title}</bdi>
            </h1>
            {thread && (() => {
              const state = threadState(thread);
              const since = elapsed(thread.stateSince ?? thread.updatedAt, now);
              return <span className="extendo-chrome-runstate" data-state={state}>
                <span className={board.boardDot} data-state={state} aria-hidden="true" />
                <span>{boardLabels[state]}</span>
                {since && <span className="extendo-chrome-elapsed">{since}</span>}
              </span>;
            })()}
            {reason && <button type="button" className="extendo-chrome-reason extendo-chrome-ellipsis"
              title={reason} onClick={onShowReason}><bdi>{reason}</bdi></button>}
            {branch && <span className="extendo-chrome-branch extendo-chrome-head-item" title={branch}>
              <Icon icon={GitBranch} size={13} />
              <bdi className="extendo-chrome-ellipsis extendo-chrome-mono">{branch}</bdi>
            </span>}
            {path && <span className="extendo-chrome-header-path extendo-chrome-head-item"><PathText path={path} /></span>}
            {(branch || model || path) && <div className="extendo-chrome-mobile-context">
              {branch && <bdi className="extendo-chrome-ellipsis extendo-chrome-mono" title={branch}>{branch}</bdi>}
              {branch && model && <span aria-hidden="true">·</span>}
              {model && <bdi className="extendo-chrome-ellipsis extendo-chrome-mono" title={model}>{model}</bdi>}
              {!branch && !model && path && <PathText path={path} />}
            </div>}
          </div>
          <div className="extendo-chrome-header-actions">
            {model && (
              <span className="extendo-chrome-model extendo-chrome-head-item" title={model}>
                <Icon icon={Cpu} size={13} />
                <bdi className="extendo-chrome-ellipsis extendo-chrome-mono">{model}</bdi>
              </span>
            )}
            {usageLabel?.trim() && <span className="extendo-chrome-usage extendo-chrome-head-item extendo-chrome-mono extendo-chrome-ellipsis" title={usageLabel}>{usageLabel}</span>}
            <button
              className="extendo-chrome-icon-button extendo-chrome-workshop-toggle"
              type="button"
              title="Workshop · write a plugin"
              aria-label="Workshop"
              aria-pressed={workshopOpen}
              data-testid="open-workshop"
              onClick={onOpenWorkshop}
            >
              <Icon icon={Puzzle} size={17} />
            </button>
            <button
              className="extendo-chrome-icon-button extendo-chrome-rail-toggle"
              type="button"
              ref={railOpener}
              title={rightToggleLabel}
              aria-label={rightToggleLabel}
              aria-expanded={rightOpen}
              aria-controls={railId}
              onClick={onToggleRight}
            >
              <Icon icon={PanelRight} size={17} />
            </button>
          </div>
          </div>
        </header>
        <div className="extendo-chrome-stage">
          <main className="extendo-chrome-main" inert={navModal || railModal ? true : undefined}>{children}</main>
          <aside
            id={railId}
            className="extendo-chrome-rail"
            ref={railPane}
            hidden={!rightOpen || navModal}
            role={railModal ? 'dialog' : undefined}
            aria-modal={railModal ? true : undefined}
            aria-label="Workspace panel"
            tabIndex={railModal ? -1 : undefined}
            onKeyDown={railModal ? event => onDrawerKeyDown(event, onToggleRight) : undefined}
          >
            <div className="extendo-chrome-rail-content">{rail}</div>
          </aside>
        </div>
      </div>
    </div>
  );
}
