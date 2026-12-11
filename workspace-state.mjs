import { profileId as serviceProfileId } from './paths.mjs';
import { redactSensitiveText } from './privacy-config.mjs';

export class ServiceError extends Error {
  constructor(code) {
    super(code);
    this.code = code;
  }
}

export function fail(code) { throw new ServiceError(code); }

export function webOrigin(value) {
  let url;
  try { url = new URL(value); } catch { fail('invalid_url'); }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) fail('invalid_url');
  return url.origin;
}

export function allowedPageOrigin(ws, tab) {
  const url = URL.parse(tab.nativePage?.targetInfo?.url || tab.page.nativePage?.targetInfo?.url || tab.page.url() || tab.lastOrigin);
  if (url && ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password &&
      ws.origins.has(url.origin)) return url.origin;
  return null;
}

export function requirePageOrigin(ws, tab) {
  const allowed = allowedPageOrigin(ws, tab);
  return allowed || fail('origin_denied');
}

export function publicError(error) {
  if (error instanceof ServiceError) return error.code;
  if (typeof error?.code === 'string' && /^[a-z_]{1,64}$/.test(error.code)) return error.code;
  return error.name === 'TimeoutError' ? 'timeout' : 'browser_action_failed';
}

export function stringParam(value, max) {
  if (typeof value !== 'string' || !value.length || value.length > max) fail('invalid_params');
  return value;
}


export function redact(ws, text) {
  return redactSensitiveText(text, ws.credentials.values());
}

export function clearFrameRefs(tab) {
  tab.nativeFrameRefs?.clear();
  tab.nativeFrameRefOrigins?.clear();
  tab.nativeFramePages?.clear();
  tab.nativeFrameDocumentGenerations?.clear();
  tab.nativeFrameRefActors?.clear();
  tab.lastFrameObservation = undefined;
}

export function clearRefs(tab) {
  clearFrameRefs(tab);
  tab.cursors?.clear();
  tab.strictLocator=undefined;
  tab.nativeRefs?.clear();
  tab.nativeElements?.clear();
  tab.nativeRefActors?.clear();
  tab.nativePage = undefined;
}

function operationView(job) {
  if (!job) return null;
  const { state, phase, completedSteps, error } = job.receipt;
  return { kind: job.kind, state, completedSteps, totalSteps: job.totalSteps,
    ...(phase && {phase}),
    ...(job.stepKind && state === 'running' && {dispatchState: job.dispatched ? 'dispatched' : 'waiting'}),
    ...(job.stepKind && { stepKind: job.stepKind }), ...(error && { error }) };
}

function workspaceActivity(ws, includeCredentialRequest = false) {
  const pending = [...ws.jobs];
  const queued = pending.filter(job => job.receipt.state === 'queued');
  const running = pending.filter(job => job.receipt.state === 'running');
  const currentJob = running[0] || queued[0];
  const current = operationView(currentJob);
  if (currentJob?.pageId && ws.pages.has(currentJob.pageId)) current.pageId = currentJob.pageId;
  const request = ws.credentialRequests.values().next().value;
  const recent = operationView(ws.recent);
  let phase = 'idle';
  const needsVisualPermission = recent?.error === 'pixel_permission_required';
  if (ws.securityChallenge) phase = 'needs_human_verification';
  else if (current) phase = current.state;
  else if (needsVisualPermission) phase = 'needs_visual_permission';
  else if (request) phase = 'needs_credential';
  else if (recent && recent.error !== 'credential_required') phase = recent.state;
  return { phase, queued: queued.length, needsCredential: !!request, needsVisualPermission,
      needsHumanVerification: !!ws.securityChallenge,
      ...(ws.securityChallenge && { securityChallenge: { ...ws.securityChallenge } }), current, recent,
      running: running.map(job => ({ ...operationView(job), ...(ws.pages.has(job.pageId) && {pageId:job.pageId}) })),
      credentialRequest: request && includeCredentialRequest ? { ...request } : null };
}

function workspaceIdentity(ws) {
  return { workspaceId: ws.id, agentName: ws.agentName, name: ws.name, mode: ws.mode, controlGeneration: ws.generation };
}

export function workspaceView(ws, includeCredentialRequest = false) {
  const pages = [...ws.pages.values()].map(tab => {
    const origin = allowedPageOrigin(ws, tab);
    const synced = !tab.extensionSync || tab.syncedGeneration === ws.generation;
    const readyForAgent = ws.mode === 'agent' && !ws.finishing && !ws.securityChallenge && !ws.guardLost &&
      !!origin && synced && !tab.page.isClosed() && !tab.dialog;
    return { workspaceId: ws.id, pageId: tab.id, readyForAgent, documentId:tab.documentId, origin: origin || 'null',
      ...(tab.openerPageId && {openerPageId:tab.openerPageId,openedByOperationId:tab.openedByOperationId}),
      ownership:ws.singleTab ? 'user' : tab.createdByAgent ? 'agent' : 'user',
      syncState:!tab.extensionSync ? 'not_required' : tab.syncedGeneration === ws.generation ? 'synced' : 'sync_pending',
      syncRevision:tab.syncRevision || 0, lastSyncedAt:tab.lastSyncedAt || null,
      title: origin ? redact(ws, tab.title) : '' };
  });
  const activity = workspaceActivity(ws, includeCredentialRequest);
  const { current } = activity;
  return { ...workspaceIdentity(ws), profileId: serviceProfileId, pages,
    pageAvailability:pages.length ? 'managed' : current?.kind === 'openPage' ? 'sync_pending' : ws.everRegistered ? 'closed' : 'unregistered',
    scope:ws.singleTab ? 'single_tab' : 'workspace',
    nextAction:pages.length ? (ws.mode === 'agent' ? 'reattachPage' : 'wait_for_agent_control') : current?.kind === 'openPage' ? 'wait_for_sync' : 'request_tab_selection',
    ...(ws.accountAlias && {accountAlias:ws.accountAlias}),
    ...(includeCredentialRequest && {pendingDialogs: [...ws.pages.values()].flatMap(tab=>tab.dialog ? [tab.dialog.info] : [])}),
    ...(includeCredentialRequest && { blockedOrigins: [...ws.blockedOrigins.values()] }),
    ...(ws.mode === 'transferring' && ws.unlockPending && {unlockPending:true}),
    security: { inputGuard: ws.inputGuardMode || 'unavailable' },
    activity };
}

// Both paths send the same fields to the extension. The service supplies page IDs
// directly from its map, without inspecting URLs, titles or credentials on each tick.
export function extensionWorkspace({ workspaceId, agentName, name, mode, controlGeneration, activity, pages },
  pageIds = pages.map(({pageId}) => ({pageId}))) {
  return { workspaceId, agentName, name, mode, controlGeneration, pages: pageIds,
    running: activity.running, currentPageId: activity.current?.pageId, stepKind: activity.current?.stepKind,
    dispatchState: activity.current?.dispatchState, phase: activity.phase, needsCredential: activity.needsCredential,
    needsHumanVerification: activity.needsHumanVerification };
}

export function workspaceSyncView(ws) {
  return extensionWorkspace({ ...workspaceIdentity(ws), activity: workspaceActivity(ws) },
    Array.from(ws.pages.keys(), pageId => ({pageId})));
}

// Only the trusted desktop sees all owners, grouped in first-seen order.
export function desktopWorkspaces(workspaces, view = workspaceView) {
  const groups = new Map();
  for (const ws of workspaces.values()) {
    if (!groups.has(ws.owner)) groups.set(ws.owner, []);
    groups.get(ws.owner).push(view(ws));
  }
  return [...groups.values()].flat();
}
