import { GitEditError, ValueStore, isAllowedExternalUrl, runTask, type AccountStatus } from '@gitedit/platform';
import type {
  AboutInfo,
  AccountsService,
  AppInfoService,
  Attribution,
  GitHubAccountState,
  GitHostId,
  HostAccountState,
  GitProgramService,
  GitProgramView,
  SettingsService,
  SystemService,
  TaskService,
  UpdateService,
  UpdateView,
  UserSettings,
} from '../types';
import { appAttributions } from '../attributions';
import { normalizeAiSettings } from '../aiDefaults';
import { clampContentWidth, customContentWidth } from '../contentWidth';
import { DEFAULT_SETTINGS, SETTINGS_KEY, type RealContext } from './context';

/** App info, Help / About (versions, the git in use, the Logos board attribution), the git program (Settings > Git). */
export function createAppInfoService(ctx: RealContext): AppInfoService {
  const { deps } = ctx;
  const gitProgram = createGitProgramService(ctx);
  const updates = createUpdateService(ctx);
  return {
    info: {
      name: 'GitEdit.md',
      version: deps.version,
      os: deps.os,
      shell: deps.shell ?? 'desktop',
      capabilities: deps.capabilities,
      now: ctx.now,
    },
    theme: ctx.theme,
    async attributions(): Promise<readonly Attribution[]> {
      return appAttributions();
    },
    async about() {
      await ctx.ready();
      let git: AboutInfo['git'] = null;
      // The web app has no git program (isomorphic-git in the repo worker, D-60).
      if (deps.shell === 'web') return { versions: deps.versions ?? [], git };
      try {
        const g = (await ctx.host.remote.gitProgram()).inUse;
        if (g) git = { version: `git ${g.version} (${g.source === 'bundled' ? 'bundled' : 'system'})`, path: g.path, source: g.source, supported: g.supported };
      } catch (err) {
        if (!(err instanceof GitEditError && err.code === 'GIT_NOT_FOUND')) ctx.onError(err);
      }
      return { versions: deps.versions ?? [], git };
    },
    ...(gitProgram ? { gitProgram } : {}),
    ...(updates ? { updates } : {}),
    ...(deps.web ? { web: deps.web } : {}),
  };
}

/**
 * Settings > Updates and the status bar's "Update to …" (desktop, D-35): the updater in main. Its state arrives with
 * every change (`update-state`); answers to calls only fill the state until the first event. `undefined` without
 * `deps.updates`.
 */
function createUpdateService(ctx: RealContext): UpdateService | undefined {
  const api = ctx.deps.updates;
  if (!api) return undefined;
  const state = new ValueStore<UpdateView | null>(null);
  let evented = false;
  api.onState((s) => {
    evented = true;
    state.set(s);
  });
  const answer = (s: UpdateView) => {
    if (!evented || state.get() === null) state.set(s);
  };
  api.state().then(answer, ctx.onError);
  return {
    state,
    async check() {
      answer(await api.check());
    },
    async setAutomatic(on) {
      answer(await api.setAutomatic(on));
    },
    install: () => api.install(),
    openInstaller: () => api.openInstaller(),
  };
}

/**
 * Settings > Git (desktop): the host's git program. Choosing goes through main's native file dialog
 * (`deps.chooseGitProgram`; the host checks and keeps the file); the host tells every window about a change
 * (`git-program`). Answers that arrive after a newer one are dropped. `undefined` without `deps.chooseGitProgram`.
 */
function createGitProgramService(ctx: RealContext): GitProgramService | undefined {
  const choose = ctx.deps.chooseGitProgram;
  if (!choose) return undefined;
  const state = new ValueStore<GitProgramView | null>(null);
  let started = 0;
  let shown = 0;
  /** Shows `s` unless an answer to a later request (or a host event) is already shown. */
  const show = (request: number, s: GitProgramView) => {
    if (request < shown) return;
    shown = request;
    state.set(s);
  };
  ctx.host.on('git-program', (s) => show(++started, s));
  return {
    state,
    async refresh() {
      const request = ++started;
      await ctx.ready();
      const s = await ctx.host.remote.gitProgram();
      show(request, s);
      return s;
    },
    async choose() {
      const request = ++started;
      const s = await choose();
      if (s) show(request, s);
      return s;
    },
    async resetToAutomatic() {
      const request = ++started;
      await ctx.ready();
      const s = await ctx.host.remote.useAutomaticGit();
      show(request, s);
      return s;
    },
  };
}

/**
 * User settings (REQUIREMENTS §12 user layer) in app data; the theme also goes to main (`nativeTheme`).
 *
 * Several windows share the one stored value, each with its copy in memory: a change is merged into what is stored at
 * the time of writing (never this window's whole copy over another window's change), and a change another window
 * stored (host event `app-data-changed`) is taken over at once, keeping this window's changes still on their way.
 * `reset` also resets what main and the host keep for this computer: the git program and, with `updates`, "Check for
 * updates automatically" (D-35).
 */
export function createSettingsService(ctx: RealContext, updates?: UpdateService): SettingsService {
  const store = ctx.settings;
  /** The stored settings in this version's shape, `null` when nothing is stored. */
  const readStored = async (): Promise<UserSettings | null> => {
    const saved = await ctx.appData.get<Partial<UserSettings>>(SETTINGS_KEY);
    // Settings of versions with one AI provider become this version's first (D-42); the merge keeps them then. The page
    // width of versions with only Normal and Wide becomes its width in px, and a custom width stored before Custom was
    // kept on its own is the one Custom goes back to (#180).
    return saved && typeof saved === 'object'
      ? mergeSettings(DEFAULT_SETTINGS, {
          ...saved,
          ai: normalizeAiSettings(saved.ai),
          contentWidth: clampContentWidth(saved.contentWidth),
          contentWidthCustom: customContentWidth(saved.contentWidthCustom ?? saved.contentWidth),
        })
      : null;
  };
  /** "Images from other websites" for main's network-level backstop (B7); it waits for this before any remote image. */
  const sendRemoteImageMode = (mode: UserSettings['remoteImages']) => {
    ctx.deps.window?.setRemoteImageMode?.(mode).catch(ctx.onError);
  };
  /** Changes made in this window and not written yet (applied on top of whatever is stored). */
  const pending: Partial<UserSettings>[] = [];
  /** Shows `next` in this window; the theme goes to main when it changed. */
  const show = async (next: UserSettings) => {
    const before = store.get();
    if (JSON.stringify(next) === JSON.stringify(before)) return;
    store.set(next);
    if (next.remoteImages !== before.remoteImages) sendRemoteImageMode(next.remoteImages);
    if (next.theme !== before.theme) await ctx.deps.window?.setThemeSource?.(next.theme).catch(ctx.onError);
  };
  // Reads and writes one at a time, so a write never goes out with a value read before another write of this window.
  let queue: Promise<unknown> = Promise.resolve();
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = queue.then(fn, fn);
    queue = run.catch(() => {});
    return run;
  };
  void serial(async () => {
    try {
      await ctx.ready();
      const saved = await readStored();
      if (saved) store.set(pending.reduce(mergeSettings, saved));
      sendRemoteImageMode(store.get().remoteImages);
      await ctx.deps.window?.setThemeSource?.(store.get().theme);
    } catch (err) {
      // Main's backstop holds every remote image until it hears the setting: it gets what this window shows.
      sendRemoteImageMode(store.get().remoteImages);
      ctx.onError(err);
    }
  });
  ctx.host.on('app-data-changed', ({ key }) => {
    if (key !== SETTINGS_KEY) return;
    serial(async () => {
      const saved = await readStored();
      if (saved) await show(pending.reduce(mergeSettings, saved));
    }).catch(ctx.onError);
  });
  /** Writes this window's pending changes merged into the stored settings, and shows what is stored then. */
  const persist = () =>
    serial(async () => {
      if (pending.length === 0) return;
      const patches = pending.splice(0);
      const stored = (await readStored().catch(() => null)) ?? DEFAULT_SETTINGS;
      const next = patches.reduce(mergeSettings, stored);
      try {
        await ctx.appData.set(SETTINGS_KEY, next);
      } catch (err) {
        pending.unshift(...patches);
        throw err;
      }
      await show(pending.reduce(mergeSettings, next));
    });
  return {
    value: store,
    async update(patch) {
      const before = store.get();
      // Shown at once (a dragged width, a toggled option); written right after.
      store.set(mergeSettings(before, patch));
      pending.push(patch);
      if (store.get().remoteImages !== before.remoteImages) sendRemoteImageMode(store.get().remoteImages);
      if (patch.theme && patch.theme !== before.theme) await ctx.deps.window?.setThemeSource?.(patch.theme).catch(ctx.onError);
      await persist();
    },
    async reset() {
      pending.length = 0;
      const was = store.get().remoteImages;
      store.set(DEFAULT_SETTINGS);
      if (DEFAULT_SETTINGS.remoteImages !== was) sendRemoteImageMode(DEFAULT_SETTINGS.remoteImages);
      await ctx.deps.window?.setThemeSource?.(DEFAULT_SETTINGS.theme).catch(ctx.onError);
      await serial(() => ctx.appData.set(SETTINGS_KEY, DEFAULT_SETTINGS));
      // The git program chosen in Settings is a setting of this computer too; the host keeps it.
      if (ctx.deps.chooseGitProgram) {
        await ctx.ready();
        await ctx.host.remote.useAutomaticGit();
      }
      // So is "Check for updates automatically" (default on), which main's updater keeps.
      await updates?.setAutomatic(true);
    },
  };
}

function mergeSettings(base: UserSettings, patch: Partial<UserSettings>): UserSettings {
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined || !(k in base)) continue;
    const cur = (base as unknown as Record<string, unknown>)[k];
    out[k] = cur && typeof cur === 'object' && !Array.isArray(cur) && v && typeof v === 'object' && !Array.isArray(v) ? { ...cur, ...v } : v;
    // The AI settings keep their shape: nested values (`providers`, `model`) are checked, not merged blindly (D-42).
    if (k === 'ai') out[k] = normalizeAiSettings(out[k]);
  }
  return out as unknown as UserSettings;
}

/**
 * Git host accounts (FR-REPO-03). The token lives in main / the host (`safeStorage`) on the desktop and in the repo
 * worker on the web (D-60); the UI only sees the account state. `signIn` is the sign-in by code (GitHub's device flow):
 * the shell reports the code to enter on GitHub as the `signing-in` state, and the call ends once the user did. A
 * personal access token works too. The account is one for the whole app: a sign-in or sign-out in another window or tab
 * arrives as a change (`RealAccountsApi.onChange`), so every window shows the account git pushes with. On the web the
 * other git hosts (`RealAccountsApi.hosts`) sign in by token, and the sign-in by code can stay signed in.
 */
export function createAccountsService(ctx: RealContext): AccountsService {
  const api = ctx.deps.accounts;
  const github = new ValueStore<GitHubAccountState>(
    api ? { status: 'signed-out' } : { status: 'unavailable', reason: 'Sign-in is not available in this build.' },
  );
  const hostIds = api?.hosts ?? [];
  const signedOutHosts = Object.fromEntries(HOST_IDS.map((h) => [h, { status: 'signed-out' }])) as Record<GitHostId, HostAccountState>;
  const hosts = new ValueStore<Readonly<Record<GitHostId, HostAccountState>>>(signedOutHosts);
  const setHost = (s: AccountStatus) => {
    if (!isHostId(s.provider) || !hostIds.includes(s.provider)) return;
    hosts.set({ ...hosts.get(), [s.provider]: hostView(s) });
  };
  if (api) {
    api.onChange?.((s) => {
      if (s.provider === 'github') github.set(accountView(s));
      else setHost(s);
    });
    void api.status('github').then(
      (s) => github.set(accountView(s)),
      () => {},
    );
    for (const h of hostIds)
      void api.status(h).then(
        (s) => setHost(s),
        () => {},
      );
  }
  const service: { -readonly [K in keyof AccountsService]: AccountsService[K] } = {
    github,
    signIn() {
      return ctx.track(
        runTask('Sign in to GitHub', async ({ signal }) => {
          if (!api) throw new GitEditError('UNSUPPORTED', 'Sign-in is not available in this build.');
          const s = accountView(await api.signIn('github', { method: 'device' }, signal));
          if (s.status !== 'signed-in') throw new GitEditError('AUTH_FAILED', s.status === 'unavailable' ? s.reason : 'GitHub did not finish the sign-in.');
          github.set(s);
          return s;
        }),
      );
    },
    async signInWithToken(token) {
      if (!token.trim()) throw new GitEditError('INVALID_ARGUMENT', 'Enter a token.');
      if (!api) throw new GitEditError('UNSUPPORTED', 'Sign-in is not available in this build.');
      const s = accountView(await api.signIn('github', { method: 'pat', token: token.trim() }));
      if (s.status === 'unavailable') throw new GitEditError('AUTH_FAILED', s.reason);
      github.set(s);
      return s;
    },
    async signOut() {
      if (api) await api.signOut('github');
      github.set(api ? { status: 'signed-out' } : github.get());
    },
  };
  const setStay = api?.setStaySignedIn?.bind(api);
  if (setStay) service.setStaySignedIn = (on: boolean) => setStay(on === true);
  if (!api || hostIds.length === 0) return service;
  return {
    ...service,
    hosts,
    async signInToHost(host, token) {
      if (!hostIds.includes(host)) throw new GitEditError('UNSUPPORTED', 'Signing in to this git host is not available here.');
      if (!token.trim()) throw new GitEditError('INVALID_ARGUMENT', 'Enter a token.');
      const s = await api.signIn(host, { method: 'pat', token: token.trim() });
      setHost(s);
      return hostView(s);
    },
    async signOutOfHost(host) {
      if (!hostIds.includes(host)) return;
      await api.signOut(host);
      hosts.set({ ...hosts.get(), [host]: { status: 'signed-out' } });
    },
  };
}

const HOST_IDS: readonly GitHostId[] = ['gitlab', 'bitbucket', 'azure', 'codeberg'];
const isHostId = (v: string): v is GitHostId => (HOST_IDS as readonly string[]).includes(v);

function hostView(s: AccountStatus): HostAccountState {
  return s.state === 'signed-in' ? { status: 'signed-in', ...(s.login ? { login: s.login } : {}) } : { status: 'signed-out' };
}

function accountView(s: AccountStatus): GitHubAccountState {
  switch (s.state) {
    case 'signed-in':
      return {
        status: 'signed-in',
        login: s.login,
        ...(s.avatarUrl ? { avatarUrl: s.avatarUrl } : {}),
        method: s.method === 'pat' ? 'token' : 'browser',
        ...(s.accessUrl && isAllowedExternalUrl(s.accessUrl) ? { accessUrl: s.accessUrl } : {}),
        ...(s.staySignedIn !== undefined ? { staySignedIn: s.staySignedIn } : {}),
        ...(s.expiresAt !== undefined ? { expiresAt: s.expiresAt } : {}),
      };
    case 'signing-in':
      return {
        status: 'signing-in',
        ...(s.userCode ? { userCode: s.userCode } : {}),
        ...(s.verificationUri ? { verificationUri: s.verificationUri } : {}),
        ...(s.staySignedIn !== undefined ? { staySignedIn: s.staySignedIn } : {}),
      };
    case 'error':
      return { status: 'unavailable', reason: s.message };
    default:
      return { status: 'signed-out' };
  }
}

export function createSystemService(ctx: RealContext): SystemService {
  const { deps } = ctx;
  return {
    async openExternal(url) {
      if (!isAllowedExternalUrl(url)) throw new GitEditError('PERMISSION_DENIED', 'Only https and mailto links open outside the app.', { details: { url } });
      await deps.external.open(url);
    },
    async revealInFileManager(path) {
      if (!deps.capabilities.revealInFileManager) throw new GitEditError('UNSUPPORTED', 'This app cannot show files in the file manager.');
      const abs = ctx.absolutePath(path);
      if (!abs) throw new GitEditError('NO_REPOSITORY', 'No repository is open.');
      await deps.external.revealInFileManager(abs);
    },
    async copyText(text) {
      const clip = deps.clipboard ?? (globalThis.navigator?.clipboard as { writeText(t: string): Promise<void> } | undefined);
      if (!clip) throw new GitEditError('UNSUPPORTED', 'The clipboard is not available.');
      await clip.writeText(text);
    },
    ...(deps.window?.frame ? { windowFrame: deps.window.frame } : {}),
    ...(deps.window?.allowRemoteImages
      ? {
          allowRemoteImages: async (urls: readonly string[]) => {
            await deps.window?.allowRemoteImages?.(urls);
          },
        }
      : {}),
    ...(deps.documents ? { documents: deps.documents } : {}),
  };
}

export function createTaskService(ctx: RealContext): TaskService {
  return {
    list: ctx.taskList,
    cancel: (id) => ctx.cancelTask(id),
    dismiss(id) {
      ctx.taskList.update((l) => l.filter((t) => t.id !== id));
    },
  };
}
