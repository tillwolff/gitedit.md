/**
 * Transport adapters. An {@link RpcEndpoint} is the minimal duplex surface `createRpc` needs. Adapters are
 * structural (no DOM, Node or Electron types), so this package runs in the renderer, workers, the Electron
 * main process, the host utilityProcess and Node tests.
 *
 * | Transport                                 | Adapter              | Transferables                        |
 * | ----------------------------------------- | -------------------- | ------------------------------------ |
 * | DOM `MessagePort`, Node global `MessagePort` (EventTarget API) | {@link fromMessagePort} | ArrayBuffer, MessagePort, ... |
 * | DOM `Worker` / `DedicatedWorkerGlobalScope` (`self`) | {@link fromWorker} | ArrayBuffer, MessagePort, ...  |
 * | Node `worker_threads` `MessagePort` / `parentPort` (EventEmitter API) | {@link fromNodePort} | ArrayBuffer, MessagePort |
 * | Electron `MessagePortMain`                | {@link fromElectronPort}   | MessagePortMain only (buffers are copied) |
 * | Electron utilityProcess `process.parentPort` | {@link fromElectronParentPort} | MessagePortMain only        |
 */
export interface RpcEndpoint {
  post(data: unknown, transfer: readonly unknown[]): void;
  on(listener: (data: unknown) => void): void;
  off(listener: (data: unknown) => void): void;
  /** Called once when the remote side closes (if the transport can tell). */
  onClose?(listener: () => void): void;
  /** Closes the underlying port (optional). */
  close?(): void;
}

/** DOM-style port: `postMessage(data, transfer)` + `addEventListener('message', e => e.data)`. */
export interface DomPortLike {
  postMessage(message: unknown, transfer: unknown[]): void;
  addEventListener(type: string, listener: (event: { data?: unknown }) => void): void;
  removeEventListener(type: string, listener: (event: { data?: unknown }) => void): void;
  start?(): void;
  close?(): void;
}

/** Node `worker_threads` style: `postMessage(value, transferList)` + `on('message', value => ...)`. */
export interface NodePortLike {
  postMessage(value: unknown, transferList?: readonly unknown[]): void;
  on(event: 'message', listener: (value: unknown) => void): unknown;
  on(event: 'close', listener: () => void): unknown;
  off(event: 'message', listener: (value: unknown) => void): unknown;
  start?(): void;
  close?(): void;
}

/** Electron `MessagePortMain`: `postMessage(message, transfer?: MessagePortMain[])` + `on('message', e => e.data)`. */
export interface ElectronPortLike {
  postMessage(message: unknown, transfer?: unknown[]): void;
  on(event: 'message', listener: (event: { data: unknown }) => void): unknown;
  on(event: 'close', listener: () => void): unknown;
  off(event: 'message', listener: (event: { data: unknown }) => void): unknown;
  start(): void;
  close(): void;
}

/** Electron utilityProcess `process.parentPort`. */
export interface ElectronParentPortLike {
  postMessage(message: unknown, transfer?: unknown[]): void;
  on(event: 'message', listener: (event: { data: unknown; ports?: unknown[] }) => void): unknown;
  off(event: 'message', listener: (event: { data: unknown; ports?: unknown[] }) => void): unknown;
}

export function fromMessagePort(port: DomPortLike): RpcEndpoint {
  const map = new Map<(d: unknown) => void, (e: { data?: unknown }) => void>();
  const ep: RpcEndpoint = {
    post: (data, transfer) => port.postMessage(data, [...transfer]),
    on(listener) {
      const wrapped = (e: { data?: unknown }) => listener(e.data);
      map.set(listener, wrapped);
      port.addEventListener('message', wrapped);
      port.start?.();
    },
    off(listener) {
      const wrapped = map.get(listener);
      if (wrapped) port.removeEventListener('message', wrapped);
      map.delete(listener);
    },
    onClose(listener) {
      port.addEventListener('close', () => listener());
    },
  };
  if (port.close) ep.close = () => port.close?.();
  return ep;
}

/** A DOM `Worker` (from the page) or the worker global scope `self` (inside the worker). */
export function fromWorker(worker: DomPortLike): RpcEndpoint {
  return fromMessagePort(worker);
}

export function fromNodePort(port: NodePortLike): RpcEndpoint {
  const ep: RpcEndpoint = {
    post: (data, transfer) => port.postMessage(data, transfer),
    on(listener) {
      port.on('message', listener);
      port.start?.();
    },
    off: (listener) => {
      port.off('message', listener);
    },
    onClose: (listener) => {
      port.on('close', listener);
    },
  };
  if (port.close) ep.close = () => port.close?.();
  return ep;
}

/** `isPortMain` decides which transferables Electron accepts (only MessagePortMain). */
export function fromElectronPort(port: ElectronPortLike, isPortMain: (v: unknown) => boolean = looksLikePortMain): RpcEndpoint {
  const map = new Map<(d: unknown) => void, (e: { data: unknown }) => void>();
  return {
    post: (data, transfer) => {
      const ports = transfer.filter(isPortMain);
      if (ports.length) port.postMessage(data, ports);
      else port.postMessage(data);
    },
    on(listener) {
      const wrapped = (e: { data: unknown }) => listener(e.data);
      map.set(listener, wrapped);
      port.on('message', wrapped);
      port.start();
    },
    off(listener) {
      const wrapped = map.get(listener);
      if (wrapped) port.off('message', wrapped);
      map.delete(listener);
    },
    onClose: (listener) => {
      port.on('close', listener);
    },
    close: () => port.close(),
  };
}

export function fromElectronParentPort(parentPort: ElectronParentPortLike, isPortMain: (v: unknown) => boolean = looksLikePortMain): RpcEndpoint {
  const map = new Map<(d: unknown) => void, (e: { data: unknown }) => void>();
  return {
    post: (data, transfer) => {
      const ports = transfer.filter(isPortMain);
      if (ports.length) parentPort.postMessage(data, ports);
      else parentPort.postMessage(data);
    },
    on(listener) {
      const wrapped = (e: { data: unknown }) => listener(e.data);
      map.set(listener, wrapped);
      parentPort.on('message', wrapped);
    },
    off(listener) {
      const wrapped = map.get(listener);
      if (wrapped) parentPort.off('message', wrapped);
      map.delete(listener);
    },
  };
}

/** Two connected in-memory endpoints (tests, same-thread fallbacks). Messages are structured-cloned. */
export function createLoopbackPair(): [RpcEndpoint, RpcEndpoint] {
  const listeners: [Set<(d: unknown) => void>, Set<(d: unknown) => void>] = [new Set(), new Set()];
  const make = (self: 0 | 1): RpcEndpoint => ({
    post(data) {
      const copy = structuredClone(data);
      queueMicrotask(() => {
        for (const l of listeners[self === 0 ? 1 : 0]) l(copy);
      });
    },
    on: (l) => void listeners[self].add(l),
    off: (l) => void listeners[self].delete(l),
  });
  return [make(0), make(1)];
}

function looksLikePortMain(v: unknown): boolean {
  return (
    typeof v === 'object' &&
    v !== null &&
    typeof (v as { postMessage?: unknown }).postMessage === 'function' &&
    typeof (v as { start?: unknown }).start === 'function'
  );
}
