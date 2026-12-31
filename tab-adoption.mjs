import { randomBytes } from 'node:crypto';
import { fail, googleVerificationOrigin, webOrigin } from './workspace-state.mjs';
import { refreshTitle } from './desktop-page.mjs';
import { redactSensitiveText } from './privacy-config.mjs';

// Resolve handles against live page objects, never a URL or a tab index.
// Re-check ownership after every asynchronous lookup. Claiming the page
// through adoptTab registers it synchronously before the first await.
function ordinaryPages(service) {
  const pages = new Set(service.sharedContext?.pages() ?? []);
  for (const ws of service.workspaces.values()) {
    if (ws.offer) pages.delete(ws.offer.page);
    for (const tab of ws.pages.values()) pages.delete(tab.page);
  }
  return pages;
}

function sameDocument(page, record) {
  return !page.isClosed() && record.url === page.url() &&
    record.generation === page.nativePage.documentGeneration;
}

export async function listOrdinaryTabs(service) {
  const handles = service.ordinaryTabs ??= new WeakMap();
  const snapshot = [...ordinaryPages(service)];
  const infos = await Promise.all(snapshot.map(page => page.refreshInfo().catch(() => null)));
  const available = ordinaryPages(service);
  const result = [];
  for (const [i, page] of snapshot.entries()) {
    if (!available.has(page) || page.isClosed()) continue;
    const native = page.nativePage, info = infos[i];
    const url = URL.parse(page.url());
    if (info?.url !== page.url() || info?.type !== 'page' || info.subtype || !url || !['http:', 'https:'].includes(url.protocol) ||
        url.username || url.password) continue;
    let record = handles.get(page);
    if (!record || !sameDocument(page, record)) {
      record = {id:randomBytes(16).toString('hex'), url:page.url(), generation:native.documentGeneration};
      handles.set(page,record);
    }
    result.push({tabId:record.id, origin:url.origin, title:redactSensitiveText(info.title || '').slice(0,240)});
  }
  return result;
}

export async function moveTab(service, ws, tabId) {
  if (service.actors.getStore() !== ws.owner) fail('forbidden');
  if (!tabId || typeof tabId !== 'string') fail('invalid_params');
  const page = [...ordinaryPages(service)].find(p => service.ordinaryTabs?.get(p)?.id === tabId);
  if (!page) fail('adoption_page_changed');
  const record = service.ordinaryTabs.get(page);
  if (ws.claimingTab || ws.pending || ws.everRegistered || ws.offer || ws.mode !== 'agent')
    fail('adoption_requires_empty_workspace');
  ws.claimingTab = true;
  let info;
  try { info = await page.refreshInfo().catch(() => null); }
  finally { ws.claimingTab = false; }
  if (!info || service.ordinaryTabs.get(page) !== record || !ordinaryPages(service).has(page) ||
      !sameDocument(page,record)) fail('adoption_page_changed');
  if (service.workspaces.get(ws.id) !== ws || ws.finishing) fail('workspace_not_found');
  if (ws.offer) fail('adoption_requires_empty_workspace');
  return adoptTab(service, ws, {}, {page, origin:webOrigin(info.url), targetId:info.targetId});
}

// The extension also supports explicit user assignment and a backup code.
export async function offerTab(service, ws, {targetId, origin}) {
  if (!service.sharedContext || service.actors.getStore() !== 'desktop') fail('forbidden');
  if (ws.everRegistered || ws.pending || ws.mode !== 'agent') fail('adoption_requires_empty_workspace');
  if (webOrigin(origin) !== origin || typeof targetId !== 'string') fail('invalid_params');
  const context = service.sharedContext;
  for (const candidate of context.pages()) {
    // Native CDP targetInfo can lag the extension's debugger target by one
    // event turn immediately after a user navigation. Refresh the target
    // identity before rejecting a valid selected tab as changed.
    if (URL.parse(candidate.url())?.origin !== origin) {
      await candidate.refreshInfo?.().catch(() => {});
    }
    if (URL.parse(candidate.url())?.origin !== origin) continue;
    const session = await context.newCDPSession(candidate).catch(() => null);
    if (!session) continue;
    let info;
    try { info = (await session.send('Target.getTargetInfo')).targetInfo; }
    finally { await session.detach().catch(() => {}); }
    if (info.targetId !== targetId) continue;
    if (service.workspaces.get(ws.id) !== ws || ws.mode !== 'agent' || ws.everRegistered) fail('adoption_requires_empty_workspace');
    if (candidate.isClosed() || webOrigin(candidate.url()) !== origin) break;
    if ([...service.workspaces.values()].some(w => [...w.pages.values()].some(t => t.page === candidate)))
      fail('page_already_managed');
    for (const other of service.workspaces.values()) {
      if (other.offer?.page === candidate) other.offer.revoke();
    }
    const token = randomBytes(32).toString('hex');
    ws.offer?.revoke();
    const revoke = () => {
      clearTimeout(timer);
      candidate.off('framenavigated', navigated);
      candidate.off('close', revoke);
      ws.offer = null;
    };
    const navigated = frame => { if (frame === candidate.mainFrame()) revoke(); };
    const timer = setTimeout(revoke, 120_000).unref();
    candidate.on('framenavigated', navigated);
    candidate.once('close', revoke);
    ws.offer = {revoke, page:candidate, origin, token, targetId, expiresAt:Date.now() + 120_000};
    return {adoptionToken:token, workspaceId:ws.id, expiresAt:ws.offer.expiresAt};
  }
  fail('adoption_page_changed');
}

export async function adoptTab(service, ws, params, selected) {
  if (service.actors.getStore() !== ws.owner) fail('forbidden');
  const offer = selected ?? ws.offer;
  if (!selected) {
    if (!offer || offer.token !== params.adoptionToken || Date.now() >= offer.expiresAt) fail('adoption_expired');
    offer.revoke();
  }
  if (ws.pending || ws.everRegistered || ws.mode !== 'agent') fail('adoption_requires_empty_workspace');
  if (offer.page.isClosed() || URL.parse(offer.page.url())?.origin !== offer.origin) fail('adoption_page_changed');
  if (googleVerificationOrigin(offer.page.url())) fail('human_verification_required');
  const tab = await bindSingleTab(service, ws, offer);
  // Bind before yielding so a concurrent redemption cannot claim this page.
  return service.enqueue(ws, async () => {
    await service.setInputGuard?.(ws, tab, true);
    // Extension registration is retryable via reattachPage. Keep the selected
    // page and its capability when only the extension acknowledgement is late.
    try { await service.syncTab(ws, tab); }
    catch (error) { if (error.code !== 'sync_pending') throw error; }
    await refreshTitle(ws, tab);
    service.requireControl(ws, ws.generation);
    if (offer.page.isClosed() || URL.parse(offer.page.url())?.origin !== offer.origin) fail('adoption_page_changed');
    const generation = ws.generation;
    // Only a completed binding can survive restart, never an unredeemed offer.
    ws.adoptionConfirmed = true;
    await service.tabRecovery?.refresh(ws);
    service.requireControl(ws, generation);
    if (ws.pages.get(tab.id) !== tab || URL.parse(offer.page.url())?.origin !== offer.origin) fail('adoption_page_changed');
    service.store.event(ws.owner, ws.id, 'page_bound', 'managed', null, null, {pageId:tab.id, resourceId:tab.id});
    return {workspaceId:ws.id, pageId:tab.id};
  }, {kind:'adoptCurrentTab', pageId:tab.id}).catch(async error => {
    // A concurrent takeover/close owns the release sequence.
    if (ws.mode === 'agent' && !ws.finishing) await service.call('closeWorkspace',{workspaceId:ws.id},ws.owner);
    throw error;
  });
}


async function bindSingleTab(service, ws, offer) {
  if (!ws.freeNavigation && ws.origins.size && !ws.origins.has(offer.origin)) fail('origin_denied');
  ws.singleTab = true;
  ws.networkMode = 'browser';
  if (!ws.freeNavigation || !ws.origins.size) ws.origins = new Set([offer.origin]);
  ws.resourceOrigins.clear();
  ws.downloadOrigins.clear();
  const tab = service.register(ws, offer.page, offer.restoredPageId);
  tab.targetId = offer.targetId;
  tab.createdByAgent = false;
  await service.attachConsole(ws, tab);
  // Adopted ordinary tabs use the same native CDP download path as pages
  // opened by the agent. This keeps cross-origin attachment diagnostics and
  // staged-file cleanup visible after a user handoff.
  await service.installNativeDownloadTracker?.(ws, tab);
  return tab;
}

// Restore the association without granting control or installing an agent input guard.
export async function restoreHumanTab(service, ws, offer) {
  if (!ordinaryPages(service).has(offer.page) || offer.page.isClosed() ||
      URL.parse(offer.page.url())?.origin !== offer.origin || googleVerificationOrigin(offer.page.url()))
    fail('adoption_page_changed');
  ws.mode = 'human';
  const tab = await bindSingleTab(service, ws, offer);
  try { await service.syncTab(ws, tab); }
  catch (error) { if (error.code !== 'sync_pending') throw error; }
  await refreshTitle(ws, tab);
  ws.adoptionConfirmed = true;
  await service.tabRecovery.refresh(ws);
  service.notify(ws);
}
