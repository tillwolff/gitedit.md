/**
 * A remote's address as a host process hands it to the window or page that shows it (NFR-07): the desktop's host to its
 * renderers, the web app's repo worker to the page. A remote URL can carry a password or token in the URL itself
 * (`https://user:token@github.com/…`, `https://ghp_…@github.com/…`), which git keeps in the repository's config, and a
 * folder of the computer opened in the web app may have one (round 3 review, R3-6). The window needs the address only
 * (the pull request link, the remote's name in the UI), never the credentials:
 * - `http(s)` URLs lose their whole user info, since a token often stands in the user name's place. `https:\\…` and
 *   `https:/…` count too: a browser reads them as the same address.
 * - Other `scheme://` URLs (`ssh://`, `ftp://`, `git://`…) keep the user name and lose a `:password`.
 * - scp-like SSH addresses (`git@github.com:acme/docs.git`) carry a user name only and stay as they are.
 *
 * The user info ends at the last `@` before the first `/`, `?` or `#`, as git reads it. Space in front and remote
 * helper prefixes (`hg::https://…`) stay in front.
 */
export function withoutUrlCredentials(url: string): string {
  const m = /^(\s*(?:[a-z][a-z0-9+.-]*::)*)([a-z][a-z0-9+.-]*:)([\\/]+)([^\\/?#]*)@(.*)$/is.exec(url);
  if (!m) return url;
  const [, front = '', scheme = '', slashes = '', userInfo = '', rest = ''] = m;
  if (/^https?:$/i.test(scheme)) return `${front}${scheme}${slashes}${rest}`;
  if (slashes !== '//') return url;
  const colon = userInfo.indexOf(':');
  return colon === -1 ? url : `${front}${scheme}//${userInfo.slice(0, colon)}@${rest}`;
}
