/**
 * Remote URLs as the host hands them to renderers (NFR-07): a remote URL can carry a password or token in the URL itself
 * (`https://user:token@github.com/…`, `https://ghp_…@github.com/…`), which git keeps in the repository's config.
 * Renderers need the address only (the pull request link, the remote's name in the UI), never the credentials:
 * - `http(s)` URLs lose their whole user info, since a token often stands in the user name's place.
 * - Other `scheme://` URLs (`ssh://`, `ftp://`, `git://`…) keep the user name and lose a `:password`.
 * - scp-like SSH addresses (`git@github.com:acme/docs.git`) carry a user name only and stay as they are.
 */
export function withoutUrlCredentials(url: string): string {
  const m = /^([a-z][a-z0-9+.-]*:\/\/)([^/?#]*)@(.*)$/is.exec(url);
  if (!m) return url;
  const [, scheme = '', userInfo = '', rest = ''] = m;
  if (/^https?:\/\/$/i.test(scheme)) return `${scheme}${rest}`;
  const colon = userInfo.indexOf(':');
  return colon === -1 ? url : `${scheme}${userInfo.slice(0, colon)}@${rest}`;
}
