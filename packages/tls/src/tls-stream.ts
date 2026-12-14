import { GitEditError } from '@gitedit/platform';

import type { ByteStream } from './http1';
import { connectRelay, type ByteTransport, type WebSocketFactory } from './relay-socket';
import { TlsClient, assertTlsLoaded, tlsBuildId } from './wasm';

/**
 * A TLS connection to a git host that runs entirely in this realm (D-60): the handshake, the certificate check against
 * the Mozilla root list and all encryption happen in rustls (WebAssembly); the relay only sees ciphertext.
 */

export interface TlsConnectOptions {
  readonly host: string;
  readonly port?: number;
  /** Opens the byte transport; defaults to the relay at {@link TlsConnectOptions.relayUrl}. */
  readonly transport?: (host: string, port: number, client: string, signal?: AbortSignal) => Promise<ByteTransport>;
  readonly relayUrl?: string;
  readonly webSocket?: WebSocketFactory;
  /** Extra trusted roots in PEM (tests; a self-hosted relay's company CA). */
  readonly extraRootsPem?: string;
  /** Trust the Mozilla root list (default `true`; tests turn it off to trust only their own CA). */
  readonly mozillaRoots?: boolean;
  readonly signal?: AbortSignal;
}

export interface TlsInfo {
  readonly protocol: string | undefined;
  readonly cipherSuite: string | undefined;
  readonly keyExchange: string | undefined;
  readonly alpn: string | undefined;
}

export interface TlsStream extends ByteStream {
  readonly info: TlsInfo;
}

/** Plaintext queued for the reader before the transport stops acknowledging (and so the relay stops sending). */
const READ_HIGH_WATER = 4 * 1024 * 1024;

function tlsError(error: unknown, host: string): GitEditError {
  const message = error instanceof Error ? error.message : String(error);
  const certificate = /certificate|UnknownIssuer|NotValidForName|Expired|BadSignature|CertNotValid/i.test(message);
  return new GitEditError(
    'NETWORK',
    certificate ? `The certificate of ${host} is not trusted, so GitEdit.md does not connect.` : `The secure connection to ${host} failed.`,
    { retryable: false, details: { reason: certificate ? 'tls-certificate' : 'tls', host, tls: message } },
  );
}

export async function connectTls(options: TlsConnectOptions): Promise<TlsStream> {
  const port = options.port ?? 443;
  assertTlsLoaded();
  const client = new TlsClient(options.host, options.extraRootsPem, options.mozillaRoots ?? true);
  const open =
    options.transport ??
    ((host: string, p: number, build: string, signal?: AbortSignal) => {
      if (options.relayUrl === undefined) throw new GitEditError('CONFIG_INVALID', 'No relay is configured.');
      return connectRelay({ relayUrl: options.relayUrl, host, port: p, client: build, webSocket: options.webSocket, signal });
    });
  let transport: ByteTransport;
  try {
    transport = await open(options.host, port, tlsBuildId(), options.signal);
  } catch (error) {
    client.free();
    throw error;
  }

  const queue: Uint8Array[] = [];
  let queued = 0;
  let pendingAck = 0;
  let failure: GitEditError | undefined;
  let eof = false;
  let freed = false;
  let wake: (() => void) | undefined;
  let handshake: { resolve: () => void; reject: (e: GitEditError) => void } | undefined;
  const notify = (): void => {
    const w = wake;
    wake = undefined;
    w?.();
  };

  const flushAck = (): void => {
    if (pendingAck > 0 && queued < READ_HIGH_WATER) {
      transport.ack(pendingAck);
      pendingAck = 0;
    }
  };

  const fail = (error: GitEditError): void => {
    if (failure !== undefined || eof || freed) return;
    failure = error;
    handshake?.reject(error);
    transport.close();
    notify();
  };

  const pump = (): void => {
    const out = client.take_ciphertext();
    if (out.length > 0) transport.send(out).catch((e: unknown) => fail(e instanceof GitEditError ? e : tlsError(e, options.host)));
  };

  transport.onData = (bytes) => {
    if (failure !== undefined || freed) return;
    try {
      client.push_ciphertext(bytes);
    } catch (error) {
      fail(tlsError(error, options.host));
      return;
    }
    pendingAck += bytes.length;
    const plain = client.take_plaintext();
    if (plain.length > 0) {
      queue.push(plain);
      queued += plain.length;
    }
    pump();
    if (!client.handshaking && handshake !== undefined) {
      handshake.resolve();
      handshake = undefined;
    }
    if (client.peer_closed) {
      eof = true;
      // close_notify before the handshake finished: nothing will complete it.
      if (handshake !== undefined) {
        handshake.reject(
          new GitEditError('NETWORK', `${options.host} closed the connection during the TLS handshake.`, { details: { reason: 'tls', host: options.host } }),
        );
        handshake = undefined;
      }
    }
    flushAck();
    notify();
  };
  transport.onClose = (error) => {
    if (error !== undefined) return fail(error);
    // After close_notify (`eof`, set when the peer closed, which also rejects a pending handshake) or our own close or a
    // failed handshake (`freed`) there is nothing left to report.
    if (eof || freed) return;
    // No close_notify: the stream was cut, by the host or by anyone in the path, during the handshake or after it.
    // Reads end with an error so that a body without a length is never taken as complete.
    fail(new GitEditError('NETWORK', `The connection to ${options.host} was cut off.`, { details: { reason: 'tls-truncated', host: options.host } }));
  };

  const handshakeDone = new Promise<void>((resolve, reject) => {
    handshake = { resolve, reject };
  });
  pump(); // ClientHello
  try {
    await handshakeDone;
  } catch (error) {
    freed = true;
    client.free();
    transport.close();
    throw error;
  }
  const info: TlsInfo = { protocol: client.protocol, cipherSuite: client.cipher_suite, keyExchange: client.key_exchange, alpn: client.alpn };

  const release = (): void => {
    if (freed) return;
    freed = true;
    client.free();
  };

  return {
    info,
    async write(bytes) {
      if (failure !== undefined) throw failure;
      if (eof || freed) throw new GitEditError('NETWORK', `${options.host} closed the connection.`, { details: { reason: 'tls' } });
      client.write_plaintext(bytes);
      const out = client.take_ciphertext();
      if (out.length > 0) await transport.send(out);
    },
    async read() {
      for (;;) {
        const next = queue.shift();
        if (next !== undefined) {
          queued -= next.length;
          flushAck();
          return next;
        }
        if (failure !== undefined) throw failure;
        if (eof) return null;
        await new Promise<void>((resolve) => {
          wake = resolve;
        });
      }
    },
    close() {
      if (freed) return;
      if (!eof && failure === undefined) {
        try {
          client.close();
          const out = client.take_ciphertext();
          if (out.length > 0) void transport.send(out).catch(() => undefined);
        } catch {
          // closing anyway
        }
      }
      eof = true;
      release();
      transport.close();
      notify();
    },
  };
}
