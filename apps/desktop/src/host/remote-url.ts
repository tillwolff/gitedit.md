/**
 * Remote URLs as the host hands them to renderers (NFR-07): an `http(s)` remote can carry a password or token in the URL
 * itself (`https://user:token@github.com/…`, `https://ghp_…@github.com/…`), which git keeps in the repository's config.
 * Renderers need the address only (the pull request link, the remote's name in the UI), never the credentials, so the
 * user info of `http(s)` URLs is left out. SSH addresses (`git@github.com:acme/docs.git`, `ssh://git@host/…`) carry a
 * user name only and stay as they are.
 */
export function withoutUrlCredentials(url: string): string {
  const m = /^(https?:\/\/)([^/?#]*@)(.*)$/is.exec(url);
  return m ? `${m[1]}${m[3]}` : url;
}
