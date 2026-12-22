/**
 * The game protocol over a WebSocket. Clients send plain JSON text (their messages hold no typed
 * arrays); the server sends JSON, or a binary frame when a message carries typed arrays:
 *   u32 LE length of the JSON, the JSON, then the arrays' bytes back to back.
 * In the JSON each array is replaced by {"$bin": [type, offset, length]}.
 */
import { PortEndpoint, type PortLike } from './transport.ts';

export const DEFAULT_PORT = 7710;

const ARRAYS = [Uint8Array, Int32Array, Float64Array] as const;

export const encodeFrame = (msg: unknown): string | Uint8Array<ArrayBuffer> => {
  const parts: Uint8Array[] = [];
  let offset = 0;
  const json = JSON.stringify(msg, (_key, v: unknown) => {
    if (!ArrayBuffer.isView(v)) return v;
    const type = ARRAYS.findIndex((A) => v instanceof A);
    if (type < 0) throw new Error('Unsupported array type in a message');
    const ref = { $bin: [type, offset, v.byteLength] };
    parts.push(new Uint8Array(v.buffer, v.byteOffset, v.byteLength));
    offset += v.byteLength;
    return ref;
  });
  if (parts.length === 0) return json;
  const head = new TextEncoder().encode(json);
  const out = new Uint8Array(4 + head.length + offset);
  new DataView(out.buffer).setUint32(0, head.length, true);
  out.set(head, 4);
  let at = 4 + head.length;
  for (const p of parts) {
    out.set(p, at);
    at += p.length;
  }
  return out;
};

export const decodeFrame = (data: string | ArrayBuffer): unknown => {
  if (typeof data === 'string') return JSON.parse(data);
  const length = new DataView(data).getUint32(0, true);
  const body = 4 + length;
  return JSON.parse(new TextDecoder().decode(new Uint8Array(data, 4, length)), (_key, v: unknown) => {
    const ref = (v as { $bin?: [number, number, number] } | null)?.$bin;
    // slice() copies, which also gives the array the alignment it needs.
    return ref ? new ARRAYS[ref[0]]!(data.slice(body + ref[1], body + ref[1] + ref[2])) : v;
  });
};

/** The parts of a WebSocket used here: the browser's, Node's, and the `ws` package's all fit. */
export interface SocketLike {
  send(data: string | Uint8Array<ArrayBuffer>): void;
  close(): void;
  readonly bufferedAmount: number;
  binaryType: string;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: never) => void) | null;
}

/** An endpoint on an open socket. A frame that cannot be decoded arrives as `undefined`. */
export const socketEndpoint = <Out, In>(socket: SocketLike): PortEndpoint<Out, In> => {
  socket.binaryType = 'arraybuffer';
  const port: PortLike = {
    onmessage: null,
    postMessage: (msg) => socket.send(encodeFrame(msg)),
    close: () => socket.close(),
    get bufferedAmount() {
      return socket.bufferedAmount;
    },
  };
  const endpoint = new PortEndpoint<Out, In>(port);
  socket.onmessage = (ev) => {
    let data: unknown;
    try {
      data = decodeFrame(ev.data as string | ArrayBuffer);
    } catch {
      /* stays undefined */
    }
    port.onmessage?.({ data } as MessageEvent);
  };
  socket.onclose = () => endpoint.close();
  return endpoint;
};

/**
 * Turns what a player typed ("192.168.1.20", "play.example.org:8000", "wss://…") into a socket
 * URL, or null if it is not an address. Without a scheme, `secure` picks wss over ws.
 */
export const serverUrl = (address: string, secure: boolean): string | null => {
  const text = address.trim();
  const m = /^(?:(wss?):\/\/)?(\[[0-9a-f:]+\]|[a-z0-9.-]+)(?::(\d{1,5}))?(\/[^\s?#]*)?$/i.exec(text);
  if (!m) return null;
  const scheme = m[1]?.toLowerCase() ?? (secure ? 'wss' : 'ws');
  // A full URL without a port means the scheme's own port (a proxy in front of the server).
  const port = m[3] ? `:${m[3]}` : m[1] ? '' : `:${DEFAULT_PORT}`;
  const url = `${scheme}://${m[2]!.toLowerCase()}${port}${m[4] ?? '/'}`;
  return URL.canParse(url) ? url : null;
};

/** Connects, resolving once the socket is open. */
export const connectSocket = <Out, In>(url: string, timeoutMs = 10_000): Promise<PortEndpoint<Out, In>> =>
  new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    const fail = (why: string): void => {
      clearTimeout(timer);
      socket.onopen = socket.onclose = null;
      socket.close();
      reject(new Error(why));
    };
    const timer = setTimeout(() => fail('timed out'), timeoutMs);
    socket.onclose = () => fail('refused');
    socket.onopen = () => {
      clearTimeout(timer);
      socket.onopen = null;
      resolve(socketEndpoint<Out, In>(socket as unknown as SocketLike));
    };
  });
