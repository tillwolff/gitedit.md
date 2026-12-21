import { lookup } from 'node:dns/promises';
import { isIPv4, isIPv6 } from 'node:net';

/**
 * Which destinations the external link check may contact (FR-CHECK-11): public internet addresses only. A repository
 * the user turned the check on for must not be able to make the host send requests to this computer, the local
 * network or the cloud metadata service (`http://192.168.0.1/cgi-bin/reboot`, `http://169.254.169.254/…`), directly or
 * through a redirect. `checks-host.ts` asks these questions before every request, for the link and every redirect.
 *
 * Not public:
 * - IPv4: `0.0.0.0/8`, `10/8`, `100.64/10` (carrier-grade NAT), `127/8`, `169.254/16` (link-local, cloud metadata),
 *   `172.16/12`, `192.0.0/24`, the documentation and benchmarking ranges (`192.0.2/24`, `198.18/15`, `198.51.100/24`,
 *   `203.0.113/24`), `192.168/16`, multicast `224/4` and everything from `240/4` up (`255.255.255.255`).
 * - IPv6: everything outside global unicast `2000::/3` (`::`, `::1`, `fc00::/7`, `fe80::/10`, `ff00::/8`, …), and in it
 *   the documentation, benchmarking and ORCHID ranges. Addresses that carry an IPv4 address (IPv4-mapped
 *   `::ffff:a.b.c.d`, NAT64 `64:ff9b::a.b.c.d`, 6to4 `2002:aabb:ccdd::`) are judged by that IPv4 address.
 * - The names `localhost` and `*.localhost` (RFC 6761), with or without trailing dots.
 */

/** Every address of `hostname` from Node's `dns.lookup` (the system resolver Node's `fetch` connects with). */
export async function lookupAddresses(hostname: string): Promise<readonly string[]> {
  return (await lookup(hostname, { all: true, verbatim: true })).map((a) => a.address);
}

/** `localhost` and its subdomains (RFC 6761: always this computer), with or without trailing dots. */
export function isLocalhostName(hostname: string): boolean {
  const h = hostname.toLowerCase().replace(/\.+$/, '');
  return h === 'localhost' || h.endsWith('.localhost');
}

/** The address of a URL hostname that is an IP literal (IPv6 without its brackets), else `null` (a DNS name). */
export function addressLiteral(hostname: string): string | null {
  const h = hostname.startsWith('[') && hostname.endsWith(']') ? hostname.slice(1, -1) : hostname;
  return isIPv4(h) || isIPv6(h) ? h : null;
}

/** Whether `address` (IPv4 or IPv6, as resolvers print them) is a public internet address. Unparsable → `false`. */
export function isPublicAddress(address: string): boolean {
  const v4 = parseIPv4(address);
  if (v4 !== null) return isPublicIPv4(v4);
  const v6 = parseIPv6(address);
  return v6 !== null && isPublicIPv6(v6);
}

/** IPv4 ranges that are not reachable on the public internet (IANA special-purpose registry, multicast, reserved). */
const NOT_PUBLIC_V4: readonly (readonly [string, number])[] = [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.0.2.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['198.51.100.0', 24],
  ['203.0.113.0', 24],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
];
const NOT_PUBLIC_V4_MASKS = NOT_PUBLIC_V4.map(([base, bits]) => {
  const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
  return { net: (parseIPv4(base)! & mask) >>> 0, mask };
});

function isPublicIPv4(ip: number): boolean {
  return !NOT_PUBLIC_V4_MASKS.some(({ net, mask }) => (ip & mask) >>> 0 === net);
}

function isPublicIPv6(g: readonly number[]): boolean {
  const [a, b, c, d, e, f, hi, lo] = g as [number, number, number, number, number, number, number, number];
  const embedded = (x: number, y: number) => isPublicIPv4(((x << 16) | y) >>> 0);
  // ::ffff:a.b.c.d (IPv4-mapped): a dual-stack socket connects to the IPv4 address.
  if (a === 0 && b === 0 && c === 0 && d === 0 && e === 0 && f === 0xffff) return embedded(hi, lo);
  // 64:ff9b::a.b.c.d (NAT64, RFC 6052): IPv6-only networks reach every IPv4 site this way.
  if (a === 0x64 && b === 0xff9b && c === 0 && d === 0 && e === 0 && f === 0) return embedded(hi, lo);
  // 2002:aabb:ccdd::/48 (6to4): relayed to the IPv4 address aa.bb.cc.dd.
  if (a === 0x2002) return embedded(b, c);
  // Global unicast only: ::/8 (unspecified, loopback, IPv4-compatible), 64:ff9b:1::/48, 100::/64, fc00::/7,
  // fe80::/10, fec0::/10, ff00::/8 and the rest of the reserved space are not.
  if ((a & 0xe000) !== 0x2000) return false;
  if (a === 0x2001 && b === 0x0db8) return false; // documentation
  if (a === 0x2001 && b === 0x0002 && c === 0) return false; // benchmarking
  if (a === 0x2001 && ((b & 0xfff0) === 0x0010 || (b & 0xfff0) === 0x0020)) return false; // ORCHID 2001:10::/28, 2001:20::/28
  if (a === 0x3fff && b >>> 12 === 0) return false; // documentation 3fff::/20
  return true;
}

function parseIPv4(s: string): number | null {
  if (!isIPv4(s)) return null;
  const parts = s.split('.').map(Number);
  if (parts.length !== 4 || parts.some((p) => !Number.isInteger(p) || p < 0 || p > 255)) return null;
  return ((parts[0]! << 24) | (parts[1]! << 16) | (parts[2]! << 8) | parts[3]!) >>> 0;
}

/** Eight 16-bit groups, or `null`. A zone (`fe80::1%eth0`) is dropped; a dotted IPv4 tail becomes two groups. */
function parseIPv6(input: string): number[] | null {
  const zone = input.indexOf('%');
  let s = zone >= 0 ? input.slice(0, zone) : input;
  if (!isIPv6(s)) return null;
  if (s.includes('.')) {
    const at = s.lastIndexOf(':');
    const v4 = parseIPv4(s.slice(at + 1));
    if (v4 === null) return null;
    s = `${s.slice(0, at + 1)}${(v4 >>> 16).toString(16)}:${(v4 & 0xffff).toString(16)}`;
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 ? (halves[1] ? halves[1].split(':') : []) : null;
  let groups: string[];
  if (tail === null) groups = head;
  else {
    const fill = 8 - head.length - tail.length;
    if (fill < 1) return null;
    groups = [...head, ...Array<string>(fill).fill('0'), ...tail];
  }
  if (groups.length !== 8 || groups.some((x) => !/^[0-9a-f]{1,4}$/i.test(x))) return null;
  return groups.map((x) => Number.parseInt(x, 16));
}
