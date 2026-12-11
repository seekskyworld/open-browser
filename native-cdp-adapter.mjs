import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import { devtoolsEndpoint, DirectCdpConnection } from './direct-cdp.mjs';
import { NativeTargetManager } from './native-cdp-driver.mjs';
import { NativeDialogController, NativeDownloadTracker, NativeFileChooser, NativePopupBridge } from './native-browser-features.mjs';
import { inspectDocument } from './page-observation.mjs';
import { randomUUID } from 'node:crypto';
import { createNativePageFacade } from './native-page-facade.mjs';
import { recordBlocked } from './network-policy.mjs';

function commandLineDirectory(argumentsList) {
  const value = argumentsList.find(argument => argument.startsWith('--user-data-dir='));
  return value?.slice('--user-data-dir='.length);
}

function summaryExpression(origins, options) {
  const allowed = JSON.stringify(origins);
  const settings = JSON.stringify({...options, origins});
  return `(${allowed}.includes(self.origin) && ${allowed}.includes(location.origin)) ? (${inspectDocument.toString()})(${settings}).summary : null`;
}

function canvasBridgeExpression(origins) {
  const allowed = JSON.stringify(origins);
  return `(${allowed}.includes(self.origin) && ${allowed}.includes(location.origin)) ? (async () => {
    const bridge = globalThis.__openBrowserCanvasSnapshot;
    if (typeof bridge !== 'function') return null;
    let value;
    try { value = await bridge(); } catch { return null; }
    if (!value || typeof value !== 'object') return null;
    const clamp = item => typeof item === 'string' ? item.slice(0, 4096) : item;
    const rows = key => Array.isArray(value[key]) ? value[key].slice(0, 512).map(row => {
      if (!row || typeof row !== 'object') return null;
      return Object.fromEntries(Object.entries(row).slice(0, 24).map(([name, field]) => [name, clamp(field)]));
    }).filter(Boolean) : [];
    return {adapter:'open-browser-canvas-bridge', version:value.version || 1,
      snapshotVersion: typeof value.snapshotVersion === 'string' ? value.snapshotVersion.slice(0,160) : undefined,
      nodes:rows('nodes'), edges:rows('edges'), messages:rows('messages'), attachments:rows('attachments')};
  })() : null`;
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

function textExpression(origins, options) {
  const allowed = JSON.stringify(origins);
  const settings = JSON.stringify({...options, origins, textOnly:true});
  return `(${allowed}.includes(self.origin) && ${allowed}.includes(location.origin)) ? (${inspectDocument.toString()})(${settings}) : null`;
}

function domCanvasExpression(origins) {
  const allowed = JSON.stringify(origins);
  const settings = JSON.stringify({canvas:true, origins});
  return `(${allowed}.includes(self.origin) && ${allowed}.includes(location.origin)) ? (${inspectDocument.toString()})(${settings}) : null`;
}

function nativeTargetState(kind) {
  return `function(actionKind) {
    const node = this;
    const composedExcluded = selector => {
      for (let current = node; current; current = current.assignedSlot || current.parentElement || current.getRootNode().host)
        if (current.matches?.(selector)) return true;
      return false;
    };
    if (!node.isConnected || composedExcluded('[aria-hidden="true" i],[inert],[data-open-browser-private]')) return {code:'stale_ref'};
    const rect = node.getBoundingClientRect();
    const style = getComputedStyle(node);
    if (!rect.width || !rect.height || style.visibility === 'hidden' || style.display === 'none' || Number(style.opacity) === 0)
      return {code:'target_not_actionable'};
    // Label activation is semantic. Its box can contain inline caption spans
    // or overlap adjacent labels while Chromium still dispatches activation
    // to the associated control, so center-point hit testing is unreliable.
    if (actionKind === 'click' && node.localName === 'label') return {code:null, visible:true};
    const center = {x:rect.x + rect.width / 2, y:rect.y + rect.height / 2};
    const hit = document.elementFromPoint(center.x, center.y);
    if (['click','doubleClick','hover','press','scroll','drag'].includes(actionKind) && hit && hit !== node && !node.contains(hit)) {
      const obstruction = hit.getBoundingClientRect();
      const dialog = hit.closest?.('dialog,[role="dialog"],[role="alertdialog"],[aria-modal="true"]');
      return {code:'target_obscured', obstruction:{targetBounds:{x:rect.x,y:rect.y,width:rect.width,height:rect.height},
        element:hit.localName || 'other', inDialog:!!dialog,
        cause:dialog ? 'foreground_dialog' : 'element_intercepts_pointer',
        nextAction:dialog ? 'inspect_dialog' : 'observe_target', obstructionBounds:{x:obstruction.x,y:obstruction.y,width:obstruction.width,height:obstruction.height},
        ...(dialog && (() => { const bounds = dialog.getBoundingClientRect(); return {dialogBounds:{x:bounds.x,y:bounds.y,width:bounds.width,height:bounds.height}}; })())}};
    }
    const control = node.control ?? node;
    if (['click','doubleClick','press','scroll','drag','hover'].includes(actionKind) && control.disabled)
      return {code:'target_not_actionable'};
    if (actionKind === 'setChecked' && !control.matches?.('input[type="checkbox"],input[type="radio"],[role="checkbox"],[role="switch"],[role="radio"]')) return {code:'invalid_actions'};
    if ((actionKind === 'fill' || actionKind === 'fillCredential') && !(control instanceof HTMLInputElement || control instanceof HTMLTextAreaElement || control.isContentEditable)) return {code:'invalid_actions'};
    if (actionKind === 'fill' && control.matches?.('input[type="password"]')) return {code:'credential_ref_required'};
    if (node.localName === 'label' && !['click','setChecked'].includes(actionKind)) return {code:'invalid_actions'};
    return {code:null, visible:true, editable:control instanceof HTMLInputElement || control instanceof HTMLTextAreaElement || control.isContentEditable,
      value:'value' in control ? String(control.value ?? '') : undefined,
      checked:'checked' in control ? control.checked : undefined,
      disabled:!!control.disabled};
  }`;
}

const passiveResourceTypes = new Set(['Stylesheet', 'Image', 'Font', 'Media', 'stylesheet', 'image', 'font', 'media']);

function nativeNetworkPolicy(connection, page, {origins = new Set(), resourceOrigins = new Set(), recordPage, onBlocked, browserContextId} = {}) {
  let released = false;
  const passiveCookieBaselines = new Map();
  const sandbox = "sandbox allow-same-origin allow-scripts allow-forms allow-downloads allow-modals allow-pointer-lock " +
    "allow-presentation allow-orientation-lock allow-storage-access-by-user-activation; worker-src 'none'";
  const isResponse = params => Number.isInteger(params.responseStatusCode);
  const header = (headers = [], name) => headers.find(item => String(item.name).toLowerCase() === name)?.value;
  const requestHeaders = (headers = {}) => Array.isArray(headers)
    ? headers.map(item => ({name: String(item.name), value: String(item.value ?? '')}))
    : Object.entries(headers || {}).map(([name, value]) => ({name, value: String(value ?? '')}));
  const originFor = url => {
    if (['http:', 'https:'].includes(url.protocol)) return url.origin;
    if (['ws:', 'wss:'].includes(url.protocol)) return `${url.protocol === 'wss:' ? 'https:' : 'http:'}//${url.host}`;
    return '';
  };
  const allow = (params = {}) => {
    const request = params.request || {};
    let url;
    try { url = new URL(request.url); } catch { return false; }
    if (url.username || url.password) return false;
    const origin = originFor(url);
    if (!origin) return false;
    if (origins.has(origin)) return true;
    return resourceOrigins.has(origin) && passiveResourceTypes.has(params.resourceType) && ['GET', 'HEAD'].includes(request.method);
  };
  const blocked = (params, reason = 'origin_denied') => {
    const request = params.request || {};
    let url;
    try { url = new URL(request.url); } catch { return; }
    const origin = originFor(url);
    const resourceType = String(params.resourceType || 'other').toLowerCase();
    recordBlocked(recordPage, origin, resourceType, reason);
    onBlocked?.(origin, passiveResourceTypes.has(params.resourceType) ? 'resource' : 'navigation', resourceType, reason);
  };
  const continueRequest = params => connection.send('Fetch.continueRequest', {
    requestId: params.requestId,
  }, {sessionId: page.sessionId});
  const continueResponse = params => connection.send('Fetch.continueResponse', {requestId: params.requestId}, {sessionId: page.sessionId});
  const failRequest = params => connection.send('Fetch.failRequest', {requestId: params.requestId, errorReason: 'BlockedByClient'}, {sessionId: page.sessionId});
  const cookieKey = cookie => JSON.stringify([
    cookie.name, cookie.domain || '', cookie.path || '/',
    cookie.partitionKey?.topLevelSite || '', !!cookie.partitionKey?.hasCrossSiteAncestor,
  ]);
  const cookieParams = cookie => Object.fromEntries(Object.entries({
    name: cookie.name, value: cookie.value, url: cookie.url,
    domain: cookie.domain, path: cookie.path, secure: cookie.secure,
    httpOnly: cookie.httpOnly, sameSite: cookie.sameSite, expires: cookie.expires,
    priority: cookie.priority, sameParty: cookie.sameParty,
    sourceScheme: cookie.sourceScheme, sourcePort: cookie.sourcePort,
    partitionKey: cookie.partitionKey,
  }).filter(([, value]) => value !== undefined));
  const storageParams = params => browserContextId ? {...params, browserContextId} : params;
  const storageSend = (method, params) => connection.send(method, storageParams(params));
  const capturePassiveCookies = async () => {
    for (const origin of resourceOrigins) {
      try {
        const result = await storageSend('Storage.getCookies', {urls: [`${origin}/`]});
        passiveCookieBaselines.set(origin, new Map((result.cookies || []).map(cookie => [cookieKey(cookie), cookie])));
      } catch {
        passiveCookieBaselines.set(origin, new Map());
      }
    }
  };
  const restorePassiveCookies = async url => {
    let parsed;
    try { parsed = new URL(url); } catch { return; }
    const baseline = passiveCookieBaselines.get(parsed.origin);
    if (!baseline) return;
    let current;
    try { current = (await storageSend('Storage.getCookies', {urls: [url]})).cookies || []; }
    catch { return; }
    const currentByKey = new Map(current.map(cookie => [cookieKey(cookie), cookie]));
    await Promise.all(current.filter(cookie => !baseline.has(cookieKey(cookie))).map(cookie => {
      return page.send('Network.deleteCookies', {
        name: cookie.name, url, domain: cookie.domain, path: cookie.path,
        ...(cookie.partitionKey ? {partitionKey: cookie.partitionKey} : {}),
      }).catch(() => {});
    }));
    await Promise.all([...baseline].filter(([key, cookie]) => {
      const now = currentByKey.get(key);
      return !now || now.value !== cookie.value;
    }).map(([, cookie]) => storageSend('Storage.setCookies', {cookies: [cookieParams(cookie)]}).catch(() => {})));
  };
  const handler = (params = {}, event = {}) => {
    if (event.sessionId !== page.sessionId) return;
    if (released) {
      void (isResponse(params) ? continueResponse(params) : continueRequest(params)).catch(() => {});
      return;
    }
    const request = params.request || {};
    const response = isResponse(params);
    if (!allow(params)) {
      blocked(params);
      void failRequest(params).catch(() => {});
      return;
    }
    const origin = (() => { try { return originFor(new URL(request.url)); } catch { return ''; } })();
    const passive = !origins.has(origin);
    if (!response) {
      if (!passive) {
        void continueRequest(params).catch(() => {});
        return;
      }
      // Passive resources are fetched as anonymous requests. Keep only a
      // small cache-negotiation header set for passive resources
      // and drop cookies, authorization, referrers and profile-derived hints.
      const headers = requestHeaders(request.headers).filter(item =>
        ['accept', 'range'].includes(item.name.toLowerCase()));
      headers.push({name: 'Cookie', value: ''}, {name: 'Referer', value: ''});
      void connection.send('Fetch.continueRequest', {requestId: params.requestId, headers}, {sessionId: page.sessionId}).catch(() => {});
      return;
    }
    const location = header(params.responseHeaders, 'location');
    if (location) {
      try {
        const next = new URL(location, request.url);
        const nextParams = {...params, request: {...request, url: next.href}};
        if (!allow(nextParams)) { blocked(nextParams); void failRequest(params).catch(() => {}); return; }
      } catch { blocked(params, 'invalid_redirect'); void failRequest(params).catch(() => {}); return; }
    }
    const changed = [];
    for (const item of params.responseHeaders || []) {
      if (passive && String(item.name).toLowerCase() === 'set-cookie') continue;
      changed.push(item);
    }
    const document = String(params.resourceType || '').toLowerCase() === 'document';
    if (!passive && document && params.responseStatusCode >= 200 && params.responseStatusCode < 300)
      changed.push({name:'Content-Security-Policy', value:sandbox});
    const responseChanged = changed.length !== (params.responseHeaders || []).length ||
      changed.some((item, index) => item !== params.responseHeaders?.[index]);
    void (responseChanged
      ? connection.send('Fetch.continueResponse', {
        requestId: params.requestId,
        responseCode: params.responseStatusCode,
        responsePhrase: params.responseStatusText || '',
        responseHeaders: changed,
      }, {sessionId: page.sessionId})
      : continueResponse(params)).then(() => passive ? restorePassiveCookies(request.url) : undefined).catch(error => {
        if (process.env.DEBUG?.includes('native-network')) console.error('native network response continuation failed', error);
        return failRequest(params).catch(() => {});
      });
  };
  connection.on('Fetch.requestPaused', handler);
  return page.send('Fetch.enable', {patterns: [
    {urlPattern: '*', requestStage: 'Request'},
    {urlPattern: '*', requestStage: 'Response'},
  ]}).then(async () => {
    await capturePassiveCookies();
    return async () => {
    released = true;
    connection.off('Fetch.requestPaused', handler);
    await page.send('Fetch.disable').catch(() => {});
    };
  });
}

export function installNativeNetworkPolicy(connection, page, options) {
  return nativeNetworkPolicy(connection, page, options);
}

/**
 * Creates a direct browser-process CDP adapter from a running Chromium.
 * The host publishes DevToolsActivePort itself. A generic browser surface may
 * still supply a CDP discovery session for embedders, but no automation
 * runtime is imported or required by this adapter.
 */
export async function createNativeCdpAdapter(browser, {timeoutMs = 10_000, portFile} = {}) {
  const resolvedPortFile = portFile || browser?.__openBrowserDevtoolsPortFile || browser?.host?.portFile;
  if (!resolvedPortFile && (!browser || typeof browser.newBrowserCDPSession !== 'function'))
    throw Object.assign(new TypeError('A native browser surface or CDP discovery session is required'), {code: 'native_cdp_unavailable'});
  const discovery = resolvedPortFile ? null : await browser.newBrowserCDPSession();
  let connection;
  try {
    const command = discovery ? await discovery.send('Browser.getBrowserCommandLine') : null;
    const userDataDir = commandLineDirectory(command?.arguments || []);
    if (!resolvedPortFile && !userDataDir) throw new Error('Chromium did not expose its user-data directory');
    const endpoint = await devtoolsEndpoint({portFile: resolvedPortFile || path.join(userDataDir, 'DevToolsActivePort'), browser: true});
    connection = new DirectCdpConnection({endpoint, timeoutMs});
    // EventEmitter treats an unhandled error event as a process-level throw.
    // The adapter surfaces command failures through observe(), so keep socket
    // diagnostics available without turning a disconnect into an uncaught throw.
    connection.on('error', () => {});
  } finally {
    if (discovery) await discovery.detach().catch(() => {});
  }
  const targets = new NativeTargetManager({
    send: (method, params, sessionId) => connection.send(method, params, {sessionId}),
  });
  connection.on('event', event => targets.handleEvent(event));
  connection.on('event', event => {
    if (event.method === 'Page.frameNavigated' && !event.params?.frame?.parentId) {
      const page = [...targets.pages.values()].find(candidate => candidate.sessionId === event.sessionId);
      if (page) page.mainFrameId = event.params.frame.id;
    }
    if (event.method !== 'Page.frameNavigated' && event.method !== 'Runtime.executionContextDestroyed') return;
    const page = [...targets.pages.values()].find(candidate => candidate.sessionId === event.sessionId);
    page?.invalidateExecutionContext();
  });
  connection.on('close', () => {
    for (const page of targets.pages.values()) page.closed = true;
    targets.pages.clear();
  });
  await connection.connect();
  // Keep the target cache synchronized with renderer lifecycle events. This
  // makes a subsequent observation reattach a fresh session after a tab is
  // closed, navigated into a replacement renderer, or manually detached.
  // Target discovery is owned by NativeBrowserContext on the host connection.
  // A second discovery stream would duplicate target lifecycle events without
  // adding capabilities to this command-oriented adapter.
  const dialogController = new NativeDialogController(connection);
  const fileChooser = new NativeFileChooser(connection);
  const popupBridge = new NativePopupBridge(connection);
  // Popup creation is already delivered by the host/context target stream.
  // Enabling a second CDP client's auto-attach here can pause or starve the
  // opener's Runtime.evaluate while Chromium negotiates duplicate sessions.
  // Keep popupTracking opt-in for callers that explicitly need target events.
  const popupTracking = null;
  const downloadTrackers = new Set();
  // Chromium exposes one actionable file chooser at a time. Serialize agent
  // uploads on this browser connection so concurrent workspaces cannot steal
  // each other's chooser event.
  let uploadQueue = Promise.resolve();
  return {
    targets,
    connection,
    dialogController,
    fileChooser,
    popupBridge,
    popupTracking,
    async pageFacade(tab) {
      if (!tab?.targetId) throw Object.assign(new Error('Page target is unavailable'), {code: 'native_target_unavailable'});
      return createNativePageFacade(await targets.attach(tab.targetId));
    },
    async pageForTab(tab) {
      if (!tab?.targetId) throw Object.assign(new Error('Page target is unavailable'), {code: 'native_target_unavailable'});
      return targets.attach(tab.targetId);
    },
    async attachDialogs(tab, onDialog) {
      // Subscribe on the same target session used by native actions. Chromium
      // can deliver javascriptDialogOpening to only one attached session while
      // a modal blocks the input command. A transient second session therefore
      // makes dialog ownership timing-dependent. The shared page session keeps
      // the event and Page.handleJavaScriptDialog command on one stream.
      const page = tab.nativePage || await targets.attach(tab.targetId);
      const detach = await dialogController.attach(page, onDialog);
      return async () => {
        await detach?.();
      };
    },
    async attachConsole(tab, onConsole) {
      if (!tab?.targetId) throw Object.assign(new Error('Page target is unavailable'), {code: 'native_target_unavailable'});
      if (typeof onConsole !== 'function') throw new TypeError('onConsole must be a function');
      // The adapter owns a separate browser-level CDP connection from the
      // service/browser surface. A tab may already carry a NativeCdpPage that
      // belongs to that other connection. Listening on this adapter's
      // connection while enabling Runtime on the foreign session loses every
      // Runtime.consoleAPICalled event. Always attach through this adapter so
      // the session and event stream share the same transport.
      const page = await targets.attach(tab.targetId);
      const executionContexts = new Map();
      const rememberContext = (params = {}, event = {}) => {
        if (event.sessionId !== page.sessionId || !params.context?.id) return;
        const context = params.context;
        const frameId = context.auxData?.frameId;
        const origin = typeof context.origin === 'string' ? context.origin : '';
        executionContexts.set(Number(context.id), {frameId, origin, uniqueId: context.uniqueId});
      };
      const forgetContext = (params = {}, event = {}) => {
        if (event.sessionId !== page.sessionId) return;
        if (Number.isInteger(params.executionContextId)) executionContexts.delete(Number(params.executionContextId));
        if (params.executionContextUniqueId) {
          for (const [id, context] of executionContexts)
            if (context.uniqueId === params.executionContextUniqueId) executionContexts.delete(id);
        }
      };
      const clearContexts = (_params = {}, event = {}) => {
        if (event.sessionId === page.sessionId) executionContexts.clear();
      };
      const sourceFor = (params = {}) => {
        const context = executionContexts.get(Number(params.executionContextId));
        const frame = params.stackTrace?.callFrames?.[0];
        let url = String(frame?.url || '');
        if (!url && context?.origin) url = context.origin === 'null' ? '' : `${context.origin}/`;
        let origin = context?.origin || '';
        try { if (!origin && url) origin = new URL(url).origin; } catch {}
        return {url, origin, frameId: context?.frameId};
      };
      const listener = (params = {}, event = {}) => {
        if (event.sessionId !== page.sessionId) return;
        const args = Array.isArray(params.args) ? params.args.slice(0, 32).map(formatConsoleArg) : [];
        const source = sourceFor(params);
        onConsole({
          type: String(params.type || 'log'),
          text: args.join(' ').slice(0, 4096),
          args,
          origin: source.origin,
          frameId: source.frameId,
          location: {
            url: source.url,
            lineNumber: Number.isInteger(params.stackTrace?.callFrames?.[0]?.lineNumber)
              ? params.stackTrace.callFrames[0].lineNumber : 0,
            columnNumber: Number.isInteger(params.stackTrace?.callFrames?.[0]?.columnNumber)
              ? params.stackTrace.callFrames[0].columnNumber : 0,
          },
          timestamp: Number.isFinite(params.timestamp) ? params.timestamp : Date.now(),
        });
      };
      const exceptionListener = (params = {}, event = {}) => {
        if (event.sessionId !== page.sessionId) return;
        const details = params.exceptionDetails || {};
        const exception = details.exception || {};
        const source = sourceFor({
          executionContextId: details.executionContextId,
          stackTrace: details.stackTrace,
        });
        const text = String(exception.description || details.text || 'Uncaught JavaScript exception');
        onConsole({
          type: 'error', text: text.slice(0, 4096), args: [text.slice(0, 2048)],
          origin: source.origin, frameId: source.frameId,
          location: {url: source.url, lineNumber: Number.isInteger(details.lineNumber) ? details.lineNumber : 0,
            columnNumber: Number.isInteger(details.columnNumber) ? details.columnNumber : 0},
          timestamp: Number.isFinite(params.timestamp) ? params.timestamp : Date.now(),
        });
      };
      connection.on('Runtime.executionContextCreated', rememberContext);
      connection.on('Runtime.executionContextDestroyed', forgetContext);
      connection.on('Runtime.executionContextsCleared', clearContexts);
      connection.on('Runtime.consoleAPICalled', listener);
      connection.on('Runtime.exceptionThrown', exceptionListener);
      try {
        await page.enableRuntimeEvents();
      } catch (error) {
        connection.off('Runtime.executionContextCreated', rememberContext);
        connection.off('Runtime.executionContextDestroyed', forgetContext);
        connection.off('Runtime.executionContextsCleared', clearContexts);
        connection.off('Runtime.consoleAPICalled', listener);
        connection.off('Runtime.exceptionThrown', exceptionListener);
        throw error;
      }
      return async () => {
        connection.off('Runtime.executionContextCreated', rememberContext);
        connection.off('Runtime.executionContextDestroyed', forgetContext);
        connection.off('Runtime.executionContextsCleared', clearContexts);
        connection.off('Runtime.consoleAPICalled', listener);
        connection.off('Runtime.exceptionThrown', exceptionListener);
        executionContexts.clear();
      };
    },
    async installPopupBridge(tab, accept) {
      const page = await targets.attach(tab.targetId);
      // Keep popup/input events on the same adapter-owned session as actions.
      tab.nativePage = page;
      return popupBridge.attach(page, accept);
    },
    async installNetworkPolicy(tab, options) {
      return nativeNetworkPolicy(connection, await targets.attach(tab.targetId), {...options, recordPage:tab.page});
    },
    async visualHandle(tab) {
      if (!tab?.targetId) throw Object.assign(new Error('Page target is unavailable'), {code:'native_target_unavailable'});
      const page = await targets.attach(tab.targetId);
      return {session: page, page, detach: async () => {}};
    },
    async createDownloadTracker(tab, options = {}) {
      const page = await targets.attach(tab.targetId);
      const tree = await page.send('Page.getFrameTree');
      const frameIds = new Set();
      const collectFrames = node => {
        if (!node?.frame?.id) return;
        frameIds.add(node.frame.id);
        for (const child of node.childFrames || []) collectFrames(child);
      };
      collectFrames(tree.frameTree);
      const frameId = options.frameId || tree.frameTree?.frame?.id;
      if (frameId) frameIds.add(frameId);
      const onFrameAttached = (params = {}, event = {}) => {
        if (event.sessionId === page.sessionId && params.frameId) frameIds.add(params.frameId);
      };
      const onFrameNavigated = (params = {}, event = {}) => {
        if (event.sessionId === page.sessionId && params.frame?.id) frameIds.add(params.frame.id);
      };
      const onFrameDetached = (params = {}, event = {}) => {
        if (event.sessionId === page.sessionId && params.frameId && params.frameId !== frameId)
          frameIds.delete(params.frameId);
      };
      connection.on('Page.frameAttached', onFrameAttached);
      connection.on('Page.frameNavigated', onFrameNavigated);
      connection.on('Page.frameDetached', onFrameDetached);
      const browserContextId = options.browserContextId || undefined;
      let tracker;
      const cleanup = async () => {
        connection.off('Page.frameAttached', onFrameAttached);
        connection.off('Page.frameNavigated', onFrameNavigated);
        connection.off('Page.frameDetached', onFrameDetached);
        downloadTrackers.delete(tracker);
        const scope = browserContextId || null;
        const remaining = [...downloadTrackers].some(other => (other.browserContextId || null) === scope);
        if (!remaining && !connection.closed) {
          await connection.send('Browser.setDownloadBehavior', {
            behavior: 'default',
            ...(browserContextId ? { browserContextId } : {}),
          }).catch(() => {});
        }
      };
      tracker = new NativeDownloadTracker(connection, {
        ...options,
        frameId,
        browserContextId,
        matchFrame: options.frameId ? undefined : id => frameIds.has(id),
        onClose: cleanup,
      });
      downloadTrackers.add(tracker);
      try {
        await tracker.enable();
      } catch (error) {
        await tracker.close().catch(() => {});
        throw error;
      }
      return tracker;
    },
    async observe(tab, origins, options = {}) {
      if (!tab?.targetId) throw Object.assign(new Error('Page target is unavailable'), {code: 'native_target_unavailable'});
      const page = await targets.attach(tab.targetId);
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const result = await page.evaluateIsolated(summaryExpression(origins, options));
          if (!result) throw Object.assign(new Error('Origin is not allowed'), {code: 'origin_denied'});
          return result;
        } catch (error) {
          if (attempt === 0 && (error.code === 'evaluation_failed' || /context with specified id|execution context was destroyed|cannot find context/i.test(String(error?.message)))) continue;
          if (['target_closed', 'target_unavailable', 'cdp_error'].includes(error.code))
            targets.pages.delete(tab.targetId);
          throw error;
        }
      }
    },
    async observeFrames(tab, origins, options = {}, previousFrames = []) {
      if (!tab?.targetId) throw Object.assign(new Error('Page target is unavailable'), {code: 'native_target_unavailable'});
      const page = await targets.attach(tab.targetId);
      // Page.getFrameTree may return only the top frame until the Page domain
      // is enabled on a freshly attached target. Enable it before collecting
      // child-frame state so cross-origin frames are observable consistently.
      await page.enablePageEvents();
      let tree = await page.frameTree();
      // Child frames can commit after the top document reaches `complete`.
      // Give the renderer a short bounded window to publish same-process
      // frames before falling back to the target list for OOPIFs.
      for (let attempt = 0; attempt < 10 && !(tree.childFrames || []).length; attempt++) {
        await new Promise(resolve => setTimeout(resolve, 25));
        tree = await page.frameTree();
      }
      const frames = [];
      const nativeRefs = new Map();
      const nativeRefOrigins = new Map();
      const nativeRefPages = new Map();
      const nativeRefGenerations = new Map();
      const frameFacades = [];
      const exposeRefs = options.frameControls === true;
      const previous = new Map((previousFrames || []).flatMap(frame => (frame.elements || []).map(element => [
        `${frame.frameId}\u0000${element.role}\u0000${element.name}`, element])));
      const visit = async node => {
        for (const child of node.childFrames || []) await visit(child);
        if (!node.frame?.id || node.frame.id === tree.frame?.id || frames.length >= 16) return;
        const frame = node.frame;
        const frameOrigin = new URL(frame.url || 'about:blank').origin;
        if (!origins.includes(frameOrigin)) return;
        const framePage = page.manager.pageForFrame?.(frame.id) || page;
        const result = await framePage.evaluateIsolatedInFrame(frame.id, summaryExpression(origins, options), {awaitPromise:true});
        if (!result || result.origin !== frameOrigin) return;
        const snapshot = await framePage.snapshot({interestingOnly:true});
        const candidates = new Map();
        for (const item of snapshot.nodes) {
          if (!item.backendDOMNodeId || !item.role) continue;
          // Chromium includes frameId on AX nodes that belong to a child
          // document. Keep those ids scoped to the frame being observed so a
          // duplicate control in the top document cannot steal the ref.
          if (framePage === page && item.frameId && item.frameId !== frame.id) continue;
          const key = `${item.role}\u0000${item.name}`;
          const list = candidates.get(key) || [];
          list.push(item.backendDOMNodeId);
          candidates.set(key, list);
        }
        const elements = (result.details || []).map(detail => {
          const key = `${detail.role}\u0000${detail.name}`;
          const backend = candidates.get(key)?.shift();
          const prior = previous.get(`${frame.id}\u0000${detail.role}\u0000${detail.name}`);
          const ref = exposeRefs ? (prior?.ref || randomUUID()) : undefined;
          if (backend) {
            if (ref) {
              nativeRefs.set(ref, backend);
              nativeRefOrigins.set(ref, frameOrigin);
              nativeRefPages.set(ref, framePage);
              nativeRefPages.set(String(backend), framePage);
              nativeRefGenerations.set(ref, framePage.documentGeneration);
              nativeRefGenerations.set(String(backend), framePage.documentGeneration);
            }
          }
          return {...detail, ...(ref && {ref})};
        });
        // A same-document frame can be present in the frame tree before its
        // renderer has exposed readable content. Omitting that empty entry
        // keeps frame observations scoped to actionable, readable frames.
        if (result.text || elements.length)
          frames.push({frameId: frame.id, documentId: randomUUID(), origin: frameOrigin,
            text: result.text, elements});
      };
      await visit(tree);

      // Out-of-process iframes are exposed as independent CDP targets. They
      // do not appear in the parent session's Page.getFrameTree, so attach to
      // each child target and observe its root document in that session.
      const parentTarget = tab.targetId;
      const parentFramePolicies = await page.evaluateIsolated(`Array.from(document.querySelectorAll('iframe')).map(frame => ({src: frame.src, private: !!frame.closest('[data-open-browser-private]'), sandbox: frame.hasAttribute('sandbox')}))`, {awaitPromise:false}).catch(() => []);
      const oopifTargets = (await targets.listAllTargets()).filter(target =>
        target.type === 'iframe' && target.parentId === parentTarget);
      for (const target of oopifTargets) {
        if (frames.length >= 16) break;
        const frameOrigin = new URL(target.url || 'about:blank').origin;
        if (!origins.includes(frameOrigin)) continue;
        const policy = parentFramePolicies.find(item => {
          try { return new URL(item.src || 'about:blank').href === target.url; }
          catch { return false; }
        });
        if (policy?.private || policy?.sandbox) continue;
        const childPage = await targets.attach(target.targetId);
        await childPage.info().catch(() => {});
        const childFacade = createNativePageFacade(childPage);
        childFacade.parentFrame = () => tab.page.mainFrame();
        frameFacades.push(childFacade);
        const result = await childPage.evaluateIsolated(summaryExpression(origins, options), {awaitPromise:true}).catch(() => null);
        if (!result || result.origin !== frameOrigin) continue;
        const snapshot = await childPage.snapshot({interestingOnly:true});
        const candidates = new Map();
        for (const item of snapshot.nodes) {
          if (!item.backendDOMNodeId || !item.role) continue;
          const key = `${item.role}\u0000${item.name}`;
          const list = candidates.get(key) || [];
          list.push(item.backendDOMNodeId);
          candidates.set(key, list);
        }
        const elements = (result.details || []).map(detail => {
          const key = `${detail.role}\u0000${detail.name}`;
          const backend = candidates.get(key)?.shift();
          const prior = previous.get(`${target.parentFrameId}\u0000${detail.role}\u0000${detail.name}`);
          const ref = exposeRefs ? (prior?.ref || randomUUID()) : undefined;
          if (backend && ref) {
            nativeRefs.set(ref, backend);
            nativeRefOrigins.set(ref, frameOrigin);
            nativeRefPages.set(ref, childPage);
            nativeRefPages.set(String(backend), childPage);
            nativeRefGenerations.set(ref, childPage.documentGeneration);
            nativeRefGenerations.set(String(backend), childPage.documentGeneration);
          }
          return {...detail, ...(ref && {ref})};
        });
        frames.push({frameId: target.parentFrameId || target.targetId, documentId: randomUUID(), origin: frameOrigin,
          text: result.text, elements});
      }
      tab.nativeFrameRefs = nativeRefs;
      tab.nativeFrameRefOrigins = nativeRefOrigins;
      tab.nativeFramePages = nativeRefPages;
      tab.nativeFrameDocumentGenerations = nativeRefGenerations;
      if (tab.page) tab.page._frameFacades = frameFacades;
      tab.nativePage = page;
      tab.nativeDocumentGeneration = page.documentGeneration;
      return {frames};
    },
    async canvasSnapshot(tab, origins) {
      if (!tab?.targetId) throw Object.assign(new Error('Page target is unavailable'), {code:'native_target_unavailable'});
      const page = await targets.attach(tab.targetId);
      // The bridge is intentionally page-owned. Evaluate it in the main world
      // so a site's globalThis export is visible, while all service observers
      // continue to use the isolated world.
      const snapshot = await page.evaluate(canvasBridgeExpression(origins), {awaitPromise:true});
      if (snapshot) return snapshot;
      const domSnapshot = await page.evaluateIsolated(domCanvasExpression(origins), {awaitPromise:true});
      return domSnapshot || {adapter:'unsupported', reason:'canvas_without_semantic_adapter', nodes:[], edges:[], messages:[], attachments:[]};
    },
    async readText(tab, origins, options = {}) {
      if (!tab?.targetId) throw Object.assign(new Error('Page target is unavailable'), {code: 'native_target_unavailable'});
      const page = await targets.attach(tab.targetId);
      return page.evaluateIsolated(textExpression(origins, options), {awaitPromise: false});
    },
    async targetState(tab, ref, kind) {
      if (!tab?.targetId || !Number.isInteger(Number(ref))) throw Object.assign(new Error('Native target is unavailable'), {code:'stale_ref'});
      const page = tab.nativeFramePages?.get(ref) || tab.nativeFramePages?.get(String(ref)) || tab.nativePage || await targets.attach(tab.targetId);
      if (page !== tab.nativePage && tab.nativePage) {
        const childUrl = (await page.info().catch(() => page.targetInfo))?.url || page.targetInfo?.url || '';
        const policies = await tab.nativePage.evaluateIsolated(`Array.from(document.querySelectorAll('iframe')).map(frame => ({src: frame.src, private: !!frame.closest('[data-open-browser-private]'), sandbox: frame.hasAttribute('sandbox')}))`, {awaitPromise:false}).catch(() => []);
        const protectedFrame = policies.find(item => item.src === childUrl);
        if (protectedFrame?.private || protectedFrame?.sandbox) return {code:'stale_ref'};
      }
      const expectedGeneration = page === tab.nativePage
        ? tab.nativeDocumentGeneration
        : tab.nativeFrameDocumentGenerations?.get(ref) ?? tab.nativeFrameDocumentGenerations?.get(String(ref));
      if (expectedGeneration !== undefined && expectedGeneration !== page.documentGeneration)
        return {code:'stale_ref'};
      try { return await page.callNode(ref, nativeTargetState(kind), kind, {userGesture:false}); }
      catch (error) {
        // OOPIF accessibility nodes can reject a probe while their backend
        // node remains actionable. Let the native dispatch perform the final
        // validation for that frame target.
        if (tab.nativeFramePages?.has(ref) && error?.code === 'native_action_failed') return {code:null};
        throw error;
      }
    },
    async targetBounds(tab, ref) {
      if (!tab?.targetId || !Number.isInteger(Number(ref))) throw Object.assign(new Error('Native target is unavailable'), {code:'stale_ref'});
      const page = tab.nativeFramePages?.get(ref) || tab.nativeFramePages?.get(String(ref)) || await targets.attach(tab.targetId);
      const point = await page.boxFor(ref);
      return {x: point.x, y: point.y, width: 1, height: 1};
    },
    async linkTarget(tab, ref) {
      if (!tab?.targetId || !Number.isInteger(Number(ref))) return null;
      const page = tab.nativeFramePages?.get(ref) || tab.nativeFramePages?.get(String(ref)) || await targets.attach(tab.targetId);
      return page.callNode(ref, `function() {
        const node = this;
        return node instanceof HTMLAnchorElement && node.target && node.target.toLowerCase() === '_blank' ? node.href : null;
      }`, undefined, {userGesture:false});
    },
    async armPopup(tab, token) {
      if (!tab?.targetId || typeof token !== 'string') throw Object.assign(new Error('Native target is unavailable'), {code:'native_target_unavailable'});
      const page = await targets.attach(tab.targetId);
      if (popupBridge.listeners?.has(page.sessionId)) return popupBridge.arm(page, token);
      return page.evaluate(`window.__openBrowserArmPopup?.(${JSON.stringify(token)})`, {userGesture:false});
    },
    async nativeAction(tab, ref, action) {
      if (!tab?.targetId || !Number.isInteger(Number(ref))) throw Object.assign(new Error('Native target is unavailable'), {code:'stale_ref'});
      // Reuse the page session that produced the observation. Reattaching the
      // same target for an action creates a second CDP session, so dialog and
      // lifecycle events can arrive on the observation session while the
      // click is dispatched through the new one.
      const page = tab.nativeFramePages?.get(ref) || tab.nativeFramePages?.get(String(ref)) || tab.nativePage || await targets.attach(tab.targetId);
      if (page !== tab.nativePage && tab.nativePage) {
        const childUrl = (await page.info().catch(() => page.targetInfo))?.url || page.targetInfo?.url || '';
        const policies = await tab.nativePage.evaluateIsolated(`Array.from(document.querySelectorAll('iframe')).map(frame => ({src: frame.src, private: !!frame.closest('[data-open-browser-private]'), sandbox: frame.hasAttribute('sandbox')}))`, {awaitPromise:false}).catch(() => []);
        const protectedFrame = policies.find(item => item.src === childUrl);
        if (protectedFrame?.private || protectedFrame?.sandbox) throw Object.assign(new Error('The observation belongs to a protected frame'), {code:'stale_ref'});
      }
      const expectedGeneration = page === tab.nativePage
        ? tab.nativeDocumentGeneration
        : tab.nativeFrameDocumentGenerations?.get(ref) ?? tab.nativeFrameDocumentGenerations?.get(String(ref));
      if (expectedGeneration !== undefined && expectedGeneration !== page.documentGeneration)
        throw Object.assign(new Error('The observation belongs to an older document'), {code:'stale_ref'});
      if (action.kind === 'click') {
        const labelClick = await page.callNode(ref, `function() {
          if (this.localName !== 'label') return false;
          this.click();
          return true;
        }`, undefined, {userGesture:true}).catch(() => false);
        if (labelClick === true) return {backendNodeId:Number(ref), syntheticLabelClick:true};
      }
      // A trusted native click can commit a new document before the separate
      // browser facade receives its navigation event. Keep the operation
      // boundary open through that short hand-off so the next observe sees a
      // fresh document instead of racing the old binding.
      let navigated = false;
      let onNavigate;
      let resolveNavigate;
      const navigatePromise = ['click', 'doubleClick', 'press'].includes(action.kind)
        ? new Promise(resolve => { resolveNavigate = resolve; }) : null;
      if (navigatePromise) {
        await page.enablePageEvents().catch(() => {});
        onNavigate = event => {
          if (event?.method !== 'Page.frameNavigated' || event.params?.frame?.parentId) return;
          navigated = true;
          page.off('cdpEvent', onNavigate);
          resolveNavigate(true);
        };
        page.on('cdpEvent', onNavigate);
      }
      const eventPage = tab.nativeDialogPage || page;
      let inputPage = page;
      let transientInput = false;
      if (['click', 'doubleClick'].includes(action.kind) && typeof targets.attachTransient === 'function') {
        inputPage = await targets.attachTransient(tab.targetId);
        transientInput = true;
      }
      let result;
      try {
        switch (action.kind) {
          case 'click': result = await inputPage.click(ref, {eventPage}); break;
          case 'doubleClick': result = await inputPage.click(ref, {clickCount:2, eventPage}); break;
          case 'hover': result = await page.hover(ref); break;
          case 'press': result = await page.press(ref, action.key); break;
          case 'scroll': result = await page.scroll(ref, action.deltaX ?? 0, action.deltaY ?? 0); break;
          case 'drag': result = await page.drag(ref, action.toRef); break;
          case 'fill':
          case 'fillCredential': result = await page.fill(ref, action.value); break;
          case 'select': result = await page.selectOption(ref, action.value); break;
          case 'setChecked': result = await page.setChecked(ref, action.checked); break;
          default: throw Object.assign(new Error('Unsupported native action'), {code:'invalid_actions'});
        }
        if (navigatePromise && !navigated && !result?.dialog) {
          // Start the bounded commit window after dispatch completes; starting it
          // before click lets a throttled background-tab mouse event expire the
          // timer before the click triggers form submission or navigation.
          await Promise.race([
            navigatePromise,
            new Promise(resolve => setTimeout(() => resolve(false), 350)),
          ]);
        }
      } finally {
        if (onNavigate) page.off('cdpEvent', onNavigate);
        if (transientInput && typeof targets.detachTransient === 'function') {
          await targets.detachTransient(inputPage).catch(() => {});
        }
      }
      return result;
    },
    async upload(tab, ref, grant) {
      if (!grant?.payload?.buffer || !grant.info?.name)
        throw Object.assign(new Error('Invalid upload grant'), {code: 'file_grant_invalid'});
      const backendRef = tab.nativeRefs?.get(ref) ?? tab.nativeFrameRefs?.get(ref) ??
        tab.nativeFrameRefs?.get(String(ref)) ?? ref;
      const page = tab.nativeFramePages?.get(ref) || tab.nativeFramePages?.get(String(ref)) || await targets.attach(tab.targetId);
      await page.enablePageEvents().catch(() => {});
      await page.send('DOM.enable').catch(() => {});
      const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'open-browser-upload-'));
      const filePath = path.join(directory, grant.info.name);
      await fs.writeFile(filePath, grant.payload.buffer, {mode: 0o600});
      let releaseUpload;
      const previousUpload = uploadQueue;
      uploadQueue = new Promise(resolve => { releaseUpload = resolve; });
      try {
        await previousUpload;
        const captureKey = '__openBrowserUploadCapture_' + randomUUID().replaceAll('-', '');
        await page.evaluate(`(() => {
          const key = ${JSON.stringify(captureKey)};
          const prototype = HTMLInputElement.prototype;
          if (globalThis[key]) return true;
          const original = prototype.click;
          const state = {input:null, original};
          prototype.click = function() {
            if (this.type === 'file') { state.input = this; return; }
            return original.call(this);
          };
          globalThis[key] = state;
          return true;
        })()`, {userGesture:true});
        try {
          await page.click(backendRef);
          const inputRef = await page.backendNodeForExpression(`globalThis[${JSON.stringify(captureKey)}]?.input || null`);
          if (!inputRef) throw Object.assign(new Error('file_input_not_found'), {code:'file_input_not_found'});
          await page.evaluate(`(() => {
            const state = globalThis[${JSON.stringify(captureKey)}];
            if (state?.input && !state.onChange) {
              state.changes = 0;
              state.onChange = () => { state.changes++; };
              state.input.addEventListener('change', state.onChange);
            }
            return true;
          })()`, {userGesture:true});
          await page.send('DOM.setFileInputFiles', {backendNodeId:Number(inputRef), files:[filePath]});
          let changeCount = 0;
          for (let attempt = 0; attempt < 20 && !changeCount; attempt++) {
            await new Promise(resolve => setTimeout(resolve, 5));
            changeCount = await page.evaluate(`globalThis[${JSON.stringify(captureKey)}]?.changes || 0`).catch(() => 0);
          }
          if (!changeCount) await page.callNode(inputRef, `function() {
            this.dispatchEvent(new Event('input', {bubbles:true}));
            this.dispatchEvent(new Event('change', {bubbles:true}));
            return true;
          }`, undefined, {userGesture:true});
        } finally {
          await page.evaluate(`(() => {
            const key = ${JSON.stringify(captureKey)};
            const state = globalThis[key];
            if (state) {
              state.input?.removeEventListener('change', state.onChange);
              HTMLInputElement.prototype.click = state.original;
              delete globalThis[key];
            }
            return true;
          })()`, {userGesture:true}).catch(() => {});
        }
        return {file: grant.info.name, size: grant.info.size};
      } finally {
        releaseUpload?.();
        await fs.rm(directory, {recursive:true, force:true}).catch(() => {});
      }
    },
    async waitForCondition(tab, origins, condition, {timeoutMs = condition?.timeoutMs ?? 5_000, pollMs = 50, signal} = {}) {
      if (!tab?.targetId) throw Object.assign(new Error('Page target is unavailable'), {code:'native_target_unavailable'});
      if (!Number.isFinite(timeoutMs) || timeoutMs < 1 || timeoutMs > 120_000)
        throw new RangeError('timeoutMs must be between 1 and 120000');
      const deadline = Date.now() + timeoutMs;
      const pause = () => {
        const remaining = deadline - Date.now();
        if (remaining <= 0 || signal?.aborted) return Promise.resolve();
        return new Promise(resolve => {
          const timer = setTimeout(() => { signal?.removeEventListener('abort', done); resolve(); }, Math.min(pollMs, remaining));
          const done = () => { clearTimeout(timer); resolve(); };
          signal?.addEventListener('abort', done, {once: true});
        });
      };
      const page = await targets.attach(tab.targetId);
      if (condition.text) {
        do {
          if (signal?.aborted) return false;
          const text = await page.evaluateIsolated(textExpression(origins, {textLimit: Math.min(condition.textLimit || 8000, 8000)}), {awaitPromise:false});
          const content = typeof text === 'string' ? text : text?.text;
          if (typeof content === 'string' && content.includes(condition.text)) return true;
          await pause();
        } while (Date.now() < deadline && !signal?.aborted);
        return false;
      }
      if (condition.url) {
        do {
          if (signal?.aborted) return false;
          const info = await page.info();
          if (info.url === condition.url) return true;
          await pause();
        } while (Date.now() < deadline && !signal?.aborted);
        return false;
      }
      do {
        if (signal?.aborted) return false;
        const request = {locator:condition.element || condition.absent, limit:180};
        const summary = await this.observeControls(tab, origins, request, tab.nativeElements ? [...tab.nativeElements.values()] : []);
        const count = summary.match?.count ?? 0;
        if (condition.absent && count === 0) return true;
        if (condition.element && count === 1) {
          const expected = condition.element;
          if (Object.entries(expected).every(([key, value]) => key === 'role' || key === 'name' || summary.elements[0]?.[key] === value)) return true;
        }
        await pause();
      } while (Date.now() < deadline && !signal?.aborted);
      return false;
    },
    async navigate(tab, url, {timeoutMs = 15_000, allowedOrigins = []} = {}) {
      if (!tab?.targetId) throw Object.assign(new Error('Page target is unavailable'), {code:'native_target_unavailable'});
      const page = await targets.attach(tab.targetId);
      await page.navigate(url);
      const expected = new URL(url).href;
      const expectedOrigin = new URL(url).origin;
      const redirectOrigins = new Set([expectedOrigin, ...allowedOrigins]);
      const deadline = Date.now() + timeoutMs;
      for (;;) {
        const info = await page.info();
        const current = await page.evaluate('location.href').catch(() => info.url);
        // A successful navigation may follow same-origin redirects. Accept
        // the final document once it leaves the initial blank page while the
        // service's origin policy continues to validate the resulting URL.
        let currentOrigin = '';
        try { currentOrigin = new URL(current).origin; } catch {}
        if (current === expected || (current && current.startsWith(expected + '#')) ||
            (currentOrigin && redirectOrigins.has(currentOrigin) && current !== 'about:blank')) return {...info, url:current};
        if (Date.now() >= deadline) throw Object.assign(new Error('Navigation timed out'), {code:'navigation_timeout'});
        await new Promise(resolve => setTimeout(resolve, 25));
      }
    },
    async observeControls(tab, origins, options = {}, previousElements = []) {
      if (!tab?.targetId) throw Object.assign(new Error('Page target is unavailable'), {code: 'native_target_unavailable'});
      const page = await targets.attach(tab.targetId);
      const summary = await page.evaluateIsolated(summaryExpression(origins, options), {awaitPromise: true});
      if (!summary) throw Object.assign(new Error('Origin is not allowed'), {code: 'origin_denied'});
      const snapshot = await page.snapshot({interestingOnly: true});
      const previousNativeRefs = tab.nativeRefs || new Map();
      const previousByBackend = new Map();
      const previousByKey = new Map();
      for (const element of previousElements || []) {
        const native = tab.nativeRefs?.get(element.ref);
        if (native !== undefined) previousByBackend.set(Number(native), element.ref);
        const key = `${element.role}\u0000${element.name}`;
        const refs = previousByKey.get(key) || [];
        refs.push(element.ref);
        previousByKey.set(key, refs);
      }
      const candidates = new Map();
      const candidatesByRole = new Map();
      for (const node of snapshot.nodes) {
        if (!node.backendDOMNodeId || !node.role) continue;
        const key = `${node.role}\u0000${node.name}`;
        const list = candidates.get(key) || [];
        list.push(node.backendDOMNodeId);
        candidates.set(key, list);
        const roleList = candidatesByRole.get(node.role) || [];
        roleList.push(node.backendDOMNodeId);
        candidatesByRole.set(node.role, roleList);
      }
      const usedRefs = new Set();
      const nativeRefs = new Map();
      const elements = await Promise.all((summary.details || []).map(async detail => {
        const key = `${detail.role}\u0000${detail.name}`;
        const list = candidates.get(key) || [];
        let backendDOMNodeId = list.shift() ?? candidatesByRole.get(detail.role)?.shift();
        // A label for a hidden checkbox/radio is intentionally represented as
        // an actionable label in the isolated semantic summary. Chromium's
        // interesting AX tree may omit that label node, so resolve the exact
        // visible label in the main world and retain its backend id.
        if (detail.role === 'label') {
          const wanted = JSON.stringify(detail.name);
          backendDOMNodeId = await page.backendNodeForExpression(`(() => {
            const wanted = ${wanted};
            const visible = node => node.checkVisibility?.({visibilityProperty:true,opacityProperty:true}) && node.getClientRects().length;
            const labelText = node => { const copy = node.cloneNode(true); copy.querySelectorAll('[aria-hidden="true" i],[data-open-browser-private]').forEach(child => child.remove()); return (copy.innerText || copy.textContent || '').trim().replace(/\\s+/g, ' '); };
            return [...document.querySelectorAll('label')].find(label => visible(label) &&
              labelText(label) === wanted);
          })()`);
        }
        if (!backendDOMNodeId && detail.role !== 'label') {
          const role = JSON.stringify(detail.role);
          const name = JSON.stringify(detail.name);
          backendDOMNodeId = await page.backendNodeForExpression(`(() => {
            const role = ${role}, wanted = ${name};
            const visible = node => node.checkVisibility?.({visibilityProperty:true,opacityProperty:true}) && node.getClientRects().length;
            return [...document.querySelectorAll('[role]')].find(node => visible(node) && node.getAttribute('role') === role &&
              ((node.getAttribute('aria-label') || node.innerText || node.textContent || '').trim().replace(/\\s+/g, ' ') === wanted));
          })()`);
        }
        if (!backendDOMNodeId) return {...detail, ref: randomUUID()};
        let ref = previousByBackend.get(Number(backendDOMNodeId));
        if (!ref || usedRefs.has(ref)) {
          const priorCandidates = previousByKey.get(key) || [];
          if (priorCandidates.length === 1 && !usedRefs.has(priorCandidates[0])) ref = priorCandidates[0];
        }
        ref ||= randomUUID();
        usedRefs.add(ref);
        nativeRefs.set(ref, backendDOMNodeId);
        return {...detail, ref};
      }));
      // Keep retired backend ids addressable until the next document
      // generation. This lets action dispatch report stale_ref for an old
      // observation instead of collapsing into the generic native path error.
      for (const [ref, backend] of previousNativeRefs) {
        if (!nativeRefs.has(ref)) nativeRefs.set(ref, backend);
      }
      tab.nativeRefs = nativeRefs;
      tab.nativePage = page;
      tab.nativeDocumentGeneration = page.documentGeneration;
      return {...summary, elements};
    },
    async bindRefs(tab, elements) {
      if (!tab?.targetId) throw Object.assign(new Error('Page target is unavailable'), {code: 'native_target_unavailable'});
      const page = await targets.attach(tab.targetId);
      const snapshot = await page.snapshot({interestingOnly: true});
      const candidates = new Map();
      for (const node of snapshot.nodes) {
        if (!node.backendDOMNodeId || !node.role) continue;
        const key = `${node.role}\u0000${node.name}`;
        const list = candidates.get(key) || [];
        list.push(node.backendDOMNodeId);
        candidates.set(key, list);
      }
      const refs = new Map();
      for (const element of elements || []) {
        const key = `${element.role}\u0000${element.name}`;
        const list = candidates.get(key);
        if (list?.length) refs.set(element.ref, list.shift());
      }
      tab.nativeRefs = refs;
      tab.nativePage = page;
      tab.nativeDocumentGeneration = page.documentGeneration;
      return refs;
    },
    async fill(tab, ref, value) {
      const page = tab.nativePage || await targets.attach(tab.targetId);
      return page.fill(ref, value);
    },
    async click(tab, ref, options) {
      const page = tab.nativePage || await targets.attach(tab.targetId);
      return page.click(ref, options);
    },
    async doubleClick(tab, ref) {
      const page = tab.nativePage || await targets.attach(tab.targetId);
      return page.click(ref, {clickCount: 2});
    },
    async hover(tab, ref) {
      const page = tab.nativePage || await targets.attach(tab.targetId);
      return page.hover(ref);
    },
    async press(tab, ref, key) {
      const page = tab.nativePage || await targets.attach(tab.targetId);
      return page.press(ref, key);
    },
    async scroll(tab, ref, deltaX, deltaY) {
      const page = tab.nativePage || await targets.attach(tab.targetId);
      return page.scroll(ref, deltaX, deltaY);
    },
    async selectOption(tab, ref, value) {
      const page = tab.nativePage || await targets.attach(tab.targetId);
      return page.selectOption(ref, value);
    },
    async setChecked(tab, ref, checked) {
      const page = tab.nativePage || await targets.attach(tab.targetId);
      return page.setChecked(ref, checked);
    },
    async close() {
      await Promise.all([...downloadTrackers].map(tracker => tracker.close().catch(() => {})));
      downloadTrackers.clear();
      await popupBridge.close().catch(() => {});
      await targets.close();
      await connection.close();
    },
  };
}
