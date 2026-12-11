import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { engineExecutable } from './runtime.mjs';
import { chromiumPrivacyArgs } from './privacy-config.mjs';
import { devtoolsEndpoint, DirectCdpConnection } from './direct-cdp.mjs';
import { NativeTargetManager } from './native-cdp-driver.mjs';
import { createNativePageFacade } from './native-page-facade.mjs';


async function waitForPortFile(file, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      await access(file);
      const raw = await readFile(file, 'utf8');
      if (raw.trim()) return;
    } catch { /* Chromium has not published its endpoint yet. */ }
    if (Date.now() >= deadline) throw Object.assign(new Error('Chromium did not publish DevToolsActivePort'), {code:'browser_start_timeout'});
    await delay(25);
  }
}

/**
 * Start Chromium and expose its browser/target lifecycle through direct CDP.
 * This host owns the native control plane and can also be used by embedding
 * applications that need a persistent browser process without a second
 * automation runtime.
 */
export async function launchNativeBrowser({ executablePath, userDataDir, headless = true, args = [], timeoutMs = 15_000 } = {}) {
  const ownedProfile = !userDataDir;
  const profile = userDataDir || await mkdtemp(path.join(os.tmpdir(), 'open-browser-native-profile-'));
  const executable = executablePath || await engineExecutable();
  const portFile = path.join(profile, 'DevToolsActivePort');
  let child;
  let connection;
  let reusedProcess = false;
  // A service can be killed while its Chromium child remains alive. Reuse a
  // responsive endpoint before attempting a second launch against the same
  // profile. Chromium refuses that second launch with SingletonLock, while
  // the existing browser still contains the tabs that recovery needs.
  try {
    await access(portFile);
    connection = new DirectCdpConnection({ endpoint: await devtoolsEndpoint({portFile, browser:true}), timeoutMs });
    connection.on('error', () => {});
    await connection.connect();
    await connection.send('Browser.getVersion');
    reusedProcess = true;
  } catch {
    await connection?.close().catch(() => {});
    connection = undefined;
    await rm(portFile, {force:true}).catch(() => {});
  }
  if (!reusedProcess) {
    child = spawn(executable, [
      '--user-data-dir=' + profile,
      '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0',
      '--no-first-run', '--no-default-browser-check', '--disable-sync',
      ...(process.platform === 'darwin' ? ['--use-mock-keychain', '--password-store=basic'] : []),
      ...(headless ? ['--headless=new'] : []),
      ...chromiumPrivacyArgs(), ...args,
    ], { stdio: ['ignore', 'ignore', 'pipe'], detached: false });
  }
  let stderr = '';
  child?.stderr?.on('data', chunk => { stderr = (stderr + String(chunk)).slice(-4096); });
  let closed = false;
  try {
    if (!reusedProcess) {
      await waitForPortFile(portFile, timeoutMs);
      connection = new DirectCdpConnection({ endpoint: await devtoolsEndpoint({portFile, browser:true}), timeoutMs });
      connection.on('error', () => {});
      await connection.connect();
    }
    const targets = new NativeTargetManager({send: (method, params, sessionId, options) => connection.send(method, params, {...options, sessionId})});
    const dispatchedEvents = new WeakSet();
    connection.on('event', event => { if (targets.handleEvent(event) === true) dispatchedEvents.add(event); });
    await connection.send('Target.setDiscoverTargets', {discover:true});
    const close = async () => {
      if (closed) return;
      closed = true;
      const childClosed = new Promise(resolve => {
        if (!child || child.exitCode !== null || child.signalCode !== null) resolve();
        else child.once('close', resolve);
      });
      await connection?.send('Browser.close').catch(() => {});
      if (!reusedProcess) {
        if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
        await Promise.race([childClosed, delay(3000)]);
        if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
        child?.stderr?.destroy();
        child?.unref?.();
      }
      await connection?.close().catch(() => {});
      await rm(portFile, {force:true}).catch(() => {});
      if (ownedProfile) await rm(profile, {recursive:true, force:true, maxRetries:3}).catch(() => {});
    };
    return {
      process: child,
      profile,
      portFile,
      connection,
      targets,
      _dispatchedEvents: dispatchedEvents,
      async listTargets() { return targets.listTargets(); },
      async createTarget(url = 'about:blank', options = {}) {
        const result = await connection.send('Target.createTarget', {url, ...options});
        return targets.attach(result.targetId);
      },
      async createBrowserContext(options = {}) {
        const result = await connection.send('Target.createBrowserContext', options);
        if (!result.browserContextId) throw Object.assign(new Error('Chromium did not return a browserContextId'), {code: 'target_unavailable'});
        return result.browserContextId;
      },
      async disposeBrowserContext(browserContextId) {
        if (!browserContextId) return;
        await connection.send('Target.disposeBrowserContext', {browserContextId});
      },
      async closeTarget(targetId) { return connection.send('Target.closeTarget', {targetId}); },
      close,
      get closed() { return closed; },
      get startupDiagnostics() { return stderr; },
    };
  } catch (error) {
    // A Chromium launch can fail immediately when the persistent profile is
    // still owned by a browser left behind after a hard service kill. In that
    // case the child has already emitted `exit` before this cleanup runs, so
    // waiting for a future `close` event would hang startup indefinitely.
    if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
    await new Promise(resolve => {
      if (!child || child.exitCode !== null || child.signalCode !== null) return resolve();
      child.once('close', resolve);
    }).catch(() => {});
    if (ownedProfile) await rm(profile, {recursive:true, force:true, maxRetries:3}).catch(() => {});
    error.startupDiagnostics = stderr;
    throw error;
  }
}

/**
 * A small browser/context surface backed by the native host. It deliberately
 * implements only lifecycle and target operations. Page semantics and input
 * are supplied by NativePageFacade and NativeCdpAdapter, so production callers
 * do not need a second browser automation runtime.
 */
export class NativeBrowserContext extends EventEmitter {
  constructor(host, {browserContextId = undefined, owner = undefined, isDefault = false} = {}) {
    super();
    this.host = host;
    this.browserContextId = browserContextId;
    this.targetBrowserContextId = browserContextId;
    this.owner = owner;
    this.isDefault = isDefault;
    this._pages = new Map();
    this._workers = new Map();
    this._pagePromises = new Map();
    this._workerPromises = new Map();
    this._routes = [];
    this.defaultTimeout = 5000;
    this._closed = false;
    this._onEvent = event => { void this.#handleEvent(event).catch(() => {}); };
    host.connection.on('event', this._onEvent);
  }

  browser() { return this.host.browserSurface; }
  pages() { return [...this._pages.values()].filter(page => !page.isClosed()); }
  serviceWorkers() {
    // The workspace extension uses `worker.js`, while Chromium may expose
    // unrelated profile extension workers first. Keep the native surface's
    // ordering aligned with the browser facade so callers that select the
    // primary worker receive Open Browser's bridge worker.
    return [...this._workers.values()].sort((left, right) => {
      const leftPrimary = left.url().endsWith('/worker.js') ? 0 : 1;
      const rightPrimary = right.url().endsWith('/worker.js') ? 0 : 1;
      return leftPrimary - rightPrimary;
    });
  }
  setDefaultTimeout(timeout) { this.defaultTimeout = timeout; }
  async addCookies(cookies = []) {
    if (!Array.isArray(cookies)) throw new TypeError('cookies must be an array');
    await this.host.connection.send('Storage.setCookies', {
      cookies,
      ...(this.browserContextId ? {browserContextId: this.browserContextId} : {}),
    });
  }
  async cookies(urls = []) {
    const requested = Array.isArray(urls) ? urls : [urls];
    const result = await this.host.connection.send('Storage.getCookies', {
      ...(requested.length ? {urls: requested} : {}),
      ...(this.browserContextId ? {browserContextId: this.browserContextId} : {}),
    });
    return result.cookies || [];
  }

  async #page(targetId, targetInfo, { deferDomainInit = false } = {}) {
    const existing = this._pages.get(targetId);
    if (existing && !existing.isClosed()) return existing;
    const pending = this._pagePromises.get(targetId);
    if (pending) return pending;
    const promise = (async () => {
      const native = await this.host.targets.attach(targetId);
      if (targetInfo) native.targetInfo = mergeTargetInfo(native.targetInfo, targetInfo);
      const page = createNativePageFacade(native, this);
      page.setDefaultTimeout(this.defaultTimeout);
      this._pages.set(targetId, page);
      const targetUrl = targetInfo?.url || native.targetInfo?.url || '';
      const domainOptions = deferDomainInit ? {timeoutMs: 750} : undefined;
      try {
        await native.enablePageEvents(domainOptions);
        // Keep chooser interception on the extension control surface only.
        // Web pages are controlled through the service's native CDP session.
        // Chromium routes a target's chooser event to the most recently enabled
        // session, so enabling it here would steal events from concurrent agent
        // uploads on another CDP connection.
        if (/^chrome-extension:/i.test(targetUrl))
          await native.send('Page.setInterceptFileChooserDialog', {enabled:true}, domainOptions).catch(() => {});
        await native.send('Network.enable', {}, domainOptions).catch(() => {});
      } catch (error) {
        // Chromium's --restore-last-session can defer background/extension tabs
        // until they are activated. Do not fail browser startup when an unloaded
        // restored tab does not answer Page.enable immediately.
        if (!deferDomainInit) {
          this._pages.delete(targetId);
          throw error;
        }
      }
      for (const route of this._routes) await page.route(route.pattern, route.handler);
      return page;
    })();
    this._pagePromises.set(targetId, promise);
    try { return await promise; }
    finally { if (this._pagePromises.get(targetId) === promise) this._pagePromises.delete(targetId); }
  }

  async #worker(targetId, targetInfo) {
    const existing = this._workers.get(targetId);
    if (existing && !existing.nativePage.closed) return existing;
    const pending = this._workerPromises.get(targetId);
    if (pending) return pending;
    const promise = (async () => {
      const native = await this.host.targets.attachAny(targetId);
      native.targetInfo = mergeTargetInfo(native.targetInfo, targetInfo);
      // Extension service-worker globals such as `chrome.tabs` are exposed by
      // Chromium only after the Runtime domain is enabled on the attached
      // target. Enable it before handing the worker to the extension bridge.
      await native.send('Runtime.enable');
      const worker = {
        nativePage: native,
        url: () => native.targetInfo.url || '',
        evaluate: async (fn, arg) => {
          const expression = typeof fn === 'function'
            ? `(${fn.toString()})(${JSON.stringify(arg)})`
            : String(fn);
          let value;
          for (let attempt = 0; attempt < 20; attempt++) {
            value = await native.evaluate(expression, {awaitPromise: true});
            if (value !== undefined) return value;
            await new Promise(resolve => setTimeout(resolve, 50));
          }
          return value;
        },
      };
      this._workers.set(targetId, worker);
      return worker;
    })();
    this._workerPromises.set(targetId, promise);
    try { return await promise; }
    finally { if (this._workerPromises.get(targetId) === promise) this._workerPromises.delete(targetId); }
  }

  async #handleEvent(event = {}) {
    const method = event.method;
    const params = event.params || {};
    const targetInfo = params.targetInfo;
    // The browser CDP stream is shared by every native context. Chromium
    // includes the owning browserContextId on incognito targets. Filter the
    // event before attaching so one context cannot claim another context's
    // popup or service worker.
    if ((method === 'Target.targetCreated') && targetInfo && this.targetBrowserContextId &&
        targetInfo.browserContextId !== this.targetBrowserContextId) return;
    if (method === 'Target.targetCreated' && targetInfo?.type === 'page') {
      const page = await this.#page(targetInfo.targetId, targetInfo);
      this.emit('page', page);
      const opener = [...this._pages.values()].find(candidate =>
        candidate !== page && candidate.nativePage.targetId === targetInfo.openerId);
      if (opener) opener.emit('popup', page);
      return;
    }
    if (method === 'Target.targetCreated' && targetInfo?.type === 'service_worker') {
      const worker = await this.#worker(targetInfo.targetId, targetInfo);
      this.emit('serviceworker', worker);
      return;
    }
    if (method === 'Target.targetInfoChanged' && params.targetInfo?.targetId) {
      const page = this._pages.get(params.targetInfo.targetId);
      if (page) {
        page.nativePage.targetInfo = mergeTargetInfo(page.nativePage.targetInfo, params.targetInfo);
        const extensionPage = /^chrome-extension:/i.test(params.targetInfo.url || '');
        if (extensionPage && !page.nativePage.fileChooserIntercepted) {
          page.nativePage.fileChooserIntercepted = true;
          await page.nativePage.send('Page.setInterceptFileChooserDialog', {enabled:true}).catch(() => {});
        } else if (!extensionPage && page.nativePage.fileChooserIntercepted) {
          page.nativePage.fileChooserIntercepted = false;
          await page.nativePage.send('Page.setInterceptFileChooserDialog', {enabled:false}).catch(() => {});
        }
      }
      return;
    }
    if (method === 'Target.targetDestroyed' && params.targetId) {
      const page = this._pages.get(params.targetId);
      if (page) {
        page.closed = true;
        this._pages.delete(params.targetId);
        page.emit('close');
      }
      this._workers.delete(params.targetId);
      return;
    }
    if (!event.sessionId) return;
    const page = [...this._pages.values()].find(candidate => candidate.nativePage.sessionId === event.sessionId);
    if (!page) return;
    // Forward the raw target event when the host has not already routed it
    // through NativeTargetManager. Avoids duplicate delivery to facade listeners.
    if (!this.host._dispatchedEvents?.has(event)) page.nativePage.emit('cdpEvent', event);
    if (method === 'Page.frameNavigated' && !params.frame?.parentId) {
      page.nativePage.mainFrameId = params.frame.id;
      const frameUrl = params.frame.url;
      const currentUrl = page.nativePage.targetInfo?.url || '';
      // The initial about:blank frame event can arrive after TargetInfo has
      // already published the requested URL. Do not roll a navigated page
      // back to about:blank while the renderer settles.
      page.nativePage.targetInfo = mergeTargetInfo(page.nativePage.targetInfo,
        frameUrl && (frameUrl !== 'about:blank' || !/^https?:\/\//i.test(currentUrl))
          ? {url: frameUrl} : {});
      page.nativePage.invalidateExecutionContext();
      page.emit('framenavigated', page.mainFrame());
    } else if (method === 'Page.frameNavigated' && params.frame?.parentId) {
      page.updateFrame?.(params.frame.id, params.frame.url || '');
      page.emit('framenavigated', page._frameFacades?.find(frame => frame.frameId === params.frame.id));
    } else if (method === 'Page.lifecycleEvent' && params.name === 'DOMContentLoaded') {
      page.emit('domcontentloaded');
    } else if (method === 'Network.responseReceived' && params.response) {
      const response = params.response;
      const headers = Object.fromEntries(Object.entries(response.headers || {})
        .map(([name, value]) => [String(name).toLowerCase(), String(value)]));
      page.emit('response', {
        url: () => String(response.url || ''),
        status: () => Number(response.status) || 0,
        allHeaders: async () => headers,
        request: () => ({resourceType: () => String(params.type || '').toLowerCase()}),
      });
    } else if (method === 'Network.requestWillBeSent') {
      page._requestUrls ??= new Map();
      if (params.requestId && params.request?.url) page._requestUrls.set(params.requestId, String(params.request.url));
    } else if (method === 'Network.loadingFailed') {
      const failedUrl = page._requestUrls?.get(params.requestId) || '';
      page._requestUrls?.delete(params.requestId);
      page.emit('requestfailed', {
        url: () => failedUrl,
        failure: () => ({errorText: String(params.errorText || '')}),
      });
    } else if (method === 'Page.fileChooserOpened') {
      page.emit('filechooser', {
        backendNodeId: params.backendNodeId,
        mode: params.mode,
        setFiles: async files => {
          const entries = Array.isArray(files) ? files : [files];
          if (!entries.length || entries.length > 32) throw Object.assign(new Error('invalid_file'), {code:'invalid_file'});
          const directory = await mkdtemp(path.join(os.tmpdir(), 'open-browser-filechooser-'));
          try {
            const paths = [];
            for (const entry of entries) {
              if (!entry || typeof entry !== 'object' || typeof entry.name !== 'string' || !Buffer.isBuffer(entry.buffer))
                throw Object.assign(new Error('invalid_file'), {code:'invalid_file'});
              const filePath = path.join(directory, path.basename(entry.name));
              await writeFile(filePath, entry.buffer, {mode:0o600});
              paths.push(filePath);
            }
            return await page.nativePage.send('DOM.setFileInputFiles', {
              backendNodeId: Number(params.backendNodeId), files: paths,
            });
          } finally {
            await rm(directory, {recursive:true, force:true}).catch(() => {});
          }
        },
      });
    }
  }

  async initialize() {
    const targets = await this.host.targets.listAllTargets();
    for (const target of targets) {
      if (this.isDefault && !this.targetBrowserContextId && target.browserContextId) {
        this.targetBrowserContextId = target.browserContextId;
        break;
      }
    }
    await Promise.allSettled(targets.map(target => {
      if (target.type === 'page') return this.#page(target.targetId, target, {deferDomainInit: true});
      if (target.type === 'service_worker') return this.#worker(target.targetId, target);
      return Promise.resolve();
    }));
    return this;
  }

  async newPage(options = {}) {
    const page = await this.host.createTarget('about:blank', {
      background: false, focus: true,
      ...(this.browserContextId ? {browserContextId: this.browserContextId} : {}),
    });
    const facade = await this.#page(page.targetId, page.targetInfo);
    if (options.reducedMotion === 'reduce' || options.reducedMotion === 'no-preference')
      await facade.nativePage.send('Emulation.setEmulatedMedia', {features:[{name:'prefers-reduced-motion', value: options.reducedMotion}]}).catch(() => {});
    return facade;
  }

  async waitForEvent(name, {predicate, timeout = this.defaultTimeout} = {}) {
    return new Promise((resolve, reject) => {
      let timer;
      const listener = value => {
        if (predicate && !predicate(value)) return;
        cleanup();
        resolve(value);
      };
      const cleanup = () => {
        clearTimeout(timer);
        this.off(name, listener);
      };
      this.on(name, listener);
      timer = setTimeout(() => { cleanup(); reject(Object.assign(new Error(`Timed out waiting for ${name}`), {name: 'TimeoutError', code: 'timeout'})); }, timeout);
    });
  }

  async newCDPSession(page) {
    if (!page?.nativePage) throw new TypeError('Native page required');
    const { targetId } = page.nativePage;
    const attached = await this.host.connection.send('Target.attachToTarget', {targetId, flatten:true});
    if (!attached.sessionId) throw Object.assign(new Error('Chromium did not return a sessionId'), {code:'target_unavailable'});
    const { EventEmitter } = await import('node:events');
    const session = new EventEmitter();
    session.sessionId = attached.sessionId;
    session.send = (method, params = {}, options = {}) =>
      this.host.connection.send(method, params, {...options, sessionId:attached.sessionId});
    session.detach = async () => {
      await this.host.connection.send('Target.detachFromTarget', {sessionId:attached.sessionId}).catch(() => {});
    };
    return session;
  }

  async close() {
    if (this._closed) return;
    this._closed = true;
    this.host.connection.off('event', this._onEvent);
    for (const page of this._pages.values()) page.closed = true;
    this._pages.clear();
    this._workers.clear();
    if (!this.isDefault) await this.host.disposeBrowserContext(this.browserContextId).catch(() => {});
    this.owner?._contexts?.delete(this);
  }

  async route(pattern, handler) {
    if (!(typeof pattern === 'string' || pattern instanceof RegExp) || typeof handler !== 'function')
      throw Object.assign(new TypeError('route requires a URL pattern and handler'), {code: 'invalid_params'});
    this._routes.push({pattern, handler});
    await Promise.all(this.pages().map(page => page.route(pattern, handler)));
  }
  async routeWebSocket() { throw Object.assign(new Error('WebSocket routing is unsupported by Native CDP'), {code: 'unsupported_capability'}); }
  async unroute(pattern, handler) {
    this._routes = this._routes.filter(route => route.pattern !== pattern || (handler && route.handler !== handler));
    await Promise.all(this.pages().map(page => page.unroute(pattern, handler)));
  }
}

function mergeTargetInfo(previous = {}, next = {}) {
  return {
    ...previous,
    ...next,
    // Chromium emits an intermediate targetInfoChanged event with an empty
    // URL while a renderer swaps. Preserve the last usable URL until the
    // corresponding frame navigation event arrives.
    ...(next.url ? {url: next.url} : previous.url ? {url: previous.url} : {}),
  };
}

export class NativeBrowserSurface extends EventEmitter {
  constructor(host, context) {
    super();
    this.host = host;
    this.context = context;
    this.defaultContext = context;
    this.__openBrowserDevtoolsPortFile = host.portFile;
    this._contexts = new Set([context]);
    host.browserSurface = this;
    host.connection.on('close', () => this.emit('disconnected'));
  }

  newBrowserCDPSession() {
    return Promise.resolve({
      send: (method, params = {}) => this.host.connection.send(method, params),
      detach: async () => {},
    });
  }
  async newPage(options = {}) { return this.context.newPage(options); }
  async newContext(options = {}) {
    const browserContextId = await this.host.createBrowserContext({
      disposeOnDetach: false,
      ...(options.proxyServer ? {proxyServer: options.proxyServer} : {}),
    });
    const context = new NativeBrowserContext(this.host, {browserContextId, owner: this});
    this._contexts.add(context);
    return context;
  }
  // Match Chromium's public browser surface. The default context is the
  // browser itself and is intentionally omitted from the disposable context
  // list, so callers can use contexts() to track only allocated profiles.
  contexts() { return [...this._contexts].filter(context => !context._closed && !context.isDefault); }
  async version() {
    const result = await this.host.connection.send('Browser.getVersion');
    return result.product || result.userAgent || 'Chromium';
  }
  async close() { return this.host.close(); }
}

export async function createNativeBrowserSurface(host) {
  const context = new NativeBrowserContext(host, {isDefault: true});
  const browser = new NativeBrowserSurface(host, context);
  await context.initialize();
  return {browser, context};
}

export function nativeLifecycleEnabled() {
  const value = String(process.env.OPEN_BROWSER_NATIVE_LIFECYCLE || '').trim().toLowerCase();
  return ['1', 'true', 'on', 'native'].includes(value) || process.argv.includes('--native-host');
}

