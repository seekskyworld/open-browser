import { ensurePageControl, hasPageTakeover, pageControl, workspaceControl } from './page-control.mjs';
import { adoptTab, offerTab, listOrdinaryTabs, moveTab } from './tab-adoption.mjs';
import { close as closeWorkspace, finish, finishDigest, previewFinish, handOff, returnToAgent } from './workspace-lifecycle.mjs';
import { perform } from './action-execution.mjs';
import { ServiceError, googleVerificationOrigin, allowedPageOrigin, documentOrigins, clearFrameRefs, clearRefs, fail, managedPageNextAction, publicError, redact, requirePageOrigin, stringParam, webOrigin, workspaceView } from './workspace-state.mjs';
import {workflowRequest,workflowOrigin,performWorkflow} from './site-workflow.mjs';
import { agentMethods, capabilityProfiles, limits } from './api-contract.mjs';
import {UploadGrants} from './uploads.mjs';
import {discardDialog, respondDialog} from './page-dialogs.mjs';
import { recordVisual } from './page-recording.mjs';
import { VisualPages, visualActions, validateVisualAction } from './visual-page.mjs';
import { createNativeCdpAdapter, installNativeNetworkPolicy } from './native-cdp-adapter.mjs';
import { profileId as serviceProfileId } from './paths.mjs';
import { WorkspaceDownloads } from './downloads.mjs';
import { WorkspaceScheduler } from './scheduler.mjs';
import { comparisonText, readDocumentSummary, validExtraction } from './page-observation.mjs';
import { blockedRequests, recordBlocked, canNavigate, rememberBlock } from './network-policy.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { AsyncLocalStorage } from 'node:async_hooks';
import { ReceiptStore } from './receipt-store.mjs';
import { DesktopFrames, enqueueHuman, navigatePage, pageInput, pageLocation, refreshTitle, releaseInput } from './desktop-page.mjs';
import { privacyCapabilities, redactSensitiveText } from './privacy-config.mjs';
import { buildProfile } from './build-profile.mjs';
import path from 'node:path';
import { stateDir } from './paths.mjs';
import { OutputStore } from './output-store.mjs';
import { ActivityNotifier } from './activity-notifier.mjs';

const packageVersion = (() => {
  try { return JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version || 'unknown'; }
  catch { return 'unknown'; }
})();
const packagedRuntime = import.meta.url.includes('.app/Contents/Resources/app/');

// Compare a pending redirect with the same search opened from the omnibox
// or a plain link. Leave result filters, pagination and unknown keys intact.
function googleSearchParams(url) {
  const params = new URLSearchParams(url.search);
  params.delete('sei');
  if (params.get('source') === 'chrome.ob' && params.get('sourceid') === 'chrome') {
    params.delete('source', 'chrome.ob');
    params.delete('sourceid', 'chrome');
    params.delete('gs_lcrp');
    params.delete('oq', params.get('q'));
    params.delete('ie', 'UTF-8');
  }
  return params.toString();
}

function observationMatch(ws, match) {
  if (!match) return {};
  return {match:{...match,candidates:match.candidates.map(({role,name,within})=>({
    role,name:redact(ws,name),...(within && {within:{role:within.role,name:redact(ws,within.name)}})
  }))}};
}

// The renderer receives only the overlap length. Locate complete secrets on
// the service side, then redact their intersection with the returned slice.
function observationText(ws,text,window,extracted=false) {
  if(!window) return redact(ws,text);
  const {padded,skip,length}=window;
  const hidden=new Uint8Array(length);
  for(const secret of ws.credentials.values()) {
    let start=padded.indexOf(secret);
    while(start>=0) {
      const end=Math.min(length,start+secret.length-skip);
      if(end>0 && start<skip+length) hidden.fill(1,Math.max(0,start-skip),end);
      start=padded.indexOf(secret,start+1);
    }
  }
  let clean='';
  for(let i=0;i<length;i++) {
    if(!hidden[i]) clean+=text[i];
    else if(!i || !hidden[i-1]) clean+='[redacted]';
  }
  return redactSensitiveText(clean, [], {extracted});
}

export function pdfUrl(value) {
  try {
    const url = new URL(value);
    return /\.pdf$/i.test(url.pathname);
  } catch { return false; }
}

function pdfViewerUrl(value) {
  return typeof value === 'string' && /^chrome-extension:\/\/(?:mhjfbmdgcfjbbpaeojofohoefgiehjai\/|[^/]+\/(?:pdf|viewer))/i.test(value);
}

// Chromium's built-in PDF viewer does not expose the document text through
// the page observer. Keep that limitation explicit so an empty observation is
// actionable instead of being mistaken for an empty report.
export function documentStatus(tab) {
  const info = tab.documentInfo;
  if (!info?.kind) return undefined;
  return {
    kind: info.kind,
    status: info.status,
    ...(info.contentType && {contentType: info.contentType}),
    ...(info.origin && {origin: info.origin}),
    nextAction: info.status === 'loading' ? 'wait' : 'download',
    reason: 'browser_pdf_viewer',
  };
}

const statusQueries = new Set(['getWorkspace', 'visualStatus', 'listDownloads', 'listOutputs', 'readOutput',
  'listConsole',
  'listUploads', 'getOperation', 'listOperations', 'listEvents',
  'waitForEvent', 'getRecoverySummary', 'exportWorkspaceHistory']);

const observationScopeKeys = Object.freeze(['brief', 'area', 'name', 'region', 'locator', 'limit', 'frameControls', 'includeFrames', 'cursor']);

function observationScope(params = {}) {
  const scope = {};
  for (const key of observationScopeKeys) if (params[key] !== undefined) scope[key] = params[key];
  return scope;
}

export class BrowserService {
  constructor(browser, { concurrency = 4, lowMemoryMiB = Number(process.env.OPEN_BROWSER_LOW_MEMORY_MIB || 0), idleTimeoutMs = 30 * 60_000, sharedContext, groupTab, selectTab, onActivity, onActionTarget,
    journalPath, tabRecovery, releaseTab, setInputGuard, withAgentInput, inputGuardMode, nativeAdapter, readOnlyObserver = readDocumentSummary } = {}) {
    if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 16) fail('invalid_concurrency');
    if (!Number.isSafeInteger(idleTimeoutMs) || idleTimeoutMs <= 0) fail('invalid_idle_timeout');
    this.tabRecovery = tabRecovery;
    this.browser = browser;
    this.sharedContext = sharedContext;
    this.groupTab = groupTab;
    this.selectTab = selectTab;
    this.releaseTab = releaseTab;
    this.withAgentInput = withAgentInput;
    this.inputGuardMode = inputGuardMode;
    if (setInputGuard) this.setInputGuard = (ws, tab, enabled) => setInputGuard(tab, enabled, () => {
      ws.guardLost = true;
      if (ws.mode === 'agent' && !ws.finishing && !this.stopped)
        void this.handOff(ws, undefined, false).catch(() => {});
    });
    this.readOnlyObserver = readOnlyObserver;
    this.nativeAdapter = nativeAdapter;
    this.actors = new AsyncLocalStorage();
    this.store = new ReceiptStore(journalPath, () => this.actors.getStore());
    this.outputs = new OutputStore(path.join(stateDir, 'open-browser-deliveries'));
    this.onActivity = onActivity;
    this.onActionTarget = onActionTarget;
    this.frames = new DesktopFrames(nativeAdapter);
    this.visual = new VisualPages(nativeAdapter, withAgentInput);
    this.workspaces = new Map();
    this.slots = new WorkspaceScheduler(concurrency, { lowMemoryMiB });
    this.pending = 0;
    this.creatingContext = Promise.resolve();
    this.protocol = null;
    // Workspace creation can happen concurrently. Keep native adapter
    // discovery single-flight so each BrowserService owns one CDP listener.
    // Multiple discovery sockets would each attach to every popup target and
    // can stall the opener while Chromium negotiates duplicate sessions.
    this.nativeAdapterPromise = null;
    this.stopped = false;
    this.idleTimeoutMs = idleTimeoutMs;
    this.notifier = new ActivityNotifier(onActivity, workspaceId => this.workspaces.has(workspaceId));
    this.sweep = setInterval(() => {
      const cutoff = Date.now() - idleTimeoutMs;
      for (const ws of this.workspaces.values()) {
        // An assigned user tab stays attached until the tab or task is closed.
        if (ws.singleTab && ws.pages.size) continue;
        if (ws.mode === 'agent' && !hasPageTakeover(ws) && !ws.pending && !ws.finishing && ws.lastActiveAt <= cutoff &&
            !ws.credentialRequests.size && ![...ws.pages.values()].some(tab =>
              tab.needsSubmissionReview || (this.sharedContext && tab.verification?.provider === 'google')))
          void closeWorkspace(this, ws, 'idle_timeout').catch(() => {});
      }
    }, Math.min(60_000, idleTimeoutMs)).unref();
  }

  notify(ws) {
    // Native target/page events can arrive while the browser is being torn
    // down. Once shutdown starts, no asynchronous observer may touch the
    // recovery database or wake waiters that are already being disposed.
    if (this.stopped) return;
    this.tabRecovery?.refresh(ws);
    if (ws.mode === 'agent' || ws.mode === 'closed' || ws.finishing) {
      for (const resume of ws.controlWaiters || []) resume();
    }
    this.notifier.notify(ws);
  }

  notifyNativeTarget(ws, tab, ref, documentId, controlGeneration, origin, actionKind = 'action', center) {
    if (!this.onActionTarget || !this.nativeAdapter?.targetBounds) return;
    const ticket = Symbol();
    tab.latestTarget = ticket;
    // A top-level key hit test already measured the visual target. Child
    // frames still need the driver's viewport coordinate conversion.
    const bounds = center ? Promise.resolve(center) : this.nativeAdapter.targetBounds(tab, ref);
    void bounds.then(box => {
      if (!box || tab.latestTarget !== ticket || ws.pages.get(tab.id) !== tab || tab.page.isClosed() ||
          pageControl(ws, tab).mode !== 'agent' || pageControl(ws, tab).generation !== controlGeneration || tab.documentId !== documentId ||
          allowedPageOrigin(ws, tab) !== origin) return;
      const target = {workspaceId:ws.id, pageId:tab.id, documentId, controlGeneration,
        x:box.x, y:box.y, origin};
      Object.defineProperty(target, 'actionKind', {value:actionKind, enumerable:false});
      this.onActionTarget(target);
    }).catch(() => {});
  }

  call(method, params = {}, clientId, actorId = clientId) {
    const result = this.actors.run(actorId, () => this.execute(method, params, clientId));
    if (method !== 'act' && method !== 'getOperation' && method !== 'cancelOperation' &&
        method !== 'finishWorkspace' && method !== 'hostFinishWorkspace') return result;
    // Enrich client views only. Replay, polling and restart must agree without
    // changing persisted receipts or the idempotency digest.
    return result.then(value => {
      const receipt = value.receipt ?? value;
      const detail = this.store.receiptDetails(clientId, params, receipt);
      return value.receipt ? {...value,receipt:detail} : detail;
    });
  }

  async connectionStatus() {
    // The external provider owns its own inventory. A local CDP reply cannot
    // prove that a browser is registered with it.
    const status={service:'ready',browser:'unavailable',externalCUA:'unverified'};
    const host=this.browser?.host;
    if(!host?.connection?.connected || host.closed) return status;
    try {
      const {product}=await host.connection.send('Browser.getVersion',{}, {timeoutMs:1500});
      const engineVersion=product?.match(/\/(\d+(?:\.\d+){1,3})$/)?.[1];
      return {...status,browser:'ready',engineVersion};
    } catch { return status; }
  }

  async execute(method, params, clientId) {
    if (this.stopped) fail('service_stopped');
    if (typeof clientId !== 'string' || !clientId) fail('unauthorized');
    if (!params || typeof params !== 'object' || Array.isArray(params)) fail('invalid_params');
    if (method === 'capabilities') return {
      ...(params.probeBrowser===true && {connection:await this.connectionStatus()}),
      version:1,contractVersion:3,packageVersion,runtime:'native-cdp',packaged:packagedRuntime,buildProfile,methods:agentMethods,capabilities:capabilityProfiles,limits,privacy:privacyCapabilities(),visual:{enabled:this.visual.enabled,actions:this.visual.enabled ? visualActions : []}};
    if (method === 'act') {
      const {waitMs} = params;
      if (waitMs !== undefined && (!Number.isInteger(waitMs) || waitMs < 1 || waitMs > limits.waitMs))
        fail('invalid_params');
      if (params.workflow !== undefined) params = workflowRequest(params);
    }
    if (method === 'createWorkspace') return this.create(params, clientId);
    if (method === 'open' && params.workspaceId === undefined) return this.openWorkspace(params, clientId);
    if (method === 'listOrdinaryTabs') return listOrdinaryTabs(this);
    if (method === 'getWorkspace' && params.workspaceId === undefined)
      return [...this.workspaces.values()].filter(ws => ws.owner === clientId).map(ws => workspaceView(ws));
    if (method === 'waitForEvent') return this.store.waitForEvent(clientId,params);
    if (method === 'listEvents') return this.store.events(clientId, params.workspaceId, params.after, params.limit, params.cursorOnly);
    if (method === 'exportWorkspaceHistory') {
      const result = this.store.exportHistory(clientId, params.workspaceId, params);
      return {schemaVersion: 1, workspaceId: params.workspaceId,
        exportedAt: new Date().toISOString(), retention: {retentionDays: 7},
        range: {operationsAfter: params.operationsAfter ?? 0, eventsAfter: params.eventsAfter ?? 0,
          limit: params.limit ?? 100, maxItems: params.maxItems ?? 1000}, ...result};
    }
    if (method === 'getRecoverySummary') {
      const live = this.workspaces.get(params.workspaceId);
      const ws = live?.owner === clientId ? live : undefined;
      const {operations, nextCursor} = this.store.list(clientId, params.workspaceId, params.after, params.limit);
      const {records, nextObjectCursor} = this.store.recoveryObjects(clientId, params.workspaceId, params.objectsAfter, params.limit);
      if (!ws && !records.length && !operations.length && !this.store.events(clientId,params.workspaceId,0,1).events.length)
        fail('workspace_not_found');
      const closeReason = !ws ? this.store.closeReason(clientId, params.workspaceId) : undefined;
      const pages = records.filter(row => row.kind === 'page').map(({id, disposition, origin}) => {
        const managed = ws?.pages.has(id);
        const nextAction = managed ? managedPageNextAction(ws, ws.pages.get(id)) : 'request_tab_selection';
        return {pageId:id, ...(origin && {origin}), ...(disposition && {lastDisposition:disposition}),
          next:!managed ? 'handle_unavailable' : nextAction === 'reattachPage' ? 'observe' : nextAction,
          pageAvailability:ws ? (managed ? 'managed' : 'closed') : disposition === 'closed' ? 'closed' : 'unregistered',
          nextAction
        };
      });
      return {
        workspaceId:params.workspaceId, mode:ws ? workspaceControl(ws).mode : 'unavailable', pages,
        ...(!ws && {closeReason}),
        deliveries:records.filter(row => row.kind === 'download').map(row => ({downloadId:row.id})),
        outputs:records.filter(row => row.kind === 'output').map(row => ({outputId:row.id})),
        operations:operations.map(receipt => ({...receipt, next:
          receipt.state === 'outcome_unknown' ? 'verify_site' :
          ['running','queued'].includes(receipt.state) ? 'poll' :
          receipt.state === 'completed' ? 'already_completed' : 'inspect_receipt'})),
        nextCursor, nextObjectCursor
      };
    }
    if (method === 'listOperations')
      return this.store.list(clientId, params.workspaceId, params.after, params.limit);
    if (method === 'getWorkspace' && params.profileId !== undefined && params.profileId !== serviceProfileId)
      fail('profile_mismatch');
    const ws = this.workspaces.get(params.workspaceId);
    if (!ws || ws.owner !== clientId) {
      if (method === 'listOutputs' || method === 'readOutput') {
        const ids = this.store.outputIds(clientId, params.workspaceId, method === 'readOutput' ? params.outputId : undefined);
        if (method === 'readOutput' && ids.has(params.outputId))
          return this.outputs.read(params.workspaceId, params.outputId, params);
        if (method === 'listOutputs' && ids.size) return this.outputs.list(params.workspaceId, ids);
      }
      const past = this.store.get(clientId, params.workspaceId, params.operationId);
      if (past && method === 'getOperation') return past.receipt;
      if (past && ['act','finishWorkspace','hostFinishWorkspace'].includes(method)) {
        const digest = method === 'act' ? this.actionDigest(params) : finishDigest(params.keepPageIds);
        if (past.digest !== digest) fail('operation_id_conflict');
        return past.receipt;
      }
      fail('workspace_not_found');
    }
    if (ws.finishing && !['getOperation','getWorkspace','finishWorkspace','hostFinishWorkspace'].includes(method)) fail('workspace_finishing');
    if (!statusQueries.has(method)) ws.lastActiveAt = Date.now();
    switch (method) {
      case 'getWorkspace': return workspaceView(ws, true);
      case 'exportDataset': return this.enqueue(ws,async()=>{
        const tab=this.tab(ws,params.pageId);
        const op=ws.operations.get(params.operationId);
        const check=()=>{
          if(!op || op.pageId!==tab.id || op.receipt.state!=='completed' ||
             !this.receiptView(ws,op).pages || ws.pages.get(tab.id)!==tab) fail('stale_observation');
        };
        check();
        const pages=this.receiptView(ws,op).pages;
        const rows=pages.flatMap((page,i)=>page.rows.map(row=>[i+1,...row]));
        const output=await this.publishDataset(ws,params.format,pages,rows,check);
        return {output,rowCount:rows.length,truncated:pages.some(p=>p.truncated)};
      },{kind:'exportDataset',pageId:params.pageId});
      case 'moveTabToWorkspace': return moveTab(this, ws, params.tabId);
      case 'offerCurrentTab': return offerTab(this, ws, params);
      case 'adoptCurrentTab': return adoptTab(this, ws, params);
      case 'canvasSnapshot': return this.enqueue(ws, async () => {
        const tab = this.tab(ws, params.pageId);
        const origin = requirePageOrigin(ws, tab), documentId = tab.documentId, controlGeneration = pageControl(ws, tab).generation;
        const nativeBridge = this.nativeAdapter?.canvasSnapshot
          ? await this.nativeAdapter.canvasSnapshot(tab, [origin]).catch(error => {
            if (!['native_cdp_unavailable','native_target_unavailable','target_closed','target_unavailable','cdp_error','evaluation_failed'].includes(error.code)) throw error;
            return null;
          }) : null;
        const data = nativeBridge;
        this.requireControl(ws, controlGeneration, tab);
        if (!data || ws.pages.get(tab.id) !== tab || tab.documentId !== documentId || requirePageOrigin(ws, tab) !== origin)
          fail('stale_observation');
        for (const row of [...data.nodes, ...data.edges, ...data.messages, ...data.attachments, ...(data.surfaces || [])]) {
          for (const field of ['id','label','text','source','target']) if (field in row) row[field] = redact(ws, row[field]);
        }
        if (data.adapter === 'unsupported') {
          data.semanticStatus = 'unsupported';
          data.fallback = {dom:'observe', ...this.canvasAccess(ws, tab)};
        } else {
          data.semanticStatus = 'available';
        }
        const snapshotVersion = createHash('sha256').update(JSON.stringify([documentId,controlGeneration,data])).digest('hex');
        return {workspaceId:ws.id,pageId:tab.id,documentId,controlGeneration,...data,snapshotVersion};
      }, {kind:'canvasSnapshot', pageId:params.pageId});
      case 'previewFinish': return previewFinish(this, ws, params.keepPageIds);
      case 'reattachPage': {
        this.tab(ws, params.pageId);
        const waiting = () => pageControl(ws, ws.pages.get(params.pageId)).mode !== 'agent' || ws.credentialRequests.has(params.pageId);
        if (params.waitMs && waiting()) {
          ws.controlWaiters ??= new Set();
          if (ws.controlWaiters.size >= 32) fail('queue_full');
          await new Promise((resolve, reject) => {
            const resume = () => {
              if (ws.mode !== 'closed' && !ws.finishing && waiting()) return;
              clearTimeout(timer);
              ws.controlWaiters.delete(resume);
              resolve();
            };
            const timer = setTimeout(() => {
              ws.controlWaiters.delete(resume);
              reject(new ServiceError(pageControl(ws, ws.pages.get(params.pageId)).mode==='agent' ? 'credential_required' : 'workspace_under_user_control'));
            }, params.waitMs);
            ws.controlWaiters.add(resume);
          });
        }
        // Control can become available before the desktop has read its
        // handoff snapshot. Publish the waiting client's actor-bound refs last.
        const pending = this.tab(ws, params.pageId).returnObservations;
        if (pending?.size) await Promise.all(pending);
        return this.refreshBoundPage(ws, params.pageId, params.activate);
      }
      case 'prepareUpload': {
        this.requireControl(ws,params.controlGeneration,this.tab(ws,params.pageId));
        return ws.uploads.prepare(ws,this.tab(ws,params.pageId),params);
      }
      case 'listUploads': return ws.uploads.list();
      case 'grantUpload': {
        if (this.actors.getStore() !== 'desktop') fail('forbidden');
        return ws.uploads.grant(ws,this.tab(ws,params.pageId),params);
      }
      case 'revokeUpload':
        if (this.actors.getStore() !== 'desktop') fail('forbidden');
        ws.uploads.remove(params.fileId);
        return {revoked:true};
      case 'respondDialog': {
        const result = await respondDialog(ws,this.tab(ws,params.pageId),params,this.actors.getStore()==='desktop');
        this.notify(ws);
        return result;
      }
      case 'listDownloads': return ws.downloads.list();
      case 'listConsole': return this.listConsole(ws, params);
      case 'listOutputs': return ws.downloads.listOutputs();
      case 'readOutput': return ws.downloads.readOutput(params.outputId, params);
      case 'cancelDownload':
        if (this.actors.getStore() !== 'desktop') {
          const tab = ws.pages.get(ws.downloads.get(params.downloadId).info.pageId);
          this.requireControl(ws, pageControl(ws, tab).generation, tab);
        }
        return ws.downloads.cancel(params.downloadId);
      case 'keepDownload':
        if (this.actors.getStore() !== 'desktop') fail('forbidden');
        return ws.downloads.keep(params.downloadId);
      case 'visualStatus': {
        const active=ws.pages.get(params.pageId)?.recording;
        return {lastCapture:ws.lastVisualCapture || null,
          ...(active?.stop && {recording:{principalId:active.actor,origin:active.origin,audio:active.info.audio}})};
      }
      case 'grantOrigin': {
        if (ws.singleTab) fail('single_tab_scope');
        if (params.controlGeneration !== workspaceControl(ws).generation || !['agent', 'human'].includes(workspaceControl(ws).mode)) fail('stale_control');
        const origin = webOrigin(params.origin);
        if (origin !== params.origin || !['navigation', 'resource', 'download'].includes(params.scope)) fail('invalid_params');
        const key = params.scope + '\n' + origin;
        if (!ws.blockedOrigins.has(key)) fail('origin_not_requested');
        const origins = {resource:ws.resourceOrigins, navigation:ws.origins, download:ws.downloadOrigins}[params.scope];
        if (origins.size >= 32 && !origins.has(origin)) fail('origin_limit');
        origins.add(origin);
        ws.blockedOrigins.delete(key);
        this.notify(ws);
        return { origin, scope: params.scope, granted: true };
      }
      case 'setPixelPermission': return this.visual.permission(ws,params);
      case 'recordVisual': return this.enqueue(ws, () =>
        recordVisual(this,ws,this.tab(ws,params.pageId),this.actors.getStore(),params),
        {kind:'recordVisual',pageId:params.pageId});
      case 'captureVisual': return this.enqueue(ws, async () => {
        const frame=await this.visual.capture(ws,this.tab(ws,params.pageId),this.actors.getStore(),params,'agent');
        this.store.event(ws.owner,ws.id,'visual_capture','completed',null,null,frame);
        return frame;
      }, {kind:'captureVisual',pageId:params.pageId});
      case 'captureRemoteVisual': return this.visual.capture(ws,this.tab(ws,params.pageId),this.actors.getStore(),params,'human');
      case 'remoteVisualInput': return enqueueHuman(ws,this.tab(ws,params.pageId),params.controlGeneration,() =>
        this.visual.input(ws,this.tab(ws,params.pageId),this.actors.getStore(),params,'human'));
      case 'pageFrame': {
        const frame = await this.frames.capture(ws, this.tab(ws, params.pageId), params);
        frame.title = redact(ws, frame.title);
        return frame;
      }
      case 'pageInput': return pageInput(ws, this.tab(ws, params.pageId), params);
      case 'pageLocation': return pageLocation(ws, this.tab(ws, params.pageId));
      case 'pageNew': return this.desktopNavigate(ws, params, true);
      case 'pageNavigate': return this.desktopNavigate(ws, params, false);
      case 'closePage': {
        const tab = this.tab(ws, params.pageId);
        if (ws.singleTab) fail('user_owned_page');
        await tab.page.close();
        return { workspaceId: ws.id, pageId: tab.id, closed: true };
      }
      case 'previewPage': return this.previewPage(ws, this.tab(ws, params.pageId));
      case 'observeReadOnly':
      case 'observe': return this.enqueue(ws, () => this.inspectPage(ws, this.tab(ws, params.pageId), params, method==='observeReadOnly'),
        { kind:'observe', pageId:params.pageId });
      case 'showPage':
        if (pageControl(ws, this.tab(ws, params.pageId)).mode !== 'human') fail('not_in_human_control');
        await this.tab(ws, params.pageId).page.bringToFront();
        return { workspaceId: ws.id, pageId: params.pageId };
      case 'open':
        if (params.pageId !== undefined) return this.enqueue(ws, async () => {
          const tab = this.tab(ws, params.pageId);
          this.requireControl(ws, params.controlGeneration, tab);
          if (params.documentId !== tab.documentId) fail('stale_document');
          const reusable = ws.singleTab ? ws.freeNavigation : tab.createdByAgent;
          if (clientId !== ws.owner || !reusable) fail('forbidden');
          requirePageOrigin(ws, tab);
          const origin = webOrigin(params.url);
          if (!canNavigate(ws, origin)) {
            rememberBlock(ws, origin, 'navigation', 'document', 'origin_denied');
            fail('origin_denied');
          }
          if (tab.dialog || tab.needsSubmissionReview || ws.credentialRequests.has(tab.id)) fail('target_not_actionable');
          this.checkSearchRetry(clientId, params.url);
          await this.nativeAdapter.navigate(tab, params.url, {allowedOrigins:[...ws.origins], freeNavigation:ws.freeNavigation});
          await refreshTitle(ws,tab);
          return {workspaceId:ws.id,pageId:tab.id};
        }, {kind:'open',pageId:params.pageId});
        return this.enqueue(ws, job => {
        this.checkSearchRetry(clientId, params.url);
        return this.open(ws, params.url, job);
      }, { kind: 'open' });
      case 'act': return this.submitAction(ws, params);
      case 'setCredential': return this.setCredential(ws, params);
      case 'resolveCredential': {
        const request = ws.credentialRequests.get(params.pageId);
        const state = pageControl(ws, ws.pages.get(params.pageId));
        if (!request || state.mode !== 'agent' || state.generation !== params.controlGeneration ||
            this.tab(ws, params.pageId).documentId !== params.documentId ||
            !['documentId','controlGeneration','operationId','origin','credentialRef'].every(k => request[k] === params[k]) ||
            !allowedPageOrigin(ws,this.tab(ws,params.pageId))) fail('stale_credential_request');
        if (allowedPageOrigin(ws,this.tab(ws,params.pageId)) !== params.origin &&
          ![...this.tab(ws,params.pageId).nativeFrameRefOrigins?.values() || []].includes(params.origin))
          fail('stale_credential_request');
        return this.setCredential(ws, params);
      }
      case 'finishWorkspace': return finish(this, ws, params);
      case 'hostFinishWorkspace': return finish(this, ws, params, true);
      case 'getOperation':
      case 'cancelOperation': {
        const op = ws.operations.get(params.operationId);
        if (!op) {
          const saved = this.store.get(clientId, ws.id, params.operationId);
          if (saved && method === 'getOperation') return saved.receipt;
          fail('operation_not_found');
        }
        if (method === 'cancelOperation') {
          const tab = ws.pages.get(op.pageId);
          if (pageControl(ws, tab).mode === 'agent' && tab?.dialog?.info.operationId === op.receipt.operationId) discardDialog(tab);
          op.cancel = true;
          op.controller?.abort();
          if (op.receipt.state === 'queued') {
            op.receipt.state = 'cancelled';
            op.receipt.phase = 'cancelled';
            this.store.save(ws.owner, ws.id, op.digest, op.receipt);
          }
          this.notify(ws);
        }
        return this.waitReceipt(ws, op, params.waitMs);
      }
      case 'handOff': {
        if (hasPageTakeover(ws)) fail('workspace_under_user_control');
        // Only a verification handoff initiated by the agent can resume itself.
        const challenge = ws.mode === 'agent' && ws.securityChallenge;
        const tab = challenge && [...ws.pages.values()].find(t=>t.verification===challenge);
        const state = await this.handOff(ws,tab?.id,true,params.controlGeneration);
        if (tab && ws.mode==='human' && tab.verification===challenge && !ws.guardLost)
          ws.verificationReturn = {tab,provider:challenge.provider,origin:challenge.origin,generation:ws.generation};
        return state;
      }
      case 'takeControl':
        if (params.pageId === undefined && ws.pages.size > 1) fail('page_not_found');
        return this.takePage(ws, params.pageId === undefined ? ws.pages.keys().next().value : params.pageId,
          true, params.controlGeneration);
      case 'returnToAgent': {
        let target = params.pageId === undefined ? undefined : this.tab(ws, params.pageId);
        if (ws.mode !== 'agent') target = undefined;
        else if (!target) {
          const taken = [...ws.pages.values()].filter(tab => pageControl(ws, tab).mode !== 'agent');
          if (taken.length > 1) fail('page_not_found');
          target = taken[0];
        }
        if (params.pageId === undefined) return returnToAgent(this, ws, params.controlGeneration, target);
        const tab = this.tab(ws, params.pageId);
        const {promise, resolve} = Promise.withResolvers();
        (tab.returnObservations ??= new Set()).add(promise);
        try {
          const state = await returnToAgent(this, ws, params.controlGeneration, target);
          try {
            const observation = await this.refreshBoundPage(ws, params.pageId);
            return {...state, observation};
          } catch (error) {
            // Control already changed. Report the page failure without replaying the handoff.
            return {...state, pageError:{pageId:params.pageId,code:publicError(error)}};
          }
        } finally {
          tab.returnObservations.delete(promise);
          resolve();
        }
      }
      case 'closeWorkspace':
        if (ws.mode !== 'agent' || hasPageTakeover(ws)) fail('workspace_under_user_control');
        await closeWorkspace(this, ws);
        return { workspaceId: ws.id, closed: true };
      default: fail('unknown_method');
    }
  }

  async create({ profileId, name = '', agentName = 'Agent', allowedOrigins = [], resourceOrigins = [], networkMode }, owner, workspaceId = randomUUID()) {
    if (profileId !== undefined && profileId !== serviceProfileId) fail('profile_mismatch');
    if (typeof name !== 'string' || !name.trim()) fail('task_name_required');
    if (name.length > 120 || !Array.isArray(allowedOrigins)
        || allowedOrigins.length > 32) fail('invalid_params');
    if (typeof agentName !== 'string' || [...agentName].length > 80) fail('invalid_params');
    // Only the local desktop profile defaults to unrestricted web navigation.
    const freeNavigation = !!this.sharedContext && owner === 'local' && networkMode !== 'strict' &&
      allowedOrigins.length === 0 && resourceOrigins?.length === 0;
    if (networkMode === undefined) networkMode = freeNavigation ? 'browser' : 'strict';
    if (!['strict','browser'].includes(networkMode)) fail('invalid_params');
    const displayName = agentName.replace(/[\p{Cc}\p{Bidi_Control}\u2028\u2029]+/gu, ' ').trim() || 'Agent';
    const origins = new Set(allowedOrigins.map(webOrigin));
    if (!Array.isArray(resourceOrigins) || resourceOrigins.length > 32) fail('invalid_params');
    const resources = new Set(resourceOrigins.map(webOrigin));
    if (this.workspaces.size >= 64) fail('workspace_limit');
    this.protocol ??= this.browser.newBrowserCDPSession();
    const { context, browserContextId } = this.sharedContext
      ? { context: this.sharedContext } : await this.allocateContext();
    try {
      const ws = { id: workspaceId, owner, name, agentName: displayName, context, browserContextId, origins, networkMode, freeNavigation, mode: 'agent',
        resourceOrigins: resources, downloadOrigins: new Set(), blockedOrigins: new Map(), inputGuardMode: this.inputGuardMode || (this.sharedContext ? 'unavailable' : 'not_required'), generation: randomUUID(), control: new AbortController(), pages: new Map(), operations: new Map(), credentials: new Map(),
        tail: Promise.resolve(), lanes: new Map(), pending: 0, handoff: null, lastActiveAt: Date.now(),
        inputTail: Promise.resolve(), inputPending: 0,
        popupTasks: new Set(), jobs: new Set(), recent: null, credentialRequests: new Map() };
      ws.uploads = new UploadGrants();
      ws.downloads = new WorkspaceDownloads(ws, this.outputs, {
        onKept: (downloadId,outputId) => {
          this.store.remember(ws.owner, ws.id, 'download', downloadId);
          this.store.remember(ws.owner, ws.id, 'output', outputId);
        },
        onRejected: ({ pageId, resourceId, origin, reason }) => {
          const tab = ws.pages.get(pageId);
          recordBlocked(tab?.page, origin, 'download', reason);
          const parsed = URL.parse(origin);
          if (parsed && ['http:', 'https:'].includes(parsed.protocol))
            rememberBlock(ws, parsed.origin, 'download', 'download', reason);
          const op = [...ws.jobs].find(job => job.pageId === pageId && job.dispatched);
          this.store.event(ws.owner, ws.id, 'download', reason, op?.receipt.operationId, null, { pageId, resourceId });
          this.notify(ws);
        },
      });
      if (!this.sharedContext) {
        context.setDefaultTimeout(5000);
        ws.networkRelease = async () => {};
        ws.onPage = page => this.register(ws, page);
        context.on('page', ws.onPage);
      }
      if (this.stopped || this.workspaces.size >= 64) fail('workspace_unavailable');
      this.workspaces.set(ws.id, ws);
      this.store.event(owner, ws.id, 'control', 'agent');
      this.notify(ws);
      return workspaceView(ws);
    } catch (error) {
      if (!this.sharedContext) await context.close().catch(() => {});
      throw error;
    }
  }

  checkSearchRetry(owner, url) {
    if (!this.sharedContext || typeof url !== 'string') return;
    const target = URL.parse(url);
    if (!target || !['https://www.google.com','https://google.com'].includes(target.origin) ||
        target.pathname !== '/search' || !target.searchParams.get('q')) return;
    // Compare only while the original verification page is present. Never
    // persist the query, expose the other task, or navigate to its continue URL.
    const search = googleSearchParams(target);
    for (const ws of this.workspaces.values()) {
      if (ws.owner !== owner || ws.mode === 'closed' || !ws.securityChallenge) continue;
      for (const tab of ws.pages.values()) {
        if (tab.verification?.provider !== 'google' || tab.page.isClosed()) continue;
        const current = tab.page.url();
        if (!googleVerificationOrigin(current)) continue;
        const prior = URL.parse(new URL(current).searchParams.get('continue'));
        if (prior?.origin !== target.origin || prior.pathname !== target.pathname) continue;
        if (googleSearchParams(prior) === search) fail('human_verification_required');
      }
    }
  }

  async openWorkspace({ url, allowedOrigins = [], ...params }, owner) {
    const targetOrigin = webOrigin(url);
    if (!Array.isArray(allowedOrigins) || allowedOrigins.length > 32) fail('invalid_params');
    this.checkSearchRetry(owner, url);
    // open() seeds the first site in open(ws, ...). Only caller-supplied
    // restrictions should force a site list for a local task.
    const origins = allowedOrigins.length || params.resourceOrigins?.length
      ? [...new Set([targetOrigin, ...allowedOrigins])] : [];
    const created = await this.create({ ...params, allowedOrigins: origins, networkMode: 'browser' }, owner);
    const ws = this.workspaces.get(created.workspaceId);
    if (!ws) fail('workspace_unavailable');
    try {
      return await this.enqueue(ws, job => this.open(ws, url, job), {kind:'open'});
    } catch (error) {
      // A takeover can happen while the first page is being opened. The
      // workspace and any opened tab then belong to the person taking control.
      if (ws.mode === 'agent' && !hasPageTakeover(ws) && !ws.finishing) await closeWorkspace(this, ws, 'open_failed').catch(() => {});
      throw error;
    }
  }

  async allocateContext() {
    // Chromium exposes context IDs through the browser CDP session. Serialize only
    // context allocation; never guess if another component creates one too.
    const protocol = await this.protocol;
    const allocation = this.creatingContext.then(async () => {
      const before = new Set((await protocol.send('Target.getBrowserContexts')).browserContextIds);
      const context = await this.browser.newContext({ acceptDownloads: true, serviceWorkers: 'block' });
      try {
        const { browserContextIds } = await protocol.send('Target.getBrowserContexts');
        const added = browserContextIds.filter(id => !before.has(id));
        if (added.length !== 1) fail('workspace_context_ambiguous');
        // On Linux the first tab in a new window is selected even when
        // background is requested. A trusted mouse press then activates that
        // window. Keep a neutral first tab in isolated headed contexts only.
        // Create it before workspace registration so it is never an agent page.
        if (process.platform === 'linux' && this.browser.host?.headless === false) {
          const {targetId} = await protocol.send('Target.createTarget', {
            url:'about:blank', browserContextId:added[0], background:true, focus:false,
          });
          await context.resolveCreatedPage(targetId, 'about:blank');
        }
        return { context, browserContextId: added[0] };
      } catch (error) {
        await context.close().catch(() => {});
        throw error;
      }
    });
    this.creatingContext = allocation.then(() => {}, () => {});
    return allocation;
  }

  refreshBoundPage(ws, pageId, activate) {
    return this.enqueue(ws, async () => {
      const tab = this.tab(ws, pageId);
      if (this.groupTab && tab.syncedGeneration !== pageControl(ws, tab).generation) await this.syncTab(ws, tab);
      if (tab.dialog) fail('dialog_pending');
      if (activate) {
        const check = () => {
          this.requireControl(ws, activate.controlGeneration, tab);
          if (activate.documentId !== tab.documentId) fail('stale_document');
          if (!allowedPageOrigin(ws,tab)) fail('origin_denied');
          if (ws.credentialRequests.has(pageId)) fail('credential_required');
        };
        check();
        if (this.selectTab) await this.selectTab(tab.page);
        else await tab.page.bringToFront();
        check();
      }
      return this.observe(ws, tab);
    }, {kind:'observe', pageId});
  }

  async syncTab(ws, tab) {
    if (!this.groupTab) return;
    const {generation, mode} = pageControl(ws, tab);
    try { await this.groupTab(tab.page, ws.id, ws.name, mode, ws.agentName, tab.id, generation, !!ws.singleTab, workspaceControl(ws).mode); }
    catch (cause) { throw Object.assign(new ServiceError('sync_pending'), {cause}); }
    if (ws.pages.get(tab.id) === tab && pageControl(ws, tab).generation === generation) {
      tab.syncedGeneration = generation;
      tab.syncRevision = (tab.syncRevision || 0) + 1;
      tab.lastSyncedAt = Date.now();
      this.notify(ws);
    }
  }

  register(ws, page, pageId = randomUUID()) {
    this.ordinaryTabs?.delete(page);
    ws.everRegistered = true;
    const existing = [...ws.pages.values()].find(tab => tab.page === page);
    if (existing) return existing;
    const tab = { id: pageId, page, nativePage: page.nativePage, lastOrigin: URL.parse(page.url())?.origin, documentId: randomUUID(), cursors:new Map(), frameRevision:0, title: '', documentInfo: undefined,
      heldKeys: new Set(), heldButtons: new Set(), consoleEntries: [], consoleSequence: 0 };
    tab.extensionSync = !!this.groupTab;
    this.store.remember(ws.owner, ws.id, 'page', tab.id, {origin: ws.singleTab ? allowedPageOrigin(ws, tab) : null});
    ws.pages.set(tab.id, tab);
    const updateVerification = (challenge = null) => {
      if (tab.verification === challenge) return;
      const previous = tab.verification;
      tab.verification = challenge;
      if (challenge) {
        ws.securityChallenge = challenge;
        for (const page of ws.pages.values()) page.recording?.cancel?.('human_verification_required');
        this.store.event(ws.owner, ws.id, 'security', 'human_verification_required', null, null, {pageId:tab.id});
      } else if (previous && ws.securityChallenge === previous) {
        ws.securityChallenge = [...ws.pages.values()].find(t => t.verification)?.verification ?? null;
      }
    };
    let pendingVerification;
    const checkVerification = url => {
      const origin = googleVerificationOrigin(url);
      // Only the main-frame commit can pause a task. The response normally
      // arrives first, but restored pages may have no network event.
      const status = origin && pendingVerification?.origin === origin ? pendingVerification.status : 0;
      pendingVerification = undefined;
      if (origin && tab.verification?.provider === 'google' && tab.verification.origin === origin) {
        if (status) tab.verification.status = status;
        return;
      }
      updateVerification(origin ? {provider:'google', origin, status, detectedAt:Date.now()} : null);
    };
    checkVerification(page.url());
    const releaseDialogs = () => {
      const cleanup = tab.nativeDialogCleanup;
      tab.nativeDialogCleanup = undefined;
      void cleanup?.().catch?.(() => {});
    };
    const navigated = frame => {
      if (frame !== page.mainFrame()) {
        tab.frameRevision++;
        clearFrameRefs(tab);
        return;
      }
      ws.credentialRequests.delete(tab.id);
      tab.title = '';
      const url = frame.url();
      const parsedOrigin = URL.parse(url)?.origin;
      if (parsedOrigin) tab.lastOrigin = parsedOrigin;
      tab.documentInfo = pdfUrl(url) ? {kind:'pdf', status:'loading', origin:URL.parse(url)?.origin} :
        (pdfViewerUrl(url) && tab.documentInfo?.kind === 'pdf' ? tab.documentInfo : undefined);
      checkVerification(url);
      tab.recording?.cancel?.();
      tab.documentId = randomUUID();
      tab.keyReleaseUnknown=false;
      void this.visual.release(tab).catch(()=>{});
      // Console entries are scoped to the current document. Keep the cursor
      // monotonic so a caller can poll without accidentally re-reading a
      // previous page after navigation.
      tab.consoleEntries.length = 0;
      clearRefs(tab);
      tab.nativeRefs?.clear();
      if (!tab.page.nativePage) tab.nativePage = undefined;
      this.notify(ws);
      if (tab.heldKeys.size || tab.heldButtons.size)
        ws.inputTail = ws.inputTail.then(() => releaseInput(tab));
      void refreshTitle(ws, tab);
    };
    const loaded = () => {
      void refreshTitle(ws, tab);
      if (ws.verificationReturn?.tab === tab)
        void this.resumeVerifiedPage(ws,tab).catch(()=>{}); // Manual return remains available.
    };
    const response = async response => {
      try {
        if (response.request().resourceType() !== 'document') return;
        const ticket=ws.verificationReturn;
        if (ticket?.tab===tab && response.frameId && response.frameId===page.nativePage?.mainFrameId) {
          ticket.loaderId = response.status()>=200 && response.status()<300 ? response.loaderId : null;
        }
        const verificationOrigin = googleVerificationOrigin(response.url());
        if (verificationOrigin) {
          pendingVerification = {origin:verificationOrigin, status:response.status()};
          if (tab.verification?.provider === 'google' && tab.verification.origin === verificationOrigin)
            tab.verification.status = pendingVerification.status;
          return;
        }
        const headers = await response.allHeaders();
        if (ws.pages.get(tab.id) !== tab || page.isClosed()) return;
        const contentType = headers['content-type']?.split(';', 1)[0]?.trim().toLowerCase();
        if (contentType === 'application/pdf' || pdfUrl(response.url())) {
          const url = URL.parse(response.url());
          tab.documentInfo = {kind:'pdf', status:response.status() >= 400 ? 'parse_failed' : 'unsupported', contentType:contentType || 'application/pdf', origin:url?.origin};
        } else if (!pdfViewerUrl(response.url())) {
          tab.documentInfo = undefined;
        }
        const mitigated = headers['cf-mitigated']?.toLowerCase() === 'challenge';
        const cloudflare = headers.server?.toLowerCase().includes('cloudflare');
        if (!mitigated && !(cloudflare && response.status() >= 403)) return;
        const url = URL.parse(response.url());
        if (!url || !['http:', 'https:'].includes(url.protocol)) return;
        if (tab.verification?.provider === 'google') return;
        updateVerification({provider:'cloudflare', origin:url.origin, status:response.status(), detectedAt:Date.now()});
        this.notify(ws);
      } catch { /* A closing page cannot change the workspace state. */ }
    };
    const closed = () => {
      if (tab.consoleClosing) return;
      // Mark the tab before asynchronous cleanup starts. A console attach can
      // be in flight while a target is closing. Its completion must not leave
      // a listener attached to the adapter connection after unregister.
      tab.consoleClosing = true;
      tab.recording?.cancel?.();
      void this.visual.release(tab).catch(()=>{});
      // A native Target.targetDestroyed event may be delivered after the
      // service has begun shutdown. ReceiptStore is closed only after the
      // engine shutdown path, so skip late persistence safely.
      if (!this.stopped) this.store.pageDisposition(ws.owner, ws.id, tab.id, page.isClosed() ? 'closed' : 'released');
      releaseDialogs();
      void tab.summarySession?.detach().catch(() => {});
      clearRefs(tab);
      tab.nativeRefs?.clear();
      tab.nativePage = undefined;
      void tab.consoleDetach?.().catch?.(() => {});
      tab.consoleDetach = undefined;
      void tab.nativeDownloadTracker?.close().catch(() => {});
      tab.nativeDownloadTracker = undefined;
      tab.controlState?.control.abort();
      ws.pages.delete(tab.id);
      updateVerification();
      ws.credentialRequests.delete(tab.id);
      this.notify(ws);
    };
    const downloaded = artifact => this.recordDownload(ws,tab,ws.downloads.receive(tab.id,artifact));
    if (!page.nativePage) page.on('download', downloaded);
    page.on('framenavigated', navigated);
    page.on('framedetached', navigated);
    page.on('domcontentloaded', loaded);
    page.on('response', response);
    page.on('close', closed);
    tab.unregister = () => {
      if (!page.nativePage) page.off('download', downloaded);
      page.off('framenavigated', navigated);
      page.off('framedetached', navigated);
      page.off('domcontentloaded', loaded);
      page.off('response', response);
      page.off('close', closed);
      closed();
    };
    return tab;
  }

  async attachConsole(ws, tab) {
    if (!this.nativeAdapter?.attachConsole || !tab?.targetId || tab.consoleDetach || tab.consoleClosing)
      return;
    if (tab.consoleAttachPromise) return tab.consoleAttachPromise;
    tab.consoleAttachPromise = (async () => {
      const detach = await this.nativeAdapter.attachConsole(tab, entry => {
        // Read the top-level origin from the same event stream as the log.
        const pageOrigin = allowedPageOrigin(ws, tab.page.nativePage?.targetId === tab.targetId
          ? {page:tab.page} : tab);
        let sourceOrigin = entry?.origin;
        if (!sourceOrigin) {
          try { sourceOrigin = entry?.location?.url ? new URL(entry.location.url).origin : ''; }
          catch { sourceOrigin = ''; }
        }
        // Runtime events are emitted for every frame in a target. Keep only
        // the current origin and explicitly allowed sources. An unknown source is
        // dropped rather than being attributed to the top-level document.
        if (this.stopped || ws.pages.get(tab.id) !== tab || tab.page.isClosed() ||
            !pageOrigin || !sourceOrigin || (sourceOrigin !== pageOrigin && !ws.origins.has(sourceOrigin))) return;
        const sequence = ++tab.consoleSequence;
        const safe = {
          sequence,
          documentId: tab.documentId,
          type: String(entry?.type || 'log').slice(0, 32),
          text: redact(ws, String(entry?.text || '').slice(0, 4096)),
          args: Array.isArray(entry?.args)
            ? entry.args.slice(0, 32).map(value => redact(ws, String(value).slice(0, 2048)))
            : [],
          location: {
            url: redact(ws, String(entry?.location?.url || '').slice(0, 2048)),
            lineNumber: Number.isInteger(entry?.location?.lineNumber) ? entry.location.lineNumber : 0,
            columnNumber: Number.isInteger(entry?.location?.columnNumber) ? entry.location.columnNumber : 0,
          },
          timestamp: Number.isFinite(entry?.timestamp) ? entry.timestamp : Date.now(),
        };
        tab.consoleEntries.push(safe);
        if (tab.consoleEntries.length > 200) tab.consoleEntries.splice(0, tab.consoleEntries.length - 200);
        this.notify(ws);
      });
      if (this.stopped || tab.consoleClosing || ws.pages.get(tab.id) !== tab || tab.page.isClosed()) {
        await detach?.().catch?.(() => {});
        return;
      }
      tab.consoleDetach = detach;
    })().catch(() => {}).finally(() => { tab.consoleAttachPromise = undefined; });
    return tab.consoleAttachPromise;
  }

  async listConsole(ws, params) {
    const tab = this.tab(ws, params.pageId);
    const {generation} = pageControl(ws, tab);
    this.requireControl(ws, generation, tab);
    requirePageOrigin(ws, tab);
    // Adoption and service restart can finish page registration before the
    // native Runtime subscription is ready. A read retries the attach so the
    // caller does not need to know which lifecycle phase won the race.
    await this.attachConsole(ws, tab);
    this.requireControl(ws, generation, tab);
    const after = params.after === undefined ? 0 : params.after;
    const limit = params.limit === undefined ? 100 : params.limit;
    if (!Number.isSafeInteger(after) || after < 0 || !Number.isInteger(limit) || limit < 1 || limit > 100)
      fail('invalid_params');
    const entries = tab.consoleEntries.filter(entry => entry.documentId === tab.documentId && entry.sequence > after);
    const rows = entries.slice(0, limit).map(entry => ({...entry, args:[...entry.args], location:{...entry.location}}));
    const nextCursor = entries.length > rows.length ? rows.at(-1)?.sequence ?? after : null;
    return { workspaceId: ws.id, pageId: tab.id, documentId: tab.documentId, entries: rows, nextCursor };
  }

  tab(ws, id) {
    const tab = ws.pages.get(id);
    if (!tab || tab.page.isClosed()) fail('page_not_found');
    return tab;
  }

  requireControl(ws, generation, tab, openedPageId) {
    if (ws.finishing) fail('workspace_finishing');
    // Return the handle of a newly opened challenge so the user can take over.
    // Subsequent actions still require an unblocked workspace.
    if (ws.securityChallenge && (!openedPageId || ws.pages.get(openedPageId)?.verification !== ws.securityChallenge))
      fail('human_verification_required');
    const state = pageControl(ws, tab);
    if (state.mode !== 'agent') fail('workspace_under_user_control');
    if (state.generation !== generation) fail('stale_control');
  }

  enqueue(ws, work, job) {
    const tab = ws.pages.get(job?.pageId);
    const {generation} = pageControl(ws, tab);
    this.requireControl(ws, generation, tab);
    const {control} = ensurePageControl(ws, tab);
    if (ws.pending >= 128 || this.pending >= 512) fail('queue_full');
    if (job) {
      job.receipt ??= { state: 'queued', completedSteps: 0 };
      job.totalSteps ??= 1;
      job.receipt.totalSteps ??= job.totalSteps;
      job.receipt.phase ??= 'queued';
      job.receipt.stepKind ??= job.stepKind;
      ws.jobs.add(job);
    }
    const enqueuedAt = performance.now();
    this.pending++;
    ws.pending++;
    this.notify(ws);
    const signal = control.signal;
    // A tab handoff drains only its lane. Closing the task still drains ws.tail.
    const lane = job?.pageId || (job?.kind === 'open' ? Symbol() : 'workspace');
    const previous = ws.lanes.get(lane) || Promise.resolve();
    const result = previous.then(() => this.slots.run(ws.id, async () => {
      if (job?.receipt.state === 'cancelled') return;
      this.requireControl(ws, generation, tab);
      if (job?.deadline !== undefined && Date.now() >= job.deadline) fail('run_timeout');
      if (job?.receipt.state === 'queued') {
        job.receipt.state = 'running';
        job.receipt.phase = 'running';
        if (job.digest) this.store.save(ws.owner, ws.id, job.digest, job.receipt);
      }
      this.notify(ws);
      const value = await work(job);
      if (job?.deadline !== undefined && Date.now() >= job.deadline) fail('run_timeout');
      this.requireControl(ws, generation, tab, job?.kind === 'open' ? value?.pageId : undefined);
      if (job?.receipt.state === 'running') {
        job.receipt.state = 'completed';
        job.receipt.phase = 'completed';
        job.receipt.completedSteps = job.totalSteps;
      }
      return value;
    }, signal, enqueuedAt)).catch(error => {
      if (job && ['queued','running'].includes(job.receipt.state)) {
        job.receipt.state = job.dispatched ? 'outcome_unknown' : job.cancel ? 'cancelled' : 'failed';
        job.receipt.phase = job.receipt.state;
        job.receipt.error = publicError(error);
      }
      throw error;
    }).finally(() => {
      this.pending--;
      ws.pending--;
      ws.lastActiveAt = Date.now();
      if (job) {
        if (job.receipt.state === 'cancelled' && job.controlTransferred)
          job.receipt.error = 'workspace_under_user_control';
        ws.jobs.delete(job);
        ws.recent = job;
        if (job.digest) this.store.save(ws.owner, ws.id, job.digest, job.receipt);
        if (ws.operations.size > 128) {
          for (const [id, entry] of ws.operations) {
            if (!ws.jobs.has(entry)) ws.operations.delete(id);
            if (ws.operations.size <= 128) break;
          }
        }
      }
      this.notify(ws);
    });
    const settled = result.catch(() => {});
    ws.lanes.set(lane, settled);
    ws.tail = Promise.all(ws.lanes.values()).then(() => {});
    void settled.then(() => { if (ws.lanes.get(lane) === settled) ws.lanes.delete(lane); });
    return result;
  }

  async openPopup(ws, opener, lease, url) {
    const check = () => {
      this.requireControl(ws,lease.generation,opener);
      if (lease.op.cancel || ws.pages.get(opener.id)!==opener || opener.documentId!==lease.documentId ||
          allowedPageOrigin(ws,opener)!==lease.origin) fail('stale_document');
    };
    check();
    let child;
    child=await this.open(ws,url,undefined,{opener,lease,check});
    if (child.isDownload) return child;
    (lease.op.receipt.openedPageIds ??= []).push(child.pageId);
    this.store.event(ws.owner,ws.id,'popup','opened',lease.op.receipt.operationId,null,{pageId:opener.id,resourceId:child.pageId});
    return child;
  }

  async ensureNativeAdapter() {
    if (this.nativeAdapter) return this.nativeAdapter;
    if (!this.browser) return null;
    const pending = this.nativeAdapterPromise ??= createNativeCdpAdapter(this.browser, {
      portFile: this.browser.__openBrowserDevtoolsPortFile || this.browser.host?.portFile,
    }).catch(() => null);
    try {
      this.nativeAdapter = await pending;
    } finally {
      if (this.nativeAdapterPromise === pending) this.nativeAdapterPromise = null;
    }
    if (this.nativeAdapter) {
      this.visual.nativeAdapter = this.nativeAdapter;
      this.frames.nativeAdapter = this.nativeAdapter;
    }
    return this.nativeAdapter;
  }

  async open(ws, url, job, popup, human = false, restored) {
    const generation = ws.generation;
    await this.ensureNativeAdapter();
    if (!this.nativeAdapter) fail('native_cdp_required');
    // Discover the native control plane when the first page is opened. A
    // workspace can still be created for history and scheduler operations on
    // a service that has no browser endpoint.
    this.visual.nativeAdapter = this.nativeAdapter;
    this.frames.nativeAdapter = this.nativeAdapter;
    if (ws.singleTab) fail('single_tab_scope');
    const origin = webOrigin(url);
    if (!ws.origins.size && !ws.resourceOrigins.has(origin)) ws.origins.add(origin);
    if (!canNavigate(ws, origin)) {
      rememberBlock(ws, origin, 'navigation', 'document', 'origin_denied');
      fail('origin_denied');
    }
    // Chromium can activate the first window in a new context even if
    // page-local input is sent later. Request background at
    // creation; the marker selects our exact target among concurrent popups.
    const marker = 'about:blank#open-browser-' + randomUUID();
    const protocol = await this.protocol;
    let targetId;
    let page;
    const started = performance.now();
    let stage = 'create';
    const report = (error, recovery) => {
      const code = error.cause?.code ?? error.code;
      console.error('[workspace.open]', JSON.stringify({
        workspaceId:ws.id, stage, elapsedMs:Math.round(performance.now()-started),
        code:Number.isInteger(code) ? 'cdp_' + code :
          /^(workspace_under_user_control|stale_control|extension_worker_timeout|extension_unavailable|sync_pending|navigation_failed|navigation_timeout|origin_denied|target_closed|target_unavailable|timeout|background_page_unavailable|workspace_closed)$/.test(code)
            ? code : 'operation_failed',
        recovery,
      }));
    };
    try {
      const create = async () => {
        const target = await protocol.send('Target.createTarget', {
          url: marker, browserContextId: ws.browserContextId, background: true, focus: false,
        });
        targetId = target.targetId;
      };
      if (restored) {
        page = restored.page;
        targetId = restored.targetId;
      } else if (ws.context.resolveCreatedPage) {
        await create();
        page = await ws.context.resolveCreatedPage(targetId, marker);
      } else {
        [page] = await Promise.all([
          ws.context.waitForEvent('page', { predicate: candidate => candidate.url() === marker, timeout: 5000 }),
          create(),
        ]);
      }
      if (process.env.OPEN_BROWSER_STARTUP_TRACE === '1')
        console.error('[startup]', process.arch, 'background', Math.round(performance.now()-started), 'ms');
    } catch (error) {
      if (targetId) stage = 'bind';
      report(error, targetId ? await protocol.send('Target.closeTarget', {targetId})
        .then(r => r?.success === false ? 'close_failed' : 'closed', () => 'close_failed') : 'no_target');
      fail('background_page_unavailable');
    }
    // The extension can request takeover before the first navigation completes.
    // At this point the open operation does not yet have a page-specific lane.
    stage = 'bind';
    const opening = Promise.withResolvers();
    try {
      let networkRelease, networkSession;
      if (this.sharedContext) {
        if (ws.mode === 'closed') fail('workspace_closed');
        page.setDefaultTimeout(5000);
        const session = await ws.context.newCDPSession(page);
        const { targetInfo } = await session.send('Target.getTargetInfo');
        if (targetInfo.targetId !== targetId) {
          await session.detach().catch(() => {});
          fail('background_page_unavailable');
        }
        // An already-installed worker may serve an ordinary profile tab. This
        // override applies only to the workspace target and its navigation.
        await session.send('Network.setBypassServiceWorker', { bypass: true });
        networkSession = session;
        networkRelease = ws.networkMode === 'browser' ? async () => {} : this.nativeAdapter?.installNetworkPolicy
          ? await this.nativeAdapter.installNetworkPolicy({targetId, page}, {origins:ws.origins, resourceOrigins:ws.resourceOrigins, browserContextId: ws.browserContextId,
            onBlocked:(origin, scope, resourceType, reason) => { rememberBlock(ws, origin, scope, resourceType, reason); this.notify(ws); }})
          : await installNativeNetworkPolicy({
            on: (event, handler) => session.on(event, handler), off: (event, handler) => session.off(event, handler),
            send: (method, params) => session.send(method, params),
          }, session, {recordPage:page, origins:ws.origins, resourceOrigins:ws.resourceOrigins, browserContextId: ws.browserContextId});
      } else if (this.nativeAdapter && page.nativePage) {
        networkRelease = ws.networkMode === 'browser' ? async () => {} : await this.nativeAdapter.installNetworkPolicy({targetId, page}, {origins:ws.origins, resourceOrigins:ws.resourceOrigins, browserContextId: ws.browserContextId,
          onBlocked:(origin, scope, resourceType, reason) => { rememberBlock(ws, origin, scope, resourceType, reason); this.notify(ws); }});
      }
      if (ws.mode === 'closed') fail('workspace_closed');
      const tab = this.register(ws, page, restored?.pageId);
      tab.opening = opening.promise;
      tab.targetId = targetId;
      tab.createdByAgent = !!restored || !human;
      if (human && ws.mode === 'agent')
        tab.controlState = {mode:'human', generation:randomUUID(), control:new AbortController()};
      await this.attachConsole(ws, tab);
      if (popup) {
        popup.check();
        tab.openerPageId=popup.opener.id;
        tab.openedByOperationId=popup.lease.op.receipt.operationId;
      }
      tab.networkRelease = networkRelease;
      tab.networkSession = networkSession;
      await this.installNativeDownloadTracker(ws, tab);
      const acceptPopup = (token,href) => {
        const lease=tab.popupLease;
        if (!lease || token!==lease.token || Date.now()>lease.armDeadline) return;
        if (!href) {
          lease.until ??= Date.now()+2000;
          return;
        }
        if (!lease.until || Date.now()>lease.until) return;
        tab.popupLease=undefined;
        if (lease.expiryTimer) clearTimeout(lease.expiryTimer);
        const task=this.openPopup(ws,tab,lease,href);
        // Drain already-started opens before local takeover or finishing releases pages.
        ws.popupTasks.add(task);
        (tab.popupTasks ??= new Set()).add(task);
        const settled = () => { ws.popupTasks.delete(task); tab.popupTasks.delete(task); };
        task.then(settled, settled);
        lease.opening=task.catch(error=>{
          // A denied popup has a recorded origin; the originating click was still dispatched.
          if (error.code==='origin_denied') return;
          throw error;
        });
        return lease.opening.then(()=>{},()=>{});
      };
      if (!this.nativeAdapter?.installPopupBridge) fail('native_popup_required');
      tab.releasePopups = await this.nativeAdapter.installPopupBridge(tab, acceptPopup);
      if (this.nativeAdapter?.attachDialogs) {
        tab.nativeDialogCleanup = await this.nativeAdapter.attachDialogs(tab, dialog => {
          const origin = URL.parse(tab.page.url() || tab.nativePage?.targetInfo?.url)?.origin;
          const op = [...ws.jobs].find(job => job.pageId === tab.id && job.dispatched);
          if (!op || tab.dialog || pageControl(ws, tab).mode !== 'agent' || !canNavigate(ws, origin)) {
            void dialog.handle({accept:false}).catch(() => {});
            return;
          }
          const message = [...ws.credentials.values()].reduce((text, secret) => text.replaceAll(secret, '[redacted]'), String(dialog.message || '')).slice(0, 1024);
          const info = {dialogId:randomUUID(), pageId:tab.id, documentId:tab.documentId, origin, operationId:op.receipt.operationId, type:dialog.type, message};
          tab.dialog = {dialog:{accept:text => dialog.handle({accept:true,promptText:text}), dismiss:() => dialog.handle({accept:false})}, info};
          (op.receipt.dialogIds ??= []).push(info.dialogId);
          this.notify(ws);
        });
      }
      if (job) job.pageId = tab.id;
      this.notify(ws);
      if (this.sharedContext) {
        stage = 'sync';
        await this.syncTab(ws, tab);
      }
      stage = 'guard';
      // Register the tab with the extension before attaching the fallback
      // capture layer so its debugger state is established first.
      if (pageControl(ws, tab).mode === 'agent') await this.setInputGuard?.(ws, tab, true);
      if (restored) {
        await refreshTitle(ws,tab);
        return {workspaceId:ws.id,pageId:tab.id};
      }
      if (popup) {
        // Recheck immediately before navigation. A handoff may arrive while
        // the target is being prepared.
        popup.check();
      }
      try {
        popup?.check();
        if (!this.nativeAdapter?.navigate || !tab.targetId) fail('native_cdp_required');
        if (job) {
          // A takeover may arrive while waking the extension or installing the guard.
          this.requireControl(ws, generation, tab);
          this.checkSearchRetry(ws.owner, url);
        }
        if (popup) tab.initialPopup = {opener:popup.opener, marker};
        stage = 'navigate';
        const result = await this.nativeAdapter.navigate(tab, url, {
          timeoutMs:15000, allowedOrigins:[...ws.origins], freeNavigation:ws.freeNavigation, popup:!!popup,
        });
        if (popup && result?.isDownload) {
          popup.check();
          // downloadWillBegin can arrive after Page.navigate. Leave this target's
          // frame-scoped listener alive until its transfer reaches a terminal state.
          const tracker=tab.nativeDownloadTracker;
          const closeBlank=()=>{
            if (ws.pages.get(tab.id)===tab && pageControl(ws,tab).mode==='agent' &&
                page.url()===marker) void page.close().catch(()=>{});
          };
          const settled=item=>{
            if (!['completed','canceled','interrupted'].includes(item.state)) return;
            clearTimeout(expiry);
            tracker.off('progress',settled);
            closeBlank();
          };
          // If Chromium never sends a begin event, retire only the unchanged
          // blank target. Never infer a successful file from a navigation.
          const expiry=setTimeout(()=>{
            if (!tracker.closed && !tracker.list().length) closeBlank();
          }, 15000);
          expiry.unref();
          tracker.on('progress',settled);
          for (const item of tracker.list()) settled(item);
          return {isDownload:true};
        }
        delete tab.initialPopup;
        popup?.check();
      } finally { /* Native CDP owns navigation and request policy. */ }
      await refreshTitle(ws, tab);
      return { workspaceId: ws.id, pageId: tab.id };
    } catch (error) {
      if (restored) {
        const tab = ws.pages.get(restored.pageId);
        if (tab) {
          await this.setInputGuard?.(ws,tab,false).catch(()=>{});
          tab.unregister();
        }
        report(error, 'preserved');
      } else {
        const tab = [...ws.pages.values()].find(item => item.page === page);
        const humanOwned = tab && pageControl(ws, tab).mode !== 'agent';
        report(error, humanOwned ? 'preserved' : await protocol.send('Target.closeTarget', {targetId})
          .then(r => r?.success === false ? 'close_failed' : 'closed', () => 'close_failed'));
      }
      if (error.code === 'navigation_timeout') fail('navigation_failed');
      if (error.code) throw error;
      fail('navigation_failed');
    } finally {
      opening.resolve();
    }
  }

  async installNativeDownloadTracker(ws, tab) {
    if (tab.nativeDownloadTracker || !(tab.nativePage || tab.page.nativePage)) return;
    if (!this.nativeAdapter) await this.ensureNativeAdapter();
    if (!this.nativeAdapter?.createDownloadTracker) return;
    const downloadDir = ws.browserContextId
      ? path.join(stateDir, 'open-browser-downloads', ws.id)
      : path.join(stateDir, 'open-browser-downloads', 'shared');
    tab.nativeDownloadTracker = await this.nativeAdapter.createDownloadTracker(tab, {
      downloadDir,
      ...(ws.browserContextId ? { browserContextId: ws.browserContextId } : {}),
    });
    tab.nativeDownloadTracker.on('begin', item => {
      const initial=tab.initialPopup;
      const owner=initial && tab.page.url()===initial.marker && pageControl(ws,tab).mode==='agent' &&
        ws.pages.get(initial.opener.id)===initial.opener ? initial.opener : tab;
      const resourceId = ws.downloads.receiveNative(owner.id, item);
      if (!resourceId) return;
      this.recordDownload(ws,owner,resourceId);
      const readCurrent = () => {
        const tracker = tab.nativeDownloadTracker;
        if (!tracker || tracker.closed) return { state: 'canceled' };
        try { return tracker.get(item.id); }
        catch { return { state: 'canceled' }; }
      };
      const handle = {
        url: () => item.url,
        suggestedFilename: () => item.suggestedFilename,
        async path() {
          for (;;) {
            const current = readCurrent();
            if (current?.state === 'completed' && current.filePath) return current.filePath;
            if (current?.state === 'canceled') throw new Error('download_cancelled');
            if (current?.state === 'interrupted') throw new Error('download_failed');
            await new Promise(resolve => setTimeout(resolve, 25));
          }
        },
        async failure() {
          for (;;) {
            const current = readCurrent();
            if (current?.state === 'completed') return null;
            if (current?.state === 'canceled') return 'cancelled';
            if (current?.state === 'interrupted') return 'download_failed';
            await new Promise(resolve => setTimeout(resolve, 25));
          }
        },
      };
      tab.nativeDownloadHandles ??= new Map();
      tab.nativeDownloadHandles.set(item.id, handle);
      tab.page.emit('download', handle);
    });
    tab.nativeDownloadTracker.on('progress', item => ws.downloads.updateNative(item.guid, item));
    tab.nativeDownloadTracker.on('complete', item => ws.downloads.updateNative(item.guid, item));
    tab.nativeDownloadTracker.on('cancel', item => ws.downloads.updateNative(item.guid, item));
  }

  setCredential(ws, { origin, credentialRef, value }) {
    const target = webOrigin(origin);
    if ((ws.origins.size || ws.resourceOrigins.has(target)) && !ws.origins.has(target)) fail('origin_denied');
    stringParam(credentialRef, 160);
    stringParam(value, 8192);
    const key = target + '\n' + credentialRef;
    if (ws.credentials.size >= 128 && !ws.credentials.has(key)) fail('credential_limit');
    ws.credentials.set(key, value);
    for (const [pageId, request] of ws.credentialRequests) {
      if (request.origin === target && request.credentialRef === credentialRef)
        ws.credentialRequests.delete(pageId);
    }
    this.notify(ws);
    return { credentialRef, saved: true };
  }

  async previewPage(ws, tab) {
    const { documentId } = tab;
    const generation = pageControl(ws, tab).generation;
    this.requireControl(ws, generation, tab);
    const origin = requirePageOrigin(ws, tab);
    const padding = Math.max(0, ...Array.from(ws.credentials.values(), value => value.length - 1));
    if (!this.nativeAdapter?.readText) fail('native_cdp_required');
    const result = await this.nativeAdapter.readText(tab, [origin], {textOnly:true, padding});
    this.requireControl(ws, generation, tab);
    if (!result || documentId !== tab.documentId || ws.pages.get(tab.id) !== tab || tab.page.isClosed() ||
        requirePageOrigin(ws,tab) !== origin) fail('stale_observation');
    return { workspaceId: ws.id, pageId: tab.id, observationId: randomUUID(), documentId, controlGeneration: generation,
      text: observationText(ws, result.text, result.textWindowInfo) };
  }

  async publishDataset(ws,format,records,rows,check) {
    const output=await this.outputs.publishDataset(ws.id,format,records,rows,check);
    this.store.remember(ws.owner,ws.id,'output',output.id);
    return output;
  }

  async inspectPage(ws,tab,params,readOnly) {
    // Extraction can include form values that read-only observers cannot normally see.
    if(readOnly && params.extract) fail('forbidden');
    const view=await this.observe(ws,tab,params,readOnly);
    if (!params.expand?.includes('screenshot')) return view;
    // Capture on the same page lane. Never cache pixels on tab.lastObservation,
    // an operation receipt or a continuation cursor.
    let frame;
    try { frame=await this.visual.capture(ws,tab,this.actors.getStore(),{},'agent'); }
    catch (error) {
      if (!['frame_busy','visual_disabled','visual_redaction_unavailable','invalid_visual_region'].includes(error.code)) throw error;
      this.requireControl(ws,view.controlGeneration,tab);
      if (tab.documentId!==view.documentId) fail('stale_observation');
      return {...view,screenshotError:error.code};
    }
    if (view.documentId!==frame.documentId || view.controlGeneration!==frame.controlGeneration ||
        ws.pages.get(tab.id)!==tab) fail('stale_observation');
    this.store.event(ws.owner,ws.id,'visual_capture','completed',null,null,frame);
    return {...view,screenshot:frame};
  }

  recordDownload(ws,tab,resourceId) {
    if (!resourceId) return;
    // Waiting for a delayed download outlives the input dispatch flag.
    const op=[...ws.jobs].find(job=>job.pageId===tab.id &&
      (job.dispatched || (job.pendingDownloads && job.receipt.state==='running' && job.receipt.completedSteps>0)));
    op?.pendingDownloads?.add(resourceId);
    this.store.event(ws.owner,ws.id,'download','receiving',op?.receipt.operationId,null,{pageId:tab.id,resourceId});
  }

  observationRequest(tab,ws,params,readOnly) {
    const actor=this.actors.getStore();
    if(params.cursor!==undefined) {
      if(typeof params.cursor!=='string' || Object.keys(params).some(k=>!['workspaceId','pageId','cursor'].includes(k))) fail('invalid_params');
      const entry=tab.cursors.get(params.cursor);
      if(!entry || entry.actor!==actor || entry.readOnly!==readOnly || entry.expires<Date.now() ||
          entry.generation!==pageControl(ws, tab).generation || entry.documentId!==tab.documentId ||
          (entry.request.frameControls && entry.frameRevision!==tab.frameRevision)) fail('stale_cursor');
      return entry.request;
    }
    const {name,area,region,locator,brief=false,expand=[],limit=brief?12:180,frameControls=false,includeFrames=false}=params;
    if(area!==undefined && (typeof area!=='string' || !area.trim() || area.length>100 ||
        includeFrames || frameControls || locator)) fail('invalid_params');
    if (typeof brief!=='boolean' || !Array.isArray(expand) || expand.length>4 || new Set(expand).size!==expand.length ||
        expand.some(key=>!['geometry','background','screenshot','options'].includes(key))) fail('invalid_params');
    if(locator !== undefined) {
      const valid = obj => obj && typeof obj.role==='string' && obj.role.trim() && obj.role.length<=80 &&
        typeof obj.name==='string' && obj.name.trim() && obj.name.length<=160;
      if(!valid(locator) || (locator.within!==undefined && !valid(locator.within)) ||
          name!==undefined || region!==undefined || includeFrames || frameControls) fail('invalid_params');
    }
    if(!Number.isInteger(limit) || limit<1 || limit>180 || typeof frameControls!=='boolean' || typeof includeFrames!=='boolean' ||
       (name!==undefined && (typeof name!=='string' || !name.trim() || name.length>160)) ||
       (region!==undefined && (!region || !['x','y','width','height'].every(k=>Number.isSafeInteger(region[k])) ||
          region.x<0 || region.y<0 || region.width<=0 || region.height<=0))) fail('invalid_params');
    return {name,area,region,locator,limit,frameControls,includeFrames,
      ...(brief && {brief,textLimit:480}),expand:expand.filter(key=>key!=='screenshot')};
  }

  continuation(tab,ws,readOnly,request,mainNext,frameNext) {
    if(!mainNext && !frameNext?.size) return {truncated:false};
    const nextCursor=randomUUID();
    for(const [key,entry] of tab.cursors) if(entry.expires<Date.now()) tab.cursors.delete(key);
    if(tab.cursors.size>=64) tab.cursors.delete(tab.cursors.keys().next().value);
    tab.cursors.set(nextCursor,{actor:this.actors.getStore(),readOnly,generation:pageControl(ws, tab).generation,documentId:tab.documentId,
      frameRevision:tab.frameRevision,expires:Date.now()+60_000,request:{...request,...(mainNext ?? {elementOffset:null,textOffset:null}),frameOffsets:frameNext}});
    return {truncated:true,nextCursor};
  }

  canvasAccess(ws, tab) {
    const actor = this.actors.getStore();
    try {
      this.visual.authority(ws, tab, actor, 'agent');
      return {visualStatus:'available', visual:'captureVisual'};
    } catch ({code}) {
      return {visualStatus:code};
    }
  }

  async observe(ws, tab, params = {}, readOnly = false, probe) {
    const {extract}=params;
    if(extract!==undefined && (!validExtraction(extract) ||
        Object.keys(params).some(k=>!['workspaceId','pageId','extract'].includes(k)))) fail('invalid_params');
    const request=this.observationRequest(tab,ws,params,readOnly);
    const {includeFrames,frameControls,...options}=request;
    options.padding=Math.max(0,...Array.from(ws.credentials.values(),v=>v.length-1));
    requirePageOrigin(ws,tab);
    const documentId=tab.documentId,controlGeneration=pageControl(ws, tab).generation,frameRevision=tab.frameRevision;
    const check=()=>{
      this.requireControl(ws,controlGeneration,tab);
      requirePageOrigin(ws,tab);
      if(tab.documentId!==documentId || ws.pages.get(tab.id)!==tab || tab.page.isClosed() ||
          (frameControls && tab.frameRevision!==frameRevision)) fail('stale_observation');
    };
    const origins = documentOrigins(ws, tab);
    if(extract) {
      const data=await this.readOnlyObserver(tab,origins,{extract,padding:options.padding});
      check();
      data.rows=data.rows.map(row=>row.map(window=>{
        const {padded,skip,length}=window;
        return observationText(ws,padded.slice(skip,skip+length),window,true);
      }));
      return {workspaceId:ws.id,pageId:tab.id,observationId:randomUUID(),documentId,controlGeneration,
        elements:[],text:'',blockedRequests:blockedRequests(tab.page),truncated:data.truncated,data};
    }
    const actor = this.actors.getStore();
    // Previewing a page must not replace the live controller's frame bindings.
    const frameResult = (frameControls || includeFrames)
      ? await this.nativeAdapter.observeFrames(readOnly ? {...tab, page:undefined} : tab, origins,
          {...options, frameControls}, tab.lastFrameObservation?.frames)
      : null;
    const previous = tab.lastObservation?.documentId === documentId ? tab.lastObservation.elements : [];
    if (!readOnly && !this.nativeAdapter?.observeControls) fail('native_observation_required');
    const summary = readOnly
      ? await this.readOnlyObserver(tab, origins, options)
      : await this.nativeAdapter.observeControls(tab, origins, options, previous, probe);
    check();

    const clean = ({ref, name, area, options:choices, ...state}) => ({
      ...(area && {area:redact(ws,area)}),
      ...(!readOnly && ref && {ref}), ...state, name:redact(ws,name),
      ...(!readOnly && choices && {options:choices.map(option=>({
        value:redact(ws,option.value), label:redact(ws,option.label)
      }))})
    });
    const elements = (readOnly ? summary.details : summary.elements || []).map(clean);
    const frames = frameResult?.frames.map(({elements,frameId,documentId,...frame}) => ({
      ...frame, ...(frameControls && {frameId,documentId,elements:(elements || []).map(clean)})
    }));
    const view = {observationId:randomUUID(), documentId, controlGeneration,
      ...(summary.overview && {overview:{...summary.overview,title:redact(ws,summary.overview.title).slice(0,160),
        ...(summary.overview.alerts && {alerts:summary.overview.alerts.map(s=>redact(ws,s).slice(0,160))}),
        ...(summary.overview.areas && {areas:summary.overview.areas.map(a=>({...a,name:redact(ws,a.name)}))}),
        ...(summary.overview.headings && {headings:summary.overview.headings.map(h=>redact(ws,h).slice(0,100))}),
        expand:[...summary.overview.expand.filter(key=>!readOnly || key!=='options'),...(this.canvasAccess(ws,tab).visual?['screenshot']:[])]}}),
      text:observationText(ws,summary.text,summary.textWindowInfo), elements};
    if (!readOnly) {
      if(summary.comparison) {
        const {padded,more}=summary.comparison;
        const slice=padded.slice(0,8000);
        view[comparisonText]={text:observationText(ws,slice,{padded,skip:0,length:slice.length}),more};
      }
      tab.nativeElements = new Map(elements.map(element=>[element.ref,element]));
      tab.nativeRefActors = new Map(elements.map(element=>[element.ref,actor]));
      // observeFrames publishes fresh per-frame maps, including the execution
      // context used by Enter. Clear them only on a main-document-only read.
      if (!frameResult) clearFrameRefs(tab);
      else {
        tab.nativeFrameRefActors = new Map();
        for (const frame of frames) for (const el of frame.elements || [])
          if (el.ref) tab.nativeFrameRefActors.set(el.ref,actor);
        tab.lastFrameObservation = {frames};
      }
      tab.strictLocator = options.locator;
      tab.lastObservation = view;
      tab.deltaScope = request.brief || request.area ? {actor,view,params:observationScope(params)} : undefined;
    }
    return {workspaceId:ws.id, pageId:tab.id, ...view,
      ...(!readOnly && summary.hasCanvas && {canvas:{inspect:'canvasSnapshot', ...this.canvasAccess(ws,tab)}}),
      ...(summary.background && {background:{text:redact(ws,summary.background.text).slice(0,1200),
        truncated:summary.background.more}}),
      ...(summary.foreground && {foreground:{...summary.foreground,name:redact(ws,summary.foreground.name)}}),
      ...observationMatch(ws,summary.match), ...this.continuation(tab,ws,readOnly,request,summary.next,frameResult?.next),
      ...((frames?.length || (readOnly && frames)) && {frames}),
      ...(documentStatus(tab) && {document:documentStatus(tab)}), blockedRequests:blockedRequests(tab.page)};
  }

  async submitAction(ws, params) {
    const {operationId, waitMs} = params;
    let observation;
    if (params.observeBefore) {
      const {workspaceId,pageId,actions,timeoutMs,observeAfter,documentId,controlGeneration,observeBefore} = params;
      const scope = observationScope(params);
      if (observeBefore !== true || workspaceId !== ws.id || documentId !== undefined || controlGeneration !== undefined)
        fail('invalid_params');
      const tab = this.tab(ws, pageId);
      observation = await this.enqueue(ws, () => this.observe(ws, tab, scope), {kind:'observe', pageId});
      params = {workspaceId,pageId,operationId,actions,timeoutMs,observeAfter,
        documentId:observation.documentId,controlGeneration:observation.controlGeneration,
        observationOptions:scope};
    }
    // Waiting changes the response time only, never the queued job or replay key.
    let receipt = this.act(ws, params, observation);
    const op = waitMs && ws.operations.get(operationId);
    if (op) receipt = await this.waitReceipt(ws, op, waitMs);
    return observation ? {observation,receipt} : receipt;
  }

  actionDigest(params) {
    const {pageId,documentId,controlGeneration,actions,observeAfter,timeoutMs}=params;
    if(params[workflowOrigin]) return createHash('sha256').update(JSON.stringify(
      // Keep the persisted workflow digest stable across upgrades.
      ['runWorkflow',pageId,documentId,controlGeneration,params[workflowOrigin],actions,timeoutMs])).digest('hex');
    const digest = ['act',pageId,documentId,controlGeneration,actions,observeAfter,timeoutMs];
    if (params.observationOptions !== undefined) digest.push(params.observationOptions);
    return createHash('sha256').update(JSON.stringify(digest)).digest('hex');
  }

  act(ws, params, beforeObservation) {
    const { operationId, pageId, documentId, controlGeneration, actions, timeoutMs } = params;
    stringParam(operationId, 160);
    if (timeoutMs !== undefined && (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > limits.runTimeoutMs)) fail('invalid_params');
    if (params.observeAfter !== undefined && !['full', 'delta'].includes(params.observeAfter)) fail('invalid_params');
    if (!Array.isArray(actions) || !actions.length || actions.length > 32) fail('invalid_actions');
    for (const action of params[workflowOrigin] ? [] : actions) {
      if (action?.kind === 'upload') {
        stringParam(action.fileId,160);
        stringParam(action.ref,160);
        continue;
      }
      if (action?.kind === 'spatial') {
        stringParam(action.frameId,160);
        validateVisualAction(action.action);
        if(['keyDown','keyRenew','keyUp'].includes(action.action.type) && actions.length!==1) fail('invalid_actions');
        continue;
      }
      if (action?.kind === 'wait') {
        if ([action.text, action.url, action.element, action.absent, action.navigation, action.download].filter(value => value !== undefined).length !== 1) fail('invalid_actions');
        if (action.download !== undefined) {
          if (action.download?.state!=='kept' || action!==actions.at(-1) ||
              !actions.slice(0,-1).some(step=>step.kind!=='wait')) fail('invalid_actions');
          if (action.download.filename!==undefined) stringParam(action.download.filename,256);
        }
        if (action.text !== undefined) stringParam(action.text, 256);
        if (action.url !== undefined) webOrigin(stringParam(action.url, 65536));
        if (action.navigation !== undefined && action.navigation !== 'commit') fail('invalid_actions');
        if (action.element !== undefined || action.absent !== undefined) {
          const target=action.element ?? action.absent;
          stringParam(target?.role, 80);
          stringParam(target?.name, 160);
          const stateKeys=['checked','pressed','expanded','selected'];
          for(const [key,val] of Object.entries(target)) {
            if(key==='role' || key==='name') continue;
            if(action.absent || !stateKeys.includes(key) || (typeof val!=='boolean' &&
                !(['pressed','checked'].includes(key) && val==='mixed'))) fail('invalid_actions');
          }
        }
        if (action.timeoutMs !== undefined && (!Number.isInteger(action.timeoutMs) ||
            action.timeoutMs < 1 || action.timeoutMs > 10000)) fail('invalid_actions');
        continue;
      }
      if (!action || typeof action.ref !== 'string' || !['click', 'doubleClick', 'hover', 'press', 'scroll', 'drag', 'fill', 'fillCredential', 'select','setChecked'].includes(action.kind))
        fail('invalid_actions');
      if (action.kind === 'setChecked' && typeof action.checked !== 'boolean') fail('invalid_actions');
      if (action.kind === 'select' && (typeof action.value !== 'string' || action.value.length > 256)) fail('invalid_actions');
      if (action.kind === 'fill' && (typeof action.value !== 'string' || action.value.length > 8192))
        fail('invalid_actions');
      if (action.kind === 'press' && (typeof action.key !== 'string' || action.key.length > 80)) fail('invalid_actions');
      if (action.kind === 'scroll' && (!Number.isFinite(action.deltaY) || !Number.isFinite(action.deltaX ?? 0))) fail('invalid_actions');
      if (action.kind === 'drag' && (typeof action.toRef !== 'string' || action.toRef.length > 160)) fail('invalid_actions');
      if (action.kind === 'fillCredential') stringParam(action.credentialRef, 160);
    }
    const digest = this.actionDigest(params);
    const past = ws.operations.get(operationId);
    if (past) {
      if (digest !== past.digest) fail('operation_id_conflict');
      return this.receiptView(ws, past);
    }
    const prior = this.store.get(ws.owner, ws.id, operationId);
    if (prior) {
      if (prior.digest !== digest) fail('operation_id_conflict');
      return prior.receipt;
    }
    const tab = this.tab(ws, pageId);
    this.requireControl(ws, controlGeneration, tab);
    requirePageOrigin(ws, tab);
    if (tab.documentId !== documentId) fail('stale_document');
    if (ws.operations.size >= 2048) fail('operation_limit');
    const receipt = { operationId, pageId, state: 'queued', phase: 'queued', totalSteps: actions.length, completedSteps: 0 };
    if (ws.pending >= 128 || this.pending >= 512) fail('queue_full');
    this.store.save(ws.owner, ws.id, digest, receipt);
    const budgetMs = timeoutMs ?? limits.runTimeoutMs;
    const op = { digest, receipt, cancel: false, controller: new AbortController(), kind: 'act', pageId, totalSteps: actions.length,
      deadline: Date.now() + budgetMs, budgetMs };
    const run = this.enqueue(ws, () => params[workflowOrigin] ? performWorkflow(this,ws,tab,params,op,fail) :
      perform(this,ws,tab,params,op,{before:beforeObservation}), op);
    ws.operations.set(operationId, op);
    op.settled = run.catch(error => {
      if (['queued','running'].includes(receipt.state)) {
        receipt.state = op.cancel ? 'cancelled' : 'failed';
        receipt.phase = receipt.state;
        receipt.error = publicError(error);
      }
    });
    return { ...receipt };
  }

  async waitReceipt(ws, op, waitMs) {
    if (waitMs && op.settled && ['queued','running'].includes(op.receipt.state)) {
      let timer;
      try {
        await Promise.race([op.settled, new Promise(resolve => { timer = setTimeout(resolve, waitMs); })]);
      } finally { clearTimeout(timer); }
    }
    return this.receiptView(ws, op);
  }

  receiptView(ws, op) {
    const result = { ...op.receipt };
    const tab = ws.pages.get(op.pageId);
    // A verification redirect may arrive after dispatch or even after the
    // operation settled. Keep live recovery advice separate from its outcome.
    if (tab?.verification) {
      result.needsHumanVerification = true;
      result.nextAction = managedPageNextAction(ws, tab);
      return result;
    }
    const detail = tab?.actionObstruction;
    if (result.error === 'target_obscured' && detail?.operationId === result.operationId && pageControl(ws, tab).mode === 'agent' &&
        detail.controlGeneration === pageControl(ws, tab).generation && detail.documentId === tab.documentId &&
        detail.origin === allowedPageOrigin(ws,tab)) result.obstruction = detail.obstruction;
    const recent = tab?.actionObservation;
    if (recent?.operationId === op.receipt.operationId && pageControl(ws, tab).mode === 'agent' &&
        recent.generation === pageControl(ws, tab).generation && recent.documentId === tab.documentId && allowedPageOrigin(ws, tab))
      Object.assign(result, recent.payload);
    return result;
  }

  takePage(ws, pageId, focus, expectedGeneration) {
    const tab = pageId === undefined ? undefined : this.tab(ws, pageId);
    return handOff(this, ws, pageId, focus, expectedGeneration, ws.mode === 'agent' ? tab : undefined);
  }

  async desktopNavigate(ws, { pageId, action, url }, newTab) {
    if (ws.singleTab && (newTab || (url && !canNavigate(ws, webOrigin(url))))) fail('single_tab_scope');
    const tab = newTab ? null : this.tab(ws, pageId);
    if (newTab) action = 'go';
    if (!['go', 'back', 'forward', 'reload'].includes(action) ||
        (action !== 'go' && url !== undefined)) fail('invalid_params');
    const origin = action === 'go' ? webOrigin(stringParam(url, 65536)) : null;
    if (newTab) {
      if (!ws.freeNavigation) ws.origins.add(origin);
      return this.open(ws, url, undefined, undefined, true);
    }
    const { controlGeneration } = await this.takePage(ws, pageId, false);
    return enqueueHuman(ws, tab, controlGeneration, async check => {
      if (tab) this.tab(ws, tab.id);
      // Only an explicitly typed address grants a new origin. Redirects and
      // subresources still pass through the existing workspace network rules.
      if (origin && !ws.freeNavigation) ws.origins.add(origin);
      try { return await navigatePage(ws, tab, action, url, check); }
      catch (error) {
        if (error.code) throw error;
        fail('navigation_failed');
      }
    });
  }

  async resumeVerifiedPage(ws,tab) {
    const ticket=ws.verificationReturn, native=tab.page.nativePage, documentId=tab.documentId;
    const current=()=> ticket && ws.verificationReturn===ticket && ws.mode==='human' &&
      ticket.generation===ws.generation && ticket.loaderId && ticket.loaderId===native?.mainLoaderId &&
      !ws.finishing && !ws.guardLost && !ws.securityChallenge && ws.pages.get(tab.id)===tab &&
      !tab.page.isClosed() && tab.documentId===documentId && ![...ws.pages.values()].some(t=>t.dialog);
    if (!current() || ticket.checking) return;
    const url=URL.parse(tab.page.url());
    if (!url || !canNavigate(ws, url.origin) || url.origin!==ticket.origin ||
        (ticket.provider==='google' && url.pathname!=='/search')) return;
    ticket.checking=true;
    // A successful main-document response must be followed by a quiet page.
    // Do not touch the verification page or resume over ongoing user input.
    const {executionContextId}=await native.send('Page.createIsolatedWorld',{
      frameId:native.mainFrameId,worldName:'open-browser-return'
    },{timeoutMs:1500});
    if (!current() || !executionContextId) return;
    const {result}=await native.send('Runtime.evaluate',{
      contextId:executionContextId,awaitPromise:true,returnByValue:true,
      expression:`new Promise(resolve=>{
        const stop = new AbortController();
        const done = ok => {stop.abort();resolve(ok)};
        for (const name of ['pointerdown','keydown','wheel','touchstart','input','scroll'])
          addEventListener(name,()=>done(false),{capture:true,passive:true,signal:stop.signal});
        setTimeout(()=>done(!navigator.userActivation.hasBeenActive &&
          !document.activeElement?.matches('input,textarea,[contenteditable]') &&
          ${ticket.provider==='google' ? "!!document.querySelector('#search,#rso')" : "true"}),1200);
      })`
    },{timeoutMs:4000});
    if (result?.value===true && current()) await this.returnToAgent(ws,ticket.generation);
  }

  handOff(ws, pageId, focus, expectedGeneration) {
    return handOff(this, ws, pageId, focus, expectedGeneration);
  }

  returnToAgent(ws, expectedGeneration) {
    return returnToAgent(this, ws, expectedGeneration);
  }

  async shutdown() {
    if (this.stopped) return;
    this.stopped = true;
    clearInterval(this.sweep);
    await Promise.all([...this.workspaces.values()].map(async ws => {
      await ws.finishing?.promise;
      if (this.workspaces.has(ws.id)) await closeWorkspace(this, ws, 'service_shutdown');
    }));
    if (this.protocol) await this.protocol.then(session => session.detach()).catch(() => {});
    await this.nativeAdapter?.close?.().catch(() => {});
    this.store.close();
  }
}
