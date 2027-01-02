import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { access, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { engineExecutable, engineIdentityMarker, sourceMacEngineDir } from './runtime.mjs';
import { macKeychainArgs, workerUrl, persistentEngineExecutable } from './native-browser-config.mjs';
import { chromiumPrivacyArgs } from './privacy-config.mjs';
import { devtoolsEndpoint, DirectCdpConnection } from './direct-cdp.mjs';
import { NativeTargetManager } from './native-cdp-driver.mjs';
import { createNativePageFacade } from './native-page-facade.mjs';


// Stock Mac Chromium stops receiving DisplayLink ticks when all displays sleep.
// Keep the native clock by default. Opt-in compatibility uses bounded ticks
// and excludes speculative toolbar pages that otherwise keep requesting them.
export function backgroundCaptureArgs(args, headless, platform = process.platform,
  mode = process.env.OPEN_BROWSER_BACKGROUND_CAPTURE) {
  if (platform !== 'darwin' || headless || mode !== '1') return args;
  const result = [...args];
  for (const [flag, feature] of [
    ['--enable-features=', 'ForceMacVSyncTimerForDebugging'],
    ['--disable-features=', 'TopChromeWebUIPrerendering'],
  ]) {
    const index = result.findLastIndex(arg => arg.startsWith(flag));
    if (index < 0) result.push(flag + feature);
    else if (!result[index].slice(flag.length).split(',').includes(feature))
      result[index] += ',' + feature;
  }
  return result;
}

// Newly signed Intel Chromium can spend over 90s starting under Rosetta.
// Only the initial port wait gets this allowance, never CDP requests.
export function nativeStartupTimeout(timeoutMs, platform = process.platform, arch = process.arch, model) {
  if (timeoutMs != null) return timeoutMs;
  if (platform !== 'darwin' || arch !== 'x64') return 15_000;
  return /^Apple M\d/.test(model ?? os.cpus()[0]?.model) ? 150_000 : 90_000;
}

async function waitForPortFile(file, timeoutMs, signal) {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      const raw = await readFile(file, 'utf8');
      if (raw.trim()) return;
    } catch { /* Chromium has not published its endpoint yet. */ }
    if (Date.now() >= deadline) throw Object.assign(new Error('Chromium did not publish DevToolsActivePort'), {code:'browser_start_timeout'});
    try { await delay(25, undefined, {signal}); }
    catch { signal.throwIfAborted(); }
  }
}

/**
 * Start Chromium and expose its browser/target lifecycle through direct CDP.
 * This host owns the native control plane and can also be used by embedding
 * applications that need a persistent browser process without a second
 * automation runtime.
 */
export async function launchNativeBrowser(options = {}) {
  const started = performance.now();
  const deadline = started + nativeStartupTimeout(options.timeoutMs);
  const report = phase => {
    if (process.env.OPEN_BROWSER_STARTUP_TRACE === '1')
      console.error('[startup]', process.arch, phase, Math.round(performance.now()-started), 'ms');
  };
  try { return await startBrowser(options, deadline, report); }
  catch (error) {
    // Cleanup has already completed. Only an early exit of our own temporary
    // process is safe to retry. Never reopen an existing user profile.
    if (options.userDataDir || options.args?.some(arg=>arg.startsWith('--user-data-dir')) ||
        error.code !== 'browser_start_failed' || performance.now() >= deadline) throw error;
    report('retry');
    return startBrowser(options, deadline, report);
  }
}

async function startBrowser({ executablePath, userDataDir, headless = true, args = [], timeoutMs }, deadline, report) {
  const commandTimeout = timeoutMs ?? 15_000;
  const remaining = () => {
    const ms = Math.ceil(deadline-performance.now());
    if (ms <= 0) throw Object.assign(new Error('Browser startup timed out'), {code:'browser_start_timeout'});
    return ms;
  };
  const executable = executablePath || await (sourceMacEngineDir ? persistentEngineExecutable() : engineExecutable());
  const ownedProfile = !userDataDir;
  const profile = userDataDir || await mkdtemp(path.join(os.tmpdir(), 'open-browser-native-profile-'));
  const portFile = path.join(profile, 'DevToolsActivePort');
  const stamp = portFile + '.open-browser';
  const identity = async () => JSON.stringify([await engineIdentityMarker(),
    process.arch, executable, await readFile(portFile,'utf8')]);
  let child;
  let connection;
  let reusedProcess = false;
  // A service can be killed while its Chromium child remains alive. Reuse a
  // responsive endpoint before attempting a second launch against the same
  // profile. Chromium refuses that second launch with SingletonLock, while
  // the existing browser still contains the tabs that recovery needs.
  try {
    await access(portFile);
    connection = new DirectCdpConnection({ endpoint: await devtoolsEndpoint({portFile, browser:true}), timeoutMs: commandTimeout });
    connection.on('error', () => {});
    await connection.connect();
    await connection.send('Browser.getVersion');
    reusedProcess = true;
  } catch {
    await connection?.close().catch(() => {});
    connection = undefined;
    await rm(portFile, {force:true}).catch(() => {});
  }
  if (reusedProcess) {
    const saved = await readFile(stamp,'utf8').catch(()=>null);
    if (saved !== await identity()) {
      await connection.close().catch(()=>{});
      throw Object.assign(new Error('Quit the previous Chromium instance before switching engines.'),
        {code:'engine_restart_required'});
    }
  }
  let stderr = '', closed = false, childClosed;
  const cleanup = async () => {
    if (child) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      await Promise.race([childClosed, delay(3000, undefined, {ref:false})]);
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      child.stderr?.destroy();
      child.unref();
    }
    await connection?.close().catch(() => {});
    if (ownedProfile) await rm(profile, {recursive:true, force:true, maxRetries:3}).catch(() => {});
  };
  try {
    if (!reusedProcess) {
      remaining();
      report('spawn');
      const startup = new AbortController();
      child = spawn(executable, [
        '--user-data-dir=' + profile,
        '--remote-debugging-address=127.0.0.1', '--remote-debugging-port=0',
        '--no-first-run', '--no-default-browser-check', '--disable-sync',
        ...await macKeychainArgs(userDataDir),
        ...(headless ? ['--headless=new'] : []),
        ...backgroundCaptureArgs([...chromiumPrivacyArgs(), ...args], headless),
      ], {
        stdio: ['ignore', 'ignore', 'pipe'],
        // On Windows a non-detached child belongs to the service's
        // kill-on-close job. Preserve a persistent browser across a service
        // crash so the new service can reconnect before a session flush.
        // Normal shutdown still waits for Browser.close and cleans up.
        detached: process.platform === 'win32' && !ownedProfile,
        windowsHide: headless,
      });
      childClosed = new Promise(resolve => child.once('close', resolve));
      child.once('error', error => startup.abort(error));
      child.once('exit', () => startup.abort(Object.assign(new Error('Chromium exited during launch'), {code:'browser_start_failed'})));
      child.stderr.on('data', chunk => { stderr = (stderr + String(chunk)).slice(-4096); });
      await waitForPortFile(portFile, remaining(), startup.signal);
      report('port');
      // A fresh Mac desktop can publish the port before the WebSocket is
      // ready. Retry only this handshake, never relaunch the user's browser.
      const retries = !ownedProfile && process.platform === 'darwin' ? 2 : 0;
      for (let attempt = 0; ; attempt++) {
        startup.signal.throwIfAborted();
        const endpoint = await devtoolsEndpoint({portFile, browser:true});
        connection = new DirectCdpConnection({endpoint, timeoutMs:commandTimeout});
        connection.on('error', () => {});
        try {
          const budget = remaining();
          await connection.connect({timeoutMs:attempt < retries ? Math.min(2000,budget) : budget});
          break;
        } catch (error) {
          startup.signal.throwIfAborted();
          if (attempt >= retries || remaining() <= 100 * (attempt+1)) throw error;
          await connection.close().catch(() => {});
          report('retry-handshake');
          try { await delay(100 * (attempt+1), undefined, {signal:startup.signal}); }
          catch { startup.signal.throwIfAborted(); }
        }
      }
      report('handshake');
      if (!ownedProfile) {
        const pending = stamp+'.'+process.pid;
        await writeFile(pending,await identity(),{mode:0o600,flag:'wx'});
        await rename(pending,stamp);
      }
    }
    const targets = new NativeTargetManager({send: (method, params, sessionId, options) => connection.send(method, params, {...options, sessionId})});
    const dispatchedEvents = new WeakSet();
    connection.on('event', event => { if (targets.handleEvent(event) === true) dispatchedEvents.add(event); });
    await connection.send('Target.setDiscoverTargets', {discover:true}, {timeoutMs:remaining()});
    report('targets');
    const close = async () => {
      if (closed) return;
      closed = true;
      await connection.send('Browser.close').catch(() => {});
      // The protocol reply precedes profile and NetLog flushes. Give our own
      // process time to exit before cleanup escalates to a termination signal.
      if (childClosed) await Promise.race([childClosed, delay(3000, undefined, {ref:false})]);
      await cleanup();
      if (!ownedProfile) {
        await rm(portFile, {force:true}).catch(() => {});
        await rm(stamp, {force:true}).catch(() => {});
      }
    };
    return {
      process: child,
      headless,
      startupTimeout: nativeStartupTimeout(timeoutMs),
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
    await cleanup();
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
    return [...this._workers.values()].filter(w => !w.nativePage.closed &&
      w.nativePage.targetInfo.browserContextId === this.targetBrowserContextId).sort((left, right) => {
      const leftPrimary = left.url() === workerUrl ? 0 : 1;
      const rightPrimary = right.url() === workerUrl ? 0 : 1;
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
    // The facade is indexed before Page and Network finish enabling. Wait
    // for setup before a caller starts the first navigation on this target.
    const pending = this._pagePromises.get(targetId);
    if (pending) return pending;
    const existing = this._pages.get(targetId);
    if (existing && !existing.isClosed()) return existing;
    const promise = (async () => {
      const native = await this.host.targets.attach(targetId);
      if (this._closed) throw Object.assign(new Error('context_closed'),{code:'context_closed'});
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
          page.notifyClosed();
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
          return native.evaluate(expression, {awaitPromise: true});
        },
      };
      this._workers.set(targetId, worker);
      return worker;
    })();
    this._workerPromises.set(targetId, promise);
    try { return await promise; }
    finally { if (this._workerPromises.get(targetId) === promise) this._workerPromises.delete(targetId); }
  }

  // A stopped MV3 worker can disappear from getTargets while its old
  // debugger session still appears live. Reconcile before dispatching work.
  async refreshExtensionWorker() {
    const {targetInfos} = await this.host.connection.send('Target.getTargets', {}, {timeoutMs:750});
    const info = targetInfos.find(t => t.type === 'service_worker' && t.url === workerUrl &&
      t.browserContextId === this.targetBrowserContextId);
    for (const [id, host] of this._workers) {
      if (host.url() === workerUrl && (id !== info?.targetId || host.nativePage.closed))
        this._workers.delete(id);
    }
    if (!info) return;
    const previous = this._workers.get(info.targetId);
    const host = await this.#worker(info.targetId, info);
    if (previous !== host) this.emit('serviceworker', host);
    return host;
  }

  async #handleEvent(event = {}) {
    const method = event.method;
    const params = event.params || {};
    const targetInfo = params.targetInfo;
    // The browser CDP stream is shared by every native context. Chromium
    // includes the owning browserContextId on incognito targets. Filter the
    // event before attaching so one context cannot claim another context's
    // popup or service worker.
    if (method === 'Target.targetCreated' && targetInfo &&
        targetInfo.browserContextId !== this.targetBrowserContextId) {
      if (!this.isDefault || !targetInfo.browserContextId ||
          targetInfo.browserContextId !== await this.refreshDefaultContext()) return;
    }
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
      const worker = this._workers.get(targetInfo.targetId);
      if (worker && worker.url() !== targetInfo.url) {
        worker.nativePage.targetInfo = mergeTargetInfo(worker.nativePage.targetInfo, targetInfo);
        if (worker.url() === workerUrl) this.emit('serviceworker', worker);
      }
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
        this._pages.delete(params.targetId);
        page.notifyClosed();
      }
      this._workers.delete(params.targetId);
      return;
    }
    if (!event.sessionId) return;
    const native = this.host.targets.sessions.get(event.sessionId);
    // A stopped extension may reuse both target and session IDs. Chromium
    // signals a new script environment without another targetCreated.
    if (native?.targetInfo?.type === 'service_worker' && native.targetInfo.url === workerUrl &&
        native.targetInfo.browserContextId === this.targetBrowserContextId) {
      if (method === 'Inspector.targetCrashed') this._workers.delete(native.targetId);
      if (method === 'Inspector.workerScriptLoaded' && !this._workers.has(native.targetId)) {
        const worker = await this.#worker(native.targetId, native.targetInfo);
        this.emit('serviceworker', worker);
      }
      return;
    }
    const page = native && this._pages.get(native.targetId);
    if (!page || page.nativePage !== native) return;
    // Forward the raw target event when the host has not already routed it
    // through NativeTargetManager. Avoids duplicate delivery to facade listeners.
    if (!this.host._dispatchedEvents?.has(event)) page.nativePage.emit('cdpEvent', event);
    if (method === 'Page.frameNavigated' && !params.frame?.parentId) {
      page.nativePage.mainFrameId = params.frame.id;
      page.nativePage.mainLoaderId = params.frame.loaderId;
      const frameUrl = params.frame.url;
      const currentUrl = page.nativePage.targetInfo?.url || '';
      // The initial about:blank frame event can arrive after TargetInfo has
      // already published the requested URL. Do not roll a navigated page
      // back to about:blank while the renderer settles.
      page.nativePage.targetInfo = mergeTargetInfo(page.nativePage.targetInfo,
        frameUrl && (frameUrl !== 'about:blank' || !/^https?:\/\//i.test(currentUrl))
          ? {url: frameUrl} : {});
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
        frameId:params.frameId, loaderId:params.loaderId,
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

  // macOS can unload the last profile without exiting Chromium. Never
  // infer the replacement default from an arbitrary (possibly private) tab.
  async refreshDefaultContext(timeoutMs = 2000) {
    if (this.isDefault) {
      const {defaultBrowserContextId} = await this.host.connection.send('Target.getBrowserContexts', {}, {timeoutMs});
      if (defaultBrowserContextId) this.targetBrowserContextId = defaultBrowserContextId;
    }
    return this.targetBrowserContextId;
  }

  async initialize() {
    if (this.isDefault && !this.targetBrowserContextId) await this.refreshDefaultContext();
    const targets = await this.host.targets.listAllTargets();
    if (this.isDefault && !this.targetBrowserContextId) {
      const ids = new Set(targets.map(target => target.browserContextId).filter(Boolean));
      if (ids.size > 1) throw new Error('Unable to identify the active Chromium profile');
      this.targetBrowserContextId = ids.values().next().value;
    }
    await Promise.allSettled(targets.map(target => {
      if (target.browserContextId !== this.targetBrowserContextId) return;
      if (target.type === 'page') return this.#page(target.targetId, target, {deferDomainInit: true});
      if (target.type === 'service_worker') return this.#worker(target.targetId, target);
      return Promise.resolve();
    }));
    return this;
  }

  // A cold renderer may emit the page before its marker is visible, or take
  // longer than the generic event wait to enable its domains. Join the exact
  // target's pending setup instead of racing a one-shot event.
  async resolveCreatedPage(targetId, marker) {
    const page = await (this._pagePromises.get(targetId) || this.#page(targetId));
    let info = page.nativePage.targetInfo;
    if (info.url !== marker) {
      const deadline = performance.now() + this.defaultTimeout;
      do {
        info = await page.nativePage.info({timeoutMs:Math.max(1, Math.ceil(deadline-performance.now()))});
        if (info.url && info.url !== 'about:blank') break;
        await delay(25);
      } while (!page.isClosed() && performance.now() < deadline);
    }
    if (this.isDefault && info.browserContextId !== this.targetBrowserContextId)
      await this.refreshDefaultContext();
    if (page.isClosed() || info.targetId !== targetId || info.url !== marker ||
        info.browserContextId !== this.targetBrowserContextId)
      throw Object.assign(new Error('Unexpected background target'), {code:'background_page_unavailable'});
    return page;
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
    for (const page of this._pages.values()) page.notifyClosed();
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
      send: (method, params = {}) => this.host.connection.send(method, params,
        method === 'Target.createTarget' ? {timeoutMs: this.host.startupTimeout} : undefined),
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
  // Resolve the owning profile before subscribing to target events. Chromium
  // may restore several regular profiles, each with its own extension worker.
  const {defaultBrowserContextId} = await host.connection.send('Target.getBrowserContexts');
  const context = new NativeBrowserContext(host, {isDefault: true});
  context.targetBrowserContextId = defaultBrowserContextId;
  const browser = new NativeBrowserSurface(host, context);
  await context.initialize();
  return {browser, context};
}

export function nativeLifecycleEnabled() {
  const value = String(process.env.OPEN_BROWSER_NATIVE_LIFECYCLE || '').trim().toLowerCase();
  return ['1', 'true', 'on', 'native'].includes(value) || process.argv.includes('--native-host');
}

