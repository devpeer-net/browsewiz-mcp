import { createServer, Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { WebSocketServer, WebSocket } from 'ws';
import { kBridgeMaxMessageBytes, type BridgeCancel, type BridgeRecordStep, type BridgeRequest, type BridgeRequestType, type BridgeResponse, type BridgeToolsChanged } from './protocol';

export type ListenState = 'listening' | 'in-use' | 'failed' | 'stopped';

export type BridgeSocketOptions = {
  token: string;
  port: number;
  requestTimeoutMs?: number;
  pingMs?: number;
  helloTimeoutMs?: number;
};

export type BridgeSocket = {
  // Listens on 127.0.0.1; resolves 'in-use' (port taken) or 'failed' (any other listen error,
  // see listenError) instead of throwing.
  listen: () => Promise<ListenState>;
  state: () => ListenState;
  // The port it listens on, or else the one it was given.
  port: () => number;
  listenError: () => string | undefined;
  address: () => AddressInfo | undefined;
  isConnected: () => boolean;
  // timeoutMs defaults to requestTimeoutMs. On a timeout or an abort of `signal`, the extension is
  // sent `cancel` for the request and the promise rejects. `onRecordStep` gets the request's recordStep messages until
  // it settles.
  request: (type: BridgeRequestType, args?: Record<string, unknown>, timeoutMs?: number, signal?: AbortSignal,
    onRecordStep?: (message: BridgeRecordStep) => void) => Promise<unknown>;
  // Called when an extension connects, the connection closes, or the extension says its tools changed.
  onToolsChanged: (listener: () => void) => void;
  close: () => Promise<void>;
};

// Hashing first gives equal-length buffers, so timingSafeEqual never throws or leaks the length.
const sameToken = (a: string, b: string): boolean =>
  timingSafeEqual(createHash('sha256').update(a).digest(), createHash('sha256').update(b).digest());

export const createBridgeSocket = ({ token, port, requestTimeoutMs = 10_000, pingMs = 20_000, helloTimeoutMs = 5_000 }: BridgeSocketOptions): BridgeSocket => {
  let server: Server | undefined;
  let listenState: ListenState = 'stopped';
  let lastListenError: string | undefined;
  let active: WebSocket | undefined;
  const toolsChangedListeners: (() => void)[] = [];
  const toolsChanged = () => toolsChangedListeners.forEach((listener) => listener());
  const pending = new Map<string, {
    resolve: (v: unknown) => void; reject: (e: Error) => void; timer: NodeJS.Timeout; onRecordStep?: (message: BridgeRecordStep) => void;
  }>();
  // review: a tool result over 1 MiB closes the connection; raise maxPayload if a Sheets read ever needs more.
  const wss = new WebSocketServer({ noServer: true, maxPayload: kBridgeMaxMessageBytes });

  const failPending = (reason: string) => {
    for (const [id, p] of pending) {
      clearTimeout(p.timer);
      p.reject(new Error(reason));
      pending.delete(id);
    }
  };

  const onMessage = (ws: WebSocket, raw: unknown) => {
    if (ws !== active) return;
    let msg: BridgeResponse & Partial<BridgeToolsChanged | BridgeRecordStep>;
    try { msg = JSON.parse(String(raw)); } catch { return; }
    if (msg?.type === 'toolsChanged') return toolsChanged();
    const p = typeof msg?.id === 'string' ? pending.get(msg.id) : undefined;
    if (!p) return;
    if (msg.type === 'recordStep') return p.onRecordStep?.(msg as BridgeRecordStep);
    clearTimeout(p.timer);
    pending.delete(msg.id);
    if (typeof msg.error === 'string') p.reject(new Error(msg.error));
    else p.resolve(msg.result);
  };

  const authenticate = (ws: WebSocket) => {
    // No data goes out before a valid hello: anything else terminates the socket silently.
    const helloTimer = setTimeout(() => ws.terminate(), helloTimeoutMs);
    ws.once('message', (raw) => {
      clearTimeout(helloTimer);
      let hello: any;
      try { hello = JSON.parse(String(raw)); } catch { hello = undefined; }
      if (hello?.type !== 'hello' || typeof hello.token !== 'string' || !sameToken(hello.token, token)) {
        ws.terminate();
        return;
      }
      const previous = active;
      active = ws;
      if (previous) {
        failPending('The BrowseWiz extension connection was replaced by a new one.');
        previous.close(1000, 'replaced');
      }
      const ping = setInterval(() => ws.send(JSON.stringify({ type: 'ping' })), pingMs);
      ws.on('message', (data) => onMessage(ws, data));
      ws.on('close', () => {
        clearInterval(ping);
        if (active === ws) {
          active = undefined;
          failPending('The BrowseWiz extension disconnected.');
          toolsChanged();
        }
      });
      ws.send(JSON.stringify({ type: 'ready' }));
      toolsChanged();
    });
    ws.on('error', () => ws.terminate());
  };

  const listen = (): Promise<ListenState> => {
    if (listenState === 'listening') return Promise.resolve(listenState);
    const s = createServer((_req, res) => { res.writeHead(426).end(); });
    s.on('upgrade', (req, socket, head) => {
      // Web pages send their own https:// (or http://) Origin; only an extension may connect.
      if (!String(req.headers.origin ?? '').startsWith('chrome-extension://')) {
        socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
        return;
      }
      wss.handleUpgrade(req, socket, head, authenticate);
    });
    return new Promise((resolve) => {
      s.on('error', (error: NodeJS.ErrnoException) => {
        if (server === s) return;
        listenState = error.code === 'EADDRINUSE' ? 'in-use' : 'failed';
        lastListenError = error.message;
        resolve(listenState);
      });
      s.listen(port, '127.0.0.1', () => {
        server = s;
        listenState = 'listening';
        resolve(listenState);
      });
    });
  };

  const request = (type: BridgeRequestType, args?: Record<string, unknown>, timeoutMs = requestTimeoutMs, signal?: AbortSignal,
    onRecordStep?: (message: BridgeRecordStep) => void): Promise<unknown> => {
    const ws = active;
    if (!ws) return Promise.reject(new Error('The BrowseWiz extension is not connected.'));
    if (signal?.aborted) return Promise.reject(new Error('The call was cancelled.'));
    const id = randomUUID();
    let onAbort = () => {};
    return new Promise<unknown>((resolve, reject) => {
      // Stops the request here and tells the extension to stop its work, unless it already answered.
      const stop = (reason: string) => {
        const p = pending.get(id);
        if (!p) return;
        pending.delete(id);
        clearTimeout(p.timer);
        const cancel: BridgeCancel = { type: 'cancel', id };
        if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(cancel));
        reject(new Error(reason));
      };
      onAbort = () => stop('The call was cancelled.');
      const timer = setTimeout(() => stop(`The BrowseWiz extension didn't answer within ${timeoutMs / 1000} s.`), timeoutMs);
      pending.set(id, { resolve, reject, timer, onRecordStep });
      signal?.addEventListener('abort', onAbort, { once: true });
      const message: BridgeRequest = { id, type, args };
      ws.send(JSON.stringify(message));
    }).finally(() => signal?.removeEventListener('abort', onAbort));
  };

  const close = async () => {
    failPending('The bridge is shutting down.');
    for (const ws of wss.clients) ws.terminate();
    active = undefined;
    await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
    server = undefined;
    listenState = 'stopped';
  };

  const address = (): AddressInfo | undefined => { const a = server?.address(); return a && typeof a === 'object' ? a : undefined; };

  return {
    listen,
    state: () => listenState,
    listenError: () => lastListenError,
    address,
    port: () => address()?.port ?? port,
    isConnected: () => active !== undefined,
    request,
    onToolsChanged: (listener) => { toolsChangedListeners.push(listener); },
    close,
  };
};
