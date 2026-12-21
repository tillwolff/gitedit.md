import { useEffect, useId, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { Button as AriaButton } from 'react-aria-components';
import { modelDisplayName } from '@gitedit/ai';
import { isDiagramPath } from '@gitedit/drawio';
import { isMarkdownPath } from '@gitedit/workspace';
import type { RemoteImageGate } from '@gitedit/render/dom';
import { Button, Icon, IconButton, Menu, MenuItem, MenuTrigger, SearchField, Select, Spinner, VisuallyHidden, withHint, type IconName } from '@gitedit/ui';
import { mentionAt, mentionsInText } from '../services/ai/mentions';
import { noModelsSentence } from '../services/ai/setup';
import { useObservable, useServices } from '../services/context';
import { stripDocsRoot } from '../services/format';
import type {
  AiAvailability,
  AiChatEntry,
  AiChatMode,
  AiChatSummary,
  AiContextChip,
  AiContextKind,
  AiMentionCandidate,
  AiNoticeView,
  AiToolCallView,
  AppServices,
  Effort,
  RenderResult,
  RepoPath,
} from '../services/types';
import { navigate } from '../router';
import { Rendered } from '../components/Rendered';
import { CHAT_WIDTH_DEFAULT, CHAT_WIDTH_MAX, CHAT_WIDTH_MIN, clampChatWidth, clampTreeWidth } from '../shell/Appearance';
import { formatChord } from '../shell/commands';
import { PanelResizer } from '../shell/PanelResizer';
import { modelKey, modelRefOfKey, modelSelectOptions } from './providers';
import { closeChat, restoreUnsent, useAiUiStore } from './store';
import './ai.css';

/**
 * The chat panel (FR-AI-30, FR-AI-33, FR-AI-34; AiChat boards): beside the page under the page header, or beside the
 * diagram in the diagram editor (`variant="diagram"`, AiDiagramLive board).
 *
 * - A divider on the left edge widens or narrows the panel (the `chatWidth` setting, shared by both places).
 * - Header: "Chat" (or "Chat history"), Chat history, New conversation, Close.
 * - The conversation (`role="log"`, polite): the user's messages, the tool calls of a request collapsed under "Used
 *   n tools" (open while it runs), answers (streamed as text, then rendered through the sanitized Markdown renderer:
 *   remote images never load here and links show their full address), notices (limits with Continue, provider errors
 *   with Open Settings / Try again / New conversation, a branch switch with Send again, retries while busy) and the
 *   token usage of each request and the conversation.
 * - The message box: context chips (removable; they show what is sent with the message), the message, Ask or Edit
 *   (Ask only reads; Edit may change the docs where the repository allows it), the model and effort for the next
 *   request, Send (Enter) or Stop (Esc) while an answer runs.
 * - Chat history: earlier chats of the repository, searchable, deletable (kept on this computer only).
 */
export function ChatPanel({ variant = 'page' }: { readonly variant?: 'page' | 'diagram' }) {
  const services = useServices();
  const panel = useAiUiStore((s) => s.panel);
  const setPanel = useAiUiStore((s) => s.setPanel);
  const availability = useObservable(services.ai.availability);
  const history = panel === 'history';
  return (
    <aside className={`ge-chat ge-chat--${variant}`} aria-label="Chat" data-testid="chat-panel">
      <ChatResizer variant={variant} />
      <div className="ge-chat__head">
        {history ? (
          <IconButton
            icon="arrow-left"
            size={32}
            label="Back to the conversation"
            hint="Press to go back to the conversation"
            onPress={() => setPanel('log')}
          />
        ) : null}
        <h2 className="ge-chat__title">{history ? 'Chat history' : 'Chat'}</h2>
        <span className="ge-grow" />
        {!history ? (
          <IconButton icon="history" size={32} label="Chat history" hint="Press to see earlier chats in this repository" onPress={() => setPanel('history')} />
        ) : null}
        <IconButton
          icon="plus"
          size={32}
          label="New conversation"
          hint="Press to start a new conversation"
          onPress={() => {
            services.ai.newChat();
            setPanel('log');
          }}
        />
        <IconButton
          icon="x"
          size={32}
          label="Close chat"
          hint="Press to close the chat. The chat button in the page header opens it again."
          onPress={() => closeChat()}
        />
      </div>
      {history ? (
        <ChatHistory services={services} onOpen={() => setPanel('log')} />
      ) : availability.chat === 'ready' ? (
        <ChatLog variant={variant} />
      ) : (
        <NotReady availability={availability} />
      )}
    </aside>
  );
}

/** The page (or the diagram) keeps at least this much room beside the chat (the 360px in ai.css and DiagramEditor.css). */
const BESIDE_MIN_WIDTH = 360;

/**
 * The divider on the chat's left edge (`chatWidth`, applied as `--ge-chat-width` by `AppearanceSync`). Its limit is the
 * one the CSS applies: the chat takes at most `max(320px, 100% - 360px)` of the page column (`.ge-pagescreen__main`) or
 * of the diagram editor's body (`.ge-diagram__body`, narrower than the window by the editor's margin and border).
 */
function ChatResizer({ variant }: { readonly variant: 'page' | 'diagram' }) {
  const services = useServices();
  const settings = useObservable(services.settings.value);
  const width = clampChatWidth(settings.chatWidth);
  // Before layout (no width yet): the window, less the left panel beside the page (the diagram editor covers it).
  const taken = variant === 'page' ? clampTreeWidth(settings.treeWidth) : 0;
  return (
    <PanelResizer
      label="Chat width"
      edge="left"
      width={width}
      min={CHAT_WIDTH_MIN}
      max={CHAT_WIDTH_MAX}
      reset={CHAT_WIDTH_DEFAULT}
      room={(handle) => {
        const beside = handle.closest('.ge-pagescreen__main, .ge-diagram__body')?.clientWidth || window.innerWidth - taken;
        return Math.max(CHAT_WIDTH_MIN, Math.min(CHAT_WIDTH_MAX, beside - BESIDE_MIN_WIDTH));
      }}
      panel={(handle) => handle.parentElement}
      cssVar="--ge-chat-width"
      onChange={(px) => void services.settings.update({ chatWidth: px })}
      className="ge-chat__resizer"
      testId="chat-resizer"
    />
  );
}

/** The last focus request of the store that was handled (see `focusNonce` in store.ts). */
let handledFocus = 0;

// --------------------------------------------------------------------------------------------------------- not ready

function NotReady({ availability }: { readonly availability: AiAvailability }) {
  const services = useServices();
  const providers = useObservable(services.ai.providers);
  const focusNonce = useAiUiStore((s) => s.focusNonce);
  // No message box here to take a focus request: it is done with, so the message box that shows once a provider is
  // set up does not take focus unasked.
  useEffect(() => {
    handledFocus = Math.max(handledFocus, focusNonce);
  }, [focusNonce]);
  const text =
    availability.chat === 'disabled'
      ? 'AI features are off on this computer. Turn on “Use AI features” in Settings › AI.'
      : availability.chat === 'off'
        ? 'The chat is off for this repository. Choose what it may do in Settings › AI.'
        : availability.chat === 'no-key'
          ? 'Set up an AI provider in Settings › AI to start: an Anthropic API key, your GitHub Copilot or ChatGPT account, or an OpenAI-compatible server.'
          : availability.chat === 'no-model'
            ? // A provider is set up but has no model yet (D-42): say why instead of asking to set one up.
              `${noModelsSentence(providers)} The chat starts once a model is ready; Settings › AI shows your providers and their models.`
            : 'Open a repository to use the chat.';
  return (
    <div className="ge-chat__empty" role="note">
      <Icon name="info" size={15} strokeWidth={1.9} />
      <div className="ge-chat__empty-body">
        <p>{text}</p>
        {availability.chat !== 'no-repository' ? (
          <Button size={30} onPress={() => navigate({ screen: 'settings', section: 'ai' })} hint="Press to open Settings › AI">
            Open Settings
          </Button>
        ) : null}
      </div>
    </div>
  );
}

// --------------------------------------------------------------------------------------------------------- the conversation

function ChatLog({ variant }: { readonly variant: 'page' | 'diagram' }) {
  const services = useServices();
  const chat = useObservable(services.ai.chat);
  const log = useRef<HTMLDivElement>(null);
  const content = useRef<HTMLDivElement>(null);
  const stick = useRef(true);
  /** When the user last scrolled the log themselves (wheel, touch, scroll bar, keys). */
  const userScrolled = useRef(Number.NEGATIVE_INFINITY);
  /**
   * A pointer pressed in the log is still down (the scroll bar's thumb held, a text selection dragged): every scroll
   * then is the user's, also when the drag only starts moving later than a second after the press.
   */
  const held = useRef(false);
  const lastUser = [...chat.entries].reverse().find((e) => e.kind === 'user');
  const lastUserId = lastUser?.id ?? null;
  // Your own message always comes into view, also when you had scrolled up to read.
  useEffect(() => {
    if (lastUserId) stick.current = true;
  }, [lastUserId]);
  // Follow the end of the conversation while it grows, unless the user scrolled up: also when an answer's Markdown
  // renders taller than its plain text, a chat opened from history renders, or the message box grows.
  useEffect(() => {
    const el = log.current;
    const inner = content.current;
    if (!el || !inner) return;
    const follow = () => {
      if (stick.current) el.scrollTop = el.scrollHeight;
    };
    follow();
    // Only the user scrolling up stops the following: an answer's blocks that grow as they render (content-visibility)
    // move the end away too, and the log must follow them (regression: it stayed partway up).
    const userScrolls = () => {
      userScrolled.current = performance.now();
    };
    const inputs = ['wheel', 'touchmove', 'pointerdown', 'keydown'] as const;
    for (const type of inputs) el.addEventListener(type, userScrolls, { passive: true });
    const hold = () => {
      held.current = true;
    };
    const release = () => {
      held.current = false;
    };
    // Chromium sends no pointerup after a drag on the scroll bar: the next move with no button down ends the hold too.
    const moved = (e: PointerEvent) => {
      if (!e.buttons) held.current = false;
    };
    const releases = ['pointerup', 'pointercancel', 'mouseup', 'blur'] as const;
    el.addEventListener('pointerdown', hold, { passive: true });
    for (const type of releases) window.addEventListener(type, release);
    window.addEventListener('pointermove', moved, { passive: true });
    const ro = typeof ResizeObserver === 'undefined' ? null : new ResizeObserver(follow);
    ro?.observe(inner);
    ro?.observe(el);
    return () => {
      for (const type of inputs) el.removeEventListener(type, userScrolls);
      el.removeEventListener('pointerdown', hold);
      for (const type of releases) window.removeEventListener(type, release);
      window.removeEventListener('pointermove', moved);
      ro?.disconnect();
    };
  }, []);
  useEffect(() => {
    const el = log.current;
    if (el && stick.current) el.scrollTop = el.scrollHeight;
  }, [chat]);
  return (
    <>
      <div
        ref={log}
        className="ge-chat__log"
        role="log"
        aria-live="polite"
        // Screen readers hear the answer once it is complete, not every streamed piece of it.
        aria-busy={chat.status === 'running'}
        aria-label="Conversation"
        onScroll={(e) => {
          const el = e.currentTarget;
          if (el.scrollHeight - el.scrollTop - el.clientHeight < 40) stick.current = true;
          else if (held.current || performance.now() - userScrolled.current < 1000) stick.current = false;
        }}
      >
        <div ref={content} className="ge-chat__entries">
          {chat.entries.length === 0 ? <p className="ge-chat__hint">{emptyHint(variant, chat.canEdit && chat.mode === 'edit', chat.canEdit)}</p> : null}
          {chat.entries.map((e) => (
            <Entry key={e.id} entry={e} running={chat.status === 'running'} />
          ))}
          {chat.status === 'running' &&
          // While the provider is busy its notice says what happens (AiChatBusy board); no "Thinking…" below it.
          chat.entries.at(-1)?.kind !== 'notice' &&
          !chat.entries.some((e) => (e.kind === 'assistant' && e.streaming) || (e.kind === 'tools' && e.running)) ? (
            <div className="ge-chat__thinking">
              <Spinner size={13} label="Thinking" />
              <span>Thinking…</span>
            </div>
          ) : null}
        </div>
      </div>
      <Composer variant={variant} />
    </>
  );
}

/** What the empty conversation says, for the place and what the chat may do. */
function emptyHint(variant: 'page' | 'diagram', edits: boolean, canEdit: boolean): string {
  if (edits)
    return variant === 'diagram'
      ? 'Say what should change in the diagram. Changes show up in the editor at once, as one undo step.'
      : 'Ask about this page or the docs, or say what to change. Changes are written at once and marked until you commit.';
  const about = variant === 'diagram' ? 'Ask about this diagram or the docs.' : 'Ask about this page or the docs.';
  return canEdit
    ? `${about} In Ask mode the agent only reads and answers; switch to Edit to let it make changes.`
    : `${about} The agent only reads in this repository; it suggests changes in its answers.`;
}

function Entry({ entry, running }: { readonly entry: AiChatEntry; readonly running: boolean }) {
  switch (entry.kind) {
    case 'user':
      return (
        <div className="ge-chat__user">
          <VisuallyHidden>You: </VisuallyHidden>
          {entry.text}
          {entry.attached?.length ? (
            <span className="ge-chat__user-attached" role="list" aria-label="Added to this message">
              {entry.attached.map((label) => (
                <span key={label} role="listitem" className="ge-chat__user-tag">
                  <Icon name="quote" size={11} strokeWidth={2} />
                  {label}
                </span>
              ))}
            </span>
          ) : null}
        </div>
      );
    case 'tools':
      return <ToolCalls calls={entry.calls} running={entry.running} />;
    case 'assistant':
      return <Answer text={entry.text} streaming={entry.streaming} />;
    case 'notice':
      return <Notice notice={entry.notice} running={running} />;
    case 'usage':
      return (
        <div className="ge-chat__usage">
          {fmt(entry.request)} tokens · conversation {fmt(entry.conversation)}
        </div>
      );
    case 'summary':
      return (
        <div className="ge-chat__summary" role="note">
          Earlier turns were summarized to keep the conversation within the model’s limit.
        </div>
      );
  }
}

function fmt(n: number): string {
  return n.toLocaleString('en-US');
}

const TOOL_ICONS: Readonly<Record<string, IconName>> = {
  read_page: 'page',
  read_file: 'page',
  read_asset: 'image',
  get_page_info: 'list-tree',
  list_pages: 'list',
  list_files: 'list',
  search: 'search',
  search_files: 'search',
  search_shapes: 'search',
  validate_page: 'list-checks',
  get_problems: 'list-checks',
  get_changes: 'git-commit',
  page_history: 'history',
  diff: 'git-compare',
  get_conventions: 'book',
  get_workspace: 'repo',
  get_app_state: 'eye',
  get_open_diagram: 'diagram',
  get_drawio_reference: 'book',
  apply_fix: 'wand',
  move_page: 'arrow-right',
  move_asset: 'arrow-right',
  delete_page: 'trash',
  delete_asset: 'trash',
  add_asset: 'image',
};

function ToolCalls({ calls, running }: { readonly calls: readonly AiToolCallView[]; readonly running: boolean }) {
  const services = useServices();
  const docsRoot = services.repositories.current.get()?.docsRoot ?? '';
  const [open, setOpen] = useState<boolean | null>(null);
  const expanded = open ?? running;
  const label = running ? `Using tools · ${calls.length} so far` : `Used ${calls.length} tool${calls.length === 1 ? '' : 's'}`;
  return (
    <div className="ge-chat__tools">
      <AriaButton className="ge-chat__tools-head" aria-expanded={expanded} onPress={() => setOpen(!expanded)}>
        <Icon name="chevron-right" size={12} strokeWidth={2.2} className={expanded ? 'ge-chat__chevron is-open' : 'ge-chat__chevron'} />
        {label}
      </AriaButton>
      {expanded ? (
        <ul className="ge-chat__tools-list">
          {calls.map((c) => (
            <li key={c.id} className={c.status === 'error' ? 'is-error' : undefined}>
              {c.status === 'running' ? (
                <Spinner size={13} label="Running" />
              ) : c.status === 'error' ? (
                <Icon name="alert-circle" size={13} strokeWidth={2} />
              ) : running ? (
                <Icon name="check" size={13} strokeWidth={2.2} />
              ) : (
                <Icon name={TOOL_ICONS[c.name] ?? (/^(edit|set|create|replace)_/.test(c.name) ? 'pencil' : 'wand')} size={13} strokeWidth={2} />
              )}
              <span className="ge-chat__tool-text">
                <ToolText summary={c.summary} docsRoot={docsRoot} />
              </span>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}

/**
 * A file path in a tool line: Markdown pages, diagrams, images and the other files the tools read and write. A file
 * name may hold spaces after a folder ("guides/page with spaces.md"); at the root it may not, so "Read README.md" stays
 * "Read" and a path.
 */
const EXT = String.raw`\.(?:md|markdown|drawio(?:\.svg|\.png)?|png|jpe?g|gif|webp|svg|pdf|csv|json|ya?ml|txt|toml)\b`;
const FILE_PATH = new RegExp(String.raw`(?:[\w.@-]+/)+[\w.@ -]*[\w@-]${EXT}|[\w.@-]+${EXT}`, 'g');

/** "Read guides/deploy.md": the paths relative to the docs root and in the mono face, as on the AiChat board. */
function ToolText({ summary, docsRoot }: { readonly summary: string; readonly docsRoot: string }) {
  const parts: (string | { readonly path: string })[] = [];
  let at = 0;
  for (const m of summary.matchAll(FILE_PATH)) {
    if (m.index > at) parts.push(summary.slice(at, m.index));
    const path = m[0].trim();
    parts.push({ path: stripDocsRoot(path, docsRoot) });
    at = m.index + m[0].length;
  }
  if (at < summary.length) parts.push(summary.slice(at));
  return (
    <>
      {parts.map((p, i) =>
        typeof p === 'string' ? (
          p
        ) : (
          <span key={i} className="ge-chat__tool-path">
            {p.path}
          </span>
        ),
      )}
    </>
  );
}

/** Images from other websites never load in the chat (FR-AI-30); a link to the image stays. */
const NO_REMOTE_IMAGES: RemoteImageGate = { mode: 'click-to-load', isLoaded: () => false, load: () => {} };

function Answer({ text, streaming }: { readonly text: string; readonly streaming: boolean }) {
  const services = useServices();
  const [result, setResult] = useState<RenderResult | null>(null);
  const page = services.repositories.current.get()?.docsRoot ?? '';
  const path: RepoPath = page ? `${page}/README.md` : 'README.md';
  useEffect(() => {
    if (streaming) return;
    const ctrl = new AbortController();
    services.pages.render({ path, text: answerMarkdown(text), variant: 'preview', signal: ctrl.signal }).then(
      (r) => {
        if (!ctrl.signal.aborted) setResult(r);
      },
      () => {},
    );
    return () => ctrl.abort();
  }, [services, path, text, streaming]);
  if (streaming || !result)
    return (
      <div className="ge-chat__answer ge-chat__answer--plain">
        {text}
        {streaming ? <span className="ge-chat__caret" aria-hidden="true" /> : null}
      </div>
    );
  return (
    <div className="ge-chat__answer">
      <Rendered result={result} path={path} className="ge-markdown--chat" remoteImages={NO_REMOTE_IMAGES} onCommit={(_h, el) => showLinkAddresses(el)} />
    </div>
  );
}

/** Remote images become links (they never load in the chat, FR-AI-30). */
function answerMarkdown(text: string): string {
  return text.replace(/!\[([^\]]*)\]\(\s*<?(https?:\/\/[^)\s>]+)>?([^)]*)\)/g, (_m, alt: string, url: string) => `[${alt || 'Image'} (image)](${url})`);
}

/** Links to other websites show their full address after the link text (FR-AI-30). */
function showLinkAddresses(root: HTMLElement): void {
  for (const a of root.querySelectorAll<HTMLAnchorElement>('a[href]')) {
    const href = a.getAttribute('href') ?? '';
    if (!/^(https?:|mailto:)/i.test(href) || a.dataset['address'] === href) continue;
    a.dataset['address'] = href;
    a.title = `Opens ${href} in your browser`;
    const next = a.nextElementSibling;
    if (next?.classList.contains('ge-chat__address')) next.remove();
    // A link that shows its address already (`<https://…>`, a bare URL) is not given it twice.
    const shown = (a.textContent ?? '').trim();
    if (shown === href || shown === href.replace(/^mailto:/i, '')) continue;
    const span = a.ownerDocument.createElement('span');
    span.className = 'ge-chat__address';
    span.textContent = href;
    a.after(span);
  }
}

function Notice({ notice, running }: { readonly notice: AiNoticeView; readonly running: boolean }) {
  const services = useServices();
  const chat = useObservable(services.ai.chat);
  const danger = notice.kind === 'auth' || notice.kind === 'offline' || notice.kind === 'too-long' || notice.kind === 'error' || notice.kind === 'refusal';
  const busy = notice.kind === 'busy' && running;
  const actions = (() => {
    switch (notice.kind) {
      case 'tool-limit':
      case 'token-limit':
      case 'max-tokens':
        return chat.canContinue ? (
          <>
            <Button variant="primary" size={30} hint="Press to let the agent go on with this request" onPress={() => services.ai.continue()}>
              Continue
            </Button>
            {notice.kind !== 'max-tokens' ? (
              <Button variant="link" size={30} hint="Press to change the limit in Settings" onPress={() => navigate({ screen: 'settings', section: 'ai' })}>
                Change the limit
              </Button>
            ) : null}
          </>
        ) : null;
      case 'auth':
        return (
          <Button size={30} hint="Press to open Settings › AI" onPress={() => navigate({ screen: 'settings', section: 'ai' })}>
            Open Settings
          </Button>
        );
      case 'offline':
      case 'busy':
      case 'error':
        return chat.canRetry ? (
          <Button size={30} hint="Press to send the message again" onPress={() => services.ai.retry()}>
            Try again
          </Button>
        ) : null;
      case 'too-long':
        return (
          <>
            <Button size={30} hint="Press to start a new conversation" onPress={() => services.ai.newChat()}>
              New conversation
            </Button>
            {chat.canRetry ? (
              <Button variant="link" size={30} hint="Press to send the message again" onPress={() => services.ai.retry()}>
                Try again
              </Button>
            ) : null}
          </>
        );
      case 'branch':
        // The stopped request goes again on this branch; the message is still in the conversation (sending it anew
        // would ask twice).
        return chat.canRetry ? (
          <Button size={30} hint="Press to send the message again on this branch" onPress={() => services.ai.retry()}>
            Send again
          </Button>
        ) : null;
      default:
        return null;
    }
  })();
  return (
    <div className={`ge-chat__notice${danger ? ' is-danger' : ''}`} role={danger ? 'alert' : 'status'}>
      {busy ? <Spinner size={13} label="Retrying" /> : <Icon name={danger ? 'alert-circle' : 'info'} size={15} strokeWidth={1.9} />}
      <div className="ge-chat__notice-body">
        <div className="ge-chat__notice-title">{notice.title}</div>
        <div className="ge-chat__notice-text">{notice.message}</div>
        {actions ? <div className="ge-chat__notice-actions">{actions}</div> : null}
      </div>
    </div>
  );
}

// --------------------------------------------------------------------------------------------------------- the message box

/** The efforts in the app's words (FR-AI-30); the menu lists the ones the model offers. */
const EFFORT_TEXT: Readonly<Record<Effort, { readonly name: string; readonly desc: string }>> = {
  none: { name: 'None', desc: 'Answers without thinking first, fewest tokens' },
  minimal: { name: 'Minimal', desc: 'Thinks only briefly' },
  low: { name: 'Low', desc: 'Quick answers, few tokens' },
  medium: { name: 'Medium', desc: 'Good for most edits' },
  high: { name: 'High', desc: 'Thinks longer for larger changes, uses more tokens' },
  xhigh: { name: 'Extra high', desc: 'Thinks a lot longer, for hard or wide changes' },
  max: { name: 'Max', desc: 'Thinks as long as it needs, most tokens' },
  ultra: { name: 'Ultra', desc: 'The longest thinking Codex offers, uses the most of your plan' },
};

const CHIP_ICONS: Readonly<Record<AiContextKind, IconName>> = {
  page: 'page',
  diagram: 'diagram',
  selection: 'select-dashed',
  cursor: 'text-cursor',
  shapes: 'select-dashed',
  branch: 'git-branch',
  added: 'quote',
};

/**
 * A context tag above the message box (FR-AI-30, FR-AI-44): its icon, or the x that removes it while the pointer is on
 * the tag or the x has the keyboard focus. Its hint says what it sends.
 */
function ContextTag({ chip, onRemove }: { readonly chip: AiContextChip; readonly onRemove: () => void }) {
  return (
    <span
      role="listitem"
      className={`ge-chat__chip${chip.mono ? ' is-mono' : ''}${chip.kind === 'added' ? ' is-added' : ''}`}
      title={chip.preview ?? undefined}
      data-testid={`chat-chip-${chip.kind}`}
    >
      <span className="ge-chat__chip-lead">
        <Icon name={CHIP_ICONS[chip.kind]} size={12} strokeWidth={2} className="ge-chat__chip-icon" />
        <IconButton
          icon="x"
          size={20}
          iconSize={12}
          label={chip.removeLabel}
          hint={chip.kind === 'added' ? 'Press to remove this from the message' : 'Press to leave this out of the next message'}
          onPress={onRemove}
          className="ge-chat__chip-remove"
        />
      </span>
      <span className="ge-chat__chip-label">{chip.label}</span>
    </span>
  );
}

/** The icon of a mention in the list (FR-AI-44). */
function mentionIcon(c: AiMentionCandidate): IconName {
  if (c.kind === 'section') return 'hash';
  if (c.kind === 'folder') return 'folder';
  if (isMarkdownPath(c.path)) return 'page';
  if (isDiagramPath(c.path)) return 'diagram';
  if (/\.(png|jpe?g|gif|webp|svg|avif|bmp)$/i.test(c.path)) return 'image';
  return 'file';
}

interface MentionPicker {
  readonly trigger: '@' | '#';
  readonly query: string;
  /** Where the trigger character is in the draft. */
  readonly start: number;
  readonly items: readonly AiMentionCandidate[] | null;
  /**
   * The query `items` were found for. While it is not `query` (the user typed on and the new list is still being
   * found), Enter and Tab neither choose from the old list nor send the half-typed mention.
   */
  readonly itemsFor: string | null;
  readonly active: number;
}

/** Whether the list for what is typed now is still being found (FR-AI-44). */
function mentionsLoading(p: MentionPicker): boolean {
  return p.items === null || p.itemsFor !== p.query;
}

/** A trigger in the draft whose list Esc closed, or whose mention was just chosen (FR-AI-44). */
interface ClosedTrigger {
  readonly trigger: '@' | '#';
  readonly start: number;
  /**
   * Set for the mention at the end of a message that came back (FR-AI-34): its list stays closed only while that
   * mention is unchanged; an edit of it opens the list for what is typed now. Without it (Esc, a choice) the list stays
   * closed while the caret is in that mention.
   */
  readonly query?: string;
}

/** Whether `typing` (the trigger at the caret) is the one whose list was closed. */
function isClosed(closed: ClosedTrigger | null, typing: { readonly trigger: '@' | '#'; readonly start: number; readonly query: string } | null): boolean {
  return (
    closed !== null &&
    typing !== null &&
    typing.start === closed.start &&
    typing.trigger === closed.trigger &&
    (closed.query === undefined || typing.query === closed.query)
  );
}

/**
 * The trigger a message box that mounts after messages came back keeps closed (FR-AI-34, FR-AI-44): the mention at the
 * end of the draft, while the draft is still the one they came back into. The page's chat mounts again for another
 * page, the diagram editor's when it opens; a caret put at the end there would open the list and catch the next Enter.
 */
function closedByRestore(): ClosedTrigger | null {
  const { restored, draft } = useAiUiStore.getState();
  return restored && restored.draft === draft ? restored.closed : null;
}

/**
 * The list `@` or `#` opens (FR-AI-44), above the message box: the sections of the page on screen and the files the
 * chat may read, best matches first. ↑ ↓ move, Enter or Tab chooses, Esc closes it; the message box keeps the focus.
 */
function MentionList({
  id,
  picker,
  onChoose,
  onHover,
}: {
  readonly id: string;
  readonly picker: MentionPicker;
  readonly onChoose: (c: AiMentionCandidate) => void;
  readonly onHover: (i: number) => void;
}) {
  const items = picker.items ?? [];
  // The active option stays in view while ↑ ↓ move through a long list.
  const showActive = (el: HTMLDivElement | null) => el?.scrollIntoView?.({ block: 'nearest' });
  return (
    <div
      id={id}
      role="listbox"
      tabIndex={-1}
      aria-label={picker.trigger === '#' ? 'Sections and files to mention' : 'Files and sections to mention'}
      className="ge-chat__mentions"
      data-testid="chat-mentions"
      // The message box keeps the focus while the list is used with the pointer.
      onMouseDown={(e) => e.preventDefault()}
    >
      {picker.items === null || (items.length === 0 && mentionsLoading(picker)) ? (
        <div className="ge-chat__mentions-empty">
          <Spinner size={12} label="Finding files" />
        </div>
      ) : items.length === 0 ? (
        <div className="ge-chat__mentions-empty">{picker.query ? `Nothing matches “${picker.query}”.` : 'Nothing to mention here.'}</div>
      ) : (
        items.map((c, i) => {
          const group = c.kind === 'section' ? 'Sections of this page' : 'Files';
          const prev = items[i - 1];
          const header = !prev || (prev.kind === 'section') !== (c.kind === 'section') ? group : null;
          return (
            <div key={`${c.kind}:${c.path}:${c.line ?? ''}`} role="presentation">
              {header ? (
                <div className="ge-chat__mentions-group" role="presentation">
                  {header}
                </div>
              ) : null}
              <div
                id={`${id}-${i}`}
                ref={i === picker.active ? showActive : undefined}
                role="option"
                tabIndex={-1}
                aria-selected={i === picker.active}
                className={`ge-chat__mention${i === picker.active ? ' is-active' : ''}`}
                onMouseMove={() => (i === picker.active ? undefined : onHover(i))}
                onClick={() => onChoose(c)}
                // The message box has the keyboard (↑ ↓ Enter); this is for an option that got it anyway.
                onKeyDown={(e) => {
                  if (e.key === 'Enter') onChoose(c);
                }}
                data-testid="chat-mention"
              >
                <Icon name={mentionIcon(c)} size={13} strokeWidth={1.9} />
                <span className={`ge-chat__mention-label${c.kind === 'section' ? '' : ' is-mono'}`}>{c.label}</span>
                {c.detail ? <span className="ge-chat__mention-detail">{c.detail}</span> : null}
              </div>
            </div>
          );
        })
      )}
    </div>
  );
}

function Composer({ variant }: { readonly variant: 'page' | 'diagram' }) {
  const services = useServices();
  const chat = useObservable(services.ai.chat);
  const chips = useObservable(services.ai.context);
  const modelOptions = useObservable(services.ai.models);
  const draft = useAiUiStore((s) => s.draft);
  const setDraft = useAiUiStore((s) => s.setDraft);
  const focusNonce = useAiUiStore((s) => s.focusNonce);
  const input = useRef<HTMLTextAreaElement>(null);
  const listId = useId();
  const busy = chat.status === 'running';
  useEffect(() => {
    const el = input.current;
    // Only a new request moves focus here (not every remount), and only into the message box the user can reach (the
    // page's chat under the open diagram editor is inert).
    if (!el || focusNonce <= handledFocus || el.closest('[inert], [aria-hidden="true"]')) return;
    handledFocus = focusNonce;
    el.focus();
  }, [focusNonce]);

  // A tag removed with its focused x takes the button along: the focus goes on to the next tag's x, else the previous
  // one, else the message box, instead of falling back to the page (NFR-11).
  const tagList = useRef<HTMLDivElement>(null);
  const focusAfterRemove = useRef<{ readonly index: number; readonly from: readonly AiContextChip[] } | null>(null);
  useEffect(() => {
    const pending = focusAfterRemove.current;
    if (pending === null || pending.from === chips) return;
    focusAfterRemove.current = null;
    const xs = Array.from(tagList.current?.querySelectorAll<HTMLElement>('.ge-chat__chip-remove') ?? []);
    (xs[Math.min(pending.index, xs.length - 1)] ?? input.current)?.focus();
  }, [chips]);
  const removeTag = (chip: AiContextChip, index: number) => {
    if (tagList.current?.contains(document.activeElement)) focusAfterRemove.current = { index, from: chips };
    services.ai.removeContextChip(chip.id);
  };

  // --- mentions (FR-AI-44): `@` or `#` typed at the start of a word opens the list until a space or Esc.
  const [caret, setCaret] = useState<number | null>(null);
  const [picker, setPicker] = useState<MentionPicker | null>(null);
  /**
   * The trigger Esc closed the list for, or whose mention was just chosen. It stays closed while the caret is in that
   * mention (the one at the end of a message that came back: while it is unchanged); once the caret leaves it (the
   * trigger deleted or typed over, the caret moved elsewhere), an `@` or `#` there opens the list again.
   */
  const [dismissed, setDismissed] = useState<ClosedTrigger | null>(closedByRestore);
  const typing = caret === null ? null : mentionAt(draft, caret);
  const wanted = typing && !isClosed(dismissed, typing) ? typing : null;
  const wantedKey = wanted ? `${wanted.trigger}${wanted.start}:${wanted.query}` : null;
  useEffect(() => {
    if (!wanted) {
      setPicker(null);
      return;
    }
    let live = true;
    // Typing on keeps the list on screen until the new one comes (`itemsFor` says which query it is for).
    setPicker((p) =>
      p && p.start === wanted.start && p.trigger === wanted.trigger ? { ...p, query: wanted.query } : { ...wanted, items: null, itemsFor: null, active: 0 },
    );
    const t = setTimeout(() => {
      void services.ai.mentionCandidates(wanted.query, { trigger: wanted.trigger, limit: 40 }).then(
        (items) => {
          if (live) setPicker((p) => (p && p.start === wanted.start ? { ...p, items, itemsFor: wanted.query, active: 0 } : p));
        },
        () => {
          if (live) setPicker((p) => (p ? { ...p, items: [], itemsFor: wanted.query } : p));
        },
      );
    }, 60);
    return () => {
      live = false;
      clearTimeout(t);
    };
    // `wantedKey` stands for `wanted` (a new object every render).
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wantedKey, services]);
  /** The caret moved in `text` (typing, a click, keys); a closed list's trigger the caret left opens again. */
  const moveCaret = (text: string, at: number | null) => {
    setCaret(at);
    const here = at === null ? null : mentionAt(text, at);
    setDismissed((d) => (isClosed(d, here) ? d : null));
  };
  const trackCaret = () => {
    const el = input.current;
    moveCaret(el?.value ?? draft, el?.selectionStart ?? null);
  };
  /** Where the caret goes after a choice is written into the draft (set once the textarea has the new value). */
  const pendingCaret = useRef<number | null>(null);
  useEffect(() => {
    const el = input.current;
    const at = pendingCaret.current;
    if (!el || at === null || el.value !== draft) return;
    pendingCaret.current = null;
    el.setSelectionRange(at, at);
    setCaret(at);
    // After a space the chosen mention is done with; right after the mention its list stays closed (see `choose`).
    setDismissed((d) => (isClosed(d, mentionAt(draft, at)) ? d : null));
  }, [draft]);
  // A message sent just before New conversation, a chat from Chat history or another repository opened is not sent
  // (FR-AI-34): it comes back into the draft, also when this message box shows only later (Chat history was on screen).
  // The first message box to see it takes it.
  const unsent = useObservable(services.ai.unsent);
  useEffect(() => {
    if (unsent.length) restoreUnsent(services.ai.takeUnsent());
  }, [unsent, services]);
  // Every message box on screen then puts its caret at the end, not only the one that took it: the page's chat stays
  // mounted under the diagram editor, whose own message box comes later and is the one the user writes in. A mention
  // that ends there keeps its list closed, as after a choice: a caret left inside the message that came back would open
  // the list and catch the next Enter.
  const restored = useAiUiStore((s) => s.restored);
  /** The last restore applied here; none from before this message box mounted (it starts with `closed` only, {@link closedByRestore}). */
  const appliedRestore = useRef(restored?.nonce ?? 0);
  useEffect(() => {
    if (!restored || restored.nonce <= appliedRestore.current) return;
    appliedRestore.current = restored.nonce;
    const el = input.current;
    if (el && el.value === useAiUiStore.getState().draft) el.setSelectionRange(restored.caret, restored.caret);
    else pendingCaret.current = restored.caret;
    setCaret(restored.caret);
    setDismissed(restored.closed);
    setPicker(null);
  }, [restored]);
  const choose = (c: AiMentionCandidate) => {
    const p = picker;
    const end = caret ?? draft.length;
    if (!p) return;
    const { label: _label, detail: _detail, ...mention } = c;
    const after = draft.slice(end);
    const insert = `${c.token}${after.startsWith(' ') ? '' : ' '}`;
    const next = draft.slice(0, p.start) + insert + after;
    const at = p.start + insert.length;
    useAiUiStore.getState().addMention(mention, { replacing: { from: p.start, to: end } });
    setPicker(null);
    // Chosen in front of a space that was there, the caret stays right after the mention: its list would open again
    // with the chosen path as the query, so it stays closed like after Esc.
    setDismissed({ trigger: p.trigger, start: p.start });
    if (next === draft) {
      // Chosen again as it was: no change to wait for, so the caret goes there now (a request left waiting would move
      // the caret of the next keystroke).
      input.current?.setSelectionRange(at, at);
      moveCaret(next, at);
      return;
    }
    pendingCaret.current = at;
    setDraft(next);
  };
  const pickerItems = picker?.items ?? [];
  const pickerOpen = picker !== null;

  const send = () => {
    const text = draft.trim();
    if (!text || busy) return;
    const mentions = mentionsInText(text, useAiUiStore.getState().mentions);
    services.ai.send(text, mentions.length ? { mentions } : undefined);
    setDraft('');
    setPicker(null);
    setDismissed(null);
  };
  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    send();
  };
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (pickerOpen && !e.nativeEvent.isComposing) {
      if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && pickerItems.length) {
        e.preventDefault();
        const step = e.key === 'ArrowDown' ? 1 : -1;
        setPicker((p) => (p ? { ...p, active: (p.active + step + pickerItems.length) % pickerItems.length } : p));
        return;
      }
      // While the list for what is typed now is still being found, Enter and Tab neither choose from the list of an
      // earlier query nor send the half-typed mention.
      if ((e.key === 'Enter' || e.key === 'Tab') && !e.shiftKey && mentionsLoading(picker)) {
        e.preventDefault();
        return;
      }
      if ((e.key === 'Enter' || e.key === 'Tab') && !e.shiftKey && pickerItems.length) {
        e.preventDefault();
        const c = pickerItems[picker.active] ?? pickerItems[0];
        if (c) choose(c);
        return;
      }
      if (e.key === 'Escape') {
        // Closes the list only (a running answer keeps going).
        e.preventDefault();
        e.stopPropagation();
        setDismissed({ trigger: picker.trigger, start: picker.start });
        setPicker(null);
        return;
      }
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      send();
    } else if (e.key === 'Escape' && busy) {
      e.preventDefault();
      services.ai.stop();
    }
  };
  const edits = chat.canEdit && chat.mode === 'edit';
  const current = modelOptions.find((o) => o.ref.provider === chat.model.provider && o.ref.id === chat.model.id);
  const models = modelSelectOptions(modelOptions, chat.model);
  const modelName = current?.name ?? modelDisplayName(chat.model.id);
  // The provider is named when another provider offers the same model too (D-42).
  const modelLabel = current?.shared ? `${modelName}, ${current.providerName}` : modelName;
  const os = services.app.info.os;
  return (
    <form className="ge-chat__form" aria-label="Message" onSubmit={onSubmit}>
      {chips.length ? (
        <div ref={tagList} className="ge-chat__chips" role="list" aria-label="Sent with your message">
          {chips.map((c, i) => (
            <ContextTag key={c.id} chip={c} onRemove={() => removeTag(c, i)} />
          ))}
        </div>
      ) : null}
      <div className="ge-chat__box">
        {picker ? <MentionList id={listId} picker={picker} onChoose={choose} onHover={(i) => setPicker((p) => (p ? { ...p, active: i } : p))} /> : null}
        <label htmlFor={`chat-input-${variant}`} className="ge-visually-hidden">
          Message
        </label>
        <textarea
          id={`chat-input-${variant}`}
          ref={input}
          rows={3}
          className="ge-chat__input"
          placeholder={
            !edits
              ? variant === 'diagram'
                ? 'Ask about the diagram… (@ for files)'
                : 'Ask about this page or the docs… (@ for files, # for sections)'
              : variant === 'diagram'
                ? 'Say what should change in the diagram… (@ for files)'
                : 'Ask about this page, or say what to change… (@ for files, # for sections)'
          }
          value={draft}
          onChange={(e) => {
            setDraft(e.currentTarget.value);
            moveCaret(e.currentTarget.value, e.currentTarget.selectionStart);
          }}
          onKeyDown={onKeyDown}
          onKeyUp={(e) => {
            // ↑ ↓ move in the open list instead of the text.
            if ((e.key.startsWith('Arrow') && (!pickerOpen || e.key === 'ArrowLeft' || e.key === 'ArrowRight')) || e.key === 'Home' || e.key === 'End')
              trackCaret();
          }}
          onClick={trackCaret}
          onSelect={trackCaret}
          onBlur={() => setPicker(null)}
          onFocus={trackCaret}
          aria-autocomplete="list"
          aria-controls={pickerOpen ? listId : undefined}
          aria-activedescendant={pickerOpen && pickerItems.length ? `${listId}-${picker.active}` : undefined}
          data-testid="chat-input"
        />
        <div className="ge-chat__controls">
          <ModeMenu mode={edits ? 'edit' : 'ask'} canEdit={chat.canEdit} onChange={(m) => services.ai.setChatMode(m)} />
          <Select
            aria-label={`Model: ${modelLabel}`}
            variant="ghost"
            placement="top start"
            options={models}
            selectedKey={modelKey(chat.model)}
            onSelectionChange={(k) => {
              const ref = k === null ? null : modelRefOfKey(String(k));
              if (ref) services.ai.setChatModel(ref);
            }}
            className="ge-chat__model"
            data-testid="chat-model"
          />
          {chat.effort ? <EffortMenu effort={chat.effort} efforts={chat.efforts} onChange={(e) => services.ai.setChatEffort(e)} /> : null}
          <span className="ge-grow" />
          {busy
            ? withHint(
                <AriaButton className="ge-chat__send" aria-label="Stop" onPress={() => services.ai.stop()} data-testid="chat-stop">
                  <Icon name="stop" size={12} />
                </AriaButton>,
                'Press to stop the answer (Esc). Changes made so far stay, marked.',
                'top',
              )
            : withHint(
                <AriaButton type="submit" className="ge-chat__send" aria-label="Send" isDisabled={!draft.trim()} data-testid="chat-send">
                  <Icon name="arrow-up" size={15} strokeWidth={2.2} />
                </AriaButton>,
                `Press to send (Enter). ${formatChord(os, 'Shift+Enter')} adds a line.`,
                'top',
              )}
        </div>
      </div>
    </form>
  );
}

const MODES: readonly { readonly id: AiChatMode; readonly name: string; readonly icon: IconName; readonly desc: string }[] = [
  { id: 'ask', name: 'Ask', icon: 'chat', desc: 'Reads the docs and answers. Changes nothing.' },
  { id: 'edit', name: 'Edit', icon: 'pencil', desc: 'Changes pages, diagrams and assets too, marked until you commit' },
];

/** Ask or Edit (FR-AI-30). Edit is offered only where the repository's chat access is Edit. */
function ModeMenu({ mode, canEdit, onChange }: { readonly mode: AiChatMode; readonly canEdit: boolean; readonly onChange: (m: AiChatMode) => void }) {
  const current = MODES.find((m) => m.id === mode) ?? MODES[0]!;
  return (
    <MenuTrigger>
      {withHint(
        <AriaButton className="ge-chat__mode" aria-label={`Mode: ${current.name}`} data-testid="chat-mode">
          <Icon name={current.icon} size={13} strokeWidth={2} />
          {current.name}
          <Icon name="chevron-down" size={11} strokeWidth={2.2} />
        </AriaButton>,
        canEdit ? 'Press to choose whether the agent only answers (Ask) or also changes the docs (Edit)' : 'The agent only reads in this repository',
        'top',
      )}
      <Menu
        aria-label="Mode"
        width={280}
        placement="top start"
        selectionMode="single"
        selectedKeys={[mode]}
        disabledKeys={canEdit ? [] : ['edit']}
        onAction={(k) => onChange(String(k) as AiChatMode)}
      >
        {MODES.map((m) => (
          <MenuItem
            key={m.id}
            id={m.id}
            description={m.id === 'edit' && !canEdit ? 'Not allowed in this repository. Choose Edit for the chat in Settings › AI.' : m.desc}
            leading={<span className="ge-chat__effort-check">{m.id === mode ? <Icon name="check" size={13} strokeWidth={2.4} /> : null}</span>}
          >
            {m.name}
          </MenuItem>
        ))}
      </Menu>
    </MenuTrigger>
  );
}

/** The efforts the conversation's model offers (FR-AI-30); the choice stays for that model. */
function EffortMenu({ effort, efforts, onChange }: { readonly effort: Effort; readonly efforts: readonly Effort[]; readonly onChange: (e: Effort) => void }) {
  const current = EFFORT_TEXT[effort];
  return (
    <MenuTrigger>
      {withHint(
        <AriaButton className="ge-chat__effort" aria-label={`Effort: ${current.name}`} data-testid="chat-effort">
          {current.name}
          <Icon name="chevron-down" size={11} strokeWidth={2.2} />
        </AriaButton>,
        'Press to choose how long the model thinks before it answers. The model keeps your choice.',
        'top',
      )}
      <Menu
        aria-label="Effort"
        width={280}
        placement="top start"
        selectionMode="single"
        selectedKeys={[effort]}
        onAction={(k) => onChange(String(k) as Effort)}
      >
        {efforts.map((id) => (
          <MenuItem
            key={id}
            id={id}
            description={EFFORT_TEXT[id].desc}
            leading={<span className="ge-chat__effort-check">{id === effort ? <Icon name="check" size={13} strokeWidth={2.4} /> : null}</span>}
          >
            {EFFORT_TEXT[id].name}
          </MenuItem>
        ))}
      </Menu>
    </MenuTrigger>
  );
}

// --------------------------------------------------------------------------------------------------------- history

function ChatHistory({ services, onOpen }: { readonly services: AppServices; readonly onOpen: () => void }) {
  const history = useObservable(services.ai.history);
  const chat = useObservable(services.ai.chat);
  const repo = useObservable(services.repositories.current);
  const [query, setQuery] = useState('');
  const [confirmAll, setConfirmAll] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const q = query.trim().toLowerCase();
  const shown = q ? history.filter((h) => `${h.title} ${h.where ?? ''}`.toLowerCase().includes(q)) : history;
  const groups = groupByDay(shown, services.app.info.now());
  return (
    <div className="ge-chat__history">
      <div className="ge-chat__history-top">
        <SearchField label="Search chats" placeholder="Search chats" variant="compact" value={query} onChange={setQuery} />
        <p className="ge-chat__history-note">
          Chats in <span className="ge-mono">{repo?.displayName ?? 'this repository'}</span>, kept on this computer, never in the repository.
        </p>
      </div>
      {failed ? (
        <p className="ge-chat__history-error" role="alert">
          {failed}
        </p>
      ) : null}
      <nav className="ge-chat__history-list" aria-label="Earlier chats">
        {groups.length === 0 ? <p className="ge-chat__hint">{q ? 'No chat matches.' : 'No earlier chats yet.'}</p> : null}
        {groups.map((g) => (
          <div key={g.label}>
            <div className="ge-chat__history-group">{g.label}</div>
            <ul>
              {g.items.map((c) => (
                <li key={c.id} className={c.id === chat.id ? 'is-current' : undefined}>
                  <AriaButton
                    className="ge-chat__history-item"
                    aria-current={c.id === chat.id ? 'page' : undefined}
                    onPress={() => {
                      setFailed(null);
                      void services.ai.openChat(c.id).then(onOpen, (err: unknown) => setFailed(err instanceof Error ? err.message : String(err)));
                    }}
                  >
                    <span className="ge-chat__history-title">{c.title}</span>
                    <span className="ge-chat__history-meta">
                      {[c.where, timeLabel(c.updatedAt, services.app.info.now()), `${fmt(c.tokens)} tokens`].filter(Boolean).join(' · ')}
                    </span>
                  </AriaButton>
                  <IconButton
                    icon="trash"
                    size={28}
                    label={`Delete the chat “${c.title}”`}
                    hint="Press to delete this chat from this computer"
                    onPress={() => void services.ai.deleteChat(c.id)}
                  />
                </li>
              ))}
            </ul>
          </div>
        ))}
      </nav>
      <div className="ge-chat__history-foot">
        {confirmAll ? (
          <>
            <span>Delete every chat of this repository from this computer?</span>
            <Button size={28} variant="danger" onPress={() => void services.ai.deleteAllChats().then(() => setConfirmAll(false))}>
              Delete all
            </Button>
            <Button size={28} onPress={() => setConfirmAll(false)}>
              Cancel
            </Button>
          </>
        ) : (
          <Button
            variant="link"
            size={28}
            isDisabled={history.length === 0}
            hint="Press to delete every chat of this repository from this computer"
            onPress={() => setConfirmAll(true)}
          >
            Delete all chats in this repository…
          </Button>
        )}
      </div>
    </div>
  );
}

function groupByDay(list: readonly AiChatSummary[], now: Date): { label: string; items: AiChatSummary[] }[] {
  const day = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const today = day(now);
  const out: { label: string; items: AiChatSummary[] }[] = [];
  for (const c of list) {
    const t = day(new Date(c.updatedAt));
    const diff = Math.round((today - t) / 86_400_000);
    const label = diff <= 0 ? 'Today' : diff === 1 ? 'Yesterday' : diff < 7 ? 'Last 7 days' : 'Older';
    let g = out.find((x) => x.label === label);
    if (!g) out.push((g = { label, items: [] }));
    g.items.push(c);
  }
  return out;
}

function timeLabel(iso: string, now: Date): string {
  const d = new Date(iso);
  const sameDay = d.toDateString() === now.toDateString();
  return sameDay ? d.toLocaleTimeString('en-GB', { hour: '2-digit', minute: '2-digit' }) : d.toLocaleDateString('en-US', { month: 'short', day: 'numeric' });
}
