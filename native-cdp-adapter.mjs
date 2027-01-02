import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import { CdpTimeoutError, devtoolsEndpoint, DirectCdpConnection } from './direct-cdp.mjs';
import { NativeTargetManager } from './native-cdp-driver.mjs';
import { keyTarget, keyTargetSlot } from './native-key-target.mjs';
import { NativeDialogController, NativeDownloadTracker, trackDownloadFrames, popupDownloads, NativeFileChooser, NativePopupBridge } from './native-browser-features.mjs';
import { inspectDocument } from './page-observation.mjs';
import { randomUUID } from 'node:crypto';
import { consoleEntry, createNativePageFacade } from './native-page-facade.mjs';
import { recordBlocked } from './network-policy.mjs';

function commandLineDirectory(argumentsList) {
  const value = argumentsList.find(argument => argument.startsWith('--user-data-dir='));
  return value?.slice('--user-data-dir='.length);
}

const controlKey = item => `${item.role}\u0000${item.name}`;
const controls = nodes => nodes.filter(node => node.backendDOMNodeId && node.role);

// Runs only in the driver's isolated world. Re-read the page on every call.
// Weak references let detached elements be collected between observations.
function createControlReader(inspect, slot) {
  let previous = [];
  let revision;
  return (options, expected, next, keyId) => {
    // A numeric lookup reuses the exact node selected in this isolated world.
    // Never look up a filtered result again by its (possibly duplicate) label.
    if (Number.isInteger(options))
      return revision===expected ? previous[options]?.deref() ?? null : null;
    const result = inspect(options);
    if (!result) return null;
    const {nodes, summary} = result;
    const sameNodes = expected === revision && previous.length === nodes.length &&
      nodes.every((node, index) => previous[index].deref() === node);
    if (!sameNodes) previous = nodes.map(node => new WeakRef(node));
    revision = next;
    // This preflight belongs to one read and one exact backend node. The
    // dispatch still rechecks it after focusing and on the trusted keydown.
    const keyState = sameNodes && keyId && nodes.length === 1
      ? globalThis[slot]?.check(keyId, nodes[0]) : null;
    return {summary, sameNodes, keyState};
  };
}

const readerKey = JSON.stringify('__openBrowserControls_' + randomUUID());
const installReader = `globalThis[${readerKey}] = (${createControlReader})(${inspectDocument},${keyTargetSlot})`;

async function readControls(page, origins, options, previous, keyId) {
  const revision = randomUUID();
  const args = JSON.stringify([{...options, origins}, previous?.revision, revision, keyId]);
  let result;
  if (previous) {
    result = await page.evaluateIsolated(`globalThis[${readerKey}]?.(...${args})`);
  }
  // Navigation or a renderer replacement discards the isolated world.
  if (result === undefined) result = await page.evaluateIsolated(`(${installReader})(...${args})`);
  if (!result) throw Object.assign(new Error('Origin is not allowed'), {code:'origin_denied'});
  return {...result, revision};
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

function documentExpression(origins, options, summary = false) {
  const allowed = JSON.stringify(origins);
  const settings = JSON.stringify({...options, origins});
  return `(${allowed}.includes(self.origin) && ${allowed}.includes(location.origin)) ? (${inspectDocument.toString()})(${settings})${summary ? ".summary" : ""} : null`;
}

function keyboardTarget(tab, page, ref, binding) {
  const frameId = tab.nativeKeyFrames?.get(binding) || page.mainFrameId;
  return keyTarget(page, frameId, ref, nativeTargetState('press'));
}

function nativeTargetState(kind) {
  // Revalidate an opacity-zero select against the same label and hit-test
  // rules at dispatch. Other actions keep the normal visibility requirement.
  const styledSelect = kind === 'select'
    ? `(node instanceof HTMLSelectElement && (${inspectDocument})({selectTarget:node}))`
    : 'false';
  return `function(actionKind) {
    const node = this;
    const composedExcluded = selector => {
      for (let current = node; current; current = current.assignedSlot || current.parentElement || current.getRootNode().host)
        if (current.matches?.(selector)) return true;
      return false;
    };
    if (!node.isConnected || composedExcluded('[aria-hidden="true" i],[inert],[data-open-browser-private]')) return {code:'stale_ref'};
    if (!['hover','scroll'].includes(actionKind) && composedExcluded('[aria-busy="true" i]'))
      return {code:'target_not_actionable'};
    const rect = node.getBoundingClientRect();
    const style = getComputedStyle(node);
    if (!rect.width || !rect.height || style.visibility === 'hidden' || style.display === 'none' ||
        (Number(style.opacity) === 0 && !${styledSelect}))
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
    if (actionKind === 'press') return {code:null, visible:true, focused:document.hasFocus(), center:window === window.top ? center : undefined};
    return {code:null, visible:true, editable:control instanceof HTMLInputElement || control instanceof HTMLTextAreaElement || control.isContentEditable,
      value:'value' in control ? String(control.value ?? '') : undefined,
      checked:'checked' in control ? control.checked : undefined,
      disabled:!!control.disabled};
  }`;
}

const passiveResourceTypes = new Set(['Stylesheet', 'Image', 'Font', 'Media', 'stylesheet', 'image', 'font', 'media']);

async function nativeNetworkPolicy(connection, page, {origins = new Set(), resourceOrigins = new Set(), recordPage, onBlocked, browserContextId} = {}) {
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
  // Chromium can reuse the network stack's parsed CSP when only headers
  // change. Rebuild active document responses so the renderer enforces the
  // additional policy. Keep binary downloads and passive resources streaming.
  const deliverDocument = async (params, headers) => {
    const {requestId, responseStatusCode: responseCode} = params;
    const session = {sessionId: page.sessionId};
    const result = await connection.send('Fetch.getResponseBody', {requestId}, session);
    const body = result.base64Encoded ? result.body : Buffer.from(result.body).toString('base64');
    const responseHeaders = headers.filter(({name}) =>
      !/^(content-length|transfer-encoding|content-encoding)$/i.test(name));
    return connection.send('Fetch.fulfillRequest', {requestId, responseCode, responseHeaders, body}, session);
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
    const mime = header(changed, 'content-type')?.split(';')[0].trim().toLowerCase();
    const activeDocument = document && !passive && request.method !== 'HEAD' &&
      ![204, 205, 304].includes(params.responseStatusCode) &&
      !(location && [301, 302, 303, 307, 308].includes(params.responseStatusCode)) &&
      !/^attachment/i.test(header(changed, 'content-disposition') || '') &&
      (!mime || /^(text\/html|application\/xhtml\+xml|image\/svg\+xml|(?:text|application)\/xml)$/.test(mime));
    if (activeDocument) {
      // Chromium does not pause WebSocket handshakes in Fetch. Restrict sockets
      // at document creation. HTTP requests still pass through the live policy.
      const sockets = Array.from(origins, origin => new URL(origin))
        .filter(url => url.protocol === 'http:' || url.protocol === 'https:')
        .map(url => url.origin.replace(/^http/, 'ws'));
      const connect = ['http:', 'https:', 'data:', 'blob:', ...sockets].join(' ');
      changed.push({name:'Content-Security-Policy', value:sandbox + '; connect-src ' + connect});
    }
    const responseChanged = changed.length !== (params.responseHeaders || []).length ||
      changed.some((item, index) => item !== params.responseHeaders?.[index]);
    void (activeDocument ? deliverDocument(params, changed) : responseChanged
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
  // Closing a target bypasses the explicit release used for a kept tab.
  // Unsubscribe synchronously, even when the CDP session has already gone.
  const detach = () => {
    released = true;
    connection.off('Fetch.requestPaused', handler);
    recordPage?.off?.('close', detach);
  };
  connection.on('Fetch.requestPaused', handler);
  recordPage?.once?.('close', detach);
  try {
    await page.send('Fetch.enable', {patterns: [
      {urlPattern: '*', requestStage: 'Request'},
      {urlPattern: '*', requestStage: 'Response'},
    ]});
    await capturePassiveCookies();
  } catch (error) {
    detach();
    throw error;
  }
  return async () => {
    if (released) return;
    detach();
    await page.send('Fetch.disable').catch(() => {});
  };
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
    send: (method, params, sessionId, options) => connection.send(method, params, {...options,sessionId}),
  });
  connection.on('event', event => targets.handleEvent(event));
  connection.on('close', () => targets.reset());
  await connection.connect();
  // Check on both sides of input guard acquisition. The frame may have
  // navigated or become protected after the first actionability check.
  async function actionPage(tab, ref) {
    const page = tab.nativeFramePages?.get(ref) || tab.nativePage || await targets.attach(tab.targetId);
    if (page !== tab.nativePage && tab.nativePage) {
      const childUrl = (await page.info().catch(() => page.targetInfo))?.url || page.targetInfo?.url || '';
      const policies = await tab.nativePage.evaluateIsolated(`Array.from(document.querySelectorAll('iframe')).map(frame => ({src: frame.src, private: !!frame.closest('[data-open-browser-private]'), sandbox: frame.hasAttribute('sandbox')}))`, {awaitPromise:false}).catch(() => []);
      const protectedFrame = policies.find(item => item.src === childUrl);
      if (protectedFrame?.private || protectedFrame?.sandbox) return null;
    }
    const expectedGeneration = page === tab.nativePage
      ? tab.nativeDocumentGeneration
      : tab.nativeFrameDocumentGenerations?.get(ref);
    if (expectedGeneration !== undefined && expectedGeneration !== page.documentGeneration)
      return null;
    return page;
  }
  const dialogController = new NativeDialogController(connection);
  const fileChooser = new NativeFileChooser(connection);
  const popupBridge = new NativePopupBridge(connection);
  // Popup creation is already delivered by the host/context target stream.
  // Enabling a second CDP client's auto-attach here can pause or starve the
  // opener's Runtime.evaluate while Chromium negotiates duplicate sessions.
  // Keep popupTracking opt-in for callers that explicitly need target events.
  const popupTracking = null;
  const downloadTrackers = new Set();
  let popupDiscovery;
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
      // Keep inline logs ordered with the host's main-frame commit. Using
      // a second socket here can deliver the log just before the host clears
      // the previous document's console. Target-only callers use our session.
      const host = tab.page?.nativePage;
      const page = host?.targetId === tab.targetId ? host : await targets.attach(tab.targetId);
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
        const entry = consoleEntry(params);
        const {url, origin, frameId} = sourceFor(params);
        entry.location.url = url;
        onConsole({...entry, origin, frameId});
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
      const handlers = new Map([
        ['Runtime.executionContextCreated', rememberContext],
        ['Runtime.executionContextDestroyed', forgetContext],
        ['Runtime.executionContextsCleared', clearContexts],
        ['Runtime.consoleAPICalled', listener],
        ['Runtime.exceptionThrown', exceptionListener],
      ]);
      const dispatch = event => handlers.get(event.method)?.(event.params, event);
      const detach = async () => {
        page.off('cdpEvent', dispatch);
        executionContexts.clear();
      };
      page.on('cdpEvent', dispatch);
      try {
        await page.enableRuntimeEvents();
        return detach;
      } catch (error) {
        await detach();
        throw error;
      }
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
      // Discover transient targets without enabling auto-attach or pausing pages.
      popupDiscovery ??= connection.send('Target.setDiscoverTargets',{discover:true,filter:[{type:'page'},{type:'iframe'}]}).catch(()=>false);
      await popupDiscovery;
      const popups = popupDownloads(connection,page.sessionId,tab.targetId);
      const frameId = options.frameId || tree.frameTree?.frame?.id;
      const frames = trackDownloadFrames(connection,page.sessionId,tree.frameTree,frameId);
      const browserContextId = options.browserContextId || undefined;
      let tracker;
      const cleanup = async () => {
        popups.close();
        frames.close();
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
        matchFrame: options.frameId ? undefined : (id,url) => frames.has(id) || popups.take(id,url),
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
          const result = await page.evaluateIsolated(documentExpression(origins, options, true));
          if (!result) throw Object.assign(new Error('Origin is not allowed'), {code: 'origin_denied'});
          return result;
        } catch (error) {
          if (attempt === 0 && (error.code === 'evaluation_failed' || /context with specified id|execution context was destroyed|cannot find context/i.test(String(error?.message)))) continue;
          if (['target_closed', 'target_unavailable', 'cdp_error'].includes(error.code))
            targets.forget(page);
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
      const nativeKeyFrames = new Map();
      const nativeRefGenerations = new Map();
      const frameFacades = [];
      const exposeRefs = options.frameControls === true;
      // Match in frame scope, consuming every prior ref at most once.
      // An AX backend id distinguishes controls with the same accessible name.
      const previous = new Map((previousFrames || []).map(frame => [frame.frameId, frame.elements || []]));
      const key = item => JSON.stringify([item.role, item.name]);
      const collect = async (framePage, frameId, origin, result) => {
        if (!result || result.origin !== origin) return;
        let elements = result.details || [];
        if (exposeRefs && elements.length) {
          const {nodes} = await framePage.snapshot({interestingOnly:true, frameId});
          const candidates = Map.groupBy(nodes.filter(item => item.backendDOMNodeId && item.role &&
            (framePage !== page || !item.frameId || item.frameId === frameId)), key);
          const identity = (item, backend) => JSON.stringify([item.role, item.name, backend]);
          const prior = Map.groupBy(previous.get(frameId) || [], item => identity(item, tab.nativeFrameRefs?.get(item.ref)));
          elements = elements.map(detail => {
            const backend = candidates.get(key(detail))?.shift()?.backendDOMNodeId;
            const ref = prior.get(identity(detail, backend))?.shift()?.ref || randomUUID();
            if (backend) {
              nativeRefs.set(ref, backend);
              nativeRefOrigins.set(ref, origin);
              if (framePage === page) nativeKeyFrames.set(ref, frameId);
              nativeRefPages.set(ref, framePage);
              nativeRefGenerations.set(ref, framePage.documentGeneration);
            }
            return {...detail, ref};
          });
        }
        if (result.text || elements.length || framePage !== page)
          frames.push({frameId, documentId:randomUUID(), origin, text:result.text, elements});
      };
      // Match the actual owner node. URLs can be shared by hidden, private
      // and public frames, and change following a redirect.
      const visibleOwner = async (frameId, parentId) => {
        try {
          if (!page.frameContexts.has(parentId)) await page.evaluateIsolatedInFrame(parentId,'0');
          const executionContextId = page.frameContexts.get(parentId);
          const {backendNodeId} = await page.send('DOM.getFrameOwner',{frameId});
          return !!executionContextId && !!backendNodeId && await page.callNode(backendNodeId,
            `function(){return (${inspectDocument})({frameOwner:this})}`, null, {executionContextId,userGesture:false});
        } catch { return false; }
      };
      const visit = async (node, parentId) => {
        const frame = node.frame;
        if (!frame?.id || frames.length >= 16) return;
        const frameOrigin = URL.parse(frame.url)?.origin;
        if (!origins.includes(frameOrigin) || (parentId && !await visibleOwner(frame.id,parentId))) return;
        for (const child of node.childFrames || []) await visit(child,frame.id);
        if (!parentId || frames.length >= 16) return;
        const framePage = page.manager.pageForFrame?.(frame.id) || page;
        const result = await framePage.evaluateIsolatedInFrame(frame.id, documentExpression(origins, options, true), {awaitPromise:true});
        await collect(framePage, frame.id, frameOrigin, result);
      };
      await visit(tree);

      // Out-of-process iframes are exposed as independent CDP targets. They
      // do not appear in the parent session's Page.getFrameTree, so attach to
      // each child target and observe its root document in that session.
      const parentTarget = tab.targetId;
      const oopifTargets = (await targets.listAllTargets()).filter(target =>
        target.type === 'iframe' && target.parentId === parentTarget);
      for (const target of oopifTargets) {
        if (frames.length >= 16) break;
        const frameOrigin = new URL(target.url || 'about:blank').origin;
        if (!origins.includes(frameOrigin)) continue;
        if (!await visibleOwner(target.targetId,tree.frame.id)) continue;
        const childPage = await targets.attach(target.targetId);
        await childPage.info().catch(() => {});
        const childFacade = createNativePageFacade(childPage);
        childFacade.parentFrame = () => tab.page.mainFrame();
        frameFacades.push(childFacade);
        const result = await childPage.evaluateIsolated(documentExpression(origins, options, true), {awaitPromise:true}).catch(() => null);
        await collect(childPage, target.targetId, frameOrigin, result);
      }
      tab.nativeFrameRefs = nativeRefs;
      tab.nativeFrameRefOrigins = nativeRefOrigins;
      tab.nativeFramePages = nativeRefPages;
      tab.nativeKeyFrames = nativeKeyFrames;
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
      const domSnapshot = await page.evaluateIsolated(documentExpression(origins, {canvas:true}), {awaitPromise:true});
      return domSnapshot || {adapter:'unsupported', reason:'canvas_without_semantic_adapter', nodes:[], edges:[], messages:[], attachments:[]};
    },
    async readText(tab, origins, options = {}) {
      if (!tab?.targetId) throw Object.assign(new Error('Page target is unavailable'), {code: 'native_target_unavailable'});
      const page = await targets.attach(tab.targetId);
      return page.evaluateIsolated(documentExpression(origins, {...options, textOnly:true}), {awaitPromise: false});
    },
    async targetState(tab, binding, kind, probe) {
      const ref = tab.nativeFrameRefs?.get(binding) ?? binding;
      if (!tab?.targetId || !Number.isInteger(Number(ref))) throw Object.assign(new Error('Native target is unavailable'), {code:'stale_ref'});
      const page = await actionPage(tab, binding);
      if (!page) return {code:'stale_ref'};
      if (kind === 'press') {
        if (probe?.page === page && probe.keyId === ref && probe.revision === tab.nativeControlBinding?.revision)
          return probe.keyState;
        return keyboardTarget(tab, page, ref, binding).check();
      }
      try {
        const check = () => page.callNode(ref, nativeTargetState(kind), kind, {userGesture:false});
        const state = await check();
        if (kind !== 'click' || state?.code !== 'target_obscured' || state.obstruction?.inDialog)
          return state;
        // A floating toolbar can cover a fully in-viewport target. Reposition
        // by ordinary scrolling, then repeat the hit test before any input.
        await page.callNode(ref, `function() {
          if (this.isConnected && typeof this.scrollIntoView === 'function')
            this.scrollIntoView({block:'center',inline:'nearest',behavior:'instant'});
        }`, undefined, {userGesture:false});
        return await check();
      }
      catch (error) {
        // OOPIF accessibility nodes can reject a probe while their backend
        // node remains actionable. Let the native dispatch perform the final
        // validation for that frame target.
        if (tab.nativeFramePages?.has(binding) && error?.code === 'native_action_failed') return {code:null};
        throw error;
      }
    },
    async targetBounds(tab, binding) {
      const ref = tab.nativeFrameRefs?.get(binding) ?? binding;
      if (!tab?.targetId || !Number.isInteger(Number(ref))) throw Object.assign(new Error('Native target is unavailable'), {code:'stale_ref'});
      const page = tab.nativeFramePages?.get(binding) || await targets.attach(tab.targetId);
      const point = await page.boxFor(ref);
      return {x: point.x, y: point.y, width: 1, height: 1};
    },
    async linkTarget(tab, binding) {
      const ref = tab.nativeFrameRefs?.get(binding) ?? binding;
      if (!tab?.targetId || !Number.isInteger(Number(ref))) return null;
      const page = tab.nativeFramePages?.get(binding) || await targets.attach(tab.targetId);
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
    async nativeAction(tab, binding, action, options) {
      const ref = tab.nativeFrameRefs?.get(binding) ?? binding;
      if (!tab?.targetId || !Number.isInteger(Number(ref))) throw Object.assign(new Error('Native target is unavailable'), {code:'stale_ref'});
      const page = await actionPage(tab, binding);
      if (!page) throw Object.assign(new Error('The observation is no longer actionable'), {code:'stale_ref'});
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
      let navigationStarted = false;
      let navigated = false;
      let onNavigate;
      let resolveNavigate;
      let commitTimer;
      const navigatePromise = ['click', 'doubleClick', 'press'].includes(action.kind)
        ? new Promise(resolve => { resolveNavigate = resolve; }) : null;
      const eventPage = tab.nativeDialogPage || page;
      let inputPage = page;
      let transientInput = false;
      let result;
      try {
        if (navigatePromise) {
          await page.enablePageEvents();
          const frameId = page.mainFrameId || (await page.frameTree()).frame.id;
          onNavigate = ({method, params}) => {
            if (method === 'Page.frameNavigated' && params.frame?.id === frameId) {
              navigated = true;
              resolveNavigate();
            } else if (params?.frameId === frameId &&
                ['Page.frameRequestedNavigation', 'Page.frameStartedNavigating', 'Page.frameStartedLoading'].includes(method)) {
              navigationStarted = true;
            }
          };
          page.on('cdpEvent', onNavigate);
        }
        if (['click', 'doubleClick'].includes(action.kind) && typeof targets.attachTransient === 'function') {
          inputPage = await targets.attachTransient(tab.targetId);
          transientInput = true;
        }
        switch (action.kind) {
          case 'click':
          case 'doubleClick': {
            const frameId = page.targetId !== tab.targetId ? page.targetId : tab.nativeKeyFrames?.get(binding);
            result = await inputPage.click(ref, {eventPage, clickCount:action.kind==='doubleClick'?2:1,
              frameId, nodePage:page.targetId !== tab.targetId ? page : inputPage});
            break;
          }
          case 'hover': result = await page.hover(ref); break;
          case 'press': result = await page.press(ref, action.key, keyboardTarget(tab, page, ref, binding), options); break;
          case 'scroll': result = await page.scroll(ref, action.deltaX ?? 0, action.deltaY ?? 0); break;
          case 'drag': result = await page.drag(ref, action.toRef, options); break;
          case 'fill':
          case 'fillCredential': result = await page.fill(ref, action.value); break;
          case 'select': result = await page.selectOption(ref, action.value); break;
          case 'setChecked': result = await page.setChecked(ref, action.checked, {eventPage}); break;
          default: throw Object.assign(new Error('Unsupported native action'), {code:'invalid_actions'});
        }
        if (navigatePromise && !navigated && !result?.dialog) {
          // Clicks use a separate session. Key release and focus restoration
          // already round-trip on the observer itself.
          if (transientInput) await page.frameTree();
          if (navigationStarted && !navigated) {
            await Promise.race([navigatePromise, new Promise(resolve => {
              commitTimer = setTimeout(resolve, 350);
            })]);
          }
        }
      } finally {
        clearTimeout(commitTimer);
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
      const backendRef = tab.nativeRefs?.get(ref) ?? tab.nativeFrameRefs?.get(ref) ?? ref;
      const page = tab.nativeFramePages?.get(ref) || await targets.attach(tab.targetId);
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
          const text = await page.evaluateIsolated(documentExpression(origins, {textOnly:true, textLimit: Math.min(condition.textLimit || 8000, 8000)}), {awaitPromise:false});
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
    async navigate(tab, url, {timeoutMs = 15_000, allowedOrigins = [], freeNavigation = false, popup = false} = {}) {
      if (!tab?.targetId) throw Object.assign(new Error('Page target is unavailable'), {code:'native_target_unavailable'});
      const started = performance.now();
      const budget = () => {
        const left = Math.ceil(timeoutMs - (performance.now() - started));
        if (left <= 0) throw Object.assign(new Error('Navigation timed out'), {code:'navigation_timeout'});
        return {timeoutMs:left};
      };
      const page = await targets.attach(tab.targetId);
      // Use the caller's navigation budget instead of the shorter transport
      // default. Never replay a request which may already have been committed.
      const navigationError = error => {
        if (error instanceof CdpTimeoutError || error.cause instanceof CdpTimeoutError)
          throw Object.assign(new Error('Navigation timed out', {cause:error}), {code:'navigation_timeout'});
        throw error;
      };
      // Adopted tabs may not have enabled Page events on this CDP session.
      // Wait for a commit before accepting a redirect to any web origin.
      await page.enablePageEvents?.(budget()).catch(navigationError);
      const previousDocument = page.navigation?.documents;
      const result = await page.navigate(url, budget()).catch(navigationError);
      // Chromium aborts the document navigation when an attachment takes over.
      // Only a managed popup can finish without committing a document.
      if (popup && result?.isDownload === true) return {isDownload:true};
      // Page.navigate reports network failures in a successful CDP response.
      // The previous document can still be present, even on the same origin.
      if (result?.errorText) throw Object.assign(new Error('Navigation failed'), {code:'navigation_failed'});
      if (process.env.OPEN_BROWSER_STARTUP_TRACE === '1')
        console.error('[startup]',process.arch,'navigate',Math.round(performance.now()-started),'ms');
      const expected = new URL(url).href;
      const expectedOrigin = new URL(url).origin;
      const redirectOrigins = new Set([expectedOrigin, ...allowedOrigins]);
      for (;;) {
        const info = await page.info(budget()).catch(navigationError);
        const current = await page.evaluate('location.href',budget()).catch(() => info.url);
        budget();
        // A redirected navigation must not accept the previous document
        // while Chromium is still committing the replacement.
        const actual = URL.parse(current);
        const committed = !result?.loaderId || previousDocument === undefined ||
          page.navigation.documents !== previousDocument;
        const redirect = actual && ['http:', 'https:'].includes(actual.protocol) &&
          !actual.username && !actual.password && (freeNavigation || redirectOrigins.has(actual.origin));
        if (committed && (current === expected || current?.startsWith(expected + '#') || redirect))
          return {...info, url:current};
        await new Promise(resolve => setTimeout(resolve, Math.min(25,budget().timeoutMs)));
      }
    },
    async observeControls(tab, origins, options = {}, previousElements = [], probe) {
      if (!tab?.targetId) throw Object.assign(new Error('Page target is unavailable'), {code: 'native_target_unavailable'});
      const page = await targets.attach(tab.targetId);
      const previous = tab.nativePage === page && tab.nativeDocumentGeneration === page.documentGeneration
        ? tab.nativeControlBinding : undefined;
      const keyId = probe && previous?.ids.length === 1 ? previous.refs.get(previous.ids[0]) : undefined;
      const {summary, sameNodes, revision, keyState} = await readControls(page, origins, options, previous, keyId);
      if (sameNodes && previous && previous.refs === tab.nativeRefs &&
          summary.details.every((detail, index) => {
            const prior = previousElements[index];
            return prior?.role === detail.role && prior.ref === previous.ids[index] && tab.nativeRefs.has(prior.ref);
          })) {
        previous.revision = revision;
        if (keyState && !keyState.code) Object.assign(probe,{page,keyId,keyState,revision});
        const elements = summary.details.map((detail, index) => ({...detail, ref:previous.ids[index]}));
        return {...summary, elements};
      }
      const previousNativeRefs = tab.nativeRefs || new Map();
      const previousByBackend = new Map();
      for (const element of previousElements) {
        const backend = previousNativeRefs.get(element.ref);
        if (backend != null) previousByBackend.set(Number(backend),element.ref);
      }
      // Full unambiguous reads can still use one batched AX snapshot. A
      // dialog, filtered read or duplicate needs the actual renderer object.
      const scoped = summary.foreground || options.area || options.name || options.locator || options.region ||
        options.elementOffset || (options.brief && summary.details.length<=24);
      const candidates = scoped ? null : Map.groupBy(controls((await page.snapshot({interestingOnly:true})).nodes),controlKey);
      const nativeRefs = new Map();
      const contextId = page.frameContexts.get(page.mainFrameId);
      const elements = await Promise.all(summary.details.map(async (detail,index) => {
        const matches = candidates?.get(controlKey(detail));
        let backend = matches?.length===1 && detail.role!=='label' ? matches[0].backendDOMNodeId : undefined;
        if (!backend && contextId) {
          backend = await page.backendNodeForExpression(
            `globalThis[${readerKey}]?.(${index},${JSON.stringify(revision)})`,contextId);
        }
        if (!backend) throw Object.assign(new Error('Observation changed'),{code:'stale_observation'});
        const ref = previousByBackend.get(Number(backend)) || randomUUID();
        nativeRefs.set(ref,backend);
        return {...detail,ref};
      }));
      // Keep retired backend ids addressable until the next document
      // generation. This lets action dispatch report stale_ref for an old
      // observation instead of collapsing into the generic native path error.
      for (const [ref, backend] of previousNativeRefs) {
        if (!nativeRefs.has(ref)) nativeRefs.set(ref, backend);
      }
      tab.nativeRefs = nativeRefs;
      tab.nativeControlBinding = {revision, refs:nativeRefs, ids:elements.map(element => element.ref)};
      tab.nativePage = page;
      tab.nativeDocumentGeneration = page.documentGeneration;
      return {...summary, elements};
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
