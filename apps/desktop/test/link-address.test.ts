import { describe, expect, it } from 'vitest';
import { addressLiteral, isLocalhostName, isPublicAddress } from '../src/host/link-address';

/**
 * The external link check contacts public internet addresses only (FR-CHECK-11): a repository must not be able to
 * make the host request this computer, the local network or the cloud metadata service.
 */
describe('link destinations', () => {
  it.each([
    // IPv4: this network, private, carrier-grade NAT, loopback, link-local (cloud metadata), protocol assignments,
    // documentation, benchmarking, multicast, reserved, broadcast.
    '0.0.0.0',
    '0.1.2.3',
    '10.0.0.1',
    '10.255.255.255',
    '100.64.0.1',
    '100.127.255.254',
    '127.0.0.1',
    '127.0.0.2',
    '127.255.255.255',
    '169.254.169.254',
    '172.16.0.1',
    '172.31.255.255',
    '192.0.0.8',
    '192.0.2.1',
    '192.168.0.1',
    '192.168.255.255',
    '198.18.0.1',
    '198.19.255.255',
    '198.51.100.7',
    '203.0.113.9',
    '224.0.0.251',
    '239.255.255.250',
    '240.0.0.1',
    '255.255.255.255',
    // IPv6: unspecified, loopback, IPv4-compatible, IPv4-mapped private, NAT64 of a private address, local-use NAT64,
    // discard, unique local, link-local (with a zone), site-local, multicast, documentation, benchmarking, ORCHID,
    // 6to4 of a private address.
    '::',
    '::1',
    '0:0:0:0:0:0:0:1',
    '::127.0.0.1',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    '::ffff:a00:1',
    '::ffff:169.254.169.254',
    '64:ff9b::a00:1',
    '64:ff9b::7f00:1',
    '64:ff9b:1::1',
    '100::1',
    'fc00::1',
    'fd12:3456:789a::1',
    'fe80::1',
    'fe80::1%eth0',
    'febf::1',
    'fec0::1',
    'ff02::1',
    '2001:db8::1',
    '2001:2::1',
    '2001:10::1',
    '2001:2f::1',
    '3fff::1',
    '2002:c0a8:101::1',
    '2002:7f00:1::',
    // Not an address at all.
    '',
    'example.com',
    '1.2.3',
    '[::1]',
    '1.2.3.256',
  ])('%s is not public', (address) => {
    expect(isPublicAddress(address)).toBe(false);
  });

  it.each([
    '1.1.1.1',
    '8.8.8.8',
    '93.184.215.14',
    '100.63.255.255',
    '100.128.0.1',
    '172.15.255.255',
    '172.32.0.1',
    '172.66.147.243',
    '192.0.1.1',
    '192.169.0.1',
    '198.17.255.255',
    '198.20.0.1',
    '223.255.255.255',
    '2606:4700:10::6814:179a',
    '2a00:1450:4001:80b::200e',
    '2001::1',
    '2001:4860:4860::8888',
    '2001:30::1',
    '3ffe::1',
    '::ffff:8.8.8.8',
    '::ffff:808:808',
    '64:ff9b::808:808',
    '64:ff9b::8.8.8.8',
    '2002:808:808::1',
  ])('%s is public', (address) => {
    expect(isPublicAddress(address)).toBe(true);
  });

  it('every IPv4 address gets the same answer in its IPv4-mapped and NAT64 forms', () => {
    for (let i = 0; i < 4096; i++) {
      // Spread over the whole space, with every special range's edges among them.
      const n = (Math.imul(i, 0x9e3779b1) ^ (i << 20)) >>> 0;
      const v4 = [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');
      const hex = `${(n >>> 16).toString(16)}:${(n & 0xffff).toString(16)}`;
      const expected = isPublicAddress(v4);
      expect([v4, isPublicAddress(`::ffff:${v4}`), isPublicAddress(`::ffff:${hex}`), isPublicAddress(`64:ff9b::${hex}`)]).toEqual([
        v4,
        expected,
        expected,
        expected,
      ]);
    }
  });

  it('knows localhost names and address literals as URLs write them', () => {
    const local = ['localhost', 'LOCALHOST', 'localhost.', 'localhost..', 'app.localhost', 'a.b.localhost.'];
    expect(local.filter((h) => !isLocalhostName(h))).toEqual([]);
    expect(['localhost.com', 'notlocalhost', 'localhost-1', 'example.com'].filter(isLocalhostName)).toEqual([]);
    expect(addressLiteral(new URL('http://[::1]:8080/').hostname)).toBe('::1');
    expect(addressLiteral(new URL('http://0x7f.1/').hostname)).toBe('127.0.0.1');
    expect(addressLiteral(new URL('http://2130706433/').hostname)).toBe('127.0.0.1');
    expect(addressLiteral(new URL('http://[::ffff:127.0.0.1]/').hostname)).toBe('::ffff:7f00:1');
    expect(addressLiteral('example.com')).toBeNull();
    expect(addressLiteral('localhost')).toBeNull();
  });
});
