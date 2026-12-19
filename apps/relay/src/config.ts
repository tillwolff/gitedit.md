import { DEFAULT_ALLOWED_HOSTS, type RelayOptions } from './relay';

/**
 * The relay's settings from environment variables (Docker, Railway, self-hosting):
 * - `RELAY_ALLOWED_ORIGINS` (required): comma-separated page origins, such as `https://app.gitedit.md`.
 * - `RELAY_ALLOWED_HOSTS`: git hosts; default github.com, gitlab.com, bitbucket.org, dev.azure.com, codeberg.org.
 * - `RELAY_PRIVATE_HOSTS`: hosts that may resolve to private addresses (a company's own git server). Each must also be
 *   in `RELAY_ALLOWED_HOSTS`, and setting `RELAY_ALLOWED_HOSTS` replaces the default list, so name github.com and the
 *   other public hosts again if they should stay reachable. Loopback, link-local and multicast addresses stay refused.
 * - `RELAY_PRIVATE_LOOPBACK=1`: private hosts may resolve to loopback (a relay on the git server's own machine).
 * - `RELAY_DENIED_CLIENTS`: client build prefixes to refuse (known TLS bugs).
 * - `RELAY_CLIENT_ADDRESS_HEADER`: the request header a proxy in front of the relay sets to the client's address
 *   (Railway: `x-real-ip`). Connections without exactly one such header holding one IP address are refused. Only for
 *   a header the proxy overwrites when the client sends its own, or clients choose their address.
 * - `RELAY_TRUST_PROXY=1`: take the client address from the last `X-Forwarded-For` entry instead, behind a proxy that
 *   appends the address it saw (nginx); connections without a readable entry are refused. Set one of the two, never
 *   both: every limit is per client address, so with the wrong one all clients share a limit or choose their own.
 * - `RELAY_PER_MINUTE`, `RELAY_PER_HOUR`, `RELAY_MAX_CONCURRENT`, `RELAY_MAX_CONNECTIONS`, `RELAY_MAX_BYTES`,
 *   `RELAY_MAX_DURATION_MS`, `RELAY_MAX_REFUSING`.
 * - `RELAY_BYTES_PER_HOUR`: bytes per client address per hour, all its connections together (default 10 GiB); over
 *   it each connection ends at its next byte.
 * - `RELAY_SUBNET_PER_MINUTE`, `RELAY_SUBNET_PER_HOUR`, `RELAY_SUBNET_MAX_CONCURRENT`, `RELAY_SUBNET_BYTES_PER_HOUR`:
 *   the limits per IPv4 /24 and IPv6 /48 (default eight times the per-client ones).
 * - `RELAY_PROOF_OF_WORK_BITS`: ask every connection for a proof of work (1 to 18 bits; unset: off).
 * - `RELAY_BUSY_PROOF_OF_WORK_BITS`: the proof of work while more than half of the connections are in use (0 to 18;
 *   default 16; 0: off).
 */
export function relayOptionsFromEnv(env: Readonly<Record<string, string | undefined>>): RelayOptions {
  const list = (name: string): string[] | undefined => {
    const value = env[name]?.trim();
    if (value === undefined || value === '') return undefined;
    return value
      .split(',')
      .map((v) => v.trim())
      .filter((v) => v !== '');
  };
  const int = (name: string): number | undefined => {
    const value = env[name]?.trim();
    if (value === undefined || value === '') return undefined;
    const n = Number(value);
    if (!Number.isSafeInteger(n) || n <= 0) throw new Error(`${name} must be a positive integer`);
    return n;
  };
  const bits = (name: string): number | undefined => {
    const value = env[name]?.trim();
    if (value === undefined || value === '') return undefined;
    const n = Number(value);
    if (!Number.isInteger(n) || n < 0 || n > 18) throw new Error(`${name} must be an integer from 0 to 18`);
    return n;
  };
  const header = (name: string): string | undefined => {
    const value = env[name]?.trim().toLowerCase();
    if (value === undefined || value === '') return undefined;
    if (!/^[a-z0-9-]+$/.test(value)) throw new Error(`${name} must be a header name, such as x-real-ip`);
    if (env.RELAY_TRUST_PROXY === '1') throw new Error(`Set ${name} or RELAY_TRUST_PROXY=1, not both`);
    return value;
  };
  const allowedOrigins = list('RELAY_ALLOWED_ORIGINS');
  if (allowedOrigins === undefined) throw new Error('RELAY_ALLOWED_ORIGINS is required (the web app origins, comma-separated)');
  return {
    allowedOrigins,
    allowedHosts: list('RELAY_ALLOWED_HOSTS') ?? DEFAULT_ALLOWED_HOSTS,
    privateHosts: list('RELAY_PRIVATE_HOSTS') ?? [],
    allowLoopback: env.RELAY_PRIVATE_LOOPBACK === '1',
    deniedClients: list('RELAY_DENIED_CLIENTS') ?? [],
    trustProxy: env.RELAY_TRUST_PROXY === '1',
    clientAddressHeader: header('RELAY_CLIENT_ADDRESS_HEADER'),
    perMinute: int('RELAY_PER_MINUTE'),
    perHour: int('RELAY_PER_HOUR'),
    maxConcurrent: int('RELAY_MAX_CONCURRENT'),
    bytesPerHour: int('RELAY_BYTES_PER_HOUR'),
    maxConnections: int('RELAY_MAX_CONNECTIONS'),
    maxBytes: int('RELAY_MAX_BYTES'),
    maxDurationMs: int('RELAY_MAX_DURATION_MS'),
    maxRefusing: int('RELAY_MAX_REFUSING'),
    subnet: {
      perMinute: int('RELAY_SUBNET_PER_MINUTE'),
      perHour: int('RELAY_SUBNET_PER_HOUR'),
      maxConcurrent: int('RELAY_SUBNET_MAX_CONCURRENT'),
      bytesPerHour: int('RELAY_SUBNET_BYTES_PER_HOUR'),
    },
    proofOfWorkBits: int('RELAY_PROOF_OF_WORK_BITS'),
    busyProofOfWorkBits: bits('RELAY_BUSY_PROOF_OF_WORK_BITS'),
  };
}
