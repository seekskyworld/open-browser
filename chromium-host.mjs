import { interfaceLanguage, locale, setInterfaceLanguage, t } from './i18n.mjs';
import { setTimeout as delay } from 'node:timers/promises';
import { randomUUID } from 'node:crypto';

import { managedInput } from './managed-input.mjs';
import { pageActivity } from './page-activity.mjs';
import { desktopCapabilities } from './capability-matrix.mjs';
import { extensionWorkspace } from './workspace-state.mjs';

export const extensionId = 'ehmdmliolflappfnmopemgojhbiilmpl';
const workerUrl = 'chrome-extension://' + extensionId + '/worker.js';
const cockpitUrl = 'chrome-extension://' + extensionId + '/newtab.html';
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

async function evaluateWorker(host, pageFunction, arg) {
  let timer;
  try {
    return await Promise.race([
      host.evaluate(pageFunction, arg),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(extensionError(
          'extension_worker_timeout',
          t("The extension service worker timed out. Check the extension and try again."),
        )), WORKER_EVAL_TIMEOUT_MS);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

// No page bindings, shared secret or loopback listener. Only our packaged
// extension's service worker can submit desktop control requests.
export async function chromiumHost(context) {
  const findWorker = () => context.serviceWorkers().find(isHost);
  const worker = async () => {
    const current = findWorker();
    if (current) return current;
    try {
      return await context.waitForEvent('serviceworker', { predicate: isHost, timeout: 10000 });
    } catch (cause) {
      throw extensionError('extension_unavailable', t("The workspace extension is offline. Restart Open Browser or reload the extension."), cause);
    }
  };
  let initial = await worker();
  const currentVersion = host => evaluateWorker(host, () => globalThis.openBrowserGroupVersion);
  if (await currentVersion(initial) !== 16) {
    // A persistent Chromium profile can start the previous cached MV3 worker.
    const replacement = context.waitForEvent('serviceworker', { predicate: isHost, timeout: 10000 });
    try {
    [initial] = await Promise.all([replacement, evaluateWorker(initial, () => {
        setTimeout(() => chrome.runtime.reload(), 0);
      })]);
    } catch (cause) {
      // Chromium can defer the replacement worker until its next profile launch.
      throw Object.assign(new Error(t("The workspace extension requested an update."), { cause }), { code: 'extension_reload' });
    }
    if (await currentVersion(initial) !== 16) throw new Error(t("Rebuild the Open Browser workspace extension."));
  }
  const updateLanguage = (host, settings) => evaluateWorker(host, value => globalThis.openBrowserSetLocale(value), settings);
  await updateLanguage(initial, interfaceLanguage());
  const routeCockpit = async page => {
    if (!['chrome://newtab/', 'chrome://newtab', 'chrome://new-tab-page/'].includes(page.url())) return;
    await page.goto(cockpitUrl).catch(() => {});
  };
  if (typeof context.on === 'function') context.on('page', page => { void routeCockpit(page); });
  // The initial target may be emitted before the extension worker is ready.
  // Await the redirect so callers never receive Chromium's native new-tab
  // document while the Open Browser cockpit is still attaching.
  if (typeof context.pages === 'function') await Promise.all(context.pages().map(routeCockpit));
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
  let revision = 0, wakeSync;
  function changed() { revision++; wakeSync?.(); }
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
        if (signature !== lastState) {
          await evaluateWorker(await worker(), items => globalThis.openBrowserSync(items), state);
          lastState = signature;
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
      const keepPageIds = (workspace.pages || []).map(page => page.pageId);
      await call('finishWorkspace', {
        workspaceId: front.workspaceId,
        keepPageIds,
        operationId: randomUUID(),
        controlGeneration: front.controlGeneration,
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
    onActivity(view) { if (!stopped) { effects.update(view); changed(); } },
    async groupTab(page, workspaceId, name, mode, agentName, pageId, controlGeneration, preserveGroup) {
      const session = await context.newCDPSession(page);
      let retained = false;
      try {
        const { targetInfo } = await session.send('Target.getTargetInfo');
        const args = { targetId: targetInfo.targetId, workspaceId, name, mode, agentName, pageId, controlGeneration, preserveGroup };
        await evaluateWorker(await worker(), info => globalThis.openBrowserGroup(info), args);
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
    async show() { await evaluateWorker(await worker(), () => globalThis.openBrowserShow()); },
    clickBar,
    start(call, onBar, listForSync = async () => (await call('listWorkspaces')).map(ws => extensionWorkspace(ws))) {
      void requests(call);
      void sync(listForSync);
      if (onBar) void watchFrontTab(onBar);
    },
    stop() { stopped = true; changed(); },
  };
}
