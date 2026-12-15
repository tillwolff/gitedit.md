import { BlockList, isIP } from 'node:net';

/**
 * Which IP addresses the relay may connect to (D-60). The relay resolves the git host itself and connects only to an
 * address it resolved, so a client cannot point it at the relay's own network: loopback, private ranges, carrier-grade
 * NAT (100.64.0.0/10), link-local (cloud metadata at 169.254.169.254), unique-local IPv6 (Railway's private network is
 * `fd12::/16`, AWS's IPv6 metadata `fd00:ec2::254`), and every range that embeds an IPv4 address in IPv6 (mapped,
 * NAT64, 6to4, Teredo), whose IPv4 part could be any of the above.
 */
const blocked = new BlockList();

const IPV4_BLOCKED: readonly (readonly [string, number])[] = [
  ['0.0.0.0', 8], // "this network"
  ['10.0.0.0', 8], // private
  ['100.64.0.0', 10], // carrier-grade NAT
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local, cloud metadata
  ['172.16.0.0', 12], // private
  ['192.0.0.0', 24], // IETF protocol assignments
  ['192.0.2.0', 24], // documentation
  ['192.88.99.0', 24], // 6to4 relay anycast
  ['192.168.0.0', 16], // private
  ['198.18.0.0', 15], // benchmarking
  ['198.51.100.0', 24], // documentation
  ['203.0.113.0', 24], // documentation
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved, broadcast
];

const IPV6_BLOCKED: readonly (readonly [string, number])[] = [
  ['::', 128], // unspecified
  ['::1', 128], // loopback
  ['::', 96], // IPv4-compatible (deprecated)
  ['::ffff:0:0:0', 96], // IPv4-translated (RFC 2765)
  ['64:ff9b::', 96], // NAT64
  ['64:ff9b:1::', 48], // local-use NAT64
  ['100::', 64], // discard
  ['2001::', 23], // IETF protocol assignments, including Teredo (2001::/32)
  ['2001:db8::', 32], // documentation
  ['2002::', 16], // 6to4
  ['3fff::', 20], // documentation
  ['5f00::', 16], // segment routing
  ['fc00::', 7], // unique local (private networks, cloud metadata)
  ['fe80::', 10], // link-local
  ['fec0::', 10], // site-local (deprecated)
  ['ff00::', 8], // multicast
];

for (const [net, prefix] of IPV4_BLOCKED) blocked.addSubnet(net, prefix, 'ipv4');
for (const [net, prefix] of IPV6_BLOCKED) blocked.addSubnet(net, prefix, 'ipv6');

/** Global unicast IPv6 (2000::/3): the only IPv6 range with public hosts; everything outside it is refused (F58 review). */
const globalUnicast = new BlockList();
globalUnicast.addSubnet('2000::', 3, 'ipv6');

/**
 * What even a host listed as private never reaches (F58 review, R4): the relay's own machine (loopback, "this
 * network"), link-local (cloud metadata at 169.254.169.254, fe80::/10), multicast and broadcast, and the IPv6 ranges
 * that embed an IPv4 address. Private ranges (10/8, 172.16/12, 192.168/16, 100.64/10, fc00::/7) stay reachable for them.
 */
const neverReached = new BlockList();
for (const [net, prefix] of [
  ['0.0.0.0', 8],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  neverReached.addSubnet(net, prefix, 'ipv4');
}
for (const [net, prefix] of [
  ['::', 128],
  ['::1', 128],
  ['::', 96],
  ['::ffff:0:0:0', 96],
  ['64:ff9b::', 96],
  ['64:ff9b:1::', 48],
  ['2001::', 32],
  ['2002::', 16],
  ['fe80::', 10],
  ['fec0::', 10],
  ['ff00::', 8],
] as const) {
  neverReached.addSubnet(net, prefix, 'ipv6');
}
const loopback = new BlockList();
loopback.addSubnet('127.0.0.0', 8, 'ipv4');
loopback.addAddress('::1', 'ipv6');

/** The IPv4 address inside an IPv4-mapped IPv6 address (`::ffff:10.0.0.1`, `::ffff:a00:1`), or `undefined`. */
export function mappedIPv4(address: string): string | undefined {
  const lower = address.toLowerCase();
  const dotted = /^(?:0{0,4}:){0,5}:?ffff:(\d+\.\d+\.\d+\.\d+)$/.exec(lower);
  if (dotted?.[1] !== undefined) return dotted[1];
  const hex = /^(?:0{0,4}:){0,5}:?ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(lower);
  if (hex?.[1] === undefined || hex[2] === undefined) return undefined;
  const hi = Number.parseInt(hex[1], 16);
  const lo = Number.parseInt(hex[2], 16);
  return `${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`;
}

/** `true` when the relay may connect to `address` (an IP literal). Anything that is not an IP literal is refused. */
export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !blocked.check(address, 'ipv4');
  if (family === 6) {
    // IPv4-mapped addresses are refused outright: DNS has no reason to return them. (Node's BlockList would also
    // match a ::ffff:0:0/96 rule against every IPv4 address, so that range is not in the list.)
    if (mappedIPv4(address) !== undefined) return false;
    return globalUnicast.check(address, 'ipv6') && !blocked.check(address, 'ipv6');
  }
  return false;
}

/**
 * `true` when the relay may connect to `address` for a host listed as private (`RELAY_PRIVATE_HOSTS`): public and
 * private ranges, but never loopback (unless `allowLoopback`: a relay on the git server's own machine, and the tests),
 * link-local, multicast or IPv4-mapped addresses.
 */
export function isPrivateHostAddress(address: string, allowLoopback = false): boolean {
  const family = isIP(address);
  if (family === 0) return false;
  if (family === 6 && mappedIPv4(address) !== undefined) return false;
  const type = family === 4 ? 'ipv4' : 'ipv6';
  if (allowLoopback && loopback.check(address, type)) return true;
  return !neverReached.check(address, type);
}

/**
 * The rate-limit key for a client address: the address itself for IPv4, its /64 for IPv6 (one home or host). See
 * {@link subnetKey} for the second, coarser level.
 */
export function clientKey(address: string): string {
  const v4 = isIP(address) === 6 ? mappedIPv4(address) : undefined;
  if (v4 !== undefined) return v4;
  if (isIP(address) !== 6) return address;
  return `${expandIPv6(address).slice(0, 4).join(':')}::/64`;
}

/**
 * The second rate-limit level (D-60, F58 review): an IPv6 client's /48, the usual allocation of one site, so a client
 * with a whole /48 cannot multiply its limits by 65,536 /64s; an IPv4 client's /24, so a client renting a block of
 * addresses cannot multiply them by 256. `undefined` for anything that is not an IP address.
 */
export function subnetKey(address: string): string | undefined {
  const v4 = isIP(address) === 4 ? address : isIP(address) === 6 ? mappedIPv4(address) : undefined;
  if (v4 !== undefined) return `${v4.split('.').slice(0, 3).join('.')}.0/24`;
  if (isIP(address) !== 6) return undefined;
  return `${expandIPv6(address).slice(0, 3).join(':')}::/48`;
}

function expandIPv6(address: string): string[] {
  const [head = '', tail] = address.toLowerCase().split('::');
  const left = head === '' ? [] : head.split(':');
  const right = tail === undefined || tail === '' ? [] : tail.split(':');
  const missing = tail === undefined ? 0 : 8 - left.length - right.length;
  return [...left, ...Array.from({ length: missing }, () => '0'), ...right].map((g) => g.padStart(4, '0'));
}
