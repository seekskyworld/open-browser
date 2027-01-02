import { canNavigate } from './network-policy.mjs';
import { pageControl, workspaceControl } from './page-control.mjs';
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

// Only committed main-frame URLs count. Never retain the search or challenge token.
export function googleVerificationOrigin(raw) {
  const url = URL.parse(raw);
  if (!url || !['https://www.google.com', 'https://google.com', 'https://sorry.google.com'].includes(url.origin)) return;
  if (['/sorry', '/sorry/', '/sorry/index'].includes(url.pathname)) return url.origin;
}

export function documentOrigins(ws, tab) {
  const current = requirePageOrigin(ws, tab);
  return ws.origins.has(current) ? [...ws.origins] : [...ws.origins, current];
}

export function allowedPageOrigin(ws, tab) {
  const url = URL.parse(tab.nativePage?.targetInfo?.url || tab.page.nativePage?.targetInfo?.url || tab.page.url() || tab.lastOrigin);
  if (url && ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password &&
      canNavigate(ws, url.origin)) return url.origin;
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
  tab.nativeKeyFrames?.clear();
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
  if (ws.securityChallenge) phase = 'needs_human_verification';
  else if (current) phase = current.state;
  else if (request) phase = 'needs_credential';
  else if (recent && recent.error !== 'credential_required') phase = recent.state;
  return { phase, queued: queued.length, needsCredential: !!request,
      needsHumanVerification: !!ws.securityChallenge,
      ...(ws.securityChallenge && { securityChallenge: { ...ws.securityChallenge } }), current, recent,
      running: running.map(job => ({ ...operationView(job), ...(ws.pages.has(job.pageId) && {pageId:job.pageId}) })),
      credentialRequest: request && includeCredentialRequest ? { ...request } : null };
}

function pageIdentity(ws, tab) {
  const state = pageControl(ws, tab);
  return {pageId:tab.id, mode:state.mode, controlGeneration:state.generation,
    ...(state.unlockPending && {unlockPending:true})};
}

function workspaceIdentity(ws) {
  const state = workspaceControl(ws);
  return { workspaceId: ws.id, agentName: ws.agentName, name: ws.name, mode: state.mode, controlGeneration: state.generation };
}

export function managedPageNextAction(ws, tab) {
  if ((tab ? pageControl(ws, tab) : workspaceControl(ws)).mode !== 'agent') return 'wait_for_agent_control';
  return ws.securityChallenge ? 'handOff' : 'reattachPage';
}

export function workspaceView(ws, includeCredentialRequest = false) {
  const pages = [...ws.pages.values()].map(tab => {
    const origin = allowedPageOrigin(ws, tab);
    const identity = pageIdentity(ws, tab);
    const synced = !tab.extensionSync || tab.syncedGeneration === identity.controlGeneration;
    const readyForAgent = identity.mode === 'agent' && !ws.finishing && !ws.securityChallenge && !ws.guardLost &&
      !!origin && synced && !tab.page.isClosed() && !tab.dialog;
    return { workspaceId: ws.id, ...identity, readyForAgent, documentId:tab.documentId, origin: origin || 'null',
      ...(tab.openerPageId && {openerPageId:tab.openerPageId,openedByOperationId:tab.openedByOperationId}),
      ownership:ws.singleTab ? 'user' : tab.createdByAgent ? 'agent' : 'user',
      syncState:!tab.extensionSync ? 'not_required' : synced ? 'synced' : 'sync_pending',
      syncRevision:tab.syncRevision || 0, lastSyncedAt:tab.lastSyncedAt || null,
      title: origin ? redact(ws, tab.title) : '' };
  });
  const activity = workspaceActivity(ws, includeCredentialRequest);
  const { current } = activity;
  return { ...workspaceIdentity(ws), profileId: serviceProfileId, pages,
    pageAvailability:pages.length ? 'managed' : current?.kind === 'open' ? 'sync_pending' : ws.everRegistered ? 'closed' : 'unregistered',
    scope:ws.singleTab ? 'single_tab' : 'workspace',
    nextAction:pages.length ? managedPageNextAction(ws) : current?.kind === 'open' ? 'wait_for_sync' : 'request_tab_selection',
    ...(includeCredentialRequest && {pendingDialogs: [...ws.pages.values()].flatMap(tab=>tab.dialog ? [tab.dialog.info] : [])}),
    ...(includeCredentialRequest && { blockedOrigins: [...ws.blockedOrigins.values()] }),
    ...(workspaceControl(ws).unlockPending && {unlockPending:true}),
    security: { inputGuard: ws.inputGuardMode || 'unavailable' },
    activity };
}

// Both paths send the same fields to the extension. The service supplies page IDs
// directly from its map, without inspecting URLs, titles or credentials on each tick.
export function extensionWorkspace({ workspaceId, agentName, name, mode, controlGeneration, activity, pages },
  pageIds = pages.map(({pageId,mode,controlGeneration}) => ({pageId,mode,controlGeneration}))) {
  return { workspaceId, agentName, name, mode, controlGeneration, pages: pageIds,
    running: activity.running, currentPageId: activity.current?.pageId, stepKind: activity.current?.stepKind,
    dispatchState: activity.current?.dispatchState, phase: activity.phase, needsCredential: activity.needsCredential,
    needsHumanVerification: activity.needsHumanVerification };
}

export function workspaceSyncView(ws) {
  return extensionWorkspace({ ...workspaceIdentity(ws), activity: workspaceActivity(ws) },
    Array.from(ws.pages.values(), tab => pageIdentity(ws, tab)));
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
