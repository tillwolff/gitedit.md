/**
 * The relay's wire protocol, version 1 (D-60). The browser opens a WebSocket to `wss://<relay>/v1`; the relay connects
 * to the git host and then forwards bytes in both directions without reading them (they are TLS records, encrypted
 * in the browser).
 *
 * 1. The client's first message is a text frame {@link OpenRequest}. The target host travels here, not in the URL, so
 *    the hosting provider's request logs never show it.
 * 2. The relay answers with {@link OpenReply} (`ok: true` and its flow control window) or a {@link RelayError} and
 *    closes. A relay that asks for proof of work (optional, against scripted abuse) answers an `open` without a valid
 *    `proof` once with a {@link ChallengeMessage}; the client solves it ({@link solveChallenge}) and sends the same
 *    `open` again with `proof`. A second `open` without a valid proof ends the connection with `bad-request`.
 * 3. Binary frames carry TCP bytes both ways. Browsers other than Chromium cannot pause reading a WebSocket, so the
 *    relay keeps at most `window` bytes in flight towards the client and the client confirms what it has consumed with
 *    {@link AckMessage} text frames. Towards the relay the client watches `WebSocket.bufferedAmount`.
 * 4. When the git host closes the TCP connection, the relay sends {@link EndMessage} behind the last bytes and waits
 *    for the client to close the WebSocket or to confirm every byte (then the relay closes it with 1000); a client
 *    that does neither within the relay's idle timeout is ended with `limit-exceeded`. When the client closes the
 *    WebSocket, the relay closes the TCP connection.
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
  /** The answer to the relay's {@link ChallengeMessage}, when it sent one. */
  readonly proof?: string;
}

/**
 * Proof of work (optional, the relay's `RELAY_PROOF_OF_WORK_BITS`): find a `proof` such that SHA-256 of
 * {@link proofInput}`(challenge, proof)` starts with `bits` zero bits. Costs the browser about 2^bits hashes once per
 * connection and a script the same for every connection; tracks nobody.
 */
export interface ChallengeMessage {
  readonly type: 'challenge';
  /** Random, base64url, new for every connection. */
  readonly challenge: string;
  readonly bits: number;
}

/**
 * The most bits a relay may ask for (and a client solves). WebCrypto hashes about 50,000 short inputs a second (Node 22,
 * batched), so 18 bits take about 5 s on average and well under the relay's 30 s limit; every bit doubles it.
 */
export const MAX_PROOF_OF_WORK_BITS = 18;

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

export type RelayToClient = OpenReply | ChallengeMessage | EndMessage | RelayError;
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
  if (
    v.type === 'challenge' &&
    typeof v.challenge === 'string' &&
    CHALLENGE.test(v.challenge) &&
    typeof v.bits === 'number' &&
    Number.isInteger(v.bits) &&
    v.bits >= 1 &&
    v.bits <= MAX_PROOF_OF_WORK_BITS
  ) {
    return { type: 'challenge', challenge: v.challenge, bits: v.bits };
  }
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
    if (v.proof === undefined) return { type: 'open', host: v.host, port: v.port, client: v.client };
    if (typeof v.proof !== 'string' || !PROOF.test(v.proof)) return undefined;
    return { type: 'open', host: v.host, port: v.port, client: v.client, proof: v.proof };
  }
  if (v.type === 'ack' && typeof v.bytes === 'number' && Number.isSafeInteger(v.bytes) && v.bytes > 0) return { type: 'ack', bytes: v.bytes };
  return undefined;
}

const CHALLENGE = /^[A-Za-z0-9_-]{16,64}$/;
const PROOF = /^[0-9a-z]{1,32}$/;

/** What is hashed for a proof: domain-separated, so a hash from another protocol never counts. */
export function proofInput(challenge: string, proof: string): string {
  return `gitedit-relay-pow-v1:${challenge}:${proof}`;
}

/** `true` when `hash` starts with at least `bits` zero bits. */
export function hasLeadingZeroBits(hash: Uint8Array, bits: number): boolean {
  const full = Math.floor(bits / 8);
  for (let i = 0; i < full; i++) if (hash[i] !== 0) return false;
  const rest = bits % 8;
  if (rest === 0) return true;
  const next = hash[full];
  return next !== undefined && next >> (8 - rest) === 0;
}

/**
 * Finds a proof for a {@link ChallengeMessage} with WebCrypto's SHA-256 (browsers, workers, Node), in batches so the
 * event loop stays responsive. Rejects with the signal's reason when aborted.
 */
export async function solveChallenge(challenge: string, bits: number, signal?: AbortSignal): Promise<string> {
  const subtle = globalThis.crypto?.subtle;
  if (subtle === undefined) throw new Error('WebCrypto is not available.');
  const encoder = new TextEncoder();
  const BATCH = 512;
  for (let start = 0; ; start += BATCH) {
    signal?.throwIfAborted();
    const proofs = Array.from({ length: BATCH }, (_, i) => (start + i).toString(36));
    const hashes = await Promise.all(proofs.map((proof) => subtle.digest('SHA-256', encoder.encode(proofInput(challenge, proof)))));
    const found = hashes.findIndex((hash) => hasLeadingZeroBits(new Uint8Array(hash), bits));
    if (found >= 0) return proofs[found] as string;
  }
}
