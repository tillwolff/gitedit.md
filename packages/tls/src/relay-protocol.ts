/**
 * The relay's wire protocol, version 1 (D-60). The browser opens a WebSocket to `wss://<relay>/v1`; the relay connects
 * to the git host and then forwards bytes in both directions without reading them (they are TLS records, encrypted
 * in the browser).
 *
 * 1. The client's first message is a text frame {@link OpenRequest}. The target host travels here, not in the URL, so
 *    the hosting provider's request logs never show it.
 * 2. The relay answers with {@link OpenReply} (`ok: true` and its flow control window) or a {@link RelayError} and
 *    closes.
 * 3. Binary frames carry TCP bytes both ways. Browsers other than Chromium cannot pause reading a WebSocket, so the
 *    relay keeps at most `window` bytes in flight towards the client and the client confirms what it has consumed with
 *    {@link AckMessage} text frames. Towards the relay the client watches `WebSocket.bufferedAmount`.
 * 4. When the git host closes the TCP connection, the relay sends {@link EndMessage} and closes the WebSocket with 1000.
 *    When the client closes the WebSocket, the relay closes the TCP connection.
 */

/** The path of protocol version 1. */
export const RELAY_PATH_V1 = '/v1';

export interface OpenRequest {
  readonly type: 'open';
  /** The git host's DNS name, lowercase (`github.com`). */
  readonly host: string;
  /** 443 unless the relay allows more. */
  readonly port: number;
  /** The TLS client's build (`build_id()`), so the relay can refuse builds with known TLS bugs. */
  readonly client: string;
}

export interface OpenReply {
  readonly type: 'open';
  readonly ok: true;
  /** Bytes the relay sends before it waits for an {@link AckMessage}. */
  readonly window: number;
}

export interface AckMessage {
  readonly type: 'ack';
  readonly bytes: number;
}

export interface EndMessage {
  readonly type: 'end';
}

/** Why the relay refused or ended a connection. */
export type RelayErrorCode =
  | 'bad-request'
  | 'origin-not-allowed'
  | 'host-not-allowed'
  | 'address-not-allowed'
  | 'client-outdated'
  | 'rate-limited'
  | 'connect-failed'
  | 'limit-exceeded'
  | 'shutting-down';

const RELAY_ERROR_CODES: ReadonlySet<string> = new Set<RelayErrorCode>([
  'bad-request',
  'origin-not-allowed',
  'host-not-allowed',
  'address-not-allowed',
  'client-outdated',
  'rate-limited',
  'connect-failed',
  'limit-exceeded',
  'shutting-down',
]);

export interface RelayError {
  readonly type: 'error';
  readonly code: RelayErrorCode;
}

export type RelayToClient = OpenReply | EndMessage | RelayError;
export type ClientToRelay = OpenRequest | AckMessage;

/** Parses a text frame from the relay; `undefined` for anything that is not a known message. */
export function parseRelayMessage(text: string): RelayToClient | undefined {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof value !== 'object' || value === null) return undefined;
  const v = value as Record<string, unknown>;
  if (v.type === 'open' && v.ok === true && typeof v.window === 'number' && v.window > 0) return { type: 'open', ok: true, window: v.window };
  if (v.type === 'end') return { type: 'end' };
  if (v.type === 'error')
    return { type: 'error', code: typeof v.code === 'string' && RELAY_ERROR_CODES.has(v.code) ? (v.code as RelayErrorCode) : 'bad-request' };
  return undefined;
}

/** Parses a text frame from a client; `undefined` for anything malformed. */
export function parseClientMessage(text: string): ClientToRelay | undefined {
  if (text.length > 1024) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return undefined;
  }
  if (typeof value !== 'object' || value === null) return undefined;
  const v = value as Record<string, unknown>;
  if (v.type === 'open' && typeof v.host === 'string' && typeof v.port === 'number' && Number.isInteger(v.port) && typeof v.client === 'string') {
    return { type: 'open', host: v.host, port: v.port, client: v.client };
  }
  if (v.type === 'ack' && typeof v.bytes === 'number' && Number.isSafeInteger(v.bytes) && v.bytes > 0) return { type: 'ack', bytes: v.bytes };
  return undefined;
}
