import { AsyncLocalStorage } from 'node:async_hooks';
import { ServiceError } from './workspace-state.mjs';

// The preferred guard is implemented inside Chromium. A stock Chromium build
// uses a page-level capture fallback, which blocks page input while allowing
// the service to open a short dispatch window for one Agent action. The
// fallback avoids keeping a CDP session attached after native support has been
// ruled out because the extension also uses chrome.debugger.
function updateDocumentGuard(mode) {
  const key = '__openBrowserInputGuard';
  const enabled = mode === 'lock';
  let state = globalThis[key];
  if (!state && enabled) {
    state = { enabled, listeners:new AbortController() };
    const block = event => {
      if (!state.enabled || !event.isTrusted) return;
      event.preventDefault();
      event.stopImmediatePropagation();
    };
    const options = {capture:true, passive:false, signal:state.listeners.signal};
    for (const type of ['click','dblclick','mousedown','mouseup','mousemove','mouseenter','mouseleave',
      'pointerdown','pointerup','pointermove','pointercancel','wheel','touchstart','touchmove','touchend',
      'contextmenu','keydown','keypress','keyup','beforeinput','input','change'])
      document.addEventListener(type, block, options);
    globalThis[key] = state;
  }
  if (state) {
    state.enabled = enabled;
    if (mode === 'release' && state.listeners) {
      state.listeners.abort();
      delete globalThis[key];
    }
  }
  return Boolean(globalThis[key]?.enabled) === enabled;
}

async function setFallbackState(page, mode) {
  // Existing frame documents need the same state as the main frame. A navigation
  // may replace an execution context while a transition is in flight.
  for (let attempt = 1; attempt <= 3 && !page.isClosed(); attempt++) {
    const results = await Promise.allSettled(page.frames().map(async frame => {
      try {
        if (!await frame.evaluate(updateDocumentGuard, mode)) throw Error('Input guard state was not applied');
      } catch (error) {
        const missingFrame = error?.code === 'target_unavailable' ||
          (error?.code === 'cdp_error' && /no frame for given id/i.test(String(error.message)));
        if (!frame.isDetached() && !missingFrame) throw error;
      }
    }));
    const failed = results.find(result => result.status === 'rejected');
    if (!failed || page.isClosed()) return;
    if (attempt === 3) throw Object.assign(new ServiceError('input_guard_unavailable'), {cause:failed.reason});
    await new Promise(resolve => setTimeout(resolve, 25 * attempt));
  }
}

export function managedInput(context, onBlocked, { allowFallback = false, forceFallback = false } = {}) {
  const sessions = new WeakMap();
  const disconnectedSessions = new WeakSet();

  const transitions = new WeakMap();
  const dispatch = new AsyncLocalStorage();

  function inOrder(page, work) {
    const next = (transitions.get(page) ?? Promise.resolve()).then(work);
    transitions.set(page, next.catch(() => {}));
    return next;
  }

  async function releaseFallback(page, entry) {
    entry.unavailable = true;
    await entry.script?.dispose();
    entry.script = undefined;
    await setFallbackState(page, 'release');
    sessions.delete(page);
  }

  async function installFallback(page, onLost) {
    const entry = {mode:'fallback', onLost};
    sessions.set(page, entry);
    try {
      entry.script = await page.addInitScript(updateDocumentGuard, 'lock');
      await setFallbackState(page, 'lock');
    } catch (cause) {
      try { await releaseFallback(page, entry); }
      catch (rollbackError) { cause = new AggregateError([cause,rollbackError]); }
      if (!page.isClosed()) throw Object.assign(new ServiceError('input_guard_unavailable'), {cause});
    }
  }

  async function updateGuard(tab, enabled, onLost) {
    const { page } = tab;
    let entry = sessions.get(page);
    if (page.isClosed()) return;
    if (!enabled) {
      if (!entry) return;
      if (entry.mode === 'fallback') {
        await releaseFallback(page, entry);
        return;
      }
      try { await entry.session.send('Input.setOpenBrowserInputGuard', { enabled: false }); }
      catch (error) {
        if (!page.isClosed() && !disconnectedSessions.has(entry.session)) throw error;
      }
      sessions.delete(page);
      try { await entry.session.detach(); }
      catch (error) {
        if (!page.isClosed() && !disconnectedSessions.has(entry.session)) {
          sessions.set(page, entry);
          throw error;
        }
      }
      return;
    }
    if (entry?.unavailable) throw new ServiceError('input_guard_unavailable');
    if (entry) return;
    if (forceFallback && allowFallback) return installFallback(page, onLost);
    const session = await context.newCDPSession(page);
    entry = { session, mode:'native' };
    try {
      session.once('close', () => {
        disconnectedSessions.add(session);
        if (sessions.get(page) !== entry) return;
        sessions.delete(page);
        if (!page.isClosed()) onLost?.();
      });
      session.on('Input.openBrowserInputBlocked', () => {
        if (sessions.get(page) === entry) onBlocked(tab);
      });
      let timer;
      try {
        await Promise.race([
          session.send('Input.setOpenBrowserInputGuard', { enabled: true }),
          new Promise((_, reject) => {
            timer = setTimeout(() => reject(Error('Input guard acknowledgement timed out')), 5000);
          }),
        ]);
      } finally { clearTimeout(timer); }
      if (disconnectedSessions.has(session)) throw Error('input guard session closed');
      sessions.set(page, entry);
    } catch (cause) {
      const unsupported = /wasn.t found|not found|unknown command/i.test(String(cause?.message));
      await session.detach().catch(() => {});
      if (!allowFallback || !unsupported) {
        if (!page.isClosed()) throw Object.assign(new ServiceError('input_guard_unavailable'), { cause });
        return;
      }
      await installFallback(page, onLost);
    }
  }

  const setGuard = (tab, enabled, onLost) => inOrder(tab.page, () => updateGuard(tab, enabled, onLost));

  setGuard.withAgentInput = (tab, work) => {
    const {page} = tab;
    const active = sessions.get(page)?.dispatch;
    if (active && dispatch.getStore() === active) return work();
    return inOrder(page, async () => {
      const entry = sessions.get(page);
      if (!entry || entry.unavailable || page.isClosed()) throw new ServiceError('input_guard_unavailable');
      try {
        if (entry.mode === 'fallback') await setFallbackState(page, 'pause');
        if (page.isClosed()) throw new ServiceError('input_guard_unavailable');
        entry.dispatch = {};
        return await dispatch.run(entry.dispatch, work);
      } finally {
        entry.dispatch = undefined;
        if (entry.mode === 'fallback') {
          try { await setFallbackState(page, 'lock'); }
          catch (error) {
            entry.unavailable = true;
            entry.onLost?.();
            throw error;
          }
        }
      }
    });
  };

  setGuard.mode = tab => sessions.get(tab.page)?.mode || null;
  return setGuard;
}
