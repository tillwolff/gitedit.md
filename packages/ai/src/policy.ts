import { basename, hasGitSegment, isInside, type RelPath } from '@gitedit/platform';

/**
 * What AI may read and write in a repository (FR-AI-09, FR-AI-10, FR-AI-11). Pure decisions over repository-relative
 * paths; the tool host applies them before every file access, and the host process checks ignore rules and symbolic
 * links on top (paths are resolved there before they are read).
 */

/** The AI access level of one front end (chat or MCP) in one repository (FR-AI-09). Edit includes Read. */
export type AccessLevel = 'off' | 'read' | 'edit';

/** Who calls the tools: the in-app chat, or an MCP client by the name it reports for itself. */
export type AiCaller = { readonly kind: 'chat' } | { readonly kind: 'mcp'; readonly client: string };

/** Display name of a caller (activity log, change marks, the AI dot's hint in Changes and the page tree). */
export function callerName(caller: AiCaller): string {
  return caller.kind === 'chat' ? 'Chat' : caller.client;
}

/** The scope one request runs with. */
export interface AiScope {
  /** The docs roots of the repository (`docs`, or `''` for the repository root). */
  readonly docsRoots: readonly RelPath[];
  /** "Read the whole repository" (FR-AI-11): read access beyond the docs roots. Writes stay inside them. */
  readonly wholeRepository: boolean;
  /** The user's own never-read patterns, on top of {@link BUILT_IN_NEVER_READ}. */
  readonly neverRead: readonly string[];
}

/**
 * Files that usually hold secrets, never read even when git tracks them (FR-AI-11). A pattern without `/` matches a
 * file name at any depth; `*` matches within one path segment.
 */
export const BUILT_IN_NEVER_READ: readonly string[] = [
  '.env',
  '.env.*',
  '*.pem',
  '*.key',
  '*.p12',
  '*.pfx',
  'id_rsa*',
  'id_ed25519*',
  'id_ecdsa*',
  '.npmrc',
  '.netrc',
  '.git-credentials',
];

/** The patterns Settings shows as "always left out" (`.env` and `.env.*` read as one `.env*` chip). */
export const BUILT_IN_NEVER_READ_LABELS: readonly string[] = ['.env*', '*.pem', '*.key', '*.p12', '*.pfx', 'id_rsa*', '.npmrc', '.netrc'];

/** Agent instruction files (FR-AI-03): read as the repository's conventions, never written by AI (FR-AI-10). */
export const AGENT_FILES: readonly string[] = ['AGENTS.md', 'CLAUDE.md', 'GEMINI.md', '.cursorrules', '.github/copilot-instructions.md'];
/** Folders whose files are agent instructions (`.cursor/rules/*.mdc`). */
export const AGENT_FOLDERS: readonly RelPath[] = ['.cursor/rules'];

/** The repository's GitEdit configuration folder: readable, never writable by AI (FR-AI-10). */
export const CONFIG_FOLDER: RelPath = '.gitedit';

/**
 * `folder` itself or a path inside it, in any letter case: on Windows and macOS `.GitEdit/x` and `docs/claude.md` are
 * the very files `.gitedit/x` and `docs/CLAUDE.md`, so the protected names never depend on the case written (FR-AI-10).
 */
function insideAnyCase(path: RelPath, folder: RelPath): boolean {
  const p = path.toLowerCase();
  const f = folder.toLowerCase();
  return p === f || p.startsWith(`${f}/`);
}

/**
 * `true` for agent instruction files (at any depth for the named files, inside {@link AGENT_FOLDERS}). `anyCase`: also in
 * another letter case (what AI may not write; what it may read stays the exact names).
 */
export function isAgentFile(path: RelPath, o: { readonly anyCase?: boolean } = {}): boolean {
  const norm = o.anyCase ? (x: string) => x.toLowerCase() : (x: string) => x;
  const p = norm(path);
  if (AGENT_FILES.some((f) => norm(f) === p)) return true;
  if (['AGENTS.md', 'CLAUDE.md', 'GEMINI.md'].map(norm).includes(basename(p))) return true;
  return AGENT_FOLDERS.some((f) => (o.anyCase ? insideAnyCase(path, f) : isInside(path, f)) && p !== norm(f));
}

/**
 * `true` for `.git` and everything inside a `.git` folder at any depth (submodules, nested repositories), in any case
 * and under every name Windows or macOS also resolve to it (`.git.`, `.git `, `.git::$INDEX_ALLOCATION`, the short name
 * `GIT~1`, `.g\u200Cit`): the same segments as {@link hasGitSegment}, which guards the working tree (FR-GIT-11).
 */
export function isGitInternal(path: RelPath): boolean {
  return hasGitSegment(path);
}

/** `.gitedit` or a path inside it, in any case. */
export function isConfigPath(path: RelPath): boolean {
  return insideAnyCase(path, CONFIG_FOLDER);
}

const patternCache = new Map<string, RegExp>();

/** Compiles a never-read pattern (`*.pem`, `config/secrets.yml`, `**\/private/*`) to a matcher of whole paths. */
export function patternToRegExp(pattern: string): RegExp {
  const cached = patternCache.get(pattern);
  if (cached) return cached;
  const p = pattern.trim().replace(/\\/g, '/').replace(/^\/+/, '');
  const anchored = p.includes('/');
  let src = '';
  for (let i = 0; i < p.length; i++) {
    const c = p[i]!;
    if (c === '*') {
      if (p[i + 1] === '*') {
        // `**/` matches any number of folders, a trailing `**` anything below.
        src += p[i + 2] === '/' ? '(?:.*/)?' : '.*';
        i += p[i + 2] === '/' ? 2 : 1;
      } else src += '[^/]*';
    } else if (c === '?') src += '[^/]';
    else src += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  // A pattern also matches everything inside a folder it names (`private/` or `config`).
  const re = new RegExp(anchored ? `^${src.replace(/\/$/, '')}(?:/.*)?$` : `(?:^|/)${src.replace(/\/$/, '')}(?:/.*)?$`, 'i');
  patternCache.set(pattern, re);
  return re;
}

/** `true` when `path` matches a built-in or user never-read pattern (FR-AI-11). */
export function isNeverRead(path: RelPath, userPatterns: readonly string[] = []): boolean {
  for (const pattern of [...BUILT_IN_NEVER_READ, ...userPatterns]) {
    if (pattern.trim() === '') continue;
    if (patternToRegExp(pattern).test(path)) return true;
  }
  return false;
}

/** `true` when `path` lies in one of the docs roots (a root of `''` is the whole repository). */
export function inDocsRoots(path: RelPath, docsRoots: readonly RelPath[]): boolean {
  return docsRoots.some((root) => root === '' || isInside(path, root));
}

/** Why a path cannot be read or written, in words the agent can act on; `null` when it can. */
export type ScopeVerdict = { readonly ok: true } | { readonly ok: false; readonly reason: string };

/**
 * May AI read `path` (FR-AI-10, FR-AI-11)? Docs roots, agent files and `.gitedit/` by default; any other file only with
 * "Read the whole repository". Never `.git/` or a never-read file. Ignored files are refused by the host.
 */
export function canRead(path: RelPath, scope: AiScope): ScopeVerdict {
  if (isGitInternal(path)) return { ok: false, reason: 'Files inside .git are never read.' };
  if (isNeverRead(path, scope.neverRead)) return { ok: false, reason: `${path} may hold secrets, so AI never reads it.` };
  if (inDocsRoots(path, scope.docsRoots) || isAgentFile(path) || isInside(path, CONFIG_FOLDER) || path === CONFIG_FOLDER) return { ok: true };
  if (scope.wholeRepository) return { ok: true };
  return {
    ok: false,
    reason: `${path} is outside the docs (${describeRoots(scope.docsRoots)}). The user can allow reading the whole repository in Settings > AI.`,
  };
}

/**
 * May AI change `path` (FR-AI-10)? Only pages, diagrams and assets inside the docs roots; never `.gitedit/`, agent files,
 * `.git/` or never-read files, so an agent cannot widen its own scope or leave instructions for later agents.
 */
export function canWrite(path: RelPath, scope: AiScope): ScopeVerdict {
  if (isGitInternal(path)) return { ok: false, reason: 'Files inside .git are never changed by AI.' };
  if (isConfigPath(path)) return { ok: false, reason: 'The .gitedit folder holds GitEdit settings, which AI never changes.' };
  if (isAgentFile(path, { anyCase: true })) return { ok: false, reason: `${path} holds instructions for AI agents, which AI never changes.` };
  if (isNeverRead(path, scope.neverRead)) return { ok: false, reason: `${path} may hold secrets, so AI never changes it.` };
  if (!inDocsRoots(path, scope.docsRoots)) return { ok: false, reason: `AI changes only files in the docs (${describeRoots(scope.docsRoots)}).` };
  return { ok: true };
}

function describeRoots(roots: readonly RelPath[]): string {
  if (roots.length === 0) return 'no docs root';
  return roots.map((r) => (r === '' ? 'the repository root' : `${r}/`)).join(', ');
}
