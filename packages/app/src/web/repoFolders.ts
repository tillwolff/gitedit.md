/**
 * Where the web app keeps a repository it opened from an address (the web plan's phase 2, D-60): the browser's own
 * storage holds each one in a folder `/repos/<host>+<owner>+<name>` (`apps/web`'s repo worker serves `/repos/<name>`).
 * The folder name says which repository it is, so opening the same address again finds it, and the start page shows
 * the git host of each repository from it (WebStart board: `github.com` under `acme/platform`).
 *
 * Each part of the address is percent-encoded (`+` becomes `%2B`), so two addresses never share a folder. A name
 * longer than OPFS allows (255 characters) is refused rather than shortened: a shortened name could be shared by
 * two repositories, and the second would open the first one's files and push to its remote (F58 security review, S11).
 */
export const WEB_REPOS_ROOT = '/repos';

const SEPARATOR = '+';

/** The folder for the repository at `url` (an HTTPS address), or `null` when it has no host and path to name it by. */
export function webRepoFolder(url: string): string | null {
  const name = webRepoFolderName(url);
  return name !== null && name.length <= MAX_FOLDER_NAME ? `${WEB_REPOS_ROOT}/${name}` : null;
}

/** OPFS's limit for one name. */
const MAX_FOLDER_NAME = 255;

/** Whether `url` names a repository whose folder name would be longer than the browser allows. */
export function isWebRepoAddressTooLong(url: string): boolean {
  return (webRepoFolderName(url)?.length ?? 0) > MAX_FOLDER_NAME;
}

function webRepoFolderName(url: string): string | null {
  let u: URL;
  try {
    u = new URL(url.trim());
  } catch {
    return null;
  }
  const parts = u.pathname
    .replace(/\/+$/, '')
    .replace(/\.git$/i, '')
    .split('/')
    .filter((p) => p !== '');
  if (!u.host || parts.length === 0) return null;
  let decoded: string[];
  try {
    decoded = parts.map((p) => decodeURIComponent(p));
  } catch {
    decoded = parts;
  }
  return [u.host.toLowerCase(), ...decoded].map((p) => encodeURIComponent(p.normalize('NFC'))).join(SEPARATOR);
}

/** The git host of a repository folder made by {@link webRepoFolder} (`github.com`), or `null` for any other path. */
export function webRepoHost(absPath: string): string | null {
  const prefix = `${WEB_REPOS_ROOT}/`;
  if (!absPath.startsWith(prefix)) return null;
  const name = absPath.slice(prefix.length).replace(/\/$/, '');
  const at = name.indexOf(SEPARATOR);
  if (at <= 0) return null;
  try {
    return decodeURIComponent(name.slice(0, at));
  } catch {
    return null;
  }
}

/**
 * The HTTPS address of the repository a folder made by {@link webRepoFolder} holds (`https://github.com/acme/platform`),
 * or `null` for any other path and for a long address whose folder name was shortened.
 */
export function webRepoUrl(absPath: string): string | null {
  const prefix = `${WEB_REPOS_ROOT}/`;
  if (!absPath.startsWith(prefix)) return null;
  const name = absPath.slice(prefix.length).replace(/\/$/, '');
  // A shortened name (see webRepoFolder: 110 characters, the hash, the last 134) no longer holds the whole address.
  if (name.length === 254 && /^\+[0-9a-f]{8}\+$/.test(name.slice(110, 120))) return null;
  let parts: string[];
  try {
    parts = name.split(SEPARATOR).map((p) => decodeURIComponent(p));
  } catch {
    return null;
  }
  if (parts.length < 2 || parts.some((p) => p === '' || p.includes('/'))) return null;
  let url: string;
  try {
    const u = new URL(`https://${parts[0]}`);
    u.pathname = `/${parts.slice(1).join('/')}`;
    url = u.href;
  } catch {
    return null;
  }
  // Only an address that names this very folder.
  return webRepoFolder(url) === absPath.replace(/\/$/, '') ? url : null;
}

/** The HTTPS address of the same repository as an SSH address (`git@github.com:acme/platform.git`), or `null`. */
export function httpsForSsh(url: string): string | null {
  const u = url.trim();
  const scp = /^[\w.-]+@([\w.-]+):(?!\/\/)\/?(.+)$/.exec(u);
  if (scp) return `https://${scp[1]}/${scp[2]!.replace(/\/+$/, '')}`;
  const ssh = /^ssh:\/\/(?:[\w.-]+@)?([\w.-]+)(?::\d+)?\/(.+)$/i.exec(u);
  if (ssh) return `https://${ssh[1]}/${ssh[2]!.replace(/\/+$/, '')}`;
  return null;
}

const HOST_NAMES: Readonly<Record<string, string>> = {
  'github.com': 'GitHub',
  'gitlab.com': 'GitLab',
  'bitbucket.org': 'Bitbucket',
  'dev.azure.com': 'Azure DevOps',
  'codeberg.org': 'Codeberg',
};

/** The git host's name for people (`GitHub`), else its address (`git.example.com`). */
export function gitHostLabel(host: string): string {
  return HOST_NAMES[host.toLowerCase()] ?? host;
}
