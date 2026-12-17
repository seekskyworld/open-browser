import { EventEmitter } from 'node:events';
import { mkdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';

function fail(code, message = code) { throw Object.assign(new Error(message), { code }); }

function eventMatches(event, sessionId, method) {
  return event?.method === method && (sessionId === undefined || event.sessionId === sessionId);
}

/**
 * Native CDP helpers for capabilities which are usually hidden behind a
 * browser automation library. They operate on the existing Browser CDP
 * connection and page session, so callers can migrate one capability at a
 * time without creating a second browser or profile.
 */
export class NativeDialogController {
  constructor(connection) {
    if (!connection || typeof connection.send !== 'function' || typeof connection.on !== 'function')
      throw new TypeError('A CDP connection with send() and on() is required');
    this.connection = connection;
    this.listeners = new Map();
  }

  async attach(page, onDialog) {
    if (!page?.sessionId) fail('target_unavailable');
    if (typeof onDialog !== 'function') throw new TypeError('onDialog must be a function');
    const listener = (params, event) => {
      if (event?.sessionId !== page.sessionId) return;
      void onDialog({
        type: params.type,
        message: String(params.message || '').slice(0, 1024),
        defaultPrompt: params.defaultPrompt,
        hasBrowserHandler: params.hasBrowserHandler,
        handle: async ({accept, promptText} = {}) => {
          if (typeof accept !== 'boolean') fail('invalid_params');
          if (promptText !== undefined && (typeof promptText !== 'string' || promptText.length > 2048 || !accept || params.type !== 'prompt')) fail('invalid_params');
          await page.send('Page.handleJavaScriptDialog', {
            accept,
            ...(promptText === undefined ? {} : {promptText}),
          });
          return { accepted: accept };
        },
      });
    };
    this.connection.on('Page.javascriptDialogOpening', listener);
    this.listeners.set(page.sessionId, listener);
    try {
      // Subscribe before enabling the domains. A restored target can publish a
      // pending dialog while Page.enable is completing, so registering after
      // the command can lose the only event needed to unblock the operation.
      await page.send('Runtime.enable');
      await page.send('Page.enable');
      return () => this.detach(page);
    } catch (error) {
      this.connection.off('Page.javascriptDialogOpening', listener);
      this.listeners.delete(page.sessionId);
      throw error;
    }
  }

  async detach(page) {
    const listener = this.listeners.get(page?.sessionId);
    if (listener) {
      this.connection.off('Page.javascriptDialogOpening', listener);
      this.listeners.delete(page.sessionId);
    }
    await page?.send('Page.disable').catch(() => {});
  }
}

export function trackDownloadFrames(connection, sessionId, tree, frameId, now = () => performance.now()) {
  const frameIds = new Set();
  const collectFrames = node => {
    if (!node?.frame?.id) return;
    frameIds.add(node.frame.id);
    for (const child of node.childFrames || []) collectFrames(child);
  };
  collectFrames(tree);
  if (frameId) frameIds.add(frameId);
  const onFrameAttached = (params = {}, event = {}) => {
    if (event.sessionId === sessionId && params.frameId) frameIds.add(params.frameId);
  };
  const detached = new Map();
  const onFrameNavigated = ({frame} = {}, event = {}) => {
    if (event.sessionId !== sessionId || !frame?.id) return;
    // A late download from a removed iframe belongs to the old document.
    if (!frame.parentId) {
      detached.clear();
      frameIds.clear();
    }
    frameIds.add(frame.id);
  };
  const onFrameDetached = (params = {}, event = {}) => {
    if (event.sessionId !== sessionId || params.frameId === frameId ||
        !frameIds.delete(params.frameId)) return;
    // Some exporters remove their temporary iframe before the browser
    // emits downloadWillBegin. Keep only IDs observed in this session.
    if (params.reason !== 'remove') return;
    if (detached.size >= 32) detached.delete(detached.keys().next().value);
    detached.set(params.frameId,now()+2000);
  };
  connection.on('Page.frameAttached', onFrameAttached);
  connection.on('Page.frameNavigated', onFrameNavigated);
  connection.on('Page.frameDetached', onFrameDetached);
  return {
    has: id => frameIds.has(id) || detached.get(id) > now(),
    close() {
      connection.off('Page.frameAttached', onFrameAttached);
      connection.off('Page.frameNavigated', onFrameNavigated);
      connection.off('Page.frameDetached', onFrameDetached);
      frameIds.clear();
      detached.clear();
    },
  };
}

// A direct attachment opened in a new window never commits a document.
// Require the exact opener and URL. Do not retain signed URLs or inspect files.
export function popupDownloads(bus, session, opener, now = () => performance.now()) {
  const pending = new Map();
  const digest = raw => {
    const url = URL.parse(raw);
    if (!url || !['https:', 'http:', 'blob:'].includes(url.protocol)) return;
    url.hash = '';
    return createHash('sha256').update(url.href).digest('hex');
  };
  // Browser and renderer sessions can interleave events for multiple exports.
  // Correlate by opener, child target and exact URL, never by filename or time alone.
  const requests = [];
  const limit = 16;
  const pairWindow = 2000;
  const transferWindow = 15000;
  const prune = time => {
    while (requests.length && time - requests[0].time > transferWindow) requests.shift();
    for (const [id,{created}] of pending) if (time-created > transferWindow) pending.delete(id);
  };
  const reset = () => { requests.length = 0; pending.clear(); };
  const listeners = {
    'Page.windowOpen': ({url}, event) => {
      if (event?.sessionId !== session) return;
      const hash = digest(url);
      if (!hash) return;
      const time = now();
      prune(time);
      if (requests.length >= limit) requests.shift();
      requests.push({hash,time});
    },
    'Target.targetCreated': ({targetInfo:t}) => {
      if (!opener || !t.targetId || t.type !== 'page' || t.openerId !== opener ||
          (t.url && t.url !== 'about:blank')) return;
      const time = now();
      prune(time);
      if (pending.size >= limit) pending.delete(pending.keys().next().value);
      pending.set(t.targetId,{created:time});
    },
    'Target.targetInfoChanged': ({targetInfo:t}) => {
      if (t.url && t.url !== 'about:blank') pending.delete(t.targetId);
    },
    'Page.frameNavigated': ({frame}, event) => {
      if (event?.sessionId === session && !frame.parentId) reset();
    },
  };
  for (const [name,fn] of Object.entries(listeners)) bus.on(name,fn);
  return {
    take(id,url,lookup) {
      prune(now());
      const target = pending.get(id);
      if (!target || target.checking) return false;
      const hash = digest(url);
      const candidates = requests.filter(r=>Math.abs(r.time-target.created)<=pairWindow);
      const consume = initial => {
        prune(now());
        if (pending.get(id)!==target) return false;
        pending.delete(id);
        const index = requests.findIndex(r=>r.hash===initial && candidates.includes(r));
        if (index < 0) return false;
        requests.splice(index,1);
        return true;
      };
      if (!lookup || !hash || !candidates.length || candidates.some(r=>r.hash===hash)) return consume(hash);
      // A redirect can finish before a renderer network listener attaches.
      // Require both endpoints of the same GUID-bound browser download.
      target.checking = true;
      return lookup().then(record=>consume(record?.final===hash ? record.initial : null),
        ()=>consume(null));
    },
    close() {
      for (const [name,fn] of Object.entries(listeners)) bus.off(name,fn);
      reset();
    }
  };
}

/** Track native browser downloads and expose a bounded, deterministic record. */
export class NativeDownloadTracker extends EventEmitter {
  constructor(connection, { downloadDir, maxDownloads = 128, frameId, browserContextId, matchFrame, captureDownload, onClose } = {}) {
    super();
    if (!connection || typeof connection.send !== 'function' || typeof connection.on !== 'function')
      throw new TypeError('A CDP connection with send() and on() is required');
    if (!downloadDir) throw new TypeError('downloadDir is required');
    this.connection = connection;
    this.downloadDir = path.resolve(downloadDir);
    this.maxDownloads = maxDownloads;
    this.frameId = frameId;
    this.browserContextId = browserContextId;
    this.captureDownload = captureDownload;
    this.matchFrame = typeof matchFrame === 'function' ? matchFrame : null;
    this.onClose = typeof onClose === 'function' ? onClose : null;
    this.entries = new Map();
    this.checking = new Map();
    this.enabled = false;
    this.closed = false;
    this.onEvent = this.onEvent.bind(this);
    this.onBegin = (params, event) => this.onEvent('begin', params, event);
    this.onProgress = (params, event) => this.onEvent('progress', params, event);
    connection.on('Browser.downloadWillBegin', this.onBegin);
    connection.on('Browser.downloadProgress', this.onProgress);
  }

  async enable() {
    if (this.enabled) return;
    await mkdir(this.downloadDir, { recursive: true, mode: 0o700 });
    await this.connection.send('Browser.setDownloadBehavior', {
      behavior: 'allowAndName', downloadPath: this.downloadDir, eventsEnabled: true,
      ...(this.browserContextId ? { browserContextId: this.browserContextId } : {}),
    });
    this.enabled = true;
  }

  onEvent(kind, params = {}, event = {}) {
    if (this.closed) return;
    if (kind === 'begin') {
      const id = String(params.guid || randomUUID());
      if (this.entries.has(id) || this.checking.has(id) ||
          this.entries.size + this.checking.size >= this.maxDownloads) return;
      if (this.matchFrame) {
        if (!params.frameId) return;
        const match = this.matchFrame(params.frameId,params.url,params.guid);
        if (!match) return;
        if (typeof match.then === 'function') {
          // Small attachments often finish while Chromium metadata is pending.
          // Progress events are cumulative, so only the latest one is needed.
          const pending = {context:this.captureDownload?.()};
          this.checking.set(id,pending);
          return match.then(accepted=>{
            if (!this.checking.delete(id) || !accepted) return;
            this.#begin(id,params,pending.context);
            if (pending.progress) this.onEvent('progress',pending.progress);
          },()=>this.checking.delete(id));
        }
      } else if (this.frameId && params.frameId && params.frameId !== this.frameId) {
        return;
      }
      return this.#begin(id,params);
    }
    if (kind !== 'progress') return;
    params = params || {};
    const id = String(params.guid || '');
    const pending = this.checking.get(id);
    if (pending) { pending.progress = params; return; }
    const entry = this.entries.get(id);
    if (!entry) return;
    entry.receivedBytes = Number(params.receivedBytes) || 0;
    entry.totalBytes = Number.isFinite(params.totalBytes) ? params.totalBytes : entry.totalBytes;
    entry.state = params.state || entry.state;
    if (params.filePath) entry.filePath = String(params.filePath);
    if (entry.state === 'completed' || entry.state === 'canceled') {
      entry.completedAt = new Date().toISOString();
      this.emit(entry.state === 'completed' ? 'complete' : 'cancel', { ...entry });
    }
    this.emit('progress', { ...entry });
  }

  #begin(id,params,context) {
    const entry = {
      id,
      guid: id,
      url: String(params.url || ''),
      suggestedFilename: String(params.suggestedFilename || 'download'),
      state: 'receiving',
      receivedBytes: 0,
      totalBytes: Number.isFinite(params.totalBytes) ? params.totalBytes : undefined,
      // `allowAndName` stores the artifact under the download GUID. Chrome
      // may omit filePath from Browser.downloadProgress, so retain the
      // deterministic path locally for delivery and cleanup.
      filePath: path.join(this.downloadDir, id),
    };
    Object.defineProperty(entry, 'cancel', {value: () => this.cancel(id), enumerable: false});
    this.entries.set(id, entry);
    this.emit('begin', entry, context);
  }

  get(id) {
    const entry = this.entries.get(String(id));
    if (!entry) fail('download_not_found');
    return { ...entry };
  }

  list() { return [...this.entries.values()].map(entry => ({ ...entry })); }

  async cancel(id) {
    const entry = this.entries.get(String(id));
    if (!entry) fail('download_not_found');
    if (entry.state === 'completed' || entry.state === 'canceled') return { ...entry };
    await this.connection.send('Browser.cancelDownload', {
      guid: entry.guid,
      ...(this.browserContextId ? { browserContextId: this.browserContextId } : {}),
    });
    entry.state = 'canceled';
    return { ...entry };
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    this.connection.off('Browser.downloadWillBegin', this.onBegin);
    this.connection.off('Browser.downloadProgress', this.onProgress);
    this.entries.clear();
    this.checking.clear();
    await this.onClose?.();
  }
}

/**
 * File chooser support using Page.fileChooserOpened and DOM.setFileInputFiles.
 * The service should materialize user-approved bytes into a private temporary
 * file before calling setFiles. No browser-visible local path is accepted from
 * the agent.
 */
export class NativeFileChooser {
  constructor(connection) {
    if (!connection || typeof connection.on !== 'function') throw new TypeError('connection is required');
    this.connection = connection;
    this.listeners = new Map();
  }

  async attach(page, onChooser) {
    if (!page?.sessionId) fail('target_unavailable');
    if (typeof onChooser !== 'function') throw new TypeError('onChooser must be a function');
    const listener = (params, event) => {
      if (event?.sessionId !== page.sessionId) return;
      void onChooser({
        backendNodeId: params.backendNodeId,
        mode: params.mode,
        setFiles: async files => this.setFiles(page, params.backendNodeId, files),
      });
    };
    this.connection.on('Page.fileChooserOpened', listener);
    this.listeners.set(page.sessionId, listener);
    try {
      // Register before enabling interception. Chromium can deliver a chooser
      // event as part of the next input command, so awaiting the CDP command
      // before installing the listener loses the first event under load.
      await page.send('Page.setInterceptFileChooserDialog', { enabled: true });
    } catch (error) {
      this.connection.off('Page.fileChooserOpened', listener);
      this.listeners.delete(page.sessionId);
      throw error;
    }
    return () => this.detach(page);
  }

  async setFiles(page, backendNodeId, files) {
    if (!Number.isInteger(Number(backendNodeId))) fail('invalid_params');
    if (!Array.isArray(files) || files.length === 0 || files.length > 32 || files.some(file => typeof file !== 'string' || !path.isAbsolute(file))) fail('invalid_file');
    await page.send('DOM.setFileInputFiles', { backendNodeId: Number(backendNodeId), files });
    return { backendNodeId: Number(backendNodeId), count: files.length };
  }

  async detach(page) {
    const listener = this.listeners.get(page?.sessionId);
    if (listener) {
      this.connection.off('Page.fileChooserOpened', listener);
      this.listeners.delete(page.sessionId);
    }
    await page?.send('Page.setInterceptFileChooserDialog', { enabled: false }).catch(() => {});
  }
}

/** Enable auto-attach for popups and expose target events to the service. */
export async function enableNativePopupTracking(connection, { waitForDebuggerOnStart = false } = {}) {
  await connection.send('Target.setAutoAttach', {
    autoAttach: true,
    waitForDebuggerOnStart,
    flatten: true,
  });
  await connection.send('Target.setDiscoverTargets', { discover: true });
  return {
    onTargetCreated(listener) {
      const handler = (params) => {
        if (params?.targetInfo) listener(params.targetInfo);
      };
      connection.on('Target.targetCreated', handler);
      return () => connection.off('Target.targetCreated', handler);
    },
    onAttached(listener) {
      const handler = (params) => listener(params);
      connection.on('Target.attachedToTarget', handler);
      return () => connection.off('Target.attachedToTarget', handler);
    },
  };
}

/** Install the managed popup capability without page bindings.
 * Chromium delivers Runtime.bindingCalled on the target session, while target
 * creation itself remains observable through Target.targetCreated.
 */
export class NativePopupBridge {
  constructor(connection, binding = '__openBrowserPopupRequest') {
    if (!connection || typeof connection.on !== 'function') throw new TypeError('connection is required');
    this.connection = connection;
    this.binding = binding;
    this.listeners = new Map();
    this.onBinding = this.onBinding.bind(this);
    connection.on('Runtime.bindingCalled', this.onBinding);
  }

  async attach(page, accept) {
    if (!page?.sessionId || typeof accept !== 'function') fail('target_unavailable');
    // Runtime.bindingCalled is delivered only while the Runtime domain is
    // enabled on this target. Keep the binding scoped to the attached page.
    await page.send('Runtime.enable');
    const expression = `(() => {
      if (globalThis.__openBrowserNativePopupCleanup) return;
      const binding=${JSON.stringify(this.binding)}, nativeOpen=window.open, nativeTimeout=window.setTimeout;
      let armed, current, released = false;
      const request=(...args)=>globalThis[binding]?.(JSON.stringify(args));
      const onClick = event => {
        if (!event.isTrusted || !armed) return;
        const token = armed;
        armed = undefined;
        current = token;
        request(token,'');
        const path = event.composedPath();
        const link = path.find(node => node instanceof HTMLAnchorElement);
        // Run after the site's handlers, including delegated click handlers.
        // stopPropagation still allows listeners on the current node.
        const finish = e => {
          if (e !== event || (e.currentTarget !== window && !e.cancelBubble)) return;
          if (released || e.defaultPrevented || link.target.toLowerCase() !== '_blank' ||
              !link.hasAttribute('href') || link.hasAttribute('download')) return;
          e.preventDefault();
          if (link.isConnected) request(token, link.href);
        };
        if (link) for (const node of path) node.addEventListener('click', finish);
        nativeTimeout.call(window, () => {
          if (link) for (const node of path) node.removeEventListener('click', finish);
          if (current === token) current = undefined;
        }, 0);
      };
      window.addEventListener('click',onClick,true);
      const managedOpen=(url,target='_blank')=>{if(released||!current||!url||['_self','_top','_parent'].includes(String(target).toLowerCase()))return null;try{request(current,new URL(String(url),document.baseURI).href)}catch{}return null};
      const managedTimeout = (callback, ms, ...args) => {
        const token = current;
        if (!token || typeof callback !== 'function') return nativeTimeout.call(window, callback, ms, ...args);
        return nativeTimeout.call(window, function (...params) {
          const previous = current;
          current = token;
          // A kept tab has its normal APIs back. A timer from the old click
          // must still finish under that click's expired popup permission.
          const wrapOpen = released && window.open === nativeOpen;
          const wrapTimeout = released && window.setTimeout === nativeTimeout;
          if (wrapOpen) window.open = managedOpen;
          if (wrapTimeout) window.setTimeout = managedTimeout;
          try {
            return callback.apply(this, params);
          } finally {
            if (wrapOpen && window.open === managedOpen) window.open = nativeOpen;
            if (wrapTimeout && window.setTimeout === managedTimeout) window.setTimeout = nativeTimeout;
            current = previous;
          }
        }, ms, ...args);
      };
      window.open=managedOpen;window.setTimeout=managedTimeout;window.__openBrowserArmPopup=token=>{armed=token};
      window.__openBrowserNativePopupCleanup=()=>{released=true;window.removeEventListener('click',onClick,true);if(window.open===managedOpen)window.open=nativeOpen;if(window.setTimeout===managedTimeout)window.setTimeout=nativeTimeout;armed=current=undefined;delete window.__openBrowserArmPopup;delete window.__openBrowserNativePopupCleanup};
    })()`;
    await page.send('Runtime.addBinding', {name:this.binding});
    const {identifier} = await page.send('Page.addScriptToEvaluateOnNewDocument', {source:expression});
    await page.send('Runtime.evaluate', {expression, awaitPromise:false});
    this.listeners.set(page.sessionId, {page, identifier, accept});
    return () => this.detach(page);
  }

  onBinding(params = {}, event = {}) {
    if (params.name !== this.binding) return;
    const listener = this.listeners.get(event.sessionId);
    if (!listener) return;
    let payload;
    try { payload = JSON.parse(params.payload); } catch { return; }
    if (!Array.isArray(payload) || payload.length !== 2 || typeof payload[0] !== 'string' || typeof payload[1] !== 'string') return;
    void Promise.resolve(listener.accept(payload[0], payload[1])).catch(() => {});
  }

  async arm(page, token) {
    if (!page?.sessionId || typeof token !== 'string') fail('invalid_params');
    await page.send('Runtime.evaluate', {expression:`globalThis.__openBrowserArmPopup?.(${JSON.stringify(token)})`});
  }

  async detach(page) {
    const listener = this.listeners.get(page?.sessionId);
    if (!listener) return;
    this.listeners.delete(page.sessionId);
    await page.send('Runtime.evaluate', {expression:'globalThis.__openBrowserNativePopupCleanup?.()'}).catch(() => {});
    if (listener.identifier) await page.send('Page.removeScriptToEvaluateOnNewDocument', {identifier:listener.identifier}).catch(() => {});
    await page.send('Runtime.removeBinding', {name:this.binding}).catch(() => {});
  }

  close() {
    this.connection.off('Runtime.bindingCalled', this.onBinding);
    return Promise.all([...this.listeners.values()].map(listener => this.detach(listener.page).catch(() => {})));
  }
}

export async function removePrivateDownloadDirectory(directory) {
  if (directory) await rm(directory, { recursive: true, force: true, maxRetries: 2 });
}
