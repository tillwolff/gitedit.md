/* tslint:disable */
/* eslint-disable */

/**
 * One TLS client connection. Feed it the bytes that arrive from the relay with [`TlsClient::push_ciphertext`], send
 * what [`TlsClient::take_ciphertext`] returns, write the request with [`TlsClient::write_plaintext`] and read the
 * answer with [`TlsClient::take_plaintext`].
 */
export class TlsClient {
    free(): void;
    [Symbol.dispose](): void;
    /**
     * Sends close_notify (take the ciphertext afterwards).
     */
    close(): void;
    /**
     * A client for `host` (also the SNI name and the name the certificate must match). `extra_roots_pem` adds
     * trusted roots (tests, and later a company's own CA for a self-hosted relay); `mozilla_roots` trusts the
     * Mozilla root list, which production always does.
     */
    constructor(host: string, extra_roots_pem: string | null | undefined, mozilla_roots: boolean);
    /**
     * Processes ciphertext from the server. Fails on any TLS error, including every certificate problem
     * (expired, wrong host, unknown issuer): the message starts with `tls:` and names the rustls error.
     */
    push_ciphertext(data: Uint8Array | number[]): void;
    /**
     * The ciphertext to send to the server (and forgets it).
     */
    take_ciphertext(): Uint8Array;
    /**
     * The plaintext received so far (and forgets it).
     */
    take_plaintext(): Uint8Array;
    /**
     * Mark the connection as closed by the transport (the relay closed the socket without close_notify).
     */
    transport_closed(): void;
    /**
     * Queues plaintext; it is encrypted once the handshake is done.
     */
    write_plaintext(data: Uint8Array | number[]): void;
    readonly alpn: string | undefined;
    readonly cipher_suite: string | undefined;
    readonly handshaking: boolean;
    /**
     * The key exchange group (`X25519` with ring; post-quantum hybrids are not available yet, D-60).
     */
    readonly key_exchange: string | undefined;
    /**
     * The server sent close_notify (or closed the connection).
     */
    readonly peer_closed: boolean;
    /**
     * `TLSv1_3` or `TLSv1_2` once the handshake is done.
     */
    readonly protocol: string | undefined;
}

/**
 * This client's build, sent to the relay so it can refuse builds with known TLS bugs.
 */
export function build_id(): string;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __wbg_tlsclient_free: (a: number, b: number) => void;
    readonly build_id: () => [number, number];
    readonly tlsclient_alpn: (a: number) => [number, number];
    readonly tlsclient_cipher_suite: (a: number) => [number, number];
    readonly tlsclient_close: (a: number) => void;
    readonly tlsclient_handshaking: (a: number) => number;
    readonly tlsclient_key_exchange: (a: number) => [number, number];
    readonly tlsclient_new: (a: number, b: number, c: number, d: number, e: number) => [number, number, number];
    readonly tlsclient_peer_closed: (a: number) => number;
    readonly tlsclient_protocol: (a: number) => [number, number];
    readonly tlsclient_push_ciphertext: (a: number, b: number, c: number) => [number, number];
    readonly tlsclient_take_ciphertext: (a: number) => [number, number, number, number];
    readonly tlsclient_take_plaintext: (a: number) => [number, number];
    readonly tlsclient_transport_closed: (a: number) => void;
    readonly tlsclient_write_plaintext: (a: number, b: number, c: number) => [number, number];
    readonly ring_core_0_17_14__bn_mul_mont: (a: number, b: number, c: number, d: number, e: number, f: number) => void;
    readonly __wbindgen_exn_store: (a: number) => void;
    readonly __externref_table_alloc: () => number;
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __wbindgen_free: (a: number, b: number, c: number) => void;
    readonly __wbindgen_malloc: (a: number, b: number) => number;
    readonly __wbindgen_realloc: (a: number, b: number, c: number, d: number) => number;
    readonly __externref_table_dealloc: (a: number) => void;
    readonly __wbindgen_start: () => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;

/**
 * Instantiates the given `module`, which can either be bytes or
 * a precompiled `WebAssembly.Module`.
 *
 * @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
 *
 * @returns {InitOutput}
 */
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
 * If `module_or_path` is {RequestInfo} or {URL}, makes a request and
 * for everything else, calls `WebAssembly.instantiate` directly.
 *
 * @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
 *
 * @returns {Promise<InitOutput>}
 */
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;
