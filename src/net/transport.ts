/**
 * Message transport abstraction. Game code talks to an `Endpoint` and does not know whether the
 * other side is a worker in the same page, a loopback pair inside a test, or a socket (socket.ts).
 */

export interface Endpoint<Out, In> {
  send(msg: Out, transfer?: Transferable[]): void;
  /** Assigned by the user of the endpoint; messages arriving before assignment are queued. */
  onMessage: ((msg: In) => void) | null;
  onClose: (() => void) | null;
  close(): void;
  readonly closed: boolean;
  /** Bytes sent but not yet on the network (sockets only). */
  readonly queuedBytes?: number;
}

/** Anything with the Worker / MessagePort messaging shape. */
export interface PortLike {
  postMessage(message: unknown, transfer: Transferable[]): void;
  onmessage: ((ev: MessageEvent) => unknown) | null;
  close?(): void;
  terminate?(): void;
  readonly bufferedAmount?: number;
}

/** Wraps a Worker, a worker's global scope, or a MessagePort. */
export class PortEndpoint<Out, In> implements Endpoint<Out, In> {
  private readonly port: PortLike;
  private handler: ((msg: In) => void) | null = null;
  private backlog: In[] = [];
  onClose: (() => void) | null = null;
  closed = false;

  constructor(port: PortLike) {
    this.port = port;
    port.onmessage = (ev: MessageEvent): void => {
      if (this.closed) return;
      if (this.handler) this.handler(ev.data as In);
      else this.backlog.push(ev.data as In);
    };
  }

  get queuedBytes(): number {
    return this.port.bufferedAmount ?? 0;
  }

  get onMessage(): ((msg: In) => void) | null {
    return this.handler;
  }

  set onMessage(fn: ((msg: In) => void) | null) {
    this.handler = fn;
    if (fn && this.backlog.length > 0) {
      const pending = this.backlog;
      this.backlog = [];
      for (const m of pending) fn(m);
    }
  }

  send(msg: Out, transfer: Transferable[] = []): void {
    if (this.closed) return;
    this.port.postMessage(msg, transfer);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.port.onmessage = null;
    this.port.close?.();
    this.onClose?.();
  }
}

/**
 * In-memory endpoint pair for tests and embedded use. Messages are structured-cloned so the two
 * sides cannot share object references by accident, exactly as with a real worker boundary.
 * Delivery happens when `pump()` is called, which keeps tests deterministic.
 */
export class LoopbackEndpoint<Out, In> implements Endpoint<Out, In> {
  peer!: LoopbackEndpoint<In, Out>;
  onMessage: ((msg: In) => void) | null = null;
  onClose: (() => void) | null = null;
  closed = false;
  private inbox: In[] = [];
  /** Total messages and approximate bytes sent, for tests and network diagnostics. */
  sentCount = 0;

  send(msg: Out): void {
    if (this.closed) return;
    this.sentCount++;
    this.peer.inbox.push(structuredClone(msg));
  }

  /** Delivers queued inbound messages. Returns how many were delivered. */
  pump(): number {
    if (!this.onMessage) return 0;
    const batch = this.inbox;
    this.inbox = [];
    // Messages queued before a close are still delivered, as they would be on a socket.
    for (const m of batch) this.onMessage(m);
    return batch.length;
  }

  /** Test hook: inject a raw (possibly malformed) inbound message. */
  inject(raw: unknown): void {
    this.inbox.push(raw as In);
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.onClose?.();
    if (!this.peer.closed) this.peer.close();
  }
}

export const createLoopbackPair = <A, B>(): [LoopbackEndpoint<A, B>, LoopbackEndpoint<B, A>] => {
  const a = new LoopbackEndpoint<A, B>();
  const b = new LoopbackEndpoint<B, A>();
  a.peer = b;
  b.peer = a;
  return [a, b];
};
