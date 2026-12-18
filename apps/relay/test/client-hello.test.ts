import { describe, expect, it } from 'vitest';

import { checkClientHello, HandshakeGate, MAX_FIRST_RECORD } from '../src/client-hello';
import { clientHello, serverHello, type ClientHelloParts } from './helpers';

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

/** Every ClientHello in the clear is checked, also the second one after a HelloRetryRequest (F58 review). */
describe('HandshakeGate', () => {
  const ccs = Uint8Array.from([0x14, 3, 3, 0, 1, 1]);
  const bytes = (out: Uint8Array[] | 'refused') => (out === 'refused' ? 'refused' : out.reduce((n, b) => n + b.length, 0));

  it('forwards the first ClientHello, holds what follows until the server answers, then only forwards', () => {
    const gate = new HandshakeGate('gitlab.com');
    const hello = clientHello({ names: ['gitlab.com'] });
    expect(bytes(gate.fromClient(hello.subarray(0, 10)))).toBe(0);
    expect(bytes(gate.fromClient(Uint8Array.from([...hello.subarray(10), 0x17, 3, 3])))).toBe(hello.length);
    // Held: three bytes sent before the server answered.
    expect(bytes(gate.fromServer(serverHello(false).subarray(0, 20)))).toBe(0);
    expect(bytes(gate.fromServer(serverHello(false).subarray(20)))).toBe(3);
    expect(gate.open).toBe(true);
    expect(bytes(gate.fromClient(new Uint8Array(100)))).toBe(100);
  });

  it('checks the second ClientHello after a HelloRetryRequest, after an optional change_cipher_spec', () => {
    const ok = new HandshakeGate('gitlab.com');
    ok.fromClient(clientHello({ names: ['gitlab.com'] }));
    expect(bytes(ok.fromServer(serverHello(true)))).toBe(0);
    const second = clientHello({ names: ['gitlab.com'] });
    expect(bytes(ok.fromClient(Uint8Array.from([...ccs, ...second])))).toBe(ccs.length + second.length);
    expect(ok.open).toBe(true);

    const other = new HandshakeGate('gitlab.com');
    other.fromClient(clientHello({ names: ['gitlab.com'] }));
    other.fromServer(serverHello(true));
    expect(other.fromClient(Uint8Array.from([...ccs, ...clientHello({ names: ['example.com'] })]))).toBe('refused');
  });

  it('refuses a second ClientHello sent ahead, before the HelloRetryRequest arrived', () => {
    const gate = new HandshakeGate('gitlab.com');
    const first = clientHello({ names: ['gitlab.com'] });
    expect(bytes(gate.fromClient(Uint8Array.from([...first, ...clientHello({ names: ['example.com'] })])))).toBe(first.length);
    expect(gate.fromServer(serverHello(true))).toBe('refused');
  });

  it('refuses a server that speaks first, or whose first record is not a whole ServerHello prefix', () => {
    const early = new HandshakeGate('gitlab.com');
    expect(early.fromServer(serverHello(false))).toBe('refused');

    const short = new HandshakeGate('gitlab.com');
    short.fromClient(clientHello({ names: ['gitlab.com'] }));
    // A HelloRetryRequest split into small records.
    expect(short.fromServer(Uint8Array.from([0x16, 3, 3, 0, 10, 2, 0, 0, 70, 3, 3, 0, 0, 0, 0]))).toBe('refused');

    const data = new HandshakeGate('gitlab.com');
    data.fromClient(clientHello({ names: ['gitlab.com'] }));
    expect(data.fromServer(Uint8Array.from([0x17, 3, 3, 0, 40, ...new Uint8Array(40)]))).toBe('refused');
  });

  // Round 3 review, R3-3: any alert used to open the gate, so after a warning (the handshake goes on) a second
  // ClientHello for another site passed unchecked.
  const warning = Uint8Array.from([0x15, 3, 3, 0, 2, 1, 112]); // unrecognized_name
  const fatal = Uint8Array.from([0x15, 3, 3, 0, 2, 2, 40]); // handshake_failure

  it('skips a warning alert and still checks the second ClientHello after a HelloRetryRequest', () => {
    const gate = new HandshakeGate('gitlab.com');
    gate.fromClient(clientHello({ names: ['gitlab.com'] }));
    expect(gate.fromServer(warning)).toEqual([]);
    expect(gate.open).toBe(false);
    expect(gate.fromServer(serverHello(true))).toEqual([]);
    expect(gate.fromClient(clientHello({ names: ['example.com'] }))).toBe('refused');

    // In one chunk with the HelloRetryRequest, and for the opened host: the second hello goes on.
    const same = new HandshakeGate('gitlab.com');
    same.fromClient(clientHello({ names: ['gitlab.com'] }));
    expect(same.fromServer(Uint8Array.from([...warning, ...serverHello(true)]))).toEqual([]);
    const second = clientHello({ names: ['gitlab.com'] });
    expect(bytes(same.fromClient(second))).toBe(second.length);
    expect(same.open).toBe(true);
  });

  it('opens on the ServerHello after a warning alert, however the bytes are split', () => {
    const stream = Uint8Array.from([...warning, ...serverHello(false)]);
    // Up to one byte before the ServerHello's random is complete (7 bytes of alert, 43 of hello).
    for (const cut of [1, 5, 6, 7, 12, 49]) {
      const gate = new HandshakeGate('gitlab.com');
      const hello = clientHello({ names: ['gitlab.com'] });
      gate.fromClient(Uint8Array.from([...hello, 0x17, 3, 3]));
      expect(bytes(gate.fromServer(stream.subarray(0, cut)))).toBe(0);
      expect(gate.open).toBe(false);
      // The three bytes the client sent early are released with the ServerHello.
      expect(bytes(gate.fromServer(stream.subarray(cut)))).toBe(3);
      expect(gate.open).toBe(true);
    }
  });

  it('forwards nothing more to the server after a fatal alert', () => {
    const gate = new HandshakeGate('gitlab.com');
    const hello = clientHello({ names: ['gitlab.com'] });
    gate.fromClient(Uint8Array.from([...hello, 0x17, 3, 3]));
    expect(gate.fromServer(fatal)).toEqual([]);
    expect(gate.open).toBe(false);
    // Neither what was held nor a ClientHello for another site, whatever the server sends next.
    expect(gate.fromServer(serverHello(true))).toEqual([]);
    expect(gate.fromClient(clientHello({ names: ['example.com'] }))).toEqual([]);
    expect(gate.fromClient(new Uint8Array(MAX_FIRST_RECORD + 2048))).toEqual([]);
    expect(gate.open).toBe(false);
  });

  it('refuses an alert record that is not two bytes, and more warnings than a handshake has', () => {
    const long = new HandshakeGate('gitlab.com');
    long.fromClient(clientHello({ names: ['gitlab.com'] }));
    expect(long.fromServer(Uint8Array.from([0x15, 3, 3, 0, 3, 1, 112, 0]))).toBe('refused');

    const short = new HandshakeGate('gitlab.com');
    short.fromClient(clientHello({ names: ['gitlab.com'] }));
    expect(short.fromServer(Uint8Array.from([0x15, 3, 3, 0, 1, 1]))).toBe('refused');

    const many = new HandshakeGate('gitlab.com');
    many.fromClient(clientHello({ names: ['gitlab.com'] }));
    for (let i = 0; i < 4; i++) expect(many.fromServer(warning)).toEqual([]);
    expect(many.fromServer(warning)).toBe('refused');
  });

  it('refuses more held bytes than one record and some slack', () => {
    const gate = new HandshakeGate('gitlab.com');
    gate.fromClient(clientHello({ names: ['gitlab.com'] }));
    expect(gate.fromClient(new Uint8Array(MAX_FIRST_RECORD + 2048))).toBe('refused');
  });
});
