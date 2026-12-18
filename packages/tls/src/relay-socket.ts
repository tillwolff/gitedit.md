import { GitEditError } from '@gitedit/platform';

import { RELAY_PATH_V1, parseRelayMessage, solveChallenge, type ClientToRelay, type OpenRequest, type RelayErrorCode } from './relay-protocol';

/**
 * The client end of the relay protocol (`relay-protocol.ts`, D-60): a WebSocket that, once open, carries the raw TCP
 * bytes of one connection to a git host. Implements {@link ByteTransport} for {@link connectTls}.
 */

/** Raw bytes to and from the git host, with flow control. */
export interface ByteTransport {
  /** Resolves once the bytes are handed to the network and the send buffer is below its high-water mark. */
  send(bytes: Uint8Array): Promise<void>;
  /** Called with every chunk from the host; call {@link ByteTransport.ack} once it is consumed. */
  onData: ((bytes: Uint8Array) => void) | undefined;
  /** Called once when the host closed the connection (`error` undefined) or it failed. */
  onClose: ((error?: GitEditError) => void) | undefined;
  ack(bytes: number): void;
  close(): void;
}

/** The parts of the WebSocket API used here (browsers, workers and Node 22 all have it). */
export interface WebSocketLike {
  binaryType: string;
  readonly bufferedAmount: number;
  readonly readyState: number;
  send(data: string | Uint8Array): void;
  close(code?: number, reason?: string): void;
  addEventListener(type: 'open' | 'close' | 'error' | 'message', listener: (event: { data?: unknown; code?: number }) => void): void;
}

export type WebSocketFactory = (url: string) => WebSocketLike;

export interface RelayConnectOptions {
  /** `wss://relay.gitedit.md` (the protocol path is appended). */
  readonly relayUrl: string;
  readonly host: string;
  readonly port?: number;
  /** The TLS client's `build_id()`. */
  readonly client: string;
  readonly webSocket?: WebSocketFactory;
  readonly signal?: AbortSignal;
}

const SEND_HIGH_WATER = 256 * 1024;
/**
 * The largest WebSocket frame sent to the relay (F58 review): the relay refuses frames over its `maxPayload` (256 KiB),
 * so a large request body (a push) goes out in frames of this size.
 */
export const MAX_FRAME = 64 * 1024;

function relayError(code: RelayErrorCode | 'closed' | 'unreachable'): GitEditError {
  const messages: Record<RelayErrorCode | 'closed' | 'unreachable', string> = {
    'bad-request': 'The relay refused the request.',
    'origin-not-allowed': 'The relay does not accept connections from this page.',
    'host-not-allowed': 'GitEdit.md on the web cannot connect to this git host.',
    'address-not-allowed': 'This git host resolves to an address the relay does not connect to.',
    'client-outdated': 'This version of GitEdit.md is outdated. Reload the page to update.',
    // New connections per minute or hour, open connections, the hourly amount of data, or a relay that is full.
    'rate-limited':
      'Too many connections or too much data from this network for now. Try again in a few minutes; after a very large download it can take up to an hour.',
    'connect-failed': 'The git host could not be reached.',
    'limit-exceeded': 'The connection reached the relay’s size or time limit.',
    'shutting-down': 'The relay is restarting. Try again.',
    closed: 'The connection to the relay closed unexpectedly.',
    unreachable: 'The GitEdit.md relay could not be reached.',
  };
  const retryable = code === 'rate-limited' || code === 'connect-failed' || code === 'shutting-down' || code === 'closed' || code === 'unreachable';
  return new GitEditError(code === 'rate-limited' ? 'RATE_LIMITED' : 'NETWORK', messages[code], { retryable, details: { reason: 'relay', relayCode: code } });
}

function defaultFactory(url: string): WebSocketLike {
  const Ctor = (globalThis as { WebSocket?: new (url: string) => WebSocketLike }).WebSocket;
  if (Ctor === undefined) throw new GitEditError('UNSUPPORTED', 'WebSockets are not available here.');
  return new Ctor(url);
}

function toBytes(data: unknown): Uint8Array | undefined {
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  return undefined;
}

/** Opens a relay connection to `host:port`; resolves once the relay has connected to the host. */
export function connectRelay(options: RelayConnectOptions): Promise<ByteTransport> {
  return new Promise((resolve, reject) => {
    if (options.signal?.aborted === true) return reject(new GitEditError('CANCELLED', 'Cancelled.'));
    const url = new URL(RELAY_PATH_V1, options.relayUrl.replace(/\/+$/, '/')).toString();
    const ws = (options.webSocket ?? defaultFactory)(url);
    ws.binaryType = 'arraybuffer';
    let state: 'opening' | 'open' | 'closed' = 'opening';

    const transport: ByteTransport = {
      onData: undefined,
      onClose: undefined,
      async send(bytes) {
        let at = 0;
        do {
          if (state !== 'open') throw relayError('closed');
          const to = Math.min(bytes.length, at + MAX_FRAME);
          ws.send(at === 0 && to === bytes.length ? bytes : bytes.subarray(at, to));
          at = to;
          while (ws.bufferedAmount > SEND_HIGH_WATER && !isClosed()) await new Promise<void>((r) => setTimeout(r, 10));
        } while (at < bytes.length);
      },
      ack(bytes) {
        if (state === 'open' && bytes > 0) sendText({ type: 'ack', bytes });
      },
      close() {
        end(undefined);
      },
    };

    const isClosed = (): boolean => state === 'closed';

    function sendText(message: ClientToRelay): void {
      ws.send(JSON.stringify(message));
    }

    function end(error: GitEditError | undefined): void {
      if (state === 'closed') return;
      const wasOpening = state === 'opening';
      state = 'closed';
      solving.abort();
      options.signal?.removeEventListener('abort', onAbort);
      try {
        ws.close(1000);
      } catch {
        // already closed
      }
      if (wasOpening) reject(error ?? relayError('closed'));
      else transport.onClose?.(error);
    }

    function onAbort(): void {
      end(new GitEditError('CANCELLED', 'Cancelled.'));
    }
    options.signal?.addEventListener('abort', onAbort);

    const request: OpenRequest = { type: 'open', host: options.host, port: options.port ?? 443, client: options.client };
    let challenged = false;
    /** Stops the proof-of-work solver once the connection ends, however it ends (aborting `options.signal` ends it too). */
    const solving = new AbortController();
    /** The relay asks for proof of work (once per connection): solve it and send the same `open` with the proof. */
    function answerChallenge(challenge: string, bits: number): void {
      if (challenged) return end(relayError('bad-request'));
      challenged = true;
      solveChallenge(challenge, bits, solving.signal).then(
        (proof) => {
          if (state === 'opening') sendText({ ...request, proof });
        },
        () => end(options.signal?.aborted === true ? new GitEditError('CANCELLED', 'Cancelled.') : relayError('bad-request')),
      );
    }

    ws.addEventListener('open', () => {
      sendText(request);
    });
    ws.addEventListener('message', (event) => {
      if (state === 'closed') return;
      if (typeof event.data === 'string') {
        const message = parseRelayMessage(event.data);
        if (message === undefined) return end(relayError('bad-request'));
        if (message.type === 'error') return end(relayError(message.code));
        if (message.type === 'end') return end(undefined);
        if (message.type === 'challenge') return state === 'opening' ? answerChallenge(message.challenge, message.bits) : end(relayError('bad-request'));
        if (state === 'opening') {
          state = 'open';
          resolve(transport);
        }
        return;
      }
      const bytes = toBytes(event.data);
      if (bytes === undefined || state !== 'open') return end(relayError('bad-request'));
      transport.onData?.(bytes);
    });
    ws.addEventListener('error', () => end(relayError(state === 'opening' ? 'unreachable' : 'closed')));
    ws.addEventListener('close', (event) => end(event.code === 1000 ? undefined : relayError(state === 'opening' ? 'unreachable' : 'closed')));
  });
}
