import { canNavigate } from './network-policy.mjs';
import { pageControl } from './page-control.mjs';
import {createHash} from 'node:crypto';
import {setTimeout as delay} from 'node:timers/promises';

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
  if (engine.selectTab) return engine.selectTab(page, timeoutMs);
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
  constructor(registry, managed = false) {
    this.managed = managed;
    this.saveAdoptedOrigin = registry.db.prepare('UPDATE tasks SET adoptedNavigationOrigin=? WHERE id=?');
    if (managed) {
      this.registry = registry;
      // Older builds must never interpret a human checkpoint as an agent grant.
      this.saveHuman = registry.db.prepare('INSERT OR REPLACE INTO human_resume VALUES(?,?,?,?)');
      this.dropHuman = registry.db.prepare('DELETE FROM human_resume WHERE task=?');
      this.saveManaged = registry.db.prepare('INSERT OR REPLACE INTO managed_resume VALUES(?,?,?,?,?,?)');
      this.dropManaged = registry.db.prepare('DELETE FROM managed_resume WHERE task=? AND page=?');
    }
    this.save = registry.db.prepare('INSERT OR REPLACE INTO resumable_tabs(task,page,origin,entry,expires) VALUES(?,?,?,?,?)');
    this.remove = registry.db.prepare('DELETE FROM resumable_tabs WHERE task=?');
    this.entries = new WeakMap();
  }

  refreshManaged(ws) {
    if (ws.owner !== 'local' || ws.networkMode !== 'browser' || !ws.pages || ws.singleTab ||
        this.registry.owner(ws.id) !== 'local') return;
    let records = this.entries.get(ws);
    if (!records) this.entries.set(ws, records = new Map());
    const eligible = !ws.finishing && ws.mode !== 'closed' && !this.registry.hasDelegates(ws.id);
    const pending = [];
    for (const [id] of records) {
      if (!eligible || !ws.pages.has(id)) {
        // Chromium sends tab-destroyed events before the browser disconnects.
        // Debounce those events only. Explicit task termination revokes immediately.
        if (!eligible) this.dropManaged.run(ws.id,id);
        else setTimeout(()=>{
          if (!this.closed && !ws.pages.has(id)) this.dropManaged.run(ws.id,id);
        },2500).unref();
        records.delete(id);
      }
    }
    if (!eligible) return;
    for (const tab of ws.pages.values()) {
      const origin = URL.parse(tab.page.url())?.origin;
      const id = tab.id;
      if (tab.page.isClosed()) continue;
      if (!tab.createdByAgent || !canNavigate(ws, origin)) {
        if (records.delete(id)) this.dropManaged.run(ws.id,id);
        continue;
      }
      // Never resume an uncertain operation or verification with agent control.
      const mode = pageControl(ws,tab).mode === 'agent' && !ws.securityChallenge && !ws.guardLost &&
        !tab.dialog && !tab.needsSubmissionReview && !ws.credentialRequests.has(id) &&
        ![...ws.jobs].some(j=>j.kind==='act' && j.pageId===id) ? 'agent' : 'human';
      const policy = JSON.stringify({freeNavigation:ws.freeNavigation,origins:[...ws.origins],resources:[...ws.resourceOrigins],downloads:[...ws.downloadOrigins]});
      const prior = records.get(id);
      if (prior?.doc === tab.documentId && prior.mode === mode && prior.policy === policy) {
        if (prior.pending) pending.push(prior.pending);
        continue;
      }
      this.dropManaged.run(ws.id,id);
      const record = {doc:tab.documentId,mode,policy};
      records.set(id,record);
      record.pending = identify(tab.page).catch(()=>null).then(identity=>{
        if (this.closed || records.get(id)!==record) return;
        if (!identity || identity.origin!==origin || ws.pages.get(id)!==tab ||
            this.registry.owner(ws.id)!=='local' || this.registry.hasDelegates(ws.id)) {
          records.delete(id);
          return;
        }
        this.saveManaged.run(ws.id,id,origin,identity.entry,mode,policy);
        record.pending = null;
      });
      pending.push(record.pending);
    }
    return Promise.all(pending);
  }

  hasHumanCheckpoint(ws) {
    return this.entries.get(ws)?.saved === 'human';
  }

  refresh(ws) {
    if (this.closed) return;
    if (!ws.adoptionConfirmed) return this.managed ? this.refreshManaged(ws) : undefined;
    let state = this.entries.get(ws);
    if (!state) {
      state = {};
      this.entries.set(ws,state);
    }
    const [tab] = ws.pages.values();
    const mode = pageControl(ws, tab).mode;
    const human = this.managed && mode === 'human' && ws.owner === 'local' &&
      this.registry.owner(ws.id) === 'local' && !this.registry.hasDelegates(ws.id);
    const eligible = (mode === 'agent' || human) && !ws.finishing && !ws.securityChallenge && !ws.guardLost &&
      tab && !tab.dialog && !tab.needsSubmissionReview && !tab.page.isClosed() &&
      canNavigate(ws, URL.parse(tab.page.url())?.origin) && ![...ws.jobs].some(job => job.kind === 'act');
    if (state.saved && (!eligible || state.saved !== mode || state.documentId !== tab.documentId)) {
      if (state.saved === 'human') {
        if ((!tab || tab.page.isClosed()) && !ws.finishing && ws.mode !== 'closed') {
          state.timer ??= setTimeout(() => {
            if (!this.closed && state.saved === 'human') {
              this.dropHuman.run(ws.id);
              state.saved = false;
            }
          }, 2500).unref();
          return;
        }
        this.dropHuman.run(ws.id);
      } else this.remove.run(ws.id);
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
            identity.origin === URL.parse(tab.page.url())?.origin && canNavigate(ws, identity.origin)) {
          state.identity = identity;
          this.refresh(ws);
        }
      });
      return state.pending;
    }
    if (!state.saved) {
      // Existing databases require an integer expiry. Preserve old deadlines,
      // but keep new authorizations until release, closure or invalidation.
      // Preserve the original grant across redirects. A new site must not
      // acquire download or credential access just because the app restarted.
      this.saveAdoptedOrigin.run(ws.freeNavigation ? ws.origins.values().next().value : null,ws.id);
      if (human) this.saveHuman.run(ws.id,tab.id,state.identity.origin,state.identity.entry);
      else this.save.run(ws.id,tab.id,state.identity.origin,state.identity.entry,Number.MAX_SAFE_INTEGER);
      state.saved = mode;
    }
  }
}

export async function restoreApprovedTabs(engine, registry, humanGroupTargets) {
  const rows = registry.db.prepare(`SELECT r.*, t.name, t.owner, t.agentName, t.adoptedNavigationOrigin FROM resumable_tabs r
    JOIN tasks t ON r.task=t.id WHERE r.expires>? AND (t.owner='local' OR t.owner IN (SELECT id FROM clients))`).all(Date.now());
  registry.db.prepare(`DELETE FROM resumable_tabs WHERE expires<=? OR task IN
    (SELECT id FROM tasks WHERE owner!='local' AND owner NOT IN (SELECT id FROM clients))`).run(Date.now());
  const consume = registry.db.prepare('DELETE FROM resumable_tabs WHERE task=?');
  if (engine.tabRecovery?.managed) {
    const managed = registry.db.prepare(`SELECT r.*,t.name,t.owner,t.agentName FROM managed_resume r
      JOIN tasks t ON r.task=t.id WHERE t.owner='local'`).all();
    rows.push(...managed);
    rows.push(...registry.db.prepare(`SELECT r.*,t.name,t.owner,t.agentName,t.adoptedNavigationOrigin,1 AS humanOnly
      FROM human_resume r JOIN tasks t ON r.task=t.id WHERE t.owner='local'`).all());
  }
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
  // A just-restored renderer can briefly have no history entry or lose its
  // execution context. Retry the identity lookup in the background before
  // dropping a binding. Never infer page identity from the URL alone.
  const cold = probed.filter(item=>!item.identity && !item.timedOut);
  if (cold.length) {
    await delay(120);
    await Promise.all(cold.map(async item=>{
      try {
        item.identity=await identify(item.page,{timeoutMs:defaultIdentifyTimeoutMs,includeVisibility:true});
      } catch (error) { item.timedOut=isTimeoutError(error); }
    }));
  }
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
  // Target enumeration can precede session restoration. Re-scan missing
  // entries within a shared budget, without activating or reopening tabs.
  // Agent grants still require an exact browser-generated entry key.
  const missing = rows.filter(row => !candidates.some(
    item => item.origin === row.origin && item.entry === row.entry));
  // A login redirect may replace a history entry. Only a single human
  // checkpoint with a unique native group may fall back to group identity.
  const counts = new Map();
  for (const row of rows) counts.set(row.task, (counts.get(row.task) || 0) + 1);
  const humanRows = rows.filter(row => counts.get(row.task) === 1 &&
    (row.humanOnly || (row.policy && row.mode === 'human')));
  const groupFor = new Map();
  if (missing.length) {
    const lookup = humanGroupTargets && humanRows.some(row => missing.includes(row));
    const tasks = humanRows.map(({name,agentName})=>({name,agentName}));
    const started = Date.now();
    let scanUntil = started + 2500;
    // Chromium may restore groups after their tabs. Refresh the mapping
    // within the same scan budget and discard vanished or ambiguous groups.
    const refreshGroups = async () => {
      if (!lookup) return;
      groupFor.clear();
      const remaining = scanUntil - Date.now();
      if (remaining <= 0) return;
      let timer;
      try {
        const targets = await Promise.race([
          humanGroupTargets(tasks),
          new Promise(resolve => { timer=setTimeout(()=>resolve([]),remaining); }),
        ]);
        humanRows.forEach((row,i)=>{ if (targets[i]) groupFor.set(row,targets[i]); });
        scanUntil = started + (missing.some(row => groupFor.has(row)) ? 9000 : 2500);
      } catch { /* Exact entry matches remain usable without the worker. */ }
      finally { clearTimeout(timer); }
    };
    await refreshGroups();
    for (const wait of [200, 400, 800, 1200, 1600, 2000, 2000]) {
      if (Date.now() + wait >= scanUntil) break;
      await delay(wait);
      await Promise.all(engine.sharedContext.pages().map(async page => {
        const info = await page.refreshInfo?.().catch(()=>null);
        const origin = URL.parse(info?.url ?? page.url())?.origin;
        if (!missing.some(row => row.origin === origin)) return;
        const identity = await identify(page, {timeoutMs:Math.min(1000,Math.max(1,scanUntil-Date.now()))}).catch(()=>null);
        if (!identity) return;
        const index = candidates.findIndex(item => item.page === page);
        if (index < 0) candidates.push(identity);
        else candidates[index] = identity;
      }));
      await refreshGroups();
      if (missing.every(row => candidates.some(item =>
        item.origin === row.origin && (item.entry === row.entry ||
          (groupFor.has(row) && item.targetId === groupFor.get(row)))))) break;
    }
  }
  const claimed = new Set();
  for (const row of rows) {
    const matches = candidates.filter(item => item?.origin === row.origin && item.entry === row.entry);
    const groupFallback = !matches.length && groupFor.has(row);
    if (row.policy) registry.db.prepare('DELETE FROM managed_resume WHERE page=?').run(row.page);
    if (row.policy && !groupFallback) {
      if (matches.length !== 1 || claimed.has(matches[0].page) || registry.hasDelegates(row.task)) continue;
      const match = matches[0];
      try {
        const policy = JSON.parse(row.policy);
        if ((!policy.origins.includes(row.origin) && policy.freeNavigation !== true) || (await identify(match.page))?.entry !== row.entry) continue;
        if (!engine.workspaces.has(row.task)) {
          await engine.create({name:row.name,agentName:row.agentName,networkMode:'browser',
            allowedOrigins:policy.origins,resourceOrigins:policy.resources},'local',row.task);
          const restored = engine.workspaces.get(row.task);
          restored.freeNavigation = policy.freeNavigation === true;
          restored.downloadOrigins = new Set(policy.downloads);
        }
        const ws = engine.workspaces.get(row.task);
        if (ws.singleTab || ws.owner!=='local' || !canNavigate(ws, row.origin)) continue;
        claimed.add(match.page);
        await engine.open(ws,row.origin,undefined,undefined,row.mode!=='agent',{...match,pageId:row.page});
      } catch { /* A changed or missing document stays an ordinary browser tab. */ }
      continue;
    }
    if (row.humanOnly) engine.tabRecovery.dropHuman.run(row.task);
    if (groupFallback) {
      // Never transfer agent control or network policy via a group, and
      // never steal a page that exactly matches a different checkpoint.
      const targetId = groupFor.get(row);
      matches.push(...candidates.filter(item => item.origin === row.origin && item.targetId === targetId &&
        !rows.some(other => other.origin === item.origin && other.entry === item.entry)));
    }
    if (matches.length !== 1 || claimed.has(matches[0].page) || registry.hasDelegates(row.task) ||
        engine.workspaces.has(row.task)) {
      consume.run(row.task);
      continue;
    }
    const [match] = matches;
    let ws;
    try {
      await engine.create({name:row.name,agentName:row.agentName},row.owner,row.task);
      ws = engine.workspaces.get(row.task);
      ws.freeNavigation = row.owner === 'local' && !!row.adoptedNavigationOrigin && !groupFallback;
      if (ws.freeNavigation) ws.origins = new Set([row.adoptedNavigationOrigin]);
      if (row.humanOnly || groupFallback) {
        const current = await identify(match.page, {timeoutMs:wakeIdentifyTimeoutMs});
        if (current?.entry !== match.entry || current.origin !== row.origin || current.targetId !== match.targetId) throw Error('navigation_changed');
        const {restoreHumanTab} = await import('./tab-adoption.mjs');
        await restoreHumanTab(engine, ws, {...match, restoredPageId:row.page});
        claimed.add(match.page);
        continue;
      }
      const offer = await engine.call('offerCurrentTab',{workspaceId:row.task,targetId:match.targetId,
        origin:row.origin},row.owner,'desktop');
      if ((await identify(match.page, {timeoutMs:wakeIdentifyTimeoutMs}))?.entry !== row.entry || !ws.offer) throw Error('navigation_changed');
      ws.offer.restoredPageId = row.page;
      await registry.call(engine,row.owner,'workspace',{
        method:'adoptCurrentTab', params:{workspaceId:row.task,adoptionToken:offer.adoptionToken}
      });
      claimed.add(match.page);
    } catch {
      consume.run(row.task);
      if (ws) await engine.call('closeWorkspace',{workspaceId:row.task},row.owner);
    }
  }
}
