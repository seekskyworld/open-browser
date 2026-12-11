import {createHash} from 'node:crypto';

const defaultIdentifyTimeoutMs = 1500;
const wakeIdentifyTimeoutMs = 2500;
const maxDeferredWakeTabs = 8;
const maxDeferredWakeBudgetMs = 7000;

function isTimeoutError(error) {
  return error?.code === 'cdp_timeout' || error?.code === 'timeout' || /timed out/i.test(String(error?.message || ''));
}

// Read the browser-generated navigation entry in a fresh isolated world.
// Page scripts cannot substitute a value for this getter.
async function identify(page, {timeoutMs = defaultIdentifyTimeoutMs, includeVisibility = false} = {}) {
  const native = page?.nativePage;
  if (!native?.send) throw Object.assign(new Error('Native page is unavailable'), {code:'native_cdp_required'});
  const send = (method, params = {}) => native.send(method, params, {timeoutMs});
  const {frameTree} = await send('Page.getFrameTree');
  const {executionContextId} = await send('Page.createIsolatedWorld', {frameId:frameTree.frame.id, worldName:'open-browser-resume'});
  const {result} = await send('Runtime.evaluate', {
    contextId:executionContextId,
    returnByValue:true,
    expression:includeVisibility
      ? '({key:window.navigation?.currentEntry?.key, visible:document.visibilityState === "visible"})'
      : 'window.navigation?.currentEntry?.key',
  });
  const key = includeVisibility ? result?.value?.key : result?.value;
  if (typeof key !== 'string' || !/^[a-f0-9-]{36}$/i.test(key)) return null;
  const {targetInfo} = await send('Target.getTargetInfo');
  return {
    page,
    targetId:targetInfo.targetId,
    origin:URL.parse(targetInfo.url)?.origin,
    entry:createHash('sha256').update(key).digest('hex'),
    ...(includeVisibility ? {visible:Boolean(result?.value?.visible)} : {}),
  };
}

async function isPageVisible(page, timeoutMs = 400) {
  const native = page?.nativePage;
  if (!native?.send) return false;
  const send = (method, params = {}) => native.send(method, params, {timeoutMs});
  const {frameTree} = await send('Page.getFrameTree');
  const {executionContextId} = await send('Page.createIsolatedWorld', {frameId:frameTree.frame.id, worldName:'open-browser-resume-vis'});
  const {result} = await send('Runtime.evaluate', {
    contextId:executionContextId,
    returnByValue:true,
    expression:'document.visibilityState === "visible"',
  });
  return result?.value === true;
}

async function activatePage(engine, page, timeoutMs = 1500) {
  const targetId = page?.nativePage?.targetId;
  const connection = engine?.sharedContext?.host?.connection;
  if (targetId && connection) {
    await connection.send('Target.activateTarget', {targetId}, {timeoutMs});
    return;
  }
  await page?.bringToFront?.();
}

// Only the hash of the browser's own history entry is durable. Keep the
// checkpoint in step with ownership and pending writes, before input dispatch.
export class TabRecovery {
  constructor(registry) {
    this.save = registry.db.prepare('INSERT OR REPLACE INTO resumable_tabs(task,page,origin,entry,expires) VALUES(?,?,?,?,?)');
    this.remove = registry.db.prepare('DELETE FROM resumable_tabs WHERE task=?');
    this.entries = new WeakMap();
  }

  refresh(ws) {
    if (this.closed || !ws.resumeOnRestart) return;
    let state = this.entries.get(ws);
    if (!state) {
      state = {};
      this.entries.set(ws,state);
    }
    const [tab] = ws.pages.values();
    const eligible = ws.mode === 'agent' && !ws.finishing && !ws.securityChallenge && !ws.guardLost &&
      tab && !tab.dialog && !tab.needsSubmissionReview && !tab.page.isClosed() &&
      ws.origins.has(URL.parse(tab.page.url())?.origin) && ![...ws.jobs].some(job => job.kind === 'act');
    if (state.saved && (!eligible || state.documentId !== tab.documentId)) {
      this.remove.run(ws.id);
      state.saved = false;
    }
    if (!eligible) return;
    if (state.documentId !== tab.documentId || !state.identity) {
      if (state.documentId === tab.documentId && state.pending) return state.pending;
      const documentId = tab.documentId;
      state.documentId = documentId;
      state.identity = null;
      state.pending = identify(tab.page, {timeoutMs:3000}).catch(() => null).then(identity => {
        if (state.documentId !== documentId) return;
        state.pending = null;
        if (!this.closed && identity && tab.documentId === documentId && ws.pages.get(tab.id) === tab &&
            identity.origin === URL.parse(tab.page.url())?.origin && ws.origins.has(identity.origin)) {
          state.identity = identity;
          this.refresh(ws);
        }
      });
      return state.pending;
    }
    if (!state.saved || Date.now() >= state.renewAt) {
      const now = Date.now();
      this.save.run(ws.id,tab.id,state.identity.origin,state.identity.entry,now+86400000);
      state.saved = true;
      state.renewAt = now + 60000;
    }
  }
}

export async function restoreApprovedTabs(engine, registry) {
  const rows = registry.db.prepare(`SELECT r.*, t.name, t.owner, t.agentName FROM resumable_tabs r
    JOIN tasks t ON r.task=t.id WHERE r.expires>? AND (t.owner='local' OR t.owner IN (SELECT id FROM clients))`).all(Date.now());
  registry.db.prepare(`DELETE FROM resumable_tabs WHERE expires<=? OR task IN
    (SELECT id FROM tasks WHERE owner!='local' AND owner NOT IN (SELECT id FROM clients))`).run(Date.now());
  const consume = registry.db.prepare('DELETE FROM resumable_tabs WHERE task=?');
  if (!rows.length) return;
  const origins = new Set(rows.map(row => row.origin));
  const pages = engine.sharedContext.pages();
  await Promise.all(pages
    .filter(page => !URL.parse(page.url())?.origin)
    .map(page => page.refreshInfo?.().catch(() => {})));
  const originPages = pages.filter(page => origins.has(URL.parse(page.url())?.origin));
  const probed = await Promise.all(originPages.map(async page => {
    try {
      const identity = await identify(page, {timeoutMs:defaultIdentifyTimeoutMs, includeVisibility:true});
      return {page, identity, timedOut:false};
    } catch (error) {
      return {page, identity:null, timedOut:isTimeoutError(error)};
    }
  }));
  const candidates = probed.map(item => item.identity).filter(Boolean);
  const deferredByOrigin = new Map();
  for (const item of probed) {
    if (!item.timedOut) continue;
    const origin = URL.parse(item.page.url())?.origin;
    if (!origin) continue;
    const list = deferredByOrigin.get(origin) || [];
    list.push(item.page);
    deferredByOrigin.set(origin, list);
  }
  const unmatchedOrigins = new Set(rows
    .filter(row => !candidates.some(item => item.origin === row.origin && item.entry === row.entry))
    .map(row => row.origin));
  const toWake = [...unmatchedOrigins]
    .flatMap(origin => deferredByOrigin.get(origin) || [])
    .slice(0, maxDeferredWakeTabs);
  if (toWake.length) {
    // A renderer can time out while its target is still the foreground tab.
    // Probe visibility independently before waking any candidate so the
    // temporary activation below can return focus to the page the user had
    // selected. The identity probe is deliberately kept separate because it
    // also reads navigation state and can be slower on a deferred renderer.
    let previousActive = candidates.find(item => item.visible)?.page || null;
    if (!previousActive) {
      previousActive = await Promise.any(originPages.map(async page => {
        if (await isPageVisible(page, 400)) return page;
        throw new Error('not_visible');
      })).catch(() => null);
    }
    if (!previousActive) {
      const others = pages.filter(page => !originPages.includes(page));
      if (others.length) {
        previousActive = await Promise.any(others.map(async page => {
          if (await isPageVisible(page, 400)) return page;
          throw new Error('not_visible');
        })).catch(() => null);
      }
    }
    const deadline = Date.now() + maxDeferredWakeBudgetMs;
    try {
      for (const page of toWake) {
        if (Date.now() >= deadline) break;
        await activatePage(engine, page, 1500).catch(() => {});
        const identity = await identify(page, {timeoutMs:wakeIdentifyTimeoutMs}).catch(() => null);
        if (identity) candidates.push(identity);
      }
    } finally {
      if (previousActive) await activatePage(engine, previousActive, 1500).catch(() => {});
    }
  }
  for (const row of rows) {
    const matches = candidates.filter(item => item?.origin === row.origin && item.entry === row.entry);
    if (matches.length !== 1 || registry.hasDelegates(row.task)) {
      consume.run(row.task);
      continue;
    }
    const [match] = matches;
    let ws;
    try {
      await engine.create({name:row.name,agentName:row.agentName},row.owner,row.task);
      ws = engine.workspaces.get(row.task);
      const offer = await engine.call('offerCurrentTab',{workspaceId:row.task,targetId:match.targetId,
        origin:row.origin,resumeOnRestart:true},row.owner,'desktop');
      if ((await identify(match.page, {timeoutMs:wakeIdentifyTimeoutMs}))?.entry !== row.entry || !ws.offer) throw Error('navigation_changed');
      ws.offer.restoredPageId = row.page;
      await registry.call(engine,row.owner,'adoptCurrentTab',{workspaceId:row.task,adoptionToken:offer.adoptionToken});
    } catch {
      consume.run(row.task);
      if (ws) await engine.call('closeWorkspace',{workspaceId:row.task},row.owner);
    }
  }
}
