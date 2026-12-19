import { GitEditError, hasDotSegment, hasGitSegment, isRelPath } from '@gitedit/platform';
import type { HostMainApi } from '@gitedit/platform-electron';
import { DICTIONARY_CATALOGUE } from '@gitedit/spell/catalogue';
import { endpointOrigin } from '@gitedit/ai';

/**
 * Schema validation of every host call (IMPLEMENTATION 3.1 "schema-validated IPC with workspace path containment",
 * NFR-07). Runs as the rpc `validate` hook before a method executes:
 * - unknown methods are rejected (`UNSUPPORTED`), main-only methods are rejected on renderer/worker connections,
 * - every argument is checked against its schema (types, sizes, RelPaths are canonical and never inside `.git`),
 * - more arguments than the schema declares are rejected.
 * Whether a `repoId` is open is checked by the implementation (`NO_REPOSITORY`).
 */

type Check = (value: unknown, where: string) => void;

const MAX_STRING = 64 * 1024;
const MAX_LIST = 200_000;

function fail(code: 'INVALID_ARGUMENT' | 'OUTSIDE_WORKSPACE' | 'INVALID_PATH', message: string, details?: Record<string, unknown>): never {
  throw new GitEditError(code, message, details ? { details } : {});
}

const str: Check = (v, w) => {
  if (typeof v !== 'string' || v.length > MAX_STRING || v.includes('\0')) fail('INVALID_ARGUMENT', `${w} must be a string.`);
};
const nonEmpty: Check = (v, w) => {
  str(v, w);
  if (v === '') fail('INVALID_ARGUMENT', `${w} must not be empty.`);
};
const bool: Check = (v, w) => {
  if (typeof v !== 'boolean') fail('INVALID_ARGUMENT', `${w} must be true or false.`);
};
const int: Check = (v, w) => {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > Number.MAX_SAFE_INTEGER) fail('INVALID_ARGUMENT', `${w} must be a whole number.`);
};
const bytes: Check = (v, w) => {
  if (!(v instanceof Uint8Array)) fail('INVALID_ARGUMENT', `${w} must be bytes.`);
};
const signal: Check = (v, w) => {
  if (!(typeof AbortSignal !== 'undefined' && v instanceof AbortSignal)) fail('INVALID_ARGUMENT', `${w} must be an AbortSignal.`);
};
const any: Check = () => {};
const json: Check = (v, w) => {
  // Structured-clone already rejected functions; keep values bounded.
  if (typeof v === 'string' && v.length > 16 * 1024 * 1024) fail('INVALID_ARGUMENT', `${w} is too large.`);
};

/** `.git` (and its Windows and macOS aliases) as a path segment (`@gitedit/platform`). */
export { hasGitSegment };

/** A canonical RelPath (`''` = root) that never points into a git dir. */
const relPath: Check = (v, w) => {
  if (typeof v !== 'string' || !isRelPath(v)) fail('OUTSIDE_WORKSPACE', `${w}: "${String(v)}" is not a repository-relative path.`, { path: String(v) });
  if (hasGitSegment(v)) fail('OUTSIDE_WORKSPACE', `${w}: "${v}" is inside the git directory, which only git may change.`, { path: v });
  // `docs/.. ` is `docs/..` on Windows (F58 security review, S7).
  if (hasDotSegment(v)) fail('OUTSIDE_WORKSPACE', `${w}: "${v}" has a name Windows reads as "." or "..".`, { path: v });
};
const repoId: Check = (v, w) => {
  if (typeof v !== 'string' || !/^[a-z0-9-]{1,64}$/.test(v)) fail('INVALID_ARGUMENT', `${w} is not a repository id.`);
};
const absPath: Check = (v, w) => {
  str(v, w);
  const s = v as string;
  if (!(/^[a-zA-Z]:[\\/]/.test(s) || s.startsWith('/') || s.startsWith('\\\\'))) fail('INVALID_ARGUMENT', `${w} must be an absolute path.`);
};
/** Clone sources: HTTPS or SSH only, as the UI offers. No `file://` or local paths, no `ext::` / `fd::` remote helpers. */
const cloneUrl: Check = (v, w) => {
  nonEmpty(v, w);
  const s = v as string;
  if (!/^(?:https:\/\/|ssh:\/\/|[\w.][\w.-]*@[\w.-]+:)/i.test(s) || /[\0\r\n]/.test(s)) fail('INVALID_ARGUMENT', `${w} must be an HTTPS or SSH URL.`);
};
const rev: Check = (v, w) => {
  nonEmpty(v, w);
  if ((v as string).startsWith('-') || /[\0\n\r]/.test(v as string)) fail('INVALID_ARGUMENT', `${w} is not a revision.`);
};
const oid: Check = (v, w) => {
  if (typeof v !== 'string' || !/^[0-9a-f]{4,64}$/.test(v)) fail('INVALID_ARGUMENT', `${w} is not an object id.`);
};
const taskId: Check = (v, w) => {
  nonEmpty(v, w);
  if ((v as string).length > 256) fail('INVALID_ARGUMENT', `${w} is too long.`);
};
const key: Check = (v, w) => {
  nonEmpty(v, w);
  if ((v as string).length > 512) fail('INVALID_ARGUMENT', `${w} is too long.`);
};
const cursor: Check = (v, w) => {
  if (v !== null) str(v, w);
};
/** A finite number in `[min, max]`. */
const num =
  (min: number, max: number): Check =>
  (v, w) => {
    if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max) fail('INVALID_ARGUMENT', `${w} must be a number from ${min} to ${max}.`);
  };

/** Most URLs one external link check may carry (FR-CHECK-11), and the longest URL. */
export const MAX_LINK_URLS = 2000;
export const MAX_LINK_URL_LENGTH = 2048;

const CATALOGUE_LANGS: ReadonlySet<string> = new Set(DICTIONARY_CATALOGUE.map((d) => d.lang));
/** A language of the pinned dictionary catalogue (exact tag): the only dictionaries the host downloads or reads. */
const catalogueLang: Check = (v, w) => {
  if (typeof v !== 'string' || !CATALOGUE_LANGS.has(v)) fail('INVALID_ARGUMENT', `${w} is not a language of the dictionary catalogue.`);
};
/** Whitespace (any Unicode space) or a C0/DEL control character. */
function hasSpaceOrControl(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c <= 0x20 || c === 0x7f) return true;
  }
  return /\s/.test(s);
}
/** An absolute http(s) URL without credentials, whitespace or control characters. */
const httpUrl: Check = (v, w) => {
  if (typeof v !== 'string' || v.length > MAX_LINK_URL_LENGTH || hasSpaceOrControl(v)) fail('INVALID_ARGUMENT', `${w} must be an http(s) URL.`);
  let u: URL;
  try {
    u = new URL(v as string);
  } catch {
    fail('INVALID_ARGUMENT', `${w} must be an http(s) URL.`);
  }
  if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username !== '' || u.password !== '') fail('INVALID_ARGUMENT', `${w} must be an http(s) URL.`);
};
export const MAX_IMAGE_URL_LENGTH = 8192;
/** The address of an image to download (`downloadImage`): an http(s) URL without user info, at most 8192 characters. */
const imageUrl: Check = (v, w) => {
  if (typeof v !== 'string' || v.length > MAX_IMAGE_URL_LENGTH || hasSpaceOrControl(v)) fail('INVALID_ARGUMENT', `${w} must be an http(s) URL.`);
  let u: URL;
  try {
    u = new URL(v as string);
  } catch {
    fail('INVALID_ARGUMENT', `${w} must be an http(s) URL.`);
  }
  if ((u.protocol !== 'http:' && u.protocol !== 'https:') || u.username !== '' || u.password !== '') fail('INVALID_ARGUMENT', `${w} must be an http(s) URL.`);
};
/** `scheme://host[:port]` of an http(s) URL, as `URL.origin` writes it (the server an API key is for). */
const origin: Check = (v, w) => {
  if (typeof v !== 'string' || v.length > 2048 || endpointOrigin(v) !== v) fail('INVALID_ARGUMENT', `${w} must be the origin of an http(s) URL.`);
};
const domain: Check = (v, w) => {
  if (typeof v !== 'string' || v.length > 253 || v.includes('/') || hasSpaceOrControl(v)) fail('INVALID_ARGUMENT', `${w} must be a domain name.`);
};

const opt =
  (c: Check): Check =>
  (v, w) => {
    if (v !== undefined) c(v, w);
  };
const list =
  (c: Check, max = MAX_LIST): Check =>
  (v, w) => {
    if (!Array.isArray(v) || v.length > max) fail('INVALID_ARGUMENT', `${w} must be a list.`);
    for (let i = 0; i < v.length; i++) c(v[i], `${w}[${i}]`);
  };
const oneOf =
  (...values: readonly unknown[]): Check =>
  (v, w) => {
    if (!values.includes(v)) fail('INVALID_ARGUMENT', `${w} must be one of ${values.map(String).join(', ')}.`);
  };
/** A plain object with only the given keys (each optional unless listed in `required`). */
const obj =
  (shape: Record<string, Check>, required: readonly string[] = []): Check =>
  (v, w) => {
    if (typeof v !== 'object' || v === null || Array.isArray(v)) fail('INVALID_ARGUMENT', `${w} must be an object.`);
    const o = v as Record<string, unknown>;
    for (const k of Object.keys(o)) {
      const c = shape[k];
      if (!c) fail('INVALID_ARGUMENT', `${w}.${k} is not a known option.`);
      if (o[k] !== undefined) c(o[k], `${w}.${k}`);
    }
    for (const k of required) if (o[k] === undefined) fail('INVALID_ARGUMENT', `${w}.${k} is required.`);
  };
const optObj = (shape: Record<string, Check>, required: readonly string[] = []) => opt(obj(shape, required));

const sig = { signal };
// AI (v5): provider configuration, plain JSON objects, MCP window state.
const aiConfig = obj({ kind: oneOf('anthropic', 'openai', 'copilot', 'codex', 'claude'), endpoint: (v, w) => v === null || str(v, w), model: str }, [
  'kind',
  'endpoint',
  'model',
]);
const aiKeyProvider = oneOf('anthropic', 'openai', 'copilot');
const aiAccountProvider = oneOf('copilot', 'codex', 'claude');
const plainObject: Check = (v, w) => {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) fail('INVALID_ARGUMENT', `${w} must be an object.`);
};
const mcpState: Check = (v, w) => {
  if (v === null) return;
  obj(
    {
      repository: obj({ name: nonEmpty, absPath, docsRoots: list(str, 100) }, ['name', 'absPath', 'docsRoots']),
      access: oneOf('off', 'read', 'edit'),
      wholeRepository: bool,
      approvals: list(nonEmpty, 200),
    },
    ['repository', 'access', 'wholeRepository', 'approvals'],
  )(v, w);
};
const mcpOutcome: Check = (v, w) => {
  plainObject(v, w);
  const o = v as Record<string, unknown>;
  if ('error' in o) return obj({ error: str }, ['error'])(v, w);
  return obj({ ok: plainObject }, ['ok'])(v, w);
};
const move = obj({ from: relPath, to: relPath }, ['from', 'to']);
const resolution: Check = (v, w) => {
  if (typeof v !== 'object' || v === null) fail('INVALID_ARGUMENT', `${w} must be an object.`);
  const o = v as Record<string, unknown>;
  if ('content' in o) return obj({ content: bytes }, ['content'])(v, w);
  if ('take' in o) return obj({ take: oneOf('base', 'ours', 'theirs') }, ['take'])(v, w);
  return obj({ delete: oneOf(true) }, ['delete'])(v, w);
};
const credentialAnswer: Check = (v, w) => {
  if (typeof v !== 'object' || v === null) fail('INVALID_ARGUMENT', `${w} must be an object.`);
  const o = v as Record<string, unknown>;
  if ('value' in o) return obj({ value: str }, ['value'])(v, w);
  if ('accept' in o) return obj({ accept: bool }, ['accept'])(v, w);
  return obj({ cancel: oneOf(true) }, ['cancel'])(v, w);
};
const draft = obj(
  {
    repoId,
    path: relPath,
    baseBlobOid: (v, w) => v === null || oid(v, w),
    text: (v, w) => (typeof v === 'string' ? undefined : fail('INVALID_ARGUMENT', `${w} must be text.`)),
    selection: any,
    history: json,
    mode: oneOf('wysiwyg', 'source'),
    lastEditBy: oneOf('you', 'ai'),
    savedAt: int,
  },
  ['repoId', 'path', 'baseBlobOid', 'text', 'savedAt'],
);
const pickedFile = obj({ name: str, path: absPath, size: int, mime: str, bytes: any }, ['path']);
const logOptions = obj({
  rev,
  allRefs: bool,
  order: oneOf('date', 'topo'),
  paths: list(relPath),
  follow: bool,
  limit: int,
  cursor: str,
  grep: str,
  nameStatus: bool,
  signal,
});

/**
 * The git config keys a renderer may read (`gitConfig`). Repository and user config can hold secrets (an
 * `http.extraHeader` with a token, credentials in URLs), and the app needs only these.
 */
export const RENDERER_CONFIG_KEYS: readonly string[] = ['merge.conflictStyle'];

/** Argument schemas per method (`HostMainApi` = `HostApi` + main-only methods). */
export const HOST_SCHEMA: { readonly [K in keyof HostMainApi]: readonly Check[] } = {
  ping: [any],
  probeGit: [],
  gitProgram: [],
  useAutomaticGit: [],
  inspectFolder: [absPath],
  initRepository: [absPath, optObj({ initialBranch: nonEmpty })],
  cloneRepository: [taskId, cloneUrl, absPath, optObj(sig)],
  openRepository: [absPath],
  closeRepository: [repoId],

  fsStat: [repoId, relPath],
  fsStatMany: [repoId, list(relPath)],
  fsReadFile: [repoId, relPath, optObj(sig)],
  fsReadMany: [repoId, list(relPath), optObj({ maxBytes: int, signal })],
  fsWriteFile: [repoId, relPath, bytes, optObj({ mkdirp: bool, ifMtime: (v, w) => v === null || int(v, w) })],
  fsReadDir: [repoId, relPath],
  fsWalk: [repoId, relPath, obj({ cursor, limit: int, ignore: list(str, 1000), includeDirs: bool }, ['cursor'])],
  fsMkdir: [repoId, relPath, optObj({ recursive: bool })],
  fsRename: [repoId, relPath, relPath, optObj({ overwrite: bool })],
  fsRemove: [repoId, relPath, optObj({ recursive: bool, toTrash: bool })],
  fsTrueCase: [repoId, relPath],
  watchStart: [repoId, obj({ ignore: list(str, 1000), gitDir: bool }, ['ignore'])],
  watchStop: [nonEmpty],

  gitSnapshot: [repoId],
  gitIdentity: [repoId],
  gitOperation: [repoId],
  gitStatus: [repoId, optObj({ pathspec: list(relPath), signal })],
  gitStage: [repoId, list(relPath)],
  gitUnstage: [repoId, list(relPath)],
  gitDiscard: [repoId, list(relPath)],
  gitMove: [repoId, relPath, relPath],
  gitRecordMoves: [repoId, list(move)],
  gitIndexEntries: [repoId, obj({ prefix: relPath, cursor, limit: int }, ['cursor'])],
  gitResolve: [repoId, rev],
  gitReadBlob: [repoId, rev, relPath, optObj({ filters: bool })],
  gitReadBlobs: [repoId, list(oid), optObj(sig)],
  gitLog: [repoId, logOptions],
  gitDiffTrees: [repoId, rev, rev, optObj({ pathspec: list(relPath), renames: bool, numstat: bool, signal })],
  gitMergeBase: [repoId, rev, rev],
  gitCountCommits: [repoId, rev, rev],
  gitCommit: [
    repoId,
    taskId,
    obj({ message: str, signoff: bool, sign: (v, w) => v === 'config' || bool(v, w), amend: bool, only: list(relPath), signal }, ['message']),
  ],
  gitBranches: [repoId, optObj({ includeRemote: bool })],
  gitTags: [repoId],
  gitCreateBranch: [repoId, nonEmpty, opt(rev)],
  gitDeleteBranch: [repoId, nonEmpty, optObj({ force: bool, withUpstream: bool, removeWorktree: bool, forceWorktree: bool, signal })],
  gitCheckout: [repoId, taskId, nonEmpty, obj({ localChanges: oneOf('carry', 'stash', 'fail'), signal }, ['localChanges'])],
  gitRemotes: [repoId],
  gitFetch: [repoId, taskId, optObj({ remote: nonEmpty, prune: bool, signal })],
  gitPull: [repoId, taskId, obj({ strategy: oneOf('merge', 'rebase', 'ff-only'), remote: nonEmpty, override: bool, signal }, ['strategy'])],
  gitPush: [repoId, taskId, optObj({ remote: nonEmpty, setUpstream: bool, branch: nonEmpty, forceWithLease: bool, signal })],
  gitDeleteRemoteBranch: [repoId, taskId, nonEmpty, optObj({ signal })],
  gitStashPush: [repoId, str, optObj({ includeUntracked: bool })],
  gitStashPop: [repoId, oid],
  gitMergeTree: [repoId, rev, rev],
  gitMerge: [repoId, taskId, rev, optObj({ message: str, signal })],
  gitConflicts: [repoId],
  gitConflictMarkerSizes: [repoId, list(relPath), optObj(sig)],
  gitResolve3: [repoId, relPath, resolution],
  gitContinueOperation: [repoId, taskId, optObj({ message: str, signal })],
  gitAbortOperation: [repoId],
  gitListTree: [repoId, rev, obj({ prefix: relPath, cursor, limit: int }, ['cursor'])],
  gitConfig: [repoId, oneOf(...RENDERER_CONFIG_KEYS)],
  gitStashes: [repoId],
  gitStashApply: [repoId, oid],
  gitStashDrop: [repoId, oid],
  gitRestore: [repoId, list(relPath), obj({ source: rev, staged: bool }, ['source'])],
  gitRemoteUrl: [repoId, opt(nonEmpty)],
  gitBlame: [repoId, rev, relPath],
  gitRefresh: [repoId],
  gitPruneWorktrees: [repoId],

  taskCancel: [taskId],
  answerCredentialRequest: [nonEmpty, credentialAnswer],

  appDataGet: [key],
  appDataSet: [key, json],
  appDataDelete: [key],
  appDataKeys: [opt(str)],
  draftGet: [repoId, relPath],
  draftPut: [draft],
  draftDelete: [repoId, relPath],
  draftList: [opt(repoId)],
  readPickedFile: [pickedFile],

  dictionaryList: [],
  dictionaryInstall: [catalogueLang, taskId, opt(signal)],
  dictionaryRemove: [catalogueLang],
  dictionaryRead: [catalogueLang],
  checkExternalLinks: [
    list(httpUrl, MAX_LINK_URLS),
    obj({ ignoreDomains: list(domain, 1000), timeoutSeconds: num(1, 120), cacheHours: num(0, 24 * 365) }, ['ignoreDomains', 'timeoutSeconds', 'cacheHours']),
    taskId,
    opt(signal),
  ],

  downloadImage: [imageUrl, opt(signal)],

  aiStream: [taskId, aiConfig, plainObject, opt(signal)],
  aiModels: [aiConfig],
  aiTest: [aiConfig],
  aiKeyState: [aiKeyProvider],
  aiAccount: [aiAccountProvider],
  aiSignIn: [taskId, aiAccountProvider, opt(signal)],
  aiSignOut: [aiAccountProvider],
  aiForgetSession: [nonEmpty],
  aiListFiles: [repoId, relPath],
  aiReadFile: [repoId, relPath],
  aiCheckPath: [repoId, relPath],
  aiSearchFiles: [repoId, nonEmpty, obj({ folder: (v, w) => v === null || relPath(v, w), limit: num(1, 1000) }, ['folder', 'limit'])],
  mcpPublish: [mcpState],
  mcpAnswer: [key, bool],
  mcpDisconnect: [nonEmpty],
  mcpRespond: [key, mcpOutcome],

  readAsset: [repoId, nonEmpty, relPath],
  allowPickedFiles: [list(absPath, 1000)],
  allowRepositoryFolders: [list(absPath, 100)],
  setGitProgram: [absPath],
  aiUseKey: [aiKeyProvider, (v, w) => v === null || key(v, w), oneOf('stored', 'session'), opt((v, w) => v === null || origin(v, w))],
  githubUseAccount: [(v, w) => v === null || obj({ token: key, login: key }, ['token', 'login'])(v, w)],
};

/**
 * Methods only the Electron main process may call (grants come from main, never from a renderer; NFR-07). The git
 * program is one of them: only a file the user picked in main's dialog may become a program the host runs.
 */
export const MAIN_ONLY_METHODS: ReadonlySet<string> = new Set([
  'readAsset',
  'allowPickedFiles',
  'allowRepositoryFolders',
  'setGitProgram',
  'aiUseKey',
  'githubUseAccount',
]);

/**
 * The rpc `validate` hook. `fromMain`: the caller is the Electron main process (may call main-only methods).
 * The legacy single-argument form validates a renderer connection.
 */
export function validateHostCall(method: string, args: unknown[], o: { fromMain?: boolean } = {}): void {
  const schema = Object.prototype.hasOwnProperty.call(HOST_SCHEMA, method) ? HOST_SCHEMA[method as keyof HostMainApi] : undefined;
  if (!schema) throw new GitEditError('UNSUPPORTED', `The host has no method "${method}".`, { details: { method } });
  if (MAIN_ONLY_METHODS.has(method) && !o.fromMain)
    throw new GitEditError('PERMISSION_DENIED', `"${method}" may only be called by the main process.`, { details: { method } });
  // Trailing `undefined`s (omitted optional arguments) are fine.
  let n = args.length;
  while (n > 0 && args[n - 1] === undefined) n--;
  if (n > schema.length) throw new GitEditError('INVALID_ARGUMENT', `${method}: too many arguments.`, { details: { method } });
  for (let i = 0; i < schema.length; i++) schema[i]!(args[i], `${method} argument ${i + 1}`);
}
