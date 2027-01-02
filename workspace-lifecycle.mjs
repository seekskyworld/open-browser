import { ensurePageControl, hasPageTakeover, pageControl, workspaceControl } from './page-control.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { discardDialog } from './page-dialogs.mjs';
import { releaseInput } from './desktop-page.mjs';
import { clearRefs, fail, stringParam, workspaceView } from './workspace-state.mjs';

export function finishDigest(keepPageIds) {
  if (!Array.isArray(keepPageIds) || keepPageIds.some(id => typeof id !== 'string') ||
      new Set(keepPageIds).size !== keepPageIds.length) fail('invalid_params');
  return createHash('sha256').update(JSON.stringify(['finish', [...keepPageIds].sort()])).digest('hex');
}

export function previewFinish(service, ws, keepPageIds) {
  const digest = finishDigest(keepPageIds);
  for (const id of keepPageIds) service.tab(ws, id);
  const keptPageIds = [], closedPageIds = [];
  for (const tab of ws.pages.values())
    (keepPageIds.includes(tab.id) || !tab.createdByAgent ? keptPageIds : closedPageIds).push(tab.id);
  const previewId = createHash('sha256').update(JSON.stringify([ws.id, ws.generation, digest, keptPageIds, closedPageIds,
    Array.from(ws.pages.values(), tab => pageControl(ws, tab).generation)])).digest('hex');
  return {previewId, keptPageIds, closedPageIds};
}

function stopOperations(ws, controlTransferred = false, target) {
  const recordings=[];
  for (const tab of target ? [target] : ws.pages.values()) {
    tab.recording?.cancel?.();
    if (tab.recording?.closing) recordings.push(tab.recording.closing);
  }
  if (!controlTransferred) ws.uploads?.clear();
  if (target) target.controlState.control.abort();
  else {
    ws.control.abort();
    for (const tab of ws.pages.values()) {
      tab.controlState?.control.abort();
      delete tab.controlState;
    }
  }
  for (const job of ws.jobs) {
    if (target && job.pageId !== target.id) continue;
    if (controlTransferred) job.controlTransferred = true;
    job.cancel = true;
    job.controller?.abort();
  }
  return recordings;
}

export async function finish(service, ws, {operationId, keepPageIds, controlGeneration, previewId}, trusted = false) {
  stringParam(operationId, 160);
  const digest = finishDigest(keepPageIds);
  const past = service.store.get(ws.owner, ws.id, operationId);
  if (past) {
    if (past.digest !== digest) fail('operation_id_conflict');
    return ws.finishing?.operationId === operationId ? ws.finishing.promise : past.receipt;
  }
  if (controlGeneration !== undefined && controlGeneration !== workspaceControl(ws).generation) fail('stale_control');
  if (ws.finishing) fail('workspace_finishing');
  if (previewId !== undefined && (ws.pending || ws.inputPending || ws.popupTasks.size ||
      previewFinish(service, ws, keepPageIds).previewId !== previewId)) fail('finish_preview_changed');
  if (hasPageTakeover(ws) && !trusted) fail('workspace_under_user_control');
  if (!trusted || ws.mode !== 'human') service.requireControl(ws, ws.generation);
  for (const id of keepPageIds) service.tab(ws, id);
  ws.offer?.revoke();
  const keep = new Set(keepPageIds);
  const receipt = { operationId, state:'running', phase:'running', totalSteps:ws.pages.size, completedSteps:0, keptPageIds:[], closedPageIds:[] };
  service.store.save(ws.owner, ws.id, digest, receipt);
  const pending = { operationId };
  ws.finishing = pending;
  service.notify(ws);
  for (const tab of ws.pages.values()) discardDialog(tab);
  ws.generation = randomUUID();
  const recordings=stopOperations(ws);
  pending.promise = (async () => {
    await Promise.allSettled([ws.tail, ws.inputTail,...ws.popupTasks,...recordings]);
    await Promise.allSettled([...ws.pages.values()].map(tab=>service.visual?.release?.(tab)));
    try {
      await ws.downloads.close();
      const tabs = [...ws.pages.values()];
      if (ws.onPage) ws.context.off('page', ws.onPage);
      if (!service.sharedContext && tabs.some(tab => keep.has(tab.id) || !tab.createdByAgent))
        await ws.networkRelease?.();
      for (const tab of tabs) {
        service.store.save(ws.owner, ws.id, digest, receipt, true);
        if (keep.has(tab.id) || !tab.createdByAgent) {
          await releaseInput(tab);
          await service.setInputGuard?.(ws, tab, false);
          await service.releaseTab?.(tab.page, ws.id, tab.id);
          await tab.releasePopups?.();
          await tab.networkRelease?.();
          if (tab.networkSession) {
            await tab.networkSession.send('Network.setBypassServiceWorker', {bypass:false});
            await tab.networkSession.detach();
          }
          tab.unregister();
          receipt.keptPageIds.push(tab.id);
        } else {
          await service.releaseTab?.(tab.page, ws.id, tab.id);
          await tab.page.close();
          receipt.closedPageIds.push(tab.id);
        }
        receipt.completedSteps++;
        service.store.save(ws.owner, ws.id, digest, receipt);
      }
      if (!service.sharedContext && !receipt.keptPageIds.length) await ws.context.close();
      service.store.event(ws.owner, ws.id, 'workspace_end', 'finished');
      ws.mode = 'closed';
      ws.credentials.clear();
      ws.credentialRequests.clear();
      service.store.event(ws.owner, ws.id, 'control', ws.mode);
      service.notify(ws);
      service.workspaces.delete(ws.id);
      receipt.state = 'completed';
      receipt.phase = 'completed';
    } catch {
      // Some tabs may already have been released. Preserve their exact
      // acknowledgements and require inspection before issuing a new finish.
      receipt.state = 'outcome_unknown';
      receipt.phase = 'outcome_unknown';
      receipt.error = 'inspect_before_retry';
      ws.mode = 'transferring';
      try {
        await setWorkspaceGuard(service, ws, false);
        ws.mode = 'human';
      } catch {
        ws.unlockPending = true;
      }
      ws.generation = randomUUID();
      service.notify(ws);
    } finally {
      service.store.save(ws.owner, ws.id, digest, receipt);
      ws.finishing = null;
    }
    return { ...receipt };
  })();
  return pending.promise;
}

function transitionView(ws, target) {
  const view = workspaceView(ws);
  if (!target) return view;
  const {mode, generation, unlockPending} = pageControl(ws, target);
  return {...view, pageId:target.id, mode, controlGeneration:generation, ...(unlockPending && {unlockPending})};
}

export async function handOff(service, ws, pageId, focus = true, expectedGeneration, target) {
  const current = target ? pageControl(ws, target) : workspaceControl(ws);
  if (expectedGeneration !== undefined && expectedGeneration !== current.generation) fail('stale_control');
  const state = ensurePageControl(ws, target);
  const pages = () => target ? [target] : [...ws.pages.values()];
  if (state.returning) fail('control_transition');
  if (!target || ws.verificationReturn?.tab === target) ws.verificationReturn = null;
  const hasDialog = () => pages().some(page => page.dialog);
  if (state.handoff) return hasDialog() ? transitionView(ws, target) : state.handoff;
  if (state.mode === 'human') return transitionView(ws, target);
  const tab = pageId ? service.tab(ws, pageId) :
    [...ws.pages.values()].find(t => t.verification) ?? [...ws.pages.values()].at(-1);
  state.mode = 'transferring';
  service.store.event(ws.owner, ws.id, 'control', state.mode, null, null, target && {pageId:target.id});
  if (target) ws.credentialRequests.delete(target.id);
  else ws.credentialRequests.clear();
  state.generation = randomUUID();
  const recordings=stopOperations(ws, true, target);
  service.notify(ws);
  state.handoff = (async () => {
    await Promise.allSettled(target ? [target.opening, ws.lanes.get(target.id), ...(target.popupTasks ?? [])] :
      [ws.tail, ...ws.popupTasks]);
    await Promise.allSettled(recordings);
    await Promise.all(pages().map(tab=>service.visual?.release?.(tab)));
    for (const candidate of pages()) clearRefs(candidate);
    try {
      await setWorkspaceGuard(service, ws, false, target);
    } catch (error) {
      state.unlockPending = true;
      service.notify(ws);
      throw error;
    }
    state.unlockPending = false;
    if (state.mode !== 'transferring' || pageControl(ws, target) !== state) fail('workspace_closed');
    if (target && ws.pages.get(target.id) !== target) fail('page_not_found');
    state.mode = 'human';
    service.store.event(ws.owner, ws.id, 'control', state.mode, null, null, target && {pageId:target.id});
    service.notify(ws);
    if (focus && tab && !tab.dialog && !tab.page.isClosed()) {
      // A handoff can finish after the user has switched applications.
      // Only an explicit showPage should raise the desktop window.
      if (service.selectTab) await service.selectTab(tab.page).catch(() => {});
      else await tab.page.bringToFront().catch(() => {});
    }
    await refreshControlGroups(service, ws, target);
    return transitionView(ws, target);
  })().finally(() => { state.handoff = null; });
  // A native dialog suspends the dispatched action. Let the desktop answer it
  // while ownership is transferring, then finish draining before enabling input.
  if (hasDialog()) {
    state.handoff.catch(() => {});
    return transitionView(ws, target);
  }
  return state.handoff;
}

async function setWorkspaceGuard(service, ws, enabled, target) {
  if (!service.setInputGuard) return;
  const results = await Promise.allSettled((target ? [target] : [...ws.pages.values()]).map(async tab => {
    try { await service.setInputGuard(ws, tab, enabled); }
    catch (error) { if (!tab.page.isClosed()) throw error; }
  }));
  const failed = results.find(result => result.status === 'rejected');
  if (failed) throw failed.reason;
}

async function refreshControlGroups(service, ws, target) {
  if (!service.groupTab) return;
  await Promise.allSettled((target ? [target] : [...ws.pages.values()]).filter(tab => !tab.dialog && !tab.page.isClosed())
    .map(async tab => service.syncTab(ws, tab)));
}

export async function returnToAgent(service, ws, expectedGeneration, target) {
  const state = pageControl(ws, target);
  const pages = () => target ? [target] : [...ws.pages.values()];
  if (expectedGeneration !== undefined && expectedGeneration !== state.generation) fail('stale_control');
  if (state.returning) return state.returning;
  if (state.handoff && state.mode === 'transferring') {
    if (pages().some(tab => tab.dialog)) fail('control_transition');
    await state.handoff;
    if (expectedGeneration !== undefined && expectedGeneration !== state.generation) fail('stale_control');
    if (state.returning) return state.returning;
  }
  if (state.mode !== 'human') fail('not_in_human_control');
  const waitingForGoogle = () => pages().some(tab => tab.verification?.provider === 'google');
  if (waitingForGoogle()) fail('human_verification_required');
  if (!target || ws.verificationReturn?.tab === target) ws.verificationReturn = null;
  state.mode = 'transferring';
  service.store.event(ws.owner, ws.id, 'control', state.mode, null, null, target && {pageId:target.id});
  state.generation = randomUUID();
  service.notify(ws);
  state.returning = (async () => {
    try {
      await ws.inputTail;
      await Promise.all(pages().map(releaseInput));
      if (!target) ws.guardLost = false;
      await setWorkspaceGuard(service, ws, true, target);
      if (waitingForGoogle()) fail('human_verification_required');
      if (ws.guardLost) fail('input_guard_unavailable');
    } catch (error) {
      try { await setWorkspaceGuard(service, ws, false, target); }
      catch (rollbackError) {
        state.unlockPending = true;
        service.notify(ws);
        throw rollbackError;
      }
      if (state.mode === 'transferring') {
        state.mode = 'human';
        service.store.event(ws.owner, ws.id, 'control', state.mode, null, null, target && {pageId:target.id});
        service.notify(ws);
      }
      throw error;
    }
    if (state.mode !== 'transferring' || pageControl(ws, target) !== state) fail('workspace_closed');
    if (target && ws.pages.get(target.id) !== target) fail('page_not_found');
    // Returning control acknowledges that the user handled the visible site
    // verification. A later navigation or response can raise it again.
    for (const tab of pages()) tab.verification = null;
    ws.securityChallenge = [...ws.pages.values()].find(t => t.verification)?.verification ?? null;
    state.control = new AbortController();
    state.mode = 'agent';
    service.store.event(ws.owner, ws.id, 'control', state.mode, null, null, target && {pageId:target.id});
    service.notify(ws);
    await refreshControlGroups(service, ws, target);
    return transitionView(ws, target);
  })().finally(() => { state.returning = null; });
  return state.returning;
}

export async function close(service, ws, reason = 'explicit_close') {
  service.store.event(ws.owner, ws.id, 'workspace_end', reason);
  ws.offer?.revoke();
  for (const tab of ws.pages.values()) discardDialog(tab);
  ws.mode = 'closed';
  service.store.event(ws.owner, ws.id, 'control', ws.mode);
  const recordings=stopOperations(ws);
  service.notify(ws);
  ws.credentials.clear();
  await Promise.allSettled(recordings);
  await ws.downloads?.close();
  if (service.sharedContext) {
    await Promise.allSettled([ws.tail, ws.inputTail,...ws.popupTasks]);
    await Promise.allSettled([...ws.pages.values()].map(tab=>service.visual?.release?.(tab)));
    await Promise.all([...ws.pages.values()].map(async tab => {
      const {page, id} = tab;
      if (ws.singleTab) {
        // Retain the native group through quit so redirected human tabs
        // can be re-associated without granting any automation rights.
        if (reason === 'service_shutdown' && service.tabRecovery?.hasHumanCheckpoint?.(ws)) {
          tab.unregister();
          return;
        }
        try {
          await releaseInput(tab);
          await service.setInputGuard?.(ws, tab, false);
          await service.releaseTab?.(page, ws.id, id);
        } catch (error) {
          // The browser may already have disconnected during quit or a crash.
          if (reason !== 'service_shutdown' || error.code !== 'cdp_error') throw error;
        } finally { tab.unregister(); }
        return;
      }
      if (reason === 'service_shutdown' && service.tabRecovery?.managed &&
          ws.owner === 'local' && ws.networkMode === 'browser' && tab.createdByAgent) {
        tab.unregister();
        return;
      }
      if (!page.isClosed() && service.releaseTab) await service.releaseTab(page,ws.id,id).catch(() => {});
      try { await page.close().catch(() => {}); }
      finally { tab.unregister(); }
    }));
  } else await ws.context.close();
  service.workspaces.delete(ws.id);
  await Promise.allSettled([ws.tail, ws.inputTail,...ws.popupTasks]);
}
