import { interfaceLanguage, locale, setInterfaceLanguage, t } from './i18n.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';

import { managedInput } from './managed-input.mjs';
import { pageActivity } from './page-activity.mjs';
import { desktopCapabilities } from './capability-matrix.mjs';
import { extensionWorkspace } from './workspace-state.mjs';

import { extensionId, workerUrl } from './native-browser-config.mjs';
export { extensionId };
const isHost = worker => worker.url() === workerUrl;
const WORKER_EVAL_TIMEOUT_MS = 5000;

export function classifyExtensionFailure({ dispatched = false } = {}) {
  return dispatched
    ? { code: 'host_timeout', message: t("The extension received the request but the local service timed out. Check the service and try again.") }
    : { code: 'host_unavailable', message: t("The extension is disconnected from the local service. Start Open Browser and try again.") };
}

function extensionError(code, message, cause) {
  return Object.assign(new Error(message, cause ? { cause } : undefined), { code });
}

function workerTimeoutError() {
  return extensionError('extension_worker_timeout',
    t("The extension service worker timed out. Check the extension and try again."));
}

async function withWorkerTimeout(operation, timeoutMs) {
  let timer;
  try {
    return await Promise.race([
      operation,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(workerTimeoutError()), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function evaluateWorker(host, pageFunction, arg) {
  return withWorkerTimeout(host.evaluate(pageFunction, arg), WORKER_EVAL_TIMEOUT_MS);
}

// Only explicit desktop requests may raise a window. Use the browser session
// even when the last tab (and every extension worker) has disappeared.
async function showWindow(context) {
  const deadline = Date.now() + 8000;
  const send = (method, params = {}) => {
    const timeoutMs = deadline - Date.now();
    if (timeoutMs <= 0) throw extensionError('window_timeout', 'window_timeout');
    return context.host.connection.send(method, params, {timeoutMs});
  };
  const {targetInfos} = await send('Target.getTargets');
  await context.refreshDefaultContext?.(Math.max(1,deadline-Date.now()));
  const pages = targetInfos.filter(t => t.type === 'page' && !t.subtype &&
    !t.url.startsWith('devtools:') &&
    t.browserContextId === context.targetBrowserContextId);
  let targetId, windowId, bounds;
  for (const page of pages) {
    const win = await send('Browser.getWindowForTarget', {targetId:page.targetId});
    targetId = page.targetId;
    ({windowId, bounds} = win);
    if (bounds.windowState !== 'minimized') break;
  }
  if (!targetId) {
    ({targetId} = await send('Target.createTarget', {url:'chrome://newtab/', newWindow:true}));
    ({windowId, bounds} = await send('Browser.getWindowForTarget', {targetId}));
  }
  if (bounds.windowState === 'minimized')
    await send('Browser.setWindowBounds', {windowId, bounds:{windowState:'normal'}});
  await send('Target.activateTarget', {targetId});
  do {
    const win = await send('Browser.getWindowForTarget', {targetId});
    if (win.windowId === windowId && ['normal','maximized','fullscreen'].includes(win.bounds.windowState)
        && win.bounds.width > 0 && win.bounds.height > 0) return;
    await delay(75);
  } while (Date.now() < deadline);
  throw extensionError('window_not_visible', 'window_not_visible');
}

// No page bindings, shared secret or loopback listener. Only our packaged
// extension's service worker can submit desktop control requests.
export async function chromiumHost(context) {
  const workerTimeout = 3000;
  const findWorker = () => context.serviceWorkers().find(w => isHost(w) && !w.nativePage?.closed);
  let showing, waking;
  // ServiceWorker is a page domain. Never create a foreground tab to wake it.
  async function groupWorker(session) {
    const refresh = () => context.refreshExtensionWorker ? context.refreshExtensionWorker() : findWorker();
    const current = await withWorkerTimeout(refresh(), 1000);
    if (current) return current;
    waking ??= (async () => {
      const started = Date.now();
      let outcome = 'unavailable';
      try {
        const options = {timeoutMs:750};
        await session.send('ServiceWorker.enable', {}, options);
        await session.send('ServiceWorker.startWorker', {scopeURL:new URL('/', workerUrl).href}, options);
        outcome = 'not_found';
      } catch { outcome = 'start_failed'; }
      try {
        for (let attempt = 0; attempt < 8; attempt++) {
          const remaining = workerTimeout - (Date.now() - started);
          if (remaining <= 0) break;
          const host = await withWorkerTimeout(refresh(), remaining);
          if (host) {
            outcome = 'rebound';
            return host;
          }
          await delay(Math.min(remaining, 100 * (attempt+1)));
        }
        throw workerTimeoutError();
      } finally {
        console.error('[extension.wake]', JSON.stringify({outcome, elapsedMs:Date.now()-started}));
      }
    })().finally(() => { waking = undefined; });
    return waking;
  }
  const worker = async timeoutMs => {
    const current = findWorker();
    if (current) return current;
    try {
      return await context.waitForEvent('serviceworker', { predicate: isHost, timeout: timeoutMs ?? workerTimeout });
    } catch (cause) {
      if (timeoutMs !== undefined && cause?.code === 'timeout') throw workerTimeoutError();
      throw extensionError('extension_unavailable', t("The workspace extension is offline. Restart Open Browser or reload the extension."), cause);
    }
  };
  // Only accept the URL of the packaged script. A restored profile can still
  // expose the previous worker while Chromium registers the new one.
  const updateLanguage = (host, settings) => evaluateWorker(host, async value => {
    for (let attempt = 0; attempt < 20 && !globalThis.openBrowserSetLocale; attempt++)
      await new Promise(resolve => setTimeout(resolve, 50));
    return globalThis.openBrowserSetLocale(value);
  }, settings);
  let languageHost;
  const initialize = host => {
    if (stopped || !isHost(host) || host === languageHost) return;
    languageHost = host;
    lastState = undefined;
    changed();
    void updateLanguage(host, interfaceLanguage()).catch(() => {
      if (languageHost === host) languageHost = undefined;
    });
  };
  // The starter tab may load before unpacked extensions register. Give Chromium
  // one chance to resolve its own new-tab URL, without redirecting future tabs.
  const startupTabs = context.pages?.() ?? [];
  const [home] = startupTabs;
  if (home?.url() === 'chrome://newtab/') {
    await home.evaluate(() => {
      if (location.href === 'chrome://new-tab-page/' && !navigation.transition)
        location.replace('chrome://newtab/');
    }).catch(() => {});
  }
  // Only a restored pre-upgrade console needs a top-level migration. Never
  // apply it to user navigation, newly created tabs, or the standalone shortcut.
  const legacy = 'chrome-extension://' + extensionId + '/newtab.html';
  await Promise.all(startupTabs.filter(page => page.url() === legacy).map(async page => {
    await page.refreshInfo?.().catch(() => {});
    if (page.url() === legacy) await page.goto('chrome://newtab/').catch(() => {});
  }));
  let stopped = false;
  let lastState;
  const effects = pageActivity();
  const configuredGuard = process.env.OPEN_BROWSER_INPUT_GUARD?.trim().toLowerCase();
  // All packaged profiles use the page-level fallback unless a Chromium build
  // provides the native event-aware guard. `off` remains an explicit
  // diagnostics override.
  const guardMode = configuredGuard || 'fallback';
  if (!['off', 'fallback', 'native'].includes(guardMode))
    throw extensionError('invalid_input_guard_mode', t("OPEN_BROWSER_INPUT_GUARD must be off, fallback or native."));
  const guarded = guardMode !== 'off';
  const setInputGuard = guarded ? managedInput(context, tab => {
    void worker().then(host => evaluateWorker(host, pageId => globalThis.openBrowserInputHint?.(pageId), tab.id)).catch(() => {});
  }, { allowFallback: guardMode === 'fallback', forceFallback: guardMode === 'fallback' }) : undefined;
  let revision = 0, wakeSync, activityTimer;
  function changed() {
    clearTimeout(activityTimer);
    activityTimer = undefined;
    revision++;
    wakeSync?.();
  }
  context.on?.('serviceworker', initialize);
  if (findWorker()) initialize(findWorker());
  const allowed = new Set(desktopCapabilities);

  async function respond(host, request, call) {
    let response;
    try {
      if (request.method === 'setInterfaceLanguage') {
        const settings = setInterfaceLanguage(request.params?.preference);
        await updateLanguage(host, settings);
        lastState = undefined;
        changed();
        response = { id: request.id, result: settings };
      } else {
        if (!allowed.has(request.method)) throw Object.assign(new Error(), { code: 'unknown_method' });
        response = { id: request.id, result: await call(request.method, request.params || {}) };
      }
    } catch (error) {
      response = { id: request.id, error: error.code || 'operation_failed' };
    }
    await evaluateWorker(host, value => globalThis.openBrowserReply(value), response);
  }
  async function requests(call) {
    while (!stopped) {
      try {
        const host = await worker();
        const request = await evaluateWorker(host, () => globalThis.openBrowserNext());
        if (!request || stopped) continue;
        // Accept takeover while a longer popup operation (such as login) is in flight.
        void respond(host, request, call).catch(() => {});
      } catch {
        if (!stopped) await delay(300);
      }
    }
  }
  async function sync(list) {
    while (!stopped) {
      const startRevision = revision;
      try {
        const state = await list();
        const signature = JSON.stringify(state);
        const host = findWorker();
        if (host && languageHost !== host) initialize(host);
        if (host && signature !== lastState) {
          await evaluateWorker(host, items => globalThis.openBrowserSync(items), state);
          if (host === findWorker()) lastState = signature;
        }
      } catch { lastState = undefined; }
      if (!stopped && revision === startRevision) await new Promise(resolve => {
        const timer = setTimeout(resolve, 750);
        wakeSync = () => { clearTimeout(timer); resolve(); };
      });
      wakeSync = undefined;
    }
  }
  const frontTab = async () => evaluateWorker(await worker(), () => globalThis.openBrowserFrontTab());
  let lastBar;
  async function watchFrontTab(send) {
    let frontRevision = 0;
    while (!stopped) {
    const bar = await frontTab().catch(() => null);
      const signature = JSON.stringify([locale, bar]);
      if (!stopped && signature !== lastBar) {
        lastBar = signature;
        send(bar);
      }
      const host = await worker().catch(() => null);
      if (!host) { await delay(300); continue; }
      const next = await evaluateWorker(host, ({ after }) => {
        if (typeof globalThis.openBrowserWaitFrontTabChange !== 'function') return null;
        return globalThis.openBrowserWaitFrontTabChange(after);
      }, { after: frontRevision }).catch(() => null);
      if (next === null) { await delay(300); continue; }
      frontRevision = await next;
    }
  }
  async function clickBar(frame, call) {
    const front = await frontTab();
    if (!front || !['agent', 'human'].includes(front.mode) ||
        ['workspaceId', 'pageId', 'windowId', 'mode', 'controlGeneration'].some(key => frame[key] !== front[key])) return;
    if (frame.action === 'delivery') {
      const workspace = await call('getWorkspace', { workspaceId: front.workspaceId });
      const page = workspace.pages.find(p => p.pageId === front.pageId);
      if (!page || page.controlGeneration !== front.controlGeneration || page.mode !== front.mode) return;
      const keepPageIds = workspace.pages.map(page => page.pageId);
      await call('finishWorkspace', {
        workspaceId: front.workspaceId,
        keepPageIds,
        operationId: randomUUID(),
        controlGeneration: workspace.controlGeneration,
      });
      return;
    }
    const { workspaceId, pageId, controlGeneration } = front;
    await call(front.mode === 'agent' ? 'takeControl' : 'returnToAgent', { workspaceId, pageId, controlGeneration });
  }
  return {
    setInputGuard,
    withAgentInput: setInputGuard?.withAgentInput,
    inputGuardMode: guarded ? guardMode : 'off',
    onActionTarget(event) { if (!stopped) effects.target(event); },
    onActivity(view) {
      if (stopped) return;
      effects.update(view);
      const {activity} = view;
      // The toolbar reads the latest state when woken. Bound updates during
      // bursts without deferring handoff, prompts, failures or lifecycle events.
      if (view.mode !== 'agent' || activity.needsCredential || activity.needsHumanVerification ||
          !['queued','running','completed'].includes(activity.phase)) changed();
      else activityTimer ??= setTimeout(changed, 32);
    },
    async humanGroupTargets(tasks) {
      return evaluateWorker(await worker(), async tasks => {
        const groups = await chrome.tabGroups.query({color:'green'});
        const targets = await chrome.debugger.getTargets();
        const titles = tasks.map(task => globalThis.openBrowserWorkspaceTitle({...task,mode:'human'}));
        return Promise.all(titles.map(async title => {
          const matching = groups.filter(group => group.title === title);
          if (matching.length !== 1 || titles.filter(t => t === title).length !== 1) return null;
          const tabs = await chrome.tabs.query({groupId:matching[0].id});
          if (tabs.length !== 1) return null;
          return targets.find(t => t.type === 'page' && t.tabId === tabs[0].id)?.id ?? null;
        }));
      }, tasks);
    },
    // CDP Page.bringToFront and Target.activateTarget also raise the macOS
    // window. Select only the tab, even when another app owns keyboard focus.
    async selectTab(page, timeoutMs = WORKER_EVAL_TIMEOUT_MS) {
      const targetId = page.nativePage?.targetId;
      if (!targetId) throw new Error('target_not_found');
      // One budget covers worker startup, target discovery and selection.
      // Timing out the host promise alone cannot stop a late tabs.update.
      const deadline = Date.now() + timeoutMs;
      const select = async () => {
        const host = await worker(timeoutMs);
        if (Date.now() >= deadline) throw workerTimeoutError();
        const selected = await host.evaluate(async ({targetId,deadline}) => {
          const target = (await chrome.debugger.getTargets()).find(t => t.type === 'page' && t.id === targetId);
          if (!Number.isInteger(target?.tabId)) throw new Error('target_not_found');
          if (Date.now() >= deadline) return false;
          await chrome.tabs.update(target.tabId, {active:true});
          return true;
        }, {targetId,deadline});
        if (!selected) throw workerTimeoutError();
      };
      return withWorkerTimeout(select(), timeoutMs);
    },
    async groupTab(page, workspaceId, name, mode, agentName, pageId, controlGeneration, preserveGroup, groupMode) {
      const session = await context.newCDPSession(page);
      let retained = false;
      try {
        const { targetInfo } = await session.send('Target.getTargetInfo');
        const args = { targetId: targetInfo.targetId, workspaceId, name, mode, agentName, pageId, controlGeneration, preserveGroup, groupMode };
        // A reattached MV3 worker can accept evaluations before its module
        // has registered the grouping handler. Only poll readiness, never replay a group.
        await evaluateWorker(await groupWorker(session), async info => {
          for (let i = 0; i < 40 && typeof globalThis.openBrowserGroup !== 'function'; i++)
            await new Promise(resolve => setTimeout(resolve, 50));
          if (typeof globalThis.openBrowserGroup !== 'function')
            throw new Error('extension_group_not_ready');
          return globalThis.openBrowserGroup(info);
        }, args);
        if (pageId && !effects.has(pageId)) {
          effects.track(page, session, workspaceId, pageId);
          retained = true;
        }
        lastState = undefined;
        changed();
      } finally { if (!retained) await session.detach().catch(() => {}); }
    },
    async releaseTab(page, workspaceId, pageId) {
      if (!page.isClosed()) await evaluateWorker(await worker(), params => globalThis.openBrowserRelease(params), {workspaceId,pageId});
      await effects.release(pageId);
      lastState = undefined;
      changed();
    },
    show() {
      showing ??= showWindow(context).finally(() => { showing = undefined; });
      return showing;
    },
    clickBar,
    start(call, onBar, listForSync = async () => (await call('getWorkspace')).map(ws => extensionWorkspace(ws))) {
      void requests(call);
      void sync(listForSync);
      if (onBar) void watchFrontTab(onBar);
    },
    stop() { context.off?.('serviceworker', initialize); stopped = true; changed(); },
  };
}
