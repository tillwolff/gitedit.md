/**
 * A remote's address as a host process hands it to the window or page that shows it (NFR-07): the desktop's host to its
 * renderers, the web app's repo worker to the page. A remote URL can carry a password or token in the URL itself
 * (`https://user:token@github.com/…`, `https://ghp_…@github.com/…`), which git keeps in the repository's config, and a
 * folder of the computer opened in the web app may have one (round 3 review, R3-6). The window needs the address only
 * (the pull request link, the remote's name in the UI), never the credentials.
 *
 * What counts as an address with user info: a scheme as git takes one (`is_url`: a letter or digit, then letters,
 * digits, `+`, `.`, `-`), its slashes, and then everything up to the last `@` before the first `/`, `?` or `#`. That is
 * git's own reading (`credential_from_url`, `git credential fill`) and curl's, which git connects with; both end the
 * user info at the first `@`, so the last one takes at least as much. A `\` does not end it: git connects with
 * `https://DOMAIN\user:password@host/…`.
 * - `http(s)`: the slashes may be `/` or `\`, any number of them, none included, and the whole user info goes, since a
 *   token often stands in the user name's place. That covers `https://…` (git), `https:///…` (curl takes a third slash,
 *   so git connects with it) and `https:\\…`, `https:/…`, `https:…`, which git does not connect with but a browser reads
 *   as `https://…` (somebody's mistyped address still holds their token).
 * - Other schemes (`ssh://`, `ftp://`, `git://`…): exactly `//` (and `///` for `ftp(s)`, curl again); the user name stays
 *   and a `:password` goes.
 * - Everything else stays as it is: scp-like SSH addresses (`git@github.com:acme/docs.git` carries a user name only),
 *   paths (`C:\maria@work\handbook`), remote helper commands (`ext::ssh …`).
 *
 * Space in front and remote helper prefixes (`hg::https://…`) stay in front. What is handed back holds no user info by
 * any of these readings (the rule is applied until nothing changes: `https://a@/b@host` would otherwise leave `b@`).
 *
 * Not looked for: a password with a bare `?` or `#` in it (git ends the host there and finds no credentials, so such an
 * address never worked), a token in the path or query, a scheme with a tab or line break in it (a browser drops those),
 * and text before `://` that is no scheme (`git credential fill` asked by hand takes any text; git itself reads such an
 * address as a path or an SSH host).
 *
 * An address longer than {@link MAX_SHOWN_ADDRESS} is not handed on at all (`''`): nobody typed it, it cannot be
 * shown, and reading it takes time that grows with the square of its length (the pattern below, and one round for
 * each user info), which for a megabyte in a folder's git settings is minutes in the process that reads them.
 */
export function withoutUrlCredentials(url: string): string {
  if (url.length > MAX_SHOWN_ADDRESS) return '';
  for (let shown = url; ;) {
    const next = withoutUserInfo(shown);
    if (next === shown) return shown;
    shown = next;
  }
}

/**
 * The longest address {@link withoutUrlCredentials} reads, in UTF-16 units: the longest path Linux takes, and several
 * times what a browser or a git host takes for an address. Reading one of this length takes a few milliseconds.
 */
export const MAX_SHOWN_ADDRESS = 4096;

/** Git's `is_urlschemechar`: the first character may be a digit (kept for old remote helpers). */
const SCHEME = '[a-z0-9][a-z0-9+.-]*';
/**
 * Front (space, `helper::`), scheme, slashes, user info, the rest. The slashes are git's two or curl's three where that
 * leaves user info behind them, so that a `\` after them belongs to the user name (`ssh://\user:password@host`).
 */
const WITH_USER_INFO = new RegExp(String.raw`^(\s*(?:${SCHEME}::)*)(${SCHEME}:)(\/\/\/?|[\\/]*)([^/?#]*)@(.*)$`, 'is');

/** One round of {@link withoutUrlCredentials}; each round that changes the address makes it shorter. */
function withoutUserInfo(url: string): string {
  const m = WITH_USER_INFO.exec(url);
  if (!m) return url;
  const [, front = '', scheme = '', slashes = '', userInfo = '', rest = ''] = m;
  if (/^https?:$/i.test(scheme)) return `${front}${scheme}${slashes}${rest}`;
  if (slashes !== '//' && !(slashes === '///' && /^ftps?:$/i.test(scheme))) return url;
  const colon = userInfo.indexOf(':');
  return colon === -1 ? url : `${front}${scheme}${slashes}${userInfo.slice(0, colon)}@${rest}`;
}
