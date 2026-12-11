import { EventEmitter } from 'node:events';
import { readFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';

/**
 * Resolve the WebSocket endpoint written by Chromium to DevToolsActivePort.
 * The file contains the port on the first line and an optional browser
 * websocket path on the second line. Page target ids are appended by callers.
 */
export async function devtoolsEndpoint({ portFile, targetId, host = '127.0.0.1', browser = false }) {
  if (!browser && (typeof targetId !== 'string' || !/^[A-Fa-f0-9-]{8,128}$/.test(targetId))) {
    throw new TypeError('targetId must be a Chromium target id');
  }
  const raw = await readFile(portFile, 'utf8');
  const [portLine, browserPath] = raw.trim().split(/\r?\n/);
  const port = Number(portLine);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error('DevToolsActivePort contains an invalid port');
  }
  const path = browser ? (browserPath?.startsWith('/') ? browserPath : '/devtools/browser')
    : `/devtools/page/${targetId}`;
  const endpoint = new URL(`ws://${host}:${port}${path}`);
  if (!browser && path === browserPath) endpoint.pathname = `/devtools/page/${targetId}`;
  return endpoint.toString();
}

export class CdpError extends Error {
  constructor(message, { code, data, method } = {}) {
    super(message);
    this.name = 'CdpError';
    this.code = code;
    this.data = data;
    this.method = method;
  }
}

export class CdpTimeoutError extends Error {
  constructor(method, timeoutMs) {
    super(`CDP ${method} timed out after ${timeoutMs}ms`);
    this.name = 'CdpTimeoutError';
    this.method = method;
    this.timeoutMs = timeoutMs;
  }
}

export class CdpAbortError extends Error {
  constructor(method) {
    super(`CDP ${method} was aborted`);
    this.name = 'CdpAbortError';
    this.method = method;
  }
}

function socketOpen(socket) {
  return socket?.OPEN === undefined ? 1 : socket.OPEN;
}

/**
 * A small direct CDP client. It intentionally does not retry an in-flight
 * command after disconnect because replaying Input or Runtime commands could
 * duplicate a user-visible action. Callers can reconnect and issue a fresh
 * observation before retrying.
 */
export class DirectCdpConnection extends EventEmitter {
  #endpoint;
  #timeoutMs;
  #WebSocket;
  #socket;
  #nextId = 0;
  #pending = new Map();
  #connectPromise;
  #closed = false;

  constructor({ endpoint, timeoutMs = 10_000, WebSocket: WebSocketImpl = globalThis.WebSocket } = {}) {
    super();
    if (!endpoint) throw new TypeError('endpoint is required');
    if (!WebSocketImpl) throw new Error('WebSocket is unavailable in this Node runtime');
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1) throw new TypeError('timeoutMs must be positive');
    this.#endpoint = String(endpoint);
    this.#timeoutMs = timeoutMs;
    this.#WebSocket = WebSocketImpl;
  }

  get endpoint() { return this.#endpoint; }
  get connected() { return this.#socket?.readyState === socketOpen(this.#socket); }

  async connect() {
    if (this.#closed) throw new Error('CDP connection is closed');
    if (this.connected) return this;
    if (this.#connectPromise) return this.#connectPromise;
    this.#connectPromise = new Promise((resolve, reject) => {
      let socket;
      try { socket = new this.#WebSocket(this.#endpoint); }
      catch (error) { reject(error); return; }
      this.#socket = socket;
      let settled = false;
      const fail = error => {
        if (!settled) { settled = true; reject(error); }
        this.#rejectPending(error);
        if (this.listenerCount('error')) this.emit('error', error);
      };
      const onOpen = () => {
        if (!settled) { settled = true; this.emit('open'); resolve(this); }
      };
      const onMessage = event => this.#receive(event.data);
      const onError = event => fail(event instanceof Error ? event : new Error('CDP WebSocket error'));
      const onClose = event => {
        const error = new Error(`CDP WebSocket closed${event?.code ? ` (${event.code})` : ''}`);
        this.#rejectPending(error);
        if (!settled) { settled = true; reject(error); }
        this.emit('close', event);
        this.#socket = undefined;
      };
      // Browser WebSocket supports both APIs. Register exactly one form to
      // avoid dispatching every CDP event twice.
      if (typeof socket.addEventListener === 'function') {
        socket.addEventListener('open', onOpen);
        socket.addEventListener('message', onMessage);
        socket.addEventListener('error', onError);
        socket.addEventListener('close', onClose);
      } else {
        socket.onopen = onOpen;
        socket.onmessage = onMessage;
        socket.onerror = onError;
        socket.onclose = onClose;
      }
    }).finally(() => { this.#connectPromise = undefined; });
    return this.#connectPromise;
  }

  async send(method, params = {}, { sessionId, signal, timeoutMs = this.#timeoutMs } = {}) {
    if (typeof method !== 'string' || !method) throw new TypeError('method must be a nonempty string');
    if (!Number.isInteger(timeoutMs) || timeoutMs < 1) throw new TypeError('timeoutMs must be positive');
    await this.connect();
    if (!this.connected) throw new Error('CDP connection is not open');
    if (signal?.aborted) throw new CdpAbortError(method);
    const id = ++this.#nextId;
    const command = { id, method, params: params ?? {} };
    if (sessionId !== undefined) command.sessionId = sessionId;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new CdpTimeoutError(method, timeoutMs));
      }, timeoutMs);
      const onAbort = () => {
        clearTimeout(timer);
        this.#pending.delete(id);
        reject(new CdpAbortError(method));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.#pending.set(id, { resolve, reject, method, timer, signal, onAbort });
      try { this.#socket.send(JSON.stringify(command)); }
      catch (error) {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        this.#pending.delete(id);
        reject(error);
      }
      if (process.env.DEBUG?.includes('ob:protocol')) {
        try { process.stderr.write('SEND ' + JSON.stringify(command) + '\n'); } catch { /* diagnostics are best effort */ }
      }
    });
  }

  async close(code = 1000, reason = '') {
    this.#closed = true;
    this.#rejectPending(new Error('CDP connection closed'));
    const socket = this.#socket;
    this.#socket = undefined;
    if (!socket) return;
    try { socket.close(code, reason); } catch { /* already closed */ }
    await delay(0);
  }

  #receive(data) {
    let message;
    try { message = JSON.parse(typeof data === 'string' ? data : String(data)); }
    catch { this.emit('protocolError', new Error('Invalid CDP JSON response')); return; }
    if (Number.isInteger(message.id)) {
      const pending = this.#pending.get(message.id);
      if (!pending) return;
      this.#pending.delete(message.id);
      clearTimeout(pending.timer);
      pending.signal?.removeEventListener('abort', pending.onAbort);
      if (message.error) pending.reject(new CdpError(message.error.message || 'CDP command failed', {
        code: message.error.code, data: message.error.data, method: pending.method,
      }));
      else pending.resolve(message.result ?? {});
      return;
    }
    if (typeof message.method === 'string') {
      const event = { method: message.method, params: message.params ?? {}, sessionId: message.sessionId };
      this.emit('event', event);
      this.emit(message.method, event.params, event);
    }
  }

  #rejectPending(error) {
    for (const [id, pending] of this.#pending) {
      this.#pending.delete(id);
      clearTimeout(pending.timer);
      pending.signal?.removeEventListener('abort', pending.onAbort);
      pending.reject(error);
    }
  }
}

