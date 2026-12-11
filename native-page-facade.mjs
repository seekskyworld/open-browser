import { EventEmitter } from 'node:events';

function expressionFor(pageFunction, arg) {
  if (typeof pageFunction === 'function') return `(${pageFunction.toString()})(${JSON.stringify(arg)})`;
  if (typeof pageFunction === 'string') return pageFunction;
  throw new TypeError('pageFunction must be a function or expression');
}

function matchesRoutePattern(pattern, url) {
  if (pattern instanceof RegExp) {
    pattern.lastIndex = 0;
    return pattern.test(url);
  }
  const value = String(pattern);
  if (value === '*' || value === url) return true;
  let expression = '^';
  for (let index = 0; index < value.length; index++) {
    const character = value[index];
    if (character === '*') {
      if (value[index + 1] === '*') index++;
      expression += '.*';
    } else {
      expression += character.replace(/[\\^$+?.()|[\]{}]/g, '\\$&');
    }
  }
  return new RegExp(expression + '$').test(url);
}

function formatConsoleArg(arg = {}) {
  if ('value' in arg) {
    if (typeof arg.value === 'string') return arg.value.slice(0, 2048);
    if (arg.value === null || typeof arg.value !== 'object') return String(arg.value);
    try { return JSON.stringify(arg.value).slice(0, 2048); } catch { return '[object]'; }
  }
  if (typeof arg.unserializableValue === 'string') return arg.unserializableValue.slice(0, 256);
  if (typeof arg.description === 'string') return arg.description.slice(0, 2048);
  return String(arg.type || 'undefined');
}

function formatConsoleMessage(params = {}) {
  const type = String(params.type || 'log');
  const args = Array.isArray(params.args) ? params.args.slice(0, 32).map(formatConsoleArg) : [];
  const text = args.join(' ').slice(0, 4096);
  const frame = params.stackTrace?.callFrames?.[0];
  const location = frame ? {
    url: String(frame.url || ''),
    lineNumber: Number.isInteger(frame.lineNumber) ? frame.lineNumber : 0,
    columnNumber: Number.isInteger(frame.columnNumber) ? frame.columnNumber : 0,
  } : {url: '', lineNumber: 0, columnNumber: 0};
  const timestamp = Number.isFinite(params.timestamp) ? params.timestamp : Date.now();
  return {
    type: () => type,
    text: () => text,
    args: () => [...args],
    location: () => ({...location}),
    timestamp,
  };
}

/**
 * Page-shaped facade for the native CDP driver.
 *
 * The facade covers the page surface needed by the native service and desktop
 * shell. Unsupported operations fail explicitly at the capability boundary.
 */
export class NativePageFacade extends EventEmitter {
  constructor(nativePage, context = null) {
    super();
    if (!nativePage) throw new TypeError('nativePage is required');
    this.nativePage = nativePage;
    this._context = context;
    this.closed = false;
    this._bindings = new Map();
    this._routes = [];
    this._fetchEnabled = false;
    this._onCdpEvent = event => {
      if (event?.method === 'Fetch.requestPaused') void this.#handleRoute(event);
      else if (event?.method === 'Runtime.consoleAPICalled') this.emit('console', formatConsoleMessage(event.params));
    };
    this.nativePage.on?.('cdpEvent', this._onCdpEvent);
    this.on('newListener', eventName => {
      if (eventName === 'console') void this.enableConsoleEvents().catch(() => {});
    });
    this.mouse = nativePage.mouse;
    this.keyboard = nativePage.keyboard;
    this.main = { page: this, parentFrame: () => null, childFrames: () => [], url: () => this.url(),
      isDetached: () => this.isClosed(), evaluate: (fn, arg) => this.evaluate(fn, arg) };
  }

  isClosed() { return this.closed || this.nativePage.closed; }
  context() { return this._context; }
  setDefaultTimeout(timeout) { this.defaultTimeout = timeout; }
  viewportSize() { return null; }
  mainFrame() { return this.main; }
  frames() {
    const frames = [this.main, ...(this._frameFacades || [])];
    if (!this._frameFacades?.length) frames.push(new NativeDynamicFrameFacade(this));
    return frames;
  }
  updateFrame(frameId, url) {
    this._frameFacades ??= [];
    let frame = this._frameFacades.find(item => item.frameId === frameId);
    if (!frame) { frame = new NativeDynamicFrameFacade(this, frameId, url); this._frameFacades.push(frame); }
    else if (url) frame._url = url;
    return frame;
  }
  locator(selector) {
    if (typeof selector !== 'string' || !selector.trim()) throw new TypeError('selector must be a non-empty string');
    return new NativeLocator(this, selector);
  }
  async focus(selector) {
    return this.locator(selector).focus();
  }
  getByRole(role, options = {}) {
    const implicit = {
      button: 'button',
      textbox: 'input,textarea,[contenteditable="true"]',
      heading: 'h1,h2,h3,h4,h5,h6',
      link: 'a',
      checkbox: 'input[type="checkbox"]',
      radio: 'input[type="radio"]',
      combobox: 'select,input[list]',
      listbox: 'select',
      option: 'option',
      slider: 'input[type="range"]',
    }[role] || role;
    const locator = this.locator(`[role="${cssString(role)}"],${implicit}`);
    if (options.name === undefined) return locator;
    const exact = options.exact === true;
    return new NativeLocator(this, locator.selector, options.name, undefined, exact);
  }
  getByText(text) { return this.locator('*').filter({hasText: text}); }
  getByTitle(title, options = {}) {
    if (typeof title !== 'string' || !title) throw new TypeError('title must be a non-empty string');
    const selector = `[title="${cssString(title)}"]`;
    return new NativeLocator(this, selector, options.name, undefined, options.exact === true);
  }
  frameLocator(selector) {
    if (typeof selector !== 'string' || !selector.trim()) throw new TypeError('frame selector must be a non-empty string');
    return new NativeFrameLocator(this, selector);
  }
  url() { return this.nativePage.targetInfo?.url || ''; }

  async enableConsoleEvents(options) {
    if (typeof this.nativePage.enableRuntimeEvents === 'function')
      return this.nativePage.enableRuntimeEvents(options);
    return this.nativePage.send('Runtime.enable', {}, options);
  }

  async refreshInfo() {
    const info = await this.nativePage.info();
    return info;
  }

  async evaluate(pageFunction, arg) {
    // Match the public Page contract by evaluating in the document's main
    // world. Service-owned semantic readers use the driver's isolated-world
    // method directly, so page scripts cannot alter their observation logic.
    const expression = expressionFor(pageFunction, arg);
    return typeof this.nativePage.evaluate === 'function'
      ? this.nativePage.evaluate(expression, {awaitPromise: true, userGesture: true})
      : this.nativePage.evaluateIsolated(expression, {awaitPromise: true});
  }

  async title() {
    return this.evaluate(() => document.title);
  }

  async goto(url) {
    const previousUrl = this.url();
    const result = await this.nativePage.navigate(url);
    await this.#waitForUrl(url, previousUrl);
    // Target lifecycle events are delivered on the shared browser connection.
    // Give that dispatcher a turn before resolving goto so service listeners
    // can rotate document identity and invalidate old references.
    await new Promise(resolve => setImmediate(resolve));
    return result;
  }

  async setContent(html) {
    if (typeof html !== 'string') throw new TypeError('html must be a string');
    const frameTree = await this.nativePage.frameTree?.();
    const frameId = this.nativePage.mainFrameId || frameTree?.frame?.id;
    if (!frameId) throw Object.assign(new Error('Main frame is unavailable'), {code: 'target_unavailable'});
    await this.nativePage.send('Page.setDocumentContent', {frameId, html});
    await this.#waitForReady();
  }

  async waitForLoadState(state = 'load', {timeout = this.defaultTimeout || 5000} = {}) {
    const deadline = Date.now() + timeout;
    do {
      const ready = await this.nativePage.evaluate('document.readyState').catch(() => 'loading');
      if ((state === 'domcontentloaded' && ready !== 'loading') || (state !== 'domcontentloaded' && ready === 'complete')) return;
      await new Promise(resolve => setTimeout(resolve, 25));
    } while (Date.now() < deadline);
    throw Object.assign(new Error('Load state wait timed out'), {name:'TimeoutError', code:'timeout'});
  }

  async goBack() { return this.#history(-1); }
  async goForward() { return this.#history(1); }
  async #history(delta) {
    const history = await this.nativePage.send('Page.getNavigationHistory');
    const index = history.currentIndex + delta;
    if (index < 0 || index >= history.entries.length) return null;
    await this.nativePage.send('Page.navigateToHistoryEntry', {entryId: history.entries[index].id});
    await this.#waitForReady();
    return this.refreshInfo();
  }

  async waitForURL(expected, {timeout = this.defaultTimeout || 5000} = {}) {
    const matcher = typeof expected === 'function' ? expected : value => typeof expected === 'string' ? value === expected : expected?.test?.(value);
    const deadline = Date.now() + timeout;
    do {
      const current = this.url();
      if (matcher(current)) return current;
      await new Promise(resolve => setTimeout(resolve, 25));
    } while (Date.now() < deadline);
    throw Object.assign(new Error('URL wait timed out'), {name: 'TimeoutError', code: 'timeout'});
  }

  async reload() {
    await this.nativePage.send('Page.reload', {ignoreCache: false, scriptToEvaluateOnLoad: ''});
    await this.#waitForReady();
    const result = await this.refreshInfo();
    return result;
  }

  async bringToFront() {
    return this.nativePage.send('Page.bringToFront');
  }

  async waitForEvent(name, {timeout = this.defaultTimeout || 5000} = {}) {
    if (typeof name !== 'string' || !name) throw new TypeError('event name is required');
    return new Promise((resolve, reject) => {
      let timer;
      const listener = value => { cleanup(); resolve(value); };
      const cleanup = () => { clearTimeout(timer); this.off(name, listener); };
      this.on(name, listener);
      timer = setTimeout(() => { cleanup(); reject(Object.assign(new Error(`Timed out waiting for ${name}`), {name:'TimeoutError', code:'timeout'})); }, timeout);
    });
  }

  async waitForFunction(pageFunction, arg, {timeout = this.defaultTimeout || 5000, polling = 50} = {}) {
    const expression = expressionFor(pageFunction, arg);
    const deadline = Date.now() + timeout;
    do {
      if (await this.nativePage.evaluateIsolated(expression, {awaitPromise:true})) return true;
      await new Promise(resolve => setTimeout(resolve, Math.min(polling, Math.max(1, deadline - Date.now()))));
    } while (Date.now() < deadline);
    throw Object.assign(new Error('Function did not return a truthy value before the timeout'), {name:'TimeoutError', code:'timeout'});
  }

  async screenshot({type = 'png', quality} = {}) {
    const result = await this.nativePage.send('Page.captureScreenshot', {
      format: type === 'jpeg' ? 'jpeg' : 'png',
      ...(type === 'jpeg' && Number.isInteger(quality) ? {quality} : {}),
      fromSurface: true,
    });
    return Buffer.from(result.data || '', 'base64');
  }

  async pdf({landscape = false, displayHeaderFooter = false, printBackground = true,
    scale = 1, paperWidth, paperHeight, marginTop, marginBottom, marginLeft, marginRight} = {}) {
    const result = await this.nativePage.send('Page.printToPDF', {
      landscape, displayHeaderFooter, printBackground, scale,
      ...(paperWidth !== undefined && {paperWidth}), ...(paperHeight !== undefined && {paperHeight}),
      ...(marginTop !== undefined && {marginTop}), ...(marginBottom !== undefined && {marginBottom}),
      ...(marginLeft !== undefined && {marginLeft}), ...(marginRight !== undefined && {marginRight}),
    });
    return Buffer.from(result.data || '', 'base64');
  }

  async setViewportSize() {
    throw Object.assign(new Error('Native CDP uses the browser viewport'), {code: 'unsupported_capability'});
  }

  async route(pattern, handler) {
    if (!(typeof pattern === 'string' || pattern instanceof RegExp) || typeof handler !== 'function')
      throw Object.assign(new TypeError('route requires a URL pattern and handler'), {code: 'invalid_params'});
    this._routes.push({pattern, handler});
    if (!this._fetchEnabled) {
      await this.nativePage.send('Fetch.enable', {patterns: [{urlPattern: '*', requestStage: 'Request'}]});
      this._fetchEnabled = true;
    }
  }
  async routeWebSocket() { throw Object.assign(new Error('WebSocket routing is unsupported by Native CDP'), {code: 'unsupported_capability'}); }
  async unroute(pattern, handler) {
    this._routes = this._routes.filter(route => route.pattern !== pattern || (handler && route.handler !== handler));
    if (!this._routes.length && this._fetchEnabled) {
      this._fetchEnabled = false;
      await this.nativePage.send('Fetch.disable').catch(() => {});
    }
  }
  async #handleRoute(event) {
    if (event?.sessionId && event.sessionId !== this.nativePage.sessionId) return;
    const params = event.params || {};
    const url = String(params.request?.url || '');
    const entry = [...this._routes].reverse().find(route => matchesRoutePattern(route.pattern, url));
    const send = (method, body) => this.nativePage.send(method, body, {sessionId: this.nativePage.sessionId});
    if (!entry) { await send('Fetch.continueRequest', {requestId: params.requestId}); return; }
    let settled = false;
    const once = fn => async (...args) => {
      if (settled) return;
      settled = true;
      return fn(...args);
    };
    const route = {
      request: () => ({
        url: () => url,
        method: () => String(params.request?.method || 'GET'),
        headers: () => ({...params.request?.headers}),
        postData: () => params.request?.postData,
        resourceType: () => String(params.resourceType || '').toLowerCase(),
        isNavigationRequest: () => String(params.resourceType || '').toLowerCase() === 'document',
      }),
      continue: once(async options => send('Fetch.continueRequest', {
        requestId: params.requestId,
        ...(options?.url ? {url: String(options.url)} : {}),
        ...(options?.method ? {method: String(options.method)} : {}),
        ...(options?.postData !== undefined ? {postData: String(options.postData)} : {}),
        ...(options?.headers ? {headers: Object.entries(options.headers).map(([name, value]) => ({name, value: String(value)}))} : {}),
      })),
      abort: once(async (errorCode = 'Failed') => send('Fetch.failRequest', {requestId: params.requestId, errorReason: String(errorCode)})),
      fulfill: once(async ({status = 200, headers: responseHeaders = [], body = '', contentType} = {}) => {
        const outputHeaders = Array.isArray(responseHeaders)
          ? responseHeaders.map(item => ({name: String(item.name), value: String(item.value)}))
          : Object.entries(responseHeaders || {}).map(([name, value]) => ({name, value: String(value)}));
        if (contentType && !outputHeaders.some(item => item.name.toLowerCase() === 'content-type'))
          outputHeaders.push({name: 'Content-Type', value: String(contentType)});
        const data = Buffer.isBuffer(body) ? body : Buffer.from(String(body));
        if (!outputHeaders.some(item => item.name.toLowerCase() === 'content-length'))
          outputHeaders.push({name: 'Content-Length', value: String(data.byteLength)});
        return send('Fetch.fulfillRequest', {requestId: params.requestId, responseCode: Number(status), responseHeaders: outputHeaders, body: data.toString('base64')});
      }),
    };
    try {
      await entry.handler(route);
      if (!settled) await route.continue();
    } catch (error) {
      if (!settled) await route.abort('Failed').catch(() => {});
      this.emit('routeerror', error);
    }
  }
  async exposeBinding(name, callback) {
    if (typeof name !== 'string' || !/^[A-Za-z_$][\w$]*$/.test(name) || typeof callback !== 'function')
      throw Object.assign(new TypeError('exposeBinding requires a valid name and callback'), {code: 'invalid_params'});
    if (this._bindings.has(name)) throw Object.assign(new Error('Binding already exists'), {code: 'binding_exists'});
    const listener = event => {
      if (event?.method !== 'Runtime.bindingCalled' || event.params?.name !== name) return;
      let argument;
      try { argument = event.params.payload ? JSON.parse(event.params.payload) : undefined; }
      catch { argument = undefined; }
      Promise.resolve(callback({
        browserContext: this.context(),
        page: this,
        frame: this.mainFrame(),
      }, argument)).catch(() => {});
    };
    this.nativePage.on('cdpEvent', listener);
    let scriptIdentifier;
    try {
      await this.nativePage.send('Runtime.enable');
      await this.nativePage.send('Runtime.addBinding', {name});
      const bindingName = JSON.stringify(name);
      const wrapper = `(() => {
        const binding = globalThis[${bindingName}];
        if (typeof binding !== 'function' || binding.__openBrowserWrapped) return;
        const wrapped = (...args) => binding(JSON.stringify(args.length ? args[0] : null));
        Object.defineProperty(wrapped, '__openBrowserWrapped', {value: true});
        globalThis[${bindingName}] = wrapped;
      })()`;
      const script = await this.nativePage.send('Page.addScriptToEvaluateOnNewDocument', {source: wrapper});
      scriptIdentifier = script.identifier;
      await this.nativePage.evaluate(wrapper);
    } catch (error) {
      this.nativePage.off('cdpEvent', listener);
      if (scriptIdentifier) await this.nativePage.send('Page.removeScriptToEvaluateOnNewDocument', {identifier: scriptIdentifier}).catch(() => {});
      throw error;
    }
    const binding = {listener, dispose: async () => {
      this.nativePage.off('cdpEvent', listener);
      if (scriptIdentifier) await this.nativePage.send('Page.removeScriptToEvaluateOnNewDocument', {identifier: scriptIdentifier}).catch(() => {});
      await this.nativePage.send('Runtime.removeBinding', {name}).catch(() => {});
      this._bindings.delete(name);
    }};
    this._bindings.set(name, binding);
    return binding;
  }

  async addInitScript(pageFunction, arg) {
    const expression = expressionFor(pageFunction, arg);
    const result = await this.nativePage.send('Page.addScriptToEvaluateOnNewDocument', {source: expression});
    return {dispose: async () => {
      if (result.identifier) await this.nativePage.send('Page.removeScriptToEvaluateOnNewDocument', {identifier: result.identifier}).catch(() => {});
    }};
  }

  async waitForText(text, options) {
    return this.nativePage.waitForText(text, options);
  }

  async close() {
    if (this.isClosed()) return;
    this.closed = true;
    for (const binding of this._bindings.values()) await binding.dispose().catch(() => {});
    this.nativePage.off?.('cdpEvent', this._onCdpEvent);
    if (this._fetchEnabled) await this.nativePage.send('Fetch.disable').catch(() => {});
    this._routes = [];
    await this.nativePage.close();
    this.emit('close');
  }

  async nativeSnapshot(options) { return this.nativePage.snapshot(options); }
  async nativeClick(ref, options) { return this.nativePage.click(ref, options); }
  async nativeFill(ref, value) { return this.nativePage.fill(ref, value); }
  async nativePress(ref, key) { return this.nativePage.press(ref, key); }
  async nativeHover(ref) { return this.nativePage.hover(ref); }
  async nativeScroll(ref, deltaX, deltaY) { return this.nativePage.scroll(ref, deltaX, deltaY); }

  async #waitForUrl(expected, previousUrl = undefined) {
    const deadline = Date.now() + (this.defaultTimeout || 10_000);
    do {
      const info = await this.refreshInfo();
      if (expected && (info.url === expected || urlsEquivalent(info.url, expected))) return info;
      // Chromium canonicalizes an origin URL with a trailing slash and pages
      // commonly redirect after Page.navigate. A changed, usable URL is a
      // successful navigation even when it differs from the requested URL.
      if (expected && previousUrl !== undefined && info.url && info.url !== previousUrl && !/^about:blank(?:#.*)?$/i.test(info.url)) return info;
      if (!expected) return info;
      await new Promise(resolve => setTimeout(resolve, 25));
    } while (Date.now() < deadline);
    throw Object.assign(new Error('Navigation did not reach the requested URL'), {code: 'navigation_timeout'});
  }

  async #waitForReady() {
    const deadline = Date.now() + (this.defaultTimeout || 10_000);
    do {
      try {
        const ready = await this.nativePage.evaluate('document.readyState');
        if (ready === 'interactive' || ready === 'complete') return;
      } catch (error) {
        if (!['evaluation_failed', 'target_closed', 'target_unavailable'].includes(error.code)) throw error;
      }
      await new Promise(resolve => setTimeout(resolve, 25));
    } while (Date.now() < deadline);
    throw Object.assign(new Error('Page did not finish reloading'), {code: 'navigation_timeout'});
  }
}

function cssString(value) {
  return String(value).replaceAll('\\', '\\\\').replaceAll('"', '\\"');
}

/** Minimal selector facade used by the native control plane and extension UI. */
class NativeLocator {
  constructor(page, selector, text = undefined, index = undefined, exact = false, parent = undefined, frameSelector = undefined) {
    this.page = page;
    this.selector = selector;
    this.text = text;
    this.index = index;
    this.exact = exact;
    this.parent = parent;
    this.frameSelector = frameSelector;
  }

  first() { return new NativeLocator(this.page, this.selector, this.text, 0, this.exact, this.parent, this.frameSelector); }
  last() { return new NativeLocator(this.page, this.selector, this.text, -1, this.exact, this.parent, this.frameSelector); }
  filter({hasText} = {}) { return new NativeLocator(this.page, this.selector, hasText, this.index, this.exact, this.parent, this.frameSelector); }
  locator(selector) {
    if (typeof selector !== 'string' || !selector.trim()) throw new TypeError('selector must be a non-empty string');
    return new NativeLocator(this.page, selector, undefined, this.index, false,
      {selector: this.selector, ...(this.text === undefined ? {} : {text: this.text, exact: this.exact})}, this.frameSelector);
  }

  #expression(body, allowMissing = false) {
    const selector = JSON.stringify(this.selector);
    const text = this.text === undefined ? 'undefined' : JSON.stringify(String(this.text));
    const exact = this.exact ? 'true' : 'false';
    const index = this.index === undefined ? 'undefined' : String(this.index);
    const parent = this.parent ? JSON.stringify(this.parent) : 'undefined';
    return `(() => { const parent = ${parent}; const clean = value => String(value || '').trim().replace(/^[^\\p{L}\\p{N}]+/u, ''); const roots = parent ? [...document.querySelectorAll(parent.selector)].filter(el => parent.text === undefined || (parent.exact ? clean(el.getAttribute('aria-label') || el.innerText || el.textContent || '') === parent.text : clean(el.getAttribute('aria-label') || el.innerText || el.textContent || '').includes(parent.text))) : [document]; const all = roots.flatMap(root => [...root.querySelectorAll(${selector})]); const text = ${text}; const exact = ${exact}; const matches = text === undefined ? all : all.filter(el => { const value = clean(el.getAttribute('aria-label') || el.innerText || el.textContent || ''); return exact ? value === text : value.includes(text); }); let el; if (${index} === undefined) el = matches[0]; else { const selectedIndex = ${index} < 0 ? matches.length + ${index} : ${index}; el = matches[selectedIndex]; } if (!el) ${allowMissing ? 'return undefined;' : "throw new Error('Locator target not found');"} ${body} })()`;
  }

  async #run(body, {allowMissing = false} = {}) {
    const expression = this.#expression(body, allowMissing);
    if (!this.frameSelector) return this.page.nativePage.evaluateIsolated(expression, {awaitPromise: true});
    const frameId = /^[A-F0-9]{16,}$/i.test(String(this.frameSelector)) ? String(this.frameSelector) : undefined;
    const tree = frameId ? null : await this.page.nativePage.frameTree();
    const frames = tree?.childFrames || [];
    if (!frameId && !frames.length) {
      if (allowMissing) return 0;
      throw Object.assign(new Error('Frame target not found'), {code: 'target_not_found'});
    }
    return this.page.nativePage.evaluateIsolatedInFrame(frameId || frames[0].frame.id, expression, {awaitPromise: true});
  }
  async #waitForElement() { return this.waitFor({state: 'attached'}); }
  async count() { return (await this.#run('return matches.length', {allowMissing:true})) || 0; }
  async click() {
    await this.#waitForElement();
    const deadline = Date.now() + (this.page.defaultTimeout || 5000);
    do {
      if (await this.isVisible() && await this.#run('return !el.disabled && el.getAttribute("aria-disabled") !== "true"'))
        return this.#clickPointer();
      await new Promise(resolve => setTimeout(resolve, 25));
    } while (Date.now() < deadline);
    throw Object.assign(new Error('Locator target remained disabled'), {code: 'timeout'});
  }
  async #clickPointer() {
    const local = await this.boundingBox();
    if (!local) throw Object.assign(new Error('Locator target not found'), {code: 'target_not_found'});
    const usePointer = await this.#run('return el instanceof HTMLInputElement && el.type === "file"').catch(() => false);
    // Locator clicks are used by the native browser shell and its local
    // control surfaces. Dispatching through the DOM keeps those surfaces
    // reliable in headless Chromium, where compositor mouse coordinates can
    // be unavailable even though the document is fully interactive. File
    // inputs are the exception because Chromium only emits its chooser event
    // for a trusted user gesture.
    if (!this.frameSelector && !usePointer) return this.#run('el.click(); return true');
    let x = local.x + local.width / 2;
    let y = local.y + local.height / 2;
    if (this.frameSelector) {
      const frameBox = await this.page.nativePage.evaluateIsolated(`(() => { const frame = document.querySelector(${JSON.stringify(this.frameSelector)}); if (!frame) return null; const r = frame.getBoundingClientRect(); return {x:r.x,y:r.y}; })()`);
      if (frameBox) { x += frameBox.x; y += frameBox.y; }
    }
    await this.page.nativePage.send('Input.dispatchMouseEvent', {type:'mouseMoved', x, y});
    await this.page.nativePage.send('Input.dispatchMouseEvent', {type:'mousePressed', x, y, button:'left', clickCount:1});
    await this.page.nativePage.send('Input.dispatchMouseEvent', {type:'mouseReleased', x, y, button:'left', clickCount:1});
    return true;
  }
  async fill(value) {
    await this.waitFor({state: 'visible'});
    const next = JSON.stringify(String(value));
    return this.#run(`const value = ${next}; if (el.isContentEditable) el.textContent = value; else { const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(el), 'value')?.set; if (setter) setter.call(el, value); else el.value = value; } el.dispatchEvent(new InputEvent('input', {bubbles:true, inputType:'insertText', data:value})); el.dispatchEvent(new Event('change', {bubbles:true})); return true`);
  }
  async focus() { await this.#waitForElement(); return this.#run('el.focus(); return true'); }
  async getAttribute(name) { await this.#waitForElement(); return this.#run(`return el.getAttribute(${JSON.stringify(name)})`); }
  async innerText() { await this.#waitForElement(); return this.#run('return el.innerText || ""'); }
  async textContent() { await this.#waitForElement(); return this.#run('return el.textContent'); }
  async inputValue() { await this.#waitForElement(); return this.#run('return el.value ?? ""'); }
  async isChecked() {
    await this.#waitForElement();
    return !!(await this.#run('return el.checked === true || el.getAttribute("aria-checked") === "true"'));
  }
  async isDisabled() {
    await this.#waitForElement();
    return !!(await this.#run('return el.disabled === true || el.getAttribute("aria-disabled") === "true"'));
  }
  async isEditable() { await this.#waitForElement(); return !!(await this.#run('return el.isContentEditable || el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement')); }
  async boundingBox() { await this.#waitForElement(); return this.#run('const r=el.getBoundingClientRect(); return {x:r.x,y:r.y,width:r.width,height:r.height}'); }
  async check() { return this.#run('if (el.checked !== true) { el.click(); } return true'); }
  async uncheck() { return this.#run('if (el.checked === true) { el.click(); } return true'); }
  async setInputFiles(files) { const values = Array.isArray(files) ? files : [files]; return this.#run(`if (!(el instanceof HTMLInputElement) || el.type !== 'file') throw new Error('Target is not a file input'); return {count:${JSON.stringify(values.length)}}`); }
  async isVisible() { return !!(await this.#run('const r = el.getBoundingClientRect(); return !!(r.width || r.height) && getComputedStyle(el).visibility !== "hidden"'));
  }
  async evaluate(fn, arg) {
    await this.#waitForElement();
    const source = typeof fn === 'function' ? fn.toString() : String(fn);
    const value = arg === undefined ? 'undefined' : JSON.stringify(arg);
    return this.#run(`return (${source})(el, ${value})`);
  }
  async elementHandle() {
    await this.#waitForElement();
    const marker = `ob-handle-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
    await this.#run(`el.setAttribute('data-open-browser-handle', ${JSON.stringify(marker)}); return true`);
    const page = this.page;
    return {
      evaluate: async (fn, arg) => {
        const source = typeof fn === 'function' ? fn.toString() : String(fn);
        const value = arg === undefined ? 'undefined' : JSON.stringify(arg);
        return page.nativePage.evaluate(`(() => { const el = document.querySelector('[data-open-browser-handle="${cssString(marker)}"]'); return el ? (${source})(el, ${value}) : null; })()`, {awaitPromise: true});
      },
      dispose: async () => page.nativePage.evaluate(`document.querySelector('[data-open-browser-handle="${cssString(marker)}"]')?.removeAttribute('data-open-browser-handle')`).catch(() => {}),
    };
  }
  async waitFor({state = 'visible', timeout = this.page.defaultTimeout || 5000} = {}) {
    const deadline = Date.now() + timeout;
    do {
      const present = (await this.count()) > 0;
      if (state === 'attached' && present) return;
      if (state === 'detached' && !present) return;
      if (state === 'visible' && present && await this.isVisible()) return;
      await new Promise(resolve => setTimeout(resolve, 25));
    } while (Date.now() < deadline);
    throw Object.assign(new Error('Locator wait timed out'), {code: 'timeout'});
  }
  async selectOption(value) {
    await this.#waitForElement();
    const next = JSON.stringify(String(value));
    return this.#run(`if (!(el instanceof HTMLSelectElement)) throw new Error('Target is not a select'); el.value = ${next}; el.dispatchEvent(new Event('input',{bubbles:true})); el.dispatchEvent(new Event('change',{bubbles:true})); return el.value`);
  }
}

class NativeFrameLocator {
  constructor(page, selector) { this.page = page; this.selector = selector; }
  locator(selector) { return new NativeLocator(this.page, selector, undefined, undefined, false, undefined, this.selector); }
  getByRole(role, options = {}) {
    const selector = `[role="${cssString(role)}"],${role === 'button' ? 'button' : role === 'textbox' ? 'input,textarea,[contenteditable="true"]' : role}`;
    return new NativeLocator(this.page, selector, options.name, undefined, options.exact === true, undefined, this.selector);
  }
  getByText(text) { return new NativeLocator(this.page, '*', text, undefined, false, undefined, this.selector); }
}

class NativeDynamicFrameFacade {
  constructor(page, frameId = undefined, url = '') { this.page = page; this.frameId = frameId; this._url = url; }
  isDetached() { return this.page.isClosed(); }
  url() { return this._url; }
  locator(selector) { return new NativeLocator(this.page, selector, undefined, undefined, false, undefined, this.frameId || 'iframe'); }
  async evaluate(fn, arg) {
    const tree = await this.page.nativePage.frameTree();
    const frameId = this.frameId || tree?.childFrames?.[0]?.frame?.id;
    if (!frameId) throw Object.assign(new Error('Frame is unavailable'), {code: 'target_unavailable'});
    const expression = expressionFor(fn, arg);
    return this.page.nativePage.evaluateIsolatedInFrame(frameId, expression, {awaitPromise: true});
  }
  async goto(url) {
    const tree = await this.page.nativePage.frameTree();
    const frameId = this.frameId || tree?.childFrames?.[0]?.frame?.id;
    if (!frameId) throw Object.assign(new Error('Frame is unavailable'), {code: 'target_unavailable'});
    const owner = await this.page.nativePage.send('DOM.getFrameOwner', {frameId});
    const node = owner?.backendNodeId;
    if (!node) throw Object.assign(new Error('Frame owner is unavailable'), {code: 'target_unavailable'});
    await this.page.nativePage.send('DOM.setAttributeValue', {backendNodeId: node, name: 'src', value: String(url)});
    return this.page.nativePage.frameTree();
  }
}

function urlsEquivalent(actual, expected) {
  try {
    const a = new URL(actual);
    const e = new URL(expected);
    if (a.href === e.href) return true;
    return a.origin === e.origin && a.pathname === '/' && e.pathname === '/' &&
      a.search === e.search && a.hash === e.hash;
  } catch {
    return false;
  }
}

export function createNativePageFacade(nativePage, context) {
  return new NativePageFacade(nativePage, context);
}
