import { EventEmitter } from 'node:events';
import { mkdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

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

/** Track native browser downloads and expose a bounded, deterministic record. */
export class NativeDownloadTracker extends EventEmitter {
  constructor(connection, { downloadDir, maxDownloads = 128, frameId, browserContextId, matchFrame, onClose } = {}) {
    super();
    if (!connection || typeof connection.send !== 'function' || typeof connection.on !== 'function')
      throw new TypeError('A CDP connection with send() and on() is required');
    if (!downloadDir) throw new TypeError('downloadDir is required');
    this.connection = connection;
    this.downloadDir = path.resolve(downloadDir);
    this.maxDownloads = maxDownloads;
    this.frameId = frameId;
    this.browserContextId = browserContextId;
    this.matchFrame = typeof matchFrame === 'function' ? matchFrame : null;
    this.onClose = typeof onClose === 'function' ? onClose : null;
    this.entries = new Map();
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
    if (kind === 'begin') {
      if (this.matchFrame) {
        if (params.frameId && !this.matchFrame(params.frameId)) return;
      } else if (this.frameId && params.frameId && params.frameId !== this.frameId) {
        return;
      }
      if (this.entries.size >= this.maxDownloads) return;
      params = params || {};
      const id = String(params.guid || randomUUID());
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
      this.emit('begin', entry);
      return;
    }
    if (kind !== 'progress') return;
    params = params || {};
    const id = String(params.guid || '');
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
      let armed, current;
      const request=(...args)=>globalThis[binding]?.(JSON.stringify(args));
      const onClick=event=>{if(!event.isTrusted||!armed)return;const token=armed;armed=undefined;current=token;request(token,'');nativeTimeout.call(window,()=>{if(current===token)current=undefined},0)};
      window.addEventListener('click',onClick,true);
      const managedOpen=(url,target='_blank')=>{if(!current||!url||['_self','_top','_parent'].includes(String(target).toLowerCase()))return null;try{request(current,new URL(String(url),document.baseURI).href)}catch{}return null};
      const managedTimeout=(callback,ms,...args)=>{const token=current;if(!token||typeof callback!=='function')return nativeTimeout.call(window,callback,ms,...args);return nativeTimeout.call(window,function(...params){const previous=current;current=token;try{return callback.apply(this,params)}finally{current=previous}},ms,...args)};
      window.open=managedOpen;window.setTimeout=managedTimeout;window.__openBrowserArmPopup=token=>{armed=token};
      window.__openBrowserNativePopupCleanup=()=>{window.removeEventListener('click',onClick,true);if(window.open===managedOpen)window.open=nativeOpen;if(window.setTimeout===managedTimeout)window.setTimeout=nativeTimeout;armed=current=undefined;delete window.__openBrowserArmPopup;delete window.__openBrowserNativePopupCleanup};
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
