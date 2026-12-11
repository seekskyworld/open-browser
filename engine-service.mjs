import { adoptTab, offerTab } from './tab-adoption.mjs';
import { close as closeWorkspace, finish, finishDigest, previewFinish, handOff, returnToAgent } from './workspace-lifecycle.mjs';
import { perform } from './action-execution.mjs';
import { ServiceError, allowedPageOrigin, clearFrameRefs, clearRefs, fail, publicError, redact, requirePageOrigin, stringParam, webOrigin, workspaceView } from './workspace-state.mjs';
import {workflowRequest,workflowOrigin,performWorkflow} from './site-workflow.mjs';
import { agentMethods, capabilityProfiles, limits } from './api-contract.mjs';
import {UploadGrants} from './uploads.mjs';
import {discardDialog, respondDialog} from './page-dialogs.mjs';
import { VisualPages, visualActions, validateVisualAction } from './visual-page.mjs';
import { createNativeCdpAdapter, installNativeNetworkPolicy } from './native-cdp-adapter.mjs';
import { profileId as serviceProfileId } from './paths.mjs';
import { WorkspaceDownloads } from './downloads.mjs';
import { WorkspaceScheduler } from './scheduler.mjs';
import { readDocumentSummary } from './page-observation.mjs';
import { blockedRequests, recordBlocked, rememberBlock } from './network-policy.mjs';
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

function observationMatch(ws, match) {
  if (!match) return {};
  return {match:{...match,candidates:match.candidates.map(({role,name,within})=>({
    role,name:redact(ws,name),...(within && {within:{role:within.role,name:redact(ws,within.name)}})
  }))}};
}

// The renderer receives only the overlap length. Locate complete secrets on
// the service side, then redact their intersection with the returned slice.
function observationText(ws,text,window) {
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
  return redactSensitiveText(clean);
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
  'listUploads', 'getOperation', 'diagnoseOperation', 'listOperations', 'listEvents', 'eventCursor',
  'waitForEvent', 'getRecoverySummary', 'exportWorkspaceHistory']);

const observationScopeKeys = Object.freeze(['name', 'region', 'locator', 'limit', 'frameControls', 'includeFrames', 'cursor']);

function observationScope(params = {}) {
  const scope = {};
  for (const key of observationScopeKeys) if (params[key] !== undefined) scope[key] = params[key];
  return scope;
}

export class BrowserService {
  constructor(browser, { concurrency = 4, lowMemoryMiB = Number(process.env.OPEN_BROWSER_LOW_MEMORY_MIB || 0), idleTimeoutMs = 30 * 60_000, sharedContext, groupTab, onActivity, onActionTarget,
    journalPath, tabRecovery, releaseTab, setInputGuard, withAgentInput, inputGuardMode, nativeAdapter, readOnlyObserver = readDocumentSummary } = {}) {
    if (!Number.isInteger(concurrency) || concurrency < 1 || concurrency > 16) fail('invalid_concurrency');
    if (!Number.isSafeInteger(idleTimeoutMs) || idleTimeoutMs <= 0) fail('invalid_idle_timeout');
    this.tabRecovery = tabRecovery;
    this.browser = browser;
    this.sharedContext = sharedContext;
    this.groupTab = groupTab;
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
    this.visual = new VisualPages(nativeAdapter);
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
        if (ws.mode === 'agent' && !ws.pending && !ws.finishing && ws.lastActiveAt <= cutoff &&
            !ws.credentialRequests.size && ![...ws.pages.values()].some(tab => tab.needsSubmissionReview))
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

  notifyNativeTarget(ws, tab, ref, documentId, controlGeneration, origin, actionKind = 'action') {
    if (!this.onActionTarget || !this.nativeAdapter?.targetBounds) return;
    const ticket = Symbol();
    tab.latestTarget = ticket;
    void this.nativeAdapter.targetBounds(tab, ref).then(box => {
      if (!box || tab.latestTarget !== ticket || ws.pages.get(tab.id) !== tab || tab.page.isClosed() ||
          ws.mode !== 'agent' || ws.generation !== controlGeneration || tab.documentId !== documentId ||
          allowedPageOrigin(ws, tab) !== origin) return;
      const target = {workspaceId:ws.id, pageId:tab.id, documentId, controlGeneration,
        x:box.x, y:box.y, origin};
      Object.defineProperty(target, 'actionKind', {value:actionKind, enumerable:false});
      this.onActionTarget(target);
    }).catch(() => {});
  }

  call(method, params = {}, clientId, actorId = clientId) {
    return this.actors.run(actorId, () => this.execute(method, params, clientId));
  }

  async execute(method, params, clientId) {
    if (this.stopped) fail('service_stopped');
    if (typeof clientId !== 'string' || !clientId) fail('unauthorized');
    if (!params || typeof params !== 'object' || Array.isArray(params)) fail('invalid_params');
    if (method === 'capabilities') return {version:1,contractVersion:2,packageVersion,runtime:'native-cdp',packaged:packagedRuntime,buildProfile,methods:agentMethods,capabilities:capabilityProfiles,limits,privacy:privacyCapabilities(),visual:{enabled:this.visual.enabled,actions:this.visual.enabled ? visualActions : []}};
    if(method==='runWorkflow') {
      params=workflowRequest(params);
      method='act';
    }
    if (method === 'createWorkspace') return this.create(params, clientId);
    if (method === 'open') return this.openWorkspace(params, clientId);
    if (method === 'listWorkspaces')
      return [...this.workspaces.values()].filter(ws => ws.owner === clientId).map(ws => workspaceView(ws));
    if (method === 'eventCursor') return this.store.cursor(clientId,params.workspaceId);
    if (method === 'waitForEvent') return this.store.waitForEvent(clientId,params);
    if (method === 'listEvents') return this.store.events(clientId, params.workspaceId, params.after, params.limit);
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
        return {pageId:id, ...(origin && {origin}), ...(disposition && {lastDisposition:disposition}),
          next:managed ? 'observe' : 'handle_unavailable',
          pageAvailability:ws ? (managed ? 'managed' : 'closed') : disposition === 'closed' ? 'closed' : 'unregistered',
          nextAction:managed ? (ws.mode === 'agent' ? 'reattachPage' : 'wait_for_agent_control') : 'request_tab_selection'
        };
      });
      return {
        workspaceId:params.workspaceId, mode:ws?.mode ?? 'unavailable', pages,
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
    if (method === 'diagnoseOperation') return this.store.diagnose(clientId, params.workspaceId, params.operationId);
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
      case 'offerCurrentTab': return offerTab(this, ws, params);
      case 'adoptCurrentTab': return adoptTab(this, ws, params);
      case 'canvasSnapshot': return this.enqueue(ws, async () => {
        const tab = this.tab(ws, params.pageId);
        const origin = requirePageOrigin(ws, tab), documentId = tab.documentId, controlGeneration = ws.generation;
        const nativeBridge = this.nativeAdapter?.canvasSnapshot
          ? await this.nativeAdapter.canvasSnapshot(tab, [origin]).catch(error => {
            if (!['native_cdp_unavailable','native_target_unavailable','target_closed','target_unavailable','cdp_error','evaluation_failed'].includes(error.code)) throw error;
            return null;
          }) : null;
        const data = nativeBridge;
        this.requireControl(ws, controlGeneration);
        if (!data || ws.pages.get(tab.id) !== tab || tab.documentId !== documentId || requirePageOrigin(ws, tab) !== origin)
          fail('stale_observation');
        for (const row of [...data.nodes, ...data.edges, ...data.messages, ...data.attachments]) {
          for (const field of ['id','label','text','source','target']) if (field in row) row[field] = redact(ws, row[field]);
        }
        if (data.adapter === 'unsupported') {
          data.semanticStatus = 'unsupported';
          let visualStatus = 'available';
          try { this.visual.authority(ws, tab, this.actors.getStore(), 'agent'); }
          catch (error) { visualStatus = error.code; }
          data.fallback = {dom:'observe', visualStatus, ...(visualStatus === 'available' && {visual:'captureVisual'}),
            ...(visualStatus === 'pixel_permission_required' && {grant:this.sharedContext && ws.owner === this.actors.getStore()
              ? 'extension_pixel_permission' : 'admin.setPixelPermission', origin})};
        } else {
          data.semanticStatus = 'available';
        }
        const snapshotVersion = createHash('sha256').update(JSON.stringify([documentId,controlGeneration,data])).digest('hex');
        return {workspaceId:ws.id,pageId:tab.id,documentId,controlGeneration,snapshotVersion,...data};
      }, {kind:'canvasSnapshot', pageId:params.pageId});
      case 'previewFinish': return previewFinish(this, ws, params.keepPageIds);
      case 'reattachPage': {
        this.tab(ws, params.pageId);
        if (params.waitMs && ws.mode !== 'agent') {
          ws.controlWaiters ??= new Set();
          if (ws.controlWaiters.size >= 32) fail('queue_full');
          await new Promise((resolve, reject) => {
            const resume = () => { clearTimeout(timer); ws.controlWaiters.delete(resume); resolve(); };
            const timer = setTimeout(() => { ws.controlWaiters.delete(resume); reject(new ServiceError('workspace_under_user_control')); }, params.waitMs);
            ws.controlWaiters.add(resume);
          });
        }
        return this.refreshBoundPage(ws, params.pageId);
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
        if (this.actors.getStore() !== 'desktop') this.requireControl(ws, ws.generation);
        return ws.downloads.cancel(params.downloadId);
      case 'keepDownload':
        if (this.actors.getStore() !== 'desktop') fail('forbidden');
        {
          const result = await ws.downloads.keep(params.downloadId);
          this.store.remember(ws.owner, ws.id, 'download', params.downloadId);
          this.store.remember(ws.owner, ws.id, 'output', result.output.id);
          return result;
        }
      case 'visualStatus': {
        const tab = ws.pages.get(params.pageId);
        const origin = tab && allowedPageOrigin(ws, tab);
        return {lastCapture:ws.lastVisualCapture || null, ...(origin && this.visual.enabled && {
          pagePermission:{origin, allow:this.visual.hasPermission(ws, ws.owner, origin), documentId:tab.documentId}
        })};
      }
      case 'setPagePixelPermission': {
        if (this.actors.getStore() !== 'desktop') fail('forbidden');
        const tab = this.tab(ws, params.pageId);
        if (ws.generation !== params.controlGeneration) fail('stale_control');
        if (tab.documentId !== params.documentId) fail('stale_document');
        if (requirePageOrigin(ws, tab) !== params.origin) fail('origin_denied');
        return this.visual.permission(ws, {principalId:ws.owner, origin:params.origin, allow:params.allow});
      }
      case 'grantOrigin': {
        if (ws.singleTab) fail('single_tab_scope');
        if (params.controlGeneration !== ws.generation || !['agent', 'human'].includes(ws.mode)) fail('stale_control');
        const origin = webOrigin(params.origin);
        if (origin !== params.origin || !['navigation', 'resource'].includes(params.scope)) fail('invalid_params');
        const key = params.scope + '\n' + origin;
        if (!ws.blockedOrigins.has(key)) fail('origin_not_requested');
        const origins = params.scope === 'resource' ? ws.resourceOrigins : ws.origins;
        if (origins.size >= 32 && !origins.has(origin)) fail('origin_limit');
        origins.add(origin);
        ws.blockedOrigins.delete(key);
        this.notify(ws);
        return { origin, scope: params.scope, granted: true };
      }
      case 'setPixelPermission': return this.visual.permission(ws,params);
      case 'captureVisual': return this.enqueue(ws, async () => {
        const frame=await this.visual.capture(ws,this.tab(ws,params.pageId),this.actors.getStore(),params,'agent');
        this.store.event(ws.owner,ws.id,'visual_capture','completed',null,null,frame);
        return frame;
      }, {kind:'captureVisual',pageId:params.pageId});
      case 'captureRemoteVisual': return this.visual.capture(ws,this.tab(ws,params.pageId),this.actors.getStore(),params,'human');
      case 'remoteVisualInput': return enqueueHuman(ws,params.controlGeneration,() =>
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
      case 'observeReadOnly': return this.enqueue(ws, () => this.observe(ws, this.tab(ws, params.pageId), params, true),
        { kind:'observe', pageId:params.pageId });
      case 'showPage':
        if (ws.mode !== 'human') fail('not_in_human_control');
        await this.tab(ws, params.pageId).page.bringToFront();
        return { workspaceId: ws.id, pageId: params.pageId };
      case 'openPage': return this.enqueue(ws, job => this.open(ws, params.url, job), { kind: 'openPage' });
      case 'observe': return this.enqueue(ws, () => this.observe(ws, this.tab(ws, params.pageId), params),
        { kind: 'observe', pageId: params.pageId });
      case 'observeAndAct': return this.observeAndAct(ws, params);
      case 'act': return this.act(ws, params);
      case 'setCredential': return this.setCredential(ws, params);
      case 'resolveCredential': {
        const request = ws.credentialRequests.get(params.pageId);
        if (!request || ws.mode !== 'agent' || ws.generation !== params.controlGeneration ||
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
          if (ws.mode === 'agent' && tab?.dialog?.info.operationId === op.receipt.operationId) discardDialog(tab);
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
      case 'handOff':
      case 'takeControl': return this.handOff(ws, params.pageId, true, params.controlGeneration);
      case 'returnToAgent': {
        if (params.pageId !== undefined) this.tab(ws, params.pageId);
        const state = await this.returnToAgent(ws, params.controlGeneration);
        if (params.pageId === undefined) return state;
        try {
          const observation = await this.refreshBoundPage(ws, params.pageId);
          return {...workspaceView(ws), observation};
        } catch (error) {
          // Control already changed. Report a page-specific failure separately
          // so the caller can recover without replaying the handoff.
          return {...workspaceView(ws), pageError:{pageId:params.pageId,code:publicError(error)}};
        }
      }
      case 'closeWorkspace':
        if (ws.mode !== 'agent') fail('workspace_under_user_control');
        await closeWorkspace(this, ws);
        return { workspaceId: ws.id, closed: true };
      default: fail('unknown_method');
    }
  }

  async create({ profileId, name = '', agentName = 'Agent', allowedOrigins = [], resourceOrigins = [], networkMode = 'strict' }, owner, workspaceId = randomUUID()) {
    if (profileId !== undefined && profileId !== serviceProfileId) fail('profile_mismatch');
    if (typeof name !== 'string' || !name.trim()) fail('task_name_required');
    if (name.length > 120 || !Array.isArray(allowedOrigins)
        || allowedOrigins.length > 32) fail('invalid_params');
    if (typeof agentName !== 'string' || [...agentName].length > 80) fail('invalid_params');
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
      const ws = { id: workspaceId, owner, name, agentName: displayName, context, browserContextId, origins, networkMode, mode: 'agent',
        resourceOrigins: resources, blockedOrigins: new Map(), inputGuardMode: this.inputGuardMode || (this.sharedContext ? 'unavailable' : 'not_required'), generation: randomUUID(), control: new AbortController(), pages: new Map(), operations: new Map(), credentials: new Map(),
        tail: Promise.resolve(), lanes: new Map(), pending: 0, handoff: null, lastActiveAt: Date.now(),
        inputTail: Promise.resolve(), inputPending: 0,
        popupTasks: new Set(), jobs: new Set(), recent: null, credentialRequests: new Map() };
      ws.uploads = new UploadGrants();
      ws.downloads = new WorkspaceDownloads(ws, this.outputs, {
        onRejected: ({ pageId, resourceId, origin, reason }) => {
          const tab = ws.pages.get(pageId);
          recordBlocked(tab?.page, origin, 'download', reason);
          const parsed = URL.parse(origin);
          if (parsed && ['http:', 'https:'].includes(parsed.protocol))
            rememberBlock(ws, parsed.origin, 'navigation', 'download', reason);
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

  async openWorkspace({ url, allowedOrigins = [], ...params }, owner) {
    const targetOrigin = webOrigin(url);
    if (!Array.isArray(allowedOrigins) || allowedOrigins.length > 32) fail('invalid_params');
    const origins = [...new Set([targetOrigin, ...allowedOrigins])];
    const created = await this.create({ ...params, allowedOrigins: origins, networkMode: 'browser' }, owner);
    const ws = this.workspaces.get(created.workspaceId);
    if (!ws) fail('workspace_unavailable');
    try {
      return await this.enqueue(ws, job => this.open(ws, url, job), {kind:'openPage'});
    } catch (error) {
      // A takeover can happen while the first page is being opened. The
      // workspace and any opened tab then belong to the person taking control.
      if (ws.mode === 'agent' && !ws.finishing) await closeWorkspace(this, ws, 'open_failed').catch(() => {});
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
        return { context, browserContextId: added[0] };
      } catch (error) {
        await context.close().catch(() => {});
        throw error;
      }
    });
    this.creatingContext = allocation.then(() => {}, () => {});
    return allocation;
  }

  refreshBoundPage(ws, pageId) {
    return this.enqueue(ws, async () => {
      const tab = this.tab(ws, pageId);
      if (this.groupTab && tab.syncedGeneration !== ws.generation) await this.syncTab(ws, tab);
      if (tab.dialog) fail('dialog_pending');
      return this.observe(ws, tab);
    }, {kind:'observe', pageId});
  }

  async syncTab(ws, tab) {
    if (!this.groupTab) return;
    const generation = ws.generation;
    try { await this.groupTab(tab.page, ws.id, ws.name, ws.mode, ws.agentName, tab.id, generation, !!ws.singleTab); }
    catch { fail('sync_pending'); }
    if (ws.pages.get(tab.id) === tab && ws.generation === generation) {
      tab.syncedGeneration = generation;
      tab.syncRevision = (tab.syncRevision || 0) + 1;
      tab.lastSyncedAt = Date.now();
      this.notify(ws);
    }
  }

  register(ws, page, pageId = randomUUID()) {
    ws.everRegistered = true;
    const existing = [...ws.pages.values()].find(tab => tab.page === page);
    if (existing) return existing;
    const tab = { id: pageId, page, nativePage: page.nativePage, lastOrigin: URL.parse(page.url())?.origin, documentId: randomUUID(), cursors:new Map(), frameRevision:0, title: '', documentInfo: undefined,
      heldKeys: new Set(), heldButtons: new Set(), consoleEntries: [], consoleSequence: 0 };
    tab.extensionSync = !!this.groupTab;
    ws.securityChallenge = null;
    this.store.remember(ws.owner, ws.id, 'page', tab.id, {origin: ws.singleTab ? allowedPageOrigin(ws, tab) : null});
    ws.pages.set(tab.id, tab);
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
      ws.securityChallenge = null;
      tab.documentId = randomUUID();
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
    const loaded = () => { void refreshTitle(ws, tab); };
    const response = async response => {
      try {
        if (response.request().resourceType() !== 'document') return;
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
        ws.securityChallenge = { provider: 'cloudflare', origin: url.origin,
          status: response.status(), detectedAt: Date.now() };
        this.store.event(ws.owner, ws.id, 'security', 'human_verification_required', null, null, {pageId:tab.id});
        this.notify(ws);
      } catch { /* A closing page cannot change the workspace state. */ }
    };
    const closed = () => {
      // Mark the tab before asynchronous cleanup starts. A console attach can
      // be in flight while a target is closing. Its completion must not leave
      // a listener attached to the adapter connection after unregister.
      tab.consoleClosing = true;
      // A native Target.targetDestroyed event may be delivered after the
      // service has begun shutdown. ReceiptStore is closed only after the
      // engine shutdown path, so skip late persistence safely.
      if (!this.stopped) this.store.pageDisposition(ws.owner, ws.id, tab.id, page.isClosed() ? 'closed' : 'released');
      releaseDialogs();
      tab.actionNavigationCleanup?.();
      tab.actionNavigationCleanup = undefined;
      void tab.summarySession?.detach().catch(() => {});
      clearRefs(tab);
      tab.nativeRefs?.clear();
      tab.nativePage = undefined;
      void tab.consoleDetach?.().catch?.(() => {});
      tab.consoleDetach = undefined;
      void tab.nativeDownloadTracker?.close().catch(() => {});
      tab.nativeDownloadTracker = undefined;
      ws.pages.delete(tab.id);
      ws.credentialRequests.delete(tab.id);
      this.notify(ws);
    };
    const downloaded = artifact => {
      const resourceId=ws.downloads.receive(tab.id,artifact);
      if (!resourceId) return;
      const op=[...ws.jobs].find(job=>job.pageId===tab.id && job.dispatched);
      this.store.event(ws.owner,ws.id,'download','receiving',op?.receipt.operationId,null,{pageId:tab.id,resourceId});
    };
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
      void tab.nativeDownloadTracker?.close().catch(() => {});
      tab.nativeDownloadTracker = undefined;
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
        const pageOrigin = allowedPageOrigin(ws, tab);
        let sourceOrigin = entry?.origin;
        if (!sourceOrigin) {
          try { sourceOrigin = entry?.location?.url ? new URL(entry.location.url).origin : ''; }
          catch { sourceOrigin = ''; }
        }
        // Runtime events are emitted for every frame in a target. Keep only
        // sources explicitly allowed by this workspace. An unknown source is
        // dropped rather than being attributed to the top-level document.
        if (this.stopped || ws.pages.get(tab.id) !== tab || tab.page.isClosed() ||
            !pageOrigin || !sourceOrigin || !ws.origins.has(sourceOrigin)) return;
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
    requirePageOrigin(ws, tab);
    // Adoption and service restart can finish page registration before the
    // native Runtime subscription is ready. A read retries the attach so the
    // caller does not need to know which lifecycle phase won the race.
    await this.attachConsole(ws, tab);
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

  requireControl(ws, generation) {
    if (ws.finishing) fail('workspace_finishing');
    if (ws.securityChallenge) fail('human_verification_required');
    if (ws.mode !== 'agent') fail('workspace_under_user_control');
    if (ws.generation !== generation) fail('stale_control');
  }

  enqueue(ws, work, job) {
    this.requireControl(ws, ws.generation);
    if (ws.pending >= 128 || this.pending >= 512) fail('queue_full');
    const generation = ws.generation;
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
    const signal = ws.control.signal;
    // Only operations targeting the same page depend on each other. Ownership
    // changes still drain the aggregate of all lanes before enabling input.
    const lane = job?.pageId || (job?.kind === 'openPage' ? Symbol() : 'workspace');
    const previous = ws.lanes.get(lane) || Promise.resolve();
    const result = previous.then(() => this.slots.run(ws.id, async () => {
      if (job?.receipt.state === 'cancelled') return;
      this.requireControl(ws, generation);
      if (job?.deadline !== undefined && Date.now() >= job.deadline) fail('run_timeout');
      if (job?.receipt.state === 'queued') {
        job.receipt.state = 'running';
        job.receipt.phase = 'running';
        if (job.digest) this.store.save(ws.owner, ws.id, job.digest, job.receipt);
      }
      this.notify(ws);
      const value = await work(job);
      if (job?.deadline !== undefined && Date.now() >= job.deadline) fail('run_timeout');
      this.requireControl(ws, generation);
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
      this.requireControl(ws,lease.generation);
      if (lease.op.cancel || ws.pages.get(opener.id)!==opener || opener.documentId!==lease.documentId ||
          allowedPageOrigin(ws,opener)!==lease.origin) fail('stale_document');
    };
    check();
    let child;
    child=await this.open(ws,url,undefined,{opener,lease,check});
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

  async open(ws, url, job, popup) {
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
    if (!ws.origins.has(origin)) {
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
    try {
      [page] = await Promise.all([
        ws.context.waitForEvent('page', { predicate: candidate => candidate.url() === marker, timeout: 5000 }),
        protocol.send('Target.createTarget', {
          url: marker, browserContextId: ws.browserContextId, background: true, focus: false,
        }).then(target => { targetId = target.targetId; }),
      ]);
    } catch {
      if (targetId) await protocol.send('Target.closeTarget', { targetId }).catch(() => {});
      fail('background_page_unavailable');
    }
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
          }, session, {origins:ws.origins, resourceOrigins:ws.resourceOrigins, browserContextId: ws.browserContextId});
      } else if (this.nativeAdapter && page.nativePage) {
        networkRelease = ws.networkMode === 'browser' ? async () => {} : await this.nativeAdapter.installNetworkPolicy({targetId, page}, {origins:ws.origins, resourceOrigins:ws.resourceOrigins, browserContextId: ws.browserContextId,
          onBlocked:(origin, scope, resourceType, reason) => { rememberBlock(ws, origin, scope, resourceType, reason); this.notify(ws); }});
      }
      if (ws.mode === 'closed') fail('workspace_closed');
      const tab = this.register(ws, page);
      tab.targetId = targetId;
      tab.createdByAgent = true;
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
        task.then(()=>ws.popupTasks.delete(task),()=>ws.popupTasks.delete(task));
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
          if (!op || tab.dialog || ws.mode !== 'agent' || !ws.origins.has(origin)) {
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
      if (this.sharedContext) await this.syncTab(ws, tab);
      // Register the tab with the extension before attaching the fallback
      // capture layer so its debugger state is established first.
      if (ws.mode === 'agent') await this.setInputGuard?.(ws, tab, true);
      if (popup) {
        // Recheck immediately before navigation. A handoff may arrive while
        // the target is being prepared.
        popup.check();
      }
      try {
        popup?.check();
        if (!this.nativeAdapter?.navigate || !tab.targetId) fail('native_cdp_required');
        await this.nativeAdapter.navigate(tab, url, {timeoutMs:15000, allowedOrigins:[...ws.origins]});
        popup?.check();
      } finally { /* Native CDP owns navigation and request policy. */ }
      await refreshTitle(ws, tab);
      return { workspaceId: ws.id, pageId: tab.id };
    } catch (error) {
      await protocol.send('Target.closeTarget', { targetId }).catch(() => {});
      if (error.code === 'navigation_timeout') fail('navigation_failed');
      if (error.code) throw error;
      fail('navigation_failed');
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
      const resourceId = ws.downloads.receiveNative(tab.id, item);
      if (!resourceId) return;
      const op = [...ws.jobs].find(job => job.pageId === tab.id && job.dispatched);
      this.store.event(ws.owner, ws.id, 'download', 'receiving', op?.receipt.operationId, null, {pageId:tab.id, resourceId});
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
    const generation = ws.generation;
    this.requireControl(ws, generation);
    const origin = requirePageOrigin(ws, tab);
    const padding = Math.max(0, ...Array.from(ws.credentials.values(), value => value.length - 1));
    if (!this.nativeAdapter?.readText) fail('native_cdp_required');
    const result = await this.nativeAdapter.readText(tab, [origin], {textOnly:true, padding});
    this.requireControl(ws, generation);
    if (!result || documentId !== tab.documentId || ws.pages.get(tab.id) !== tab || tab.page.isClosed() ||
        requirePageOrigin(ws,tab) !== origin) fail('stale_observation');
    return { workspaceId: ws.id, pageId: tab.id, observationId: randomUUID(), documentId, controlGeneration: generation,
      text: observationText(ws, result.text, result.textWindowInfo) };
  }

  observationRequest(tab,ws,params,readOnly) {
    const actor=this.actors.getStore();
    if(params.cursor!==undefined) {
      if(typeof params.cursor!=='string' || Object.keys(params).some(k=>!['workspaceId','pageId','cursor'].includes(k))) fail('invalid_params');
      const entry=tab.cursors.get(params.cursor);
      if(!entry || entry.actor!==actor || entry.readOnly!==readOnly || entry.expires<Date.now() ||
          entry.generation!==ws.generation || entry.documentId!==tab.documentId ||
          (entry.request.frameControls && entry.frameRevision!==tab.frameRevision)) fail('stale_cursor');
      return entry.request;
    }
    const {name,region,locator,limit=180,frameControls=false,includeFrames=false}=params;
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
    return {name,region,locator,limit,frameControls,includeFrames};
  }

  continuation(tab,ws,readOnly,request,mainNext,frameNext) {
    if(!mainNext && !frameNext?.size) return {truncated:false};
    const nextCursor=randomUUID();
    for(const [key,entry] of tab.cursors) if(entry.expires<Date.now()) tab.cursors.delete(key);
    if(tab.cursors.size>=64) tab.cursors.delete(tab.cursors.keys().next().value);
    tab.cursors.set(nextCursor,{actor:this.actors.getStore(),readOnly,generation:ws.generation,documentId:tab.documentId,
      frameRevision:tab.frameRevision,expires:Date.now()+60_000,request:{...request,...(mainNext ?? {elementOffset:null,textOffset:null}),frameOffsets:frameNext}});
    return {truncated:true,nextCursor};
  }

  async observe(ws, tab, params = {}, readOnly = false) {
    const request=this.observationRequest(tab,ws,params,readOnly);
    const {includeFrames,frameControls,...options}=request;
    options.padding=Math.max(0,...Array.from(ws.credentials.values(),v=>v.length-1));
    requirePageOrigin(ws,tab);
    const documentId=tab.documentId,controlGeneration=ws.generation,frameRevision=tab.frameRevision;
    const check=()=>{
      this.requireControl(ws,controlGeneration);
      requirePageOrigin(ws,tab);
      if(tab.documentId!==documentId || ws.pages.get(tab.id)!==tab || tab.page.isClosed() ||
          (frameControls && tab.frameRevision!==frameRevision)) fail('stale_observation');
    };
    const nativeFrameResult = (frameControls || includeFrames)
      ? await this.nativeAdapter.observeFrames(tab, [...ws.origins], {...options, frameControls}, tab.lastFrameObservation?.frames)
      : null;
    const frameResult = nativeFrameResult;
    const frames = frameResult?.frames;
    if (readOnly) {
      const publicFrames = frames?.map(({elements, frameId, documentId: frameDocumentId, ...frame}) =>
        frameControls
          ? {...frame, frameId, documentId: frameDocumentId, elements: (elements || []).map(({ref, ...element}) => element)}
          : frame);
      const {text,details,match,foreground,next,textWindowInfo}=await this.readOnlyObserver(tab,[...ws.origins],options);
      check();
      return { workspaceId: ws.id, pageId: tab.id, observationId: randomUUID(), documentId, controlGeneration, text:observationText(ws,text,textWindowInfo),
        elements:details.map(({role,name,options,...state})=>({role,name:redact(ws,name),...state})),
        ...(foreground && {foreground:{...foreground,name:redact(ws,foreground.name)}}), ...observationMatch(ws,match), ...this.continuation(tab,ws,true,request,next,frameResult?.next),
        ...(publicFrames && {frames:publicFrames}), ...(documentStatus(tab) && {document:documentStatus(tab)}), blockedRequests: blockedRequests(tab.page) };
    }
    // Native CDP owns the semantic snapshot and reference registry for every
    // actionable observation. Visual capture remains a separate permissioned
    // CDP capability.
    if (this.nativeAdapter?.observeControls && !frameControls && !includeFrames) {
      const previous = tab.lastObservation?.documentId === documentId ? tab.lastObservation.elements : [];
      const summary = await this.nativeAdapter.observeControls(tab, [...ws.origins], options, previous);
      check();
      const elements = (summary.elements || []).map(({role, name, ref, options: choices, ...state}) => ({
        ref, role, name: redact(ws, name), ...state,
        ...(choices && {options: choices.map(option => ({value: redact(ws, option.value), label: redact(ws, option.label)}))}),
      }));
      tab.nativeElements = new Map(elements.map(element => [element.ref, element]));
      tab.nativeRefActors = new Map(elements.filter(element => element.ref).map(element => [element.ref, this.actors.getStore()]));
      clearFrameRefs(tab);
      tab.strictLocator = options.locator;
      tab.lastObservation = {observationId: randomUUID(), documentId, controlGeneration,
        text: observationText(ws, summary.text, summary.textWindowInfo), elements};
      return {workspaceId: ws.id, pageId: tab.id, ...tab.lastObservation,
        ...(summary.foreground && {foreground:{...summary.foreground,name:redact(ws,summary.foreground.name)}}),
        ...observationMatch(ws, summary.match), ...this.continuation(tab, ws, false, request, summary.next),
        ...(documentStatus(tab) && {document:documentStatus(tab)}), blockedRequests: blockedRequests(tab.page)};
    }
    if (nativeFrameResult && !readOnly) {
      // A frame observation still has a main-document scope. Keep the main
      // document in the same native snapshot so callers do not lose its text
      // and controls merely by asking for frame controls. This also gives
      // actions a single generation and native ref registry for both scopes.
      const previous = tab.lastObservation?.documentId === documentId ? tab.lastObservation.elements : [];
      const mainSummary = await this.nativeAdapter.observeControls(tab, [...ws.origins], options, previous);
      check();
      const elements = (mainSummary.elements || []).map(({role, name, ref, options: choices, ...state}) => ({
        ref, role, name: redact(ws, name), ...state,
        ...(choices && {options: choices.map(option => ({value: redact(ws, option.value), label: redact(ws, option.label)}))}),
      }));
      const observedFrames = (nativeFrameResult.frames || []).map(frame => ({
        ...frame,
        elements: (frame.elements || []).map(({role, name, ref, options: choices, ...state}) => ({
          ref, role, name: redact(ws, name), ...state,
          ...(choices && {options: choices.map(option => ({value: redact(ws, option.value), label: redact(ws, option.label)}))}),
        })),
      }));
      const publishedFrames = frameControls ? observedFrames : observedFrames.map(({frameId, documentId: frameDocumentId, elements, ...frame}) => frame);
      // observeFrames populates the native frame registry. clearFrameRefs
      // intentionally empties the current maps, so snapshot them before
      // clearing the previous observation instead of restoring an empty map.
      const frameNativeRefs = new Map(tab.nativeFrameRefs || []);
      const frameNativeOrigins = new Map(tab.nativeFrameRefOrigins || []);
      const frameNativePages = new Map(tab.nativeFramePages || []);
      const frameNativeRefActors = new Map();
      for (const frame of observedFrames) for (const element of frame.elements || []) if (element.ref) frameNativeRefActors.set(element.ref, this.actors.getStore());
      const frameNativeDocumentGenerations = new Map(tab.nativeFrameDocumentGenerations || []);
      tab.nativeElements = new Map(elements.map(element => [element.ref, element]));
      clearFrameRefs(tab);
      tab.nativeFrameRefs = frameNativeRefs || new Map();
      tab.nativeFrameRefOrigins = frameNativeOrigins || new Map();
      tab.nativeFramePages = frameNativePages;
      tab.nativeFrameRefActors = frameNativeRefActors;
      tab.nativeFrameDocumentGenerations = frameNativeDocumentGenerations;
      tab.lastFrameObservation = {frames: observedFrames};
      tab.strictLocator = options.locator;
      tab.lastObservation = {observationId: randomUUID(), documentId, controlGeneration,
        text: observationText(ws, mainSummary.text, mainSummary.textWindowInfo), elements};
      return {workspaceId: ws.id, pageId: tab.id, ...tab.lastObservation,
        ...(mainSummary.foreground && {foreground:{...mainSummary.foreground,name:redact(ws,mainSummary.foreground.name)}}),
        ...observationMatch(ws, mainSummary.match),
        ...(publishedFrames.length && {frames: publishedFrames}),
        ...this.continuation(tab, ws, false, request, mainSummary.next, frameResult?.next),
        ...(documentStatus(tab) && {document:documentStatus(tab)}), blockedRequests: blockedRequests(tab.page)};
    }
    fail('native_observation_required');
  }

  async observeAndAct(ws, params) {
    const tab = this.tab(ws, params.pageId);
    const { workspaceId, pageId, operationId, actions, timeoutMs, observeAfter, waitMs,
      documentId, controlGeneration, ...observeParams } = params;
    if (workspaceId !== ws.id || documentId !== undefined || controlGeneration !== undefined)
      fail('invalid_params');
    const observation = await this.enqueue(ws, () => this.observe(ws, tab, observeParams),
      { kind: 'observe', pageId: tab.id });
    const receipt = this.act(ws, { workspaceId: ws.id, pageId: tab.id, operationId,
      documentId: observation.documentId, controlGeneration: observation.controlGeneration,
      actions, timeoutMs, observeAfter, observationOptions: observationScope(observeParams) }, observation);
    const op = ws.operations.get(operationId);
    return { observation, receipt:waitMs && op ? await this.waitReceipt(ws, op, waitMs) : receipt };
  }

  actionDigest(params) {
    const {pageId,documentId,controlGeneration,actions,observeAfter,timeoutMs}=params;
    if(params[workflowOrigin]) return createHash('sha256').update(JSON.stringify(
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
        continue;
      }
      if (action?.kind === 'wait') {
        if ([action.text, action.url, action.element, action.absent, action.navigation].filter(value => value !== undefined).length !== 1) fail('invalid_actions');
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
    this.requireControl(ws, controlGeneration);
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
    const detail = tab?.actionObstruction;
    if (result.error === 'target_obscured' && detail?.operationId === result.operationId && ws.mode === 'agent' &&
        detail.controlGeneration === ws.generation && detail.documentId === tab.documentId &&
        detail.origin === allowedPageOrigin(ws,tab)) result.obstruction = detail.obstruction;
    const recent = tab?.actionObservation;
    if (recent?.operationId === op.receipt.operationId && ws.mode === 'agent' &&
        recent.generation === ws.generation && recent.documentId === tab.documentId && allowedPageOrigin(ws, tab))
      Object.assign(result, recent.payload);
    return result;
  }

  async desktopNavigate(ws, { pageId, action, url }, newTab) {
    if (ws.singleTab && (newTab || (url && !ws.origins.has(webOrigin(url))))) fail('single_tab_scope');
    const tab = newTab ? null : this.tab(ws, pageId);
    if (newTab) action = 'go';
    if (!['go', 'back', 'forward', 'reload'].includes(action) ||
        (action !== 'go' && url !== undefined)) fail('invalid_params');
    const origin = action === 'go' ? webOrigin(stringParam(url, 65536)) : null;
    const { controlGeneration } = await this.handOff(ws, pageId, false);
    return enqueueHuman(ws, controlGeneration, async check => {
      if (tab) this.tab(ws, tab.id);
      // Only an explicitly typed address grants a new origin. Redirects and
      // subresources still pass through the existing workspace network rules.
      if (origin) ws.origins.add(origin);
      if (newTab) return this.open(ws, url);
      try { return await navigatePage(ws, tab, action, url, check); }
      catch (error) {
        if (error.code) throw error;
        fail('navigation_failed');
      }
    });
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
