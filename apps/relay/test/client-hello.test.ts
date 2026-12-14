import { describe, expect, it } from 'vitest';

import { checkClientHello, MAX_FIRST_RECORD } from '../src/client-hello';
import { clientHello, type ClientHelloParts } from './helpers';

/** The relay's check of the client's first TLS record (F58 review, R1: no proxying to other sites behind a front end). */
describe('checkClientHello', () => {
  const check = (parts: ClientHelloParts, host = 'gitlab.com') => checkClientHello(clientHello(parts), host);

  it('accepts a ClientHello that names exactly the host', () => {
    expect(check({ names: ['gitlab.com'] })).toEqual({ kind: 'ok' });
    expect(check({ names: ['GitLab.com.'] })).toEqual({ kind: 'ok' });
  });

  it('refuses another name, no name, two names and two server_name extensions', () => {
    expect(check({ names: ['example.com'] }).kind).toBe('refused');
    expect(check({ names: [] }).kind).toBe('refused');
    expect(check({ names: ['gitlab.com', 'example.com'] }).kind).toBe('refused');
    expect(check({ names: ['gitlab.com'], serverNameTwice: true }).kind).toBe('refused');
    expect(check({ names: ['gitlab.com'], noServerName: true }).kind).toBe('refused');
  });

  it('refuses an encrypted ClientHello, whose inner hello could name another site', () => {
    expect(check({ names: ['gitlab.com'], extra: [[0xfe0d, new Uint8Array(32)]] })).toEqual({ kind: 'refused', why: 'encrypted ClientHello' });
  });

  it('ignores other extensions', () => {
    expect(check({ names: ['gitlab.com'], extra: [[0x0010, new Uint8Array([0, 9, 8, ...new TextEncoder().encode('http/1.1')])]] })).toEqual({ kind: 'ok' });
  });

  it('waits for the whole first record, however it is split', () => {
    const bytes = clientHello({ names: ['gitlab.com'] });
    for (let n = 0; n < bytes.length; n++) expect(checkClientHello(bytes.subarray(0, n), 'gitlab.com')).toEqual({ kind: 'incomplete' });
    expect(checkClientHello(bytes, 'gitlab.com')).toEqual({ kind: 'ok' });
  });

  it('refuses what is not a TLS handshake record, or a ClientHello split over records', () => {
    expect(checkClientHello(new TextEncoder().encode('GET / HTTP/1.1\r\n'), 'gitlab.com').kind).toBe('refused');
    const bytes = clientHello({ names: ['gitlab.com'] });
    const split = Uint8Array.from(bytes);
    // Claim a longer handshake message than the record holds.
    split[8] = (split[8] ?? 0) + 1;
    expect(checkClientHello(split, 'gitlab.com').kind).toBe('refused');
  });

  it('refuses records longer than TLS allows, so it never waits for more than one record', () => {
    expect(checkClientHello(Uint8Array.from([0x16, 0x03, 0x01, 0x40, 0x01]), 'gitlab.com').kind).toBe('refused');
    expect(MAX_FIRST_RECORD).toBe(16_389);
  });

  it('never throws on truncated or garbled ClientHellos', () => {
    const bytes = clientHello({ names: ['gitlab.com'] });
    for (let i = 5; i < bytes.length; i++) {
      const garbled = Uint8Array.from(bytes);
      garbled[i] = (garbled[i] ?? 0) ^ 0xff;
      const result = checkClientHello(garbled, 'gitlab.com');
      expect(['ok', 'refused', 'incomplete']).toContain(result.kind);
    }
  });
});
