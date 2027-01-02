import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { observationDelta, observationStateKeys } from './page-observation.mjs';
import { canNavigate, rememberBlock } from './network-policy.mjs';
import { documentOrigins, fail, requirePageOrigin, webOrigin } from './workspace-state.mjs';

async function trackNavigation(tab, receipt) {
  const page = tab.nativePage || tab.page?.nativePage;
  if (!page) fail('native_cdp_required');
  await page.enablePageEvents();
  if (!page.mainFrameId) await page.frameTree();
  let {documents, routes} = page.navigation;
  return () => {
    const current = page.navigation;
    receipt.navigation = current.documents > documents ? 'document_committed'
      : current.routes > routes ? 'same_document' : 'not_committed';
    // A second wait in this batch needs a new commit.
    documents = current.documents;
    routes = current.routes;
    return receipt.navigation !== 'not_committed';
  };
}

async function agentDispatch(service, tab, work) {
  return service.withAgentInput ? service.withAgentInput(tab, work) : work();
}

async function performNativeBasicAction(service, ws, tab, action, op, documentId, controlGeneration, origin, probe) {
  const adapter = service.nativeAdapter;
  if ((!adapter?.nativeAction && !(adapter?.upload && action.kind === 'upload')) || ['spatial', 'wait'].includes(action.kind)) return false;
  // A backend node number is unique only within its renderer. Keep the
  // observation reference until the adapter has selected a frame session.
  const nativeRef = tab.nativeRefs?.get(action.ref) ?? (tab.nativeFrameRefs?.has(action.ref) && action.ref);
  const actor = service.actors?.getStore?.();
  const refActor = tab.nativeRefActors?.get(action.ref) ?? tab.nativeFrameRefActors?.get(action.ref);
  if (refActor !== undefined && refActor !== actor) fail('stale_ref');
  if (!nativeRef || !(action.kind === 'upload' || ['click', 'doubleClick', 'hover', 'press', 'scroll', 'drag', 'fill', 'fillCredential', 'select', 'setChecked'].includes(action.kind))) return false;
  service.requireControl(ws, controlGeneration, tab);
  requirePageOrigin(ws, tab);
  if (tab.documentId !== documentId) fail('stale_document');
  if (action.kind === 'upload') {
    const grant = ws.uploads.get(ws, tab, action.fileId);
    const targetOrigin = tab.nativeFrameRefOrigins?.get(action.ref) || tab.nativeRefOrigins?.get(action.ref) || origin;
    if (grant.info.origin !== targetOrigin) fail('file_grant_invalid');
    beforeDispatch(service, ws, tab, op, documentId, controlGeneration);
    try {
      await agentDispatch(service, tab, () => adapter.upload(tab, nativeRef, grant));
    } catch (error) {
      if (!op.dispatched) throw error;
      tab.needsSubmissionReview = true;
      Object.assign(op.receipt, {state:'outcome_unknown', phase:'outcome_unknown', error:'inspect_before_retry'});
      return true;
    }
    op.dispatched = false;
    op.receipt.completedSteps++;
    op.receipt.phase = 'verifying';
    service.store.save(ws.owner, ws.id, op.digest, op.receipt);
    service.notify(ws);
    return true;
  }
  const nativeOrigin = tab.nativeRefOrigins?.get(action.ref) || tab.nativeFrameRefOrigins?.get(action.ref) || origin;
  let value = action.value;
  if (action.kind === 'fillCredential') {
    value = ws.credentials.get(nativeOrigin + '\n' + action.credentialRef);
    if (value === undefined) {
      Object.assign(op.receipt, {state:'failed', phase:'failed', error:'credential_required', credentialRef:action.credentialRef});
      ws.credentialRequests.set(tab.id, {origin:nativeOrigin, credentialRef:action.credentialRef, pageId:tab.id,
        operationId:op.receipt.operationId, documentId, controlGeneration});
      return true;
    }
  }
  if (action.kind === 'drag') {
    const destination = tab.nativeRefs?.get(action.toRef) ?? tab.nativeFrameRefs?.get(action.toRef);
    if (!destination) fail('stale_ref');
    if ((tab.nativeFramePages?.get(action.ref) ?? tab.nativePage) !==
        (tab.nativeFramePages?.get(action.toRef) ?? tab.nativePage)) fail('target_not_actionable');
    const destinationState = await adapter.targetState?.(tab,
      tab.nativeFrameRefs?.has(action.toRef) ? action.toRef : destination, 'drag');
    if (destinationState?.code) fail(destinationState.code);
    action = {...action, toRef: destination};
  }
  if (action.kind === 'click') {
    const target = await adapter.linkTarget?.(tab, nativeRef);
    if (target) {
      const targetOrigin = webOrigin(target);
      if (!canNavigate(ws, targetOrigin)) {
        rememberBlock(ws, targetOrigin, 'navigation', 'document', 'origin_denied');
        fail('origin_denied');
      }
      // A user-adopted tab has no managed popup bridge.
      if (ws.singleTab) fail('single_tab_scope');
      // Let the page cancel the click or change the destination. The popup
      // bridge rechecks the resulting URL before opening the managed tab.
    }
  }
  // A native target can be visible while temporarily disabled, for example
  // while a form submission or a user handoff is in flight. Keep the action
  // in the same bounded actionability window as the old semantic path so a
  // handoff cancels the pending operation instead of turning a transient
  // disabled state into a permanent target_not_actionable failure.
  const actionabilityDeadline = Math.min(Date.now() + 5000, op.deadline ?? Infinity);
  let state;
  while (true) {
    state = await adapter.targetState?.(tab, nativeRef, action.kind, probe);
    probe = undefined;
    // Handoff aborts a queued native action and rotates the workspace
    // generation. Check the operation cancellation before validating that
    // generation so a target that is still disabled reports the committed
    // cancellation instead of a misleading stale-control failure.
    if (op.cancel) fail('operation_cancelled');
    if (!state?.code || state.code !== 'target_not_actionable') break;
    ensureBudget(op);
    service.requireControl(ws, controlGeneration, tab);
    if (tab.documentId !== documentId) fail('stale_document');
    const remaining = actionabilityDeadline - Date.now();
    if (remaining <= 0) fail('target_not_actionable');
    try {
      await delay(Math.min(40, remaining), undefined, {signal: op.controller.signal});
    } catch (error) {
      if (op.cancel) fail('operation_cancelled');
      throw error;
    }
  }
  if (state?.code) {
    if (state.code === 'target_obscured' && state.obstruction) {
      tab.actionObstruction = {operationId: op.receipt.operationId, documentId, controlGeneration,
        origin, obstruction: {...state.obstruction, inputGuard: ws.inputGuardMode || 'unavailable'}};
    }
    fail(state.code);
  }
  service.notifyNativeTarget(ws, tab, nativeRef, documentId, controlGeneration, origin, action.kind, state?.center);
  action = value === undefined || action.kind !== 'fillCredential' ? action : {...action, value};
  if (action.kind === 'fill' || action.kind === 'fillCredential') action = {...action, value};
  let lease;
  if (action.kind === 'click' && adapter.armPopup) {
    lease = {token:randomUUID(), op, generation:controlGeneration, origin, documentId, armDeadline:Date.now() + 7500};
    await adapter.armPopup(tab, lease.token);
    tab.popupLease = lease;
  }
  beforeDispatch(service, ws, tab, op, documentId, controlGeneration);
  try {
    await agentDispatch(service, tab, () => adapter.nativeAction(tab, nativeRef, action,
      {focused:state?.focused, signal:op.controller?.signal}));
    if (lease?.opening) await lease.opening;
  } catch (error) {
    if (error?.code === 'target_obscured' && error.obstruction) {
      tab.actionObstruction = {operationId: op.receipt.operationId, documentId, controlGeneration,
        origin, obstruction: {...error.obstruction, inputGuard: ws.inputGuardMode || 'unavailable'}};
    }
    if (!op.dispatched || ['stale_ref', 'target_obscured', 'target_not_actionable', 'invalid_actions', 'credential_ref_required'].includes(error?.code)) throw error;
    tab.needsSubmissionReview = true;
    Object.assign(op.receipt, {state:'outcome_unknown', phase:'outcome_unknown', error:'inspect_before_retry'});
    return true;
  } finally {
    if (lease && tab.popupLease === lease) {
      // A trusted click may schedule window.open from a short timer. Keep the
      // opener lease alive through that bounded window, then retire it even if
      // the page never opens a popup. Clearing it immediately drops delayed
      // popups before their binding callback reaches the service.
      const remaining = Math.max(0, lease.armDeadline - Date.now());
      if (remaining) {
        lease.expiryTimer = setTimeout(() => {
          if (tab.popupLease === lease) tab.popupLease = undefined;
        }, remaining);
        lease.expiryTimer.unref?.();
      } else tab.popupLease = undefined;
    }
  }
  if (action.kind === 'fill' || action.kind === 'fillCredential') op.receipt.fillOutcome = 'exact';
  op.receipt.completedSteps++;
  op.receipt.phase = 'verifying';
  op.dispatched = false;
  service.store.save(ws.owner, ws.id, op.digest, op.receipt);
  service.notify(ws);
  return true;
}

// Only newly started downloads observed on this page during this operation
// can satisfy a wait. A pre-existing file or a click receipt is not proof.
function keptDownload(ws,op,expected) {
  const matches=[];
  for(const id of op.pendingDownloads) {
    const {info}=ws.downloads.get(id);
    if(info.pageId===op.pageId && (!expected.filename || expected.filename===info.filename)) matches.push(info);
  }
  if(matches.length>1) fail('ambiguous_download');
  const item=matches[0];
  if(!item) return false;
  if(item.error || ['failed','cancelled'].includes(item.state)) fail('download_failed');
  if(item.state!=='kept' || !item.outputId) return false;
  op.receipt.download={downloadId:item.downloadId,outputId:item.outputId,state:'kept'};
  return true;
}

async function performNativeWait(service, ws, tab, action, op, documentId, controlGeneration, hasNavigated, allowDocumentChange = false) {
  const adapter = service.nativeAdapter;
  if (!adapter?.waitForCondition) return false;
  const deadline = Date.now() + (action.timeoutMs ?? 5000);
  while (true) {
    if (op.cancel) fail('operation_cancelled');
    ensureBudget(op);
    service.requireControl(ws, controlGeneration, tab);
    requirePageOrigin(ws, tab);
    if (!allowDocumentChange && tab.documentId !== documentId) fail('stale_document');
    const stepTimeoutMs = Math.max(1, Math.min(deadline - Date.now(), op.deadline === undefined ? Infinity : op.deadline - Date.now()));
    const matched = action.download ? keptDownload(ws,op,action.download) : action.navigation
      ? hasNavigated()
      : await adapter.waitForCondition(tab, documentOrigins(ws, tab), action, {timeoutMs: stepTimeoutMs, signal: op.controller.signal});
    if (op.cancel) fail('operation_cancelled');
    if (matched) return true;
    ensureBudget(op);
    if (Date.now() >= deadline) fail('wait_timeout');
    const remaining = Math.min(deadline - Date.now(), op.deadline === undefined ? Infinity : op.deadline - Date.now());
    if (remaining <= 0) fail('run_timeout');
    await delay(Math.min(action.download ? 20 : 100, remaining), undefined, {signal:op.controller.signal}).catch(() => {});
  }
}

function beforeDispatch(service, ws, tab, op, documentId, generation) {
  if (op.cancel) fail('operation_cancelled');
  ensureBudget(op);
  service.requireControl(ws, generation, tab);
  requirePageOrigin(ws, tab);
  if (tab.documentId !== documentId) fail('stale_document');
  op.receipt.phase = 'dispatching';
  // Persist before entering the browser. A process crash must never turn an
  // unacknowledged submission into permission to send it a second time.
  service.store.save(ws.owner, ws.id, op.digest, op.receipt, true);
  op.dispatched = true;
  service.notify(ws);
}

function ensureBudget(op) {
  if (op.deadline !== undefined && Date.now() >= op.deadline) fail('run_timeout');
}

function outcomeAfter(before, after, computed) {
  const comparable = before?.documentId === after.documentId;
  const delta = comparable ? computed ?? observationDelta(before, after) : {
    textChanged: Boolean(before && before.text !== after.text),
    ...(after.text && {text: after.text}),
    added: after.elements.slice(0, 64).map(({role, name}) => ({role, name})),
    removed: [],
  };
  const trim = value => value && {
    ...(value.ref && {ref:value.ref}), ...(value.role && {role:value.role.slice(0,80)}),
    ...(value.name && {name:value.name.slice(0,160)}),
    ...Object.fromEntries(observationStateKeys.filter(key => value[key] !== undefined).map(key => [key,value[key]])),
  };
  return { documentId: after.documentId, verifiedAt: new Date().toISOString(),
    textChanged: delta.textChanged, ...(delta.textPartial && {textPartial:true}), ...(delta.text && {text:delta.text.slice(0,512)}),
    ...(delta.alerts && {alerts:delta.alerts}), ...(delta.layer && {layer:delta.layer}),
    ...(delta.changed && {changed:delta.changed.slice(0,64).map(trim)}),
    added:delta.added.slice(0,64).map(trim),
    removed:delta.removed.slice(0,64).map(trim) };
}

export async function perform(service, ws, tab, { documentId, controlGeneration, actions, observeAfter, observationOptions }, op, { finalize = true, before = tab.lastObservation, probe } = {}) {
  const receipt = op.receipt;
  if (op.cancel) { receipt.state = 'cancelled'; receipt.phase = 'cancelled'; return; }
  if(actions.at(-1)?.download) op.pendingDownloads=new Set();
  if(observeAfter==='delta' && !observationOptions && tab.deltaScope && tab.deltaScope.view===before &&
      tab.deltaScope.actor===service.actors.getStore()) observationOptions=tab.deltaScope.params;
  receipt.state = 'running';
  const hasNavigated = actions.some(a=>a.kind==='wait' && a.navigation)
    ? await trackNavigation(tab, receipt) : null;
  ws.credentialRequests.delete(tab.id);
  for (const action of actions) {
    ensureBudget(op);
    op.pageId = tab.id;
    op.stepKind = action.kind;
    receipt.stepKind = action.kind;
    service.notify(ws);
    if (op.cancel) { receipt.state = 'cancelled'; receipt.phase = 'cancelled'; return; }
    service.requireControl(ws, controlGeneration, tab);
    const origin = requirePageOrigin(ws, tab);
    // A read-only completion condition may follow a navigation caused by this batch.
    const followNavigation = action.kind === 'wait' && (receipt.completedSteps > 0 || action.navigation);
    if (!followNavigation && tab.documentId !== documentId) fail('stale_document');
    if (action.kind === 'wait') {
      if (receipt.phase !== 'waiting') {
        receipt.phase = 'waiting';
        service.store.save(ws.owner, ws.id, op.digest, receipt);
        service.notify(ws);
      }
      if (await performNativeWait(service, ws, tab, action, op, documentId, controlGeneration, hasNavigated, followNavigation)) {
        receipt.completedSteps++;
        service.notify(ws);
        continue;
      }
      fail('native_wait_required');
    }
    if(tab.keyReleaseUnknown) fail('key_release_unknown');
    if(service.visual?.activeHold?.(tab) && !(action.kind==='spatial' &&
        ['keyRenew','keyUp'].includes(action.action.type))) fail('key_hold_active');
    if (await performNativeBasicAction(service, ws, tab, action, op, documentId, controlGeneration, origin, probe)) {
      if (!['running', 'queued'].includes(op.receipt.state)) return;
      continue;
    }
    if (action.kind === 'spatial') {
      try {
        if(action.action.type==='keyUp') {
          service.visual.checkHold(ws,tab,service.actors.getStore(),action.frameId);
          beforeDispatch(service,ws,tab,op,documentId,controlGeneration);
          await service.visual.release(tab);
        } else await agentDispatch(service, tab, () => service.visual.input(ws,tab,service.actors.getStore(),{...action,documentId,controlGeneration},'agent',
          () => beforeDispatch(service, ws,tab,op,documentId,controlGeneration)));
      } catch (error) {
        if (!op.dispatched) fail(error.code || 'visual_action_failed');
        tab.needsSubmissionReview=true;
        Object.assign(receipt,{state:'outcome_unknown',phase:'outcome_unknown',error:'inspect_before_retry'});
        return;
      }
      receipt.completedSteps++;
      op.dispatched=false;
      service.store.save(ws.owner,ws.id,op.digest,receipt);
      service.notify(ws);
      continue;
    }
    // Every semantic action must resolve through the native ref registry. A
    // missing ref means the observation is stale or the capability was not
    // exposed, so retrying through a second automation runtime is forbidden.
    fail('native_action_required');
  }
  if (observeAfter) {
    receipt.phase = 'verifying';
    const cursorInvalidated = Boolean(observationOptions?.cursor && before?.documentId !== tab.documentId);
    try {
      service.requireControl(ws, controlGeneration, tab);
      let after;
      let scopeChanged = cursorInvalidated;
      try {
        after = await service.observe(ws, tab, cursorInvalidated ? undefined : observationOptions);
      } catch (error) {
        if (error?.code === 'stale_cursor' && observationOptions?.cursor) {
          // A requested cursor can expire or become invalid after a document or
          // frame update during the action. Fall back to a fresh observation
          // and mark the receipt so callers know the original scope changed.
          scopeChanged = true;
          after = await service.observe(ws, tab, undefined);
        } else {
          throw error;
        }
      }
      const comparable = !scopeChanged && before?.controlGeneration === controlGeneration && before.documentId === after.documentId;
      if (!comparable) scopeChanged = true;
      const afterDelta = comparable ? observationDelta(before, after) : null;
      const afterOutcome = outcomeAfter(before, after, afterDelta);
      const scopeStatus = scopeChanged ? 'scope_changed' : undefined;
      const payload = {
        outcome: { after: afterOutcome },
        ...(scopeStatus && { scopeStatus, scopeChanged: true }),
        ...(observeAfter === 'delta' && comparable ? {delta:afterDelta} : {observation:after}),
      };
      receipt.outcome = payload.outcome;
      if (scopeStatus) {
        receipt.scopeStatus = scopeStatus;
        receipt.scopeChanged = true;
      }
      tab.actionObservation = { operationId: receipt.operationId, generation: controlGeneration,
        documentId: after.documentId, payload };
    } catch (error) {
      // Committed actions keep their receipt when the page changes during the optional read.
      if (['stale_document', 'stale_observation', 'stale_cursor', 'origin_denied'].includes(error?.code)) {
        receipt.scopeStatus = 'scope_changed';
        receipt.scopeChanged = true;
      }
    }
  }
  if (finalize) {
    receipt.state = 'completed';
    receipt.phase = 'completed';
  } else {
    // A workflow owns the operation boundary. Keep the receipt running between
    // steps so observers never see a completed intermediate step.
    receipt.state = 'running';
    receipt.phase = 'running';
    service.store.save(ws.owner, ws.id, op.digest, receipt);
    service.notify(ws);
  }
}
