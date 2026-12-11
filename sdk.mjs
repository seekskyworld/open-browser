import { t } from "./i18n.mjs";
import { readFile } from 'node:fs/promises';
import { Agent, request } from 'node:http';
import { randomUUID } from 'node:crypto';
import { pathsForProfile, profileId } from './paths.mjs';
import { parameterDetails } from './error-envelope.mjs';

import { agentMethods, limits } from './api-contract.mjs';
export { agentMethods };

/**
 * A short, machine-readable hint for the next safe operation after a common
 * service error. The hint never replaces the server error message.
 */
export const recoveryHints = Object.freeze({
  SERVICE_UNAVAILABLE: t("The request did not reach the service. Start Open Browser and check the local connection credentials before retrying."),
  RESPONSE_LOST: t("After creating a task, check listWorkspaces. For an existing workspace, check getWorkspace. If there is an operationId, check getOperation. You can repeat reads."),
  TASK_NAME_REQUIRED: t("Give createWorkspace or open a clear, non-empty name, then create the task again."),
  REQUEST_TIMEOUT: t("Check getOperation or diagnoseOperation with the same operationId before continuing."),
  stale_ref: t("Observe the page again and use the new ref for your action."),
  stale_document: t("Observe the current page again before acting."),
  stale_control: t("Call observe again for the current controlGeneration."),
  stale_observation: t("Observe the current page again to get its new document ID."),
  target_obscured: t("Check the receipt's obstruction and the foreground dialog in the current observation. Wait for it to clear before acting."),
  pixel_permission_required: t("Ask the user to allow screenshots for the task owner in the tab extension. An administrator can grant a delegated client access by principalId and origin."),
  stale_visual_frame: t("Capture the stable target region again and act before the new frame expires."),
  target_ambiguous: t("Narrow the target with the observe locator or within."),
  target_missing: t("Observe again and verify the page state or target name."),
  navigation_failed: t("Observe the current page and its URL before retrying navigation."),
  origin_denied: t("Check blockedOrigins. Once in control, grant the required origin with grantOrigin."),
  profile_mismatch: t("Switch to the Open Browser profile that owns the tab."),
  adoption_expired: t("Ask the user to authorize the original tab again, then redeem the authorization with the selected workspaceId."),
  adoption_page_changed: t("Ask the user to check the tab and site, then authorize the page again."),
  adoption_requires_empty_workspace: t("Create a new, named, empty workspace and select the tab again."),
  adoption_requires_private_workspace: t("Create a private workspace for this agent and authorize the tab again."),
  sync_pending: t("The extension has not confirmed the page yet. Read getWorkspace and retry reattachPage."),
  single_tab_scope: t("This grant covers the selected tab and its site. Authorize any other page separately."),
  page_not_found: t("Check the original page with getRecoverySummary. Ask the user to select the tab again if needed."),
  workspace_not_found: t("Check profileId. After a restart, read getRecoverySummary and ask the user to authorize the original tab if needed."),
  finish_preview_changed: t("Wait for the current operation to finish, then run previewFinish again."),
  input_guard_unavailable: t("Check whether the development Chromium build includes the native managed input guard."),
  workspace_under_user_control: t("Call reattachPage with the original page handle and waitMs to wait for control and a fresh observation."),
  outcome_unknown: t("Check getOperation or diagnoseOperation and verify the site before retrying."),
  inspect_before_retry: t("Check whether the site already applied the action before submitting a new operationId."),
  run_timeout: t("The operation timed out. Query the receipt with the same operationId and check the site before continuing."),
  invalid_params: t("Run --schema or read capabilities for the accepted parameters."),
});

export class OpenBrowserError extends Error {
  constructor(code, message, details, nextAction) {
    super(message);
    this.name = 'OpenBrowserError';
    this.code = code;
    this.details = details;
    this.nextAction = nextAction || recoveryHints[code];
  }
}

const unavailable = () => new OpenBrowserError('SERVICE_UNAVAILABLE', t("Start the local Open Browser service."));
const responseLost = () => new OpenBrowserError('RESPONSE_LOST', t("The connection closed before a response arrived. Check the request outcome."));

export class OpenBrowserClient {
  #waitAgent;
  #lifetime = new AbortController();

  constructor(options = {}) {
    const selected = pathsForProfile(options.profileId ?? profileId);
    this.socketPath = options.socketPath ?? selected.socketPath;
    this.tokenPath = options.tokenPath ?? process.env.OPEN_BROWSER_CLIENT_TOKEN_FILE ?? selected.tokenPath;
    this.agent = options.agent ?? new Agent({ keepAlive: true, maxSockets: 4 });
    this.#waitAgent = options.agent ?? new Agent({ keepAlive: true, maxSockets: 4 });
    const codex = process.env.CODEX_THREAD_ID || process.env.CODEX_SESSION_ID;
    this.agentName = options.agentName ?? (process.env.OPEN_BROWSER_AGENT_NAME?.trim() ||
      (codex ? 'Codex' : options.fallbackName ?? 'SDK'));
  }

  async call(method, params = {}, {signal} = {}) {
    if (!agentMethods.includes(method))
      throw new OpenBrowserError('UNKNOWN_METHOD', t("Unknown agent API method."));
    if (!params || typeof params !== 'object' || Array.isArray(params))
      throw new OpenBrowserError('INVALID_PARAMS', t("Parameters must be a JSON object."),
        parameterDetails('$', 'must be a JSON object'));
    if (['createWorkspace', 'open'].includes(method) &&
        (typeof params.name !== 'string' || !params.name.trim()))
      throw new OpenBrowserError('TASK_NAME_REQUIRED', t("Supply a non-empty task name when creating an agent workspace."),
        parameterDetails('$.name', 'must be a non-empty string', {
          type: 'object', required: ['name'], properties: { name: { type: 'string' } },
        }));
    if (['createWorkspace','open'].includes(method) && params.agentName === undefined)
      params = { ...params, agentName: this.agentName };
    // A pending receipt, event or handoff can require another client call to finish.
    const pool = method === 'waitForEvent' || params.waitMs > 0 ? this.#waitAgent : this.agent;
    const lifetime = this.#lifetime.signal;
    return localRequest(this.socketPath, this.tokenPath, '/v1/call', method, params, pool,
      signal ? AbortSignal.any([signal, lifetime]) : lifetime);
  }
  async capabilities(options) {
    try { return await this.call('capabilities', {}, options); }
    catch(error) {
      if (['UNKNOWN_METHOD','unknown_method','forbidden'].includes(error.code)) return {version:0,visual:{enabled:false,actions:[]}};
      throw error;
    }
  }
  captureVisual(page, options = {}) { return this.call('captureVisual',{...options,...page}); }
  respondDialog(page, response) { return this.call('respondDialog',{...response,...page}); }
  listUploads(workspaceId) { return this.call('listUploads',{workspaceId}); }
  listDownloads(workspaceId) { return this.call('listDownloads', {workspaceId}); }
  listConsole(page, options = {}) { return this.call('listConsole', { ...options, ...page }); }
  listOutputs(workspaceId) { return this.call('listOutputs', {workspaceId}); }
  readOutput(workspaceId, outputId, options = {}) { return this.call('readOutput', { ...options, workspaceId, outputId }); }
  cancelDownload(workspaceId, downloadId) { return this.call('cancelDownload', {workspaceId, downloadId}); }
  eventCursor(workspaceId) { return this.call('eventCursor',{workspaceId}); }
  waitForEvent(page,options) { return this.call('waitForEvent',{...options,...page}); }
  listEvents(workspaceId, options = {}) { return this.call('listEvents', { ...options, workspaceId }); }
  getRecoverySummary(workspaceId, options = {}) { return this.call('getRecoverySummary', { ...options, workspaceId }); }
  listOperations(workspaceId, options = {}) { return this.call('listOperations', { ...options, workspaceId }); }
  exportWorkspaceHistory(workspaceId, options = {}) {
    return this.call('exportWorkspaceHistory', { ...options, workspaceId });
  }
  finishWorkspace(workspaceId, keepPageIds, operationId, previewId) {
    return this.call('finishWorkspace', {workspaceId, keepPageIds, operationId, previewId});
  }

  /** Finish a workspace with a fresh idempotency key generated by the SDK. */
  finish(workspaceId, keepPageIds = []) {
    return this.finishWorkspace(workspaceId, keepPageIds, randomUUID());
  }

  createWorkspace(params = {}) { return this.call('createWorkspace', params); }
  open(params = {}) { return this.call('open', params); }
  grantOrigin(params) { return this.call('grantOrigin', params); }
  listWorkspaces() { return this.call('listWorkspaces'); }
  getWorkspace(workspaceId) { return this.call('getWorkspace', { workspaceId }); }
  openPage(workspaceId, url) { return this.call('openPage', { workspaceId, url }); }
  canvasSnapshot(page) { return this.call('canvasSnapshot', page); }
  adoptCurrentTab(workspaceId, adoptionToken) { return this.call('adoptCurrentTab', {workspaceId, adoptionToken}); }
  reattachPage(page, options = {}) { return this.call('reattachPage', {...options, ...page}); }
  previewFinish(workspaceId, keepPageIds = []) { return this.call('previewFinish', {workspaceId, keepPageIds}); }
  observe(page) { return this.call('observe', page); }
  observeAndAct(page, request = {}) {
    const { actions, observeAfter, timeoutMs, operationId = randomUUID(), ...observeOptions } = request;
    if (!Array.isArray(actions) || actions.length === 0)
      return Promise.reject(new OpenBrowserError('INVALID_PARAMS', t("observeAndAct requires at least one action."),
        parameterDetails('$.actions', 'must contain at least one action', {
          type: 'object', required: ['actions'], properties: {
            actions: { type: 'array', minItems: 1, items: { type: 'object', required: ['kind'] } },
          },
        })));
    return this.call('observeAndAct', {
      ...page, ...observeOptions, actions, observeAfter, timeoutMs, operationId,
    });
  }
  /** Open one URL and immediately return its first observation. */
  async openAndObserve(options = {}, observeOptions = {}) {
    const page = await this.open(options);
    const observation = await this.observe({ ...page, ...observeOptions });
    return { ...page, observation };
  }
  /** Observe immediately before acting, while preserving document and control checks. */
  async actAfterObserve(page, request = {}) {
    return this.observeAndAct(page, request).then(({ observation, receipt }) => ({ observation, receipt }));
  }
  runWorkflow(page, request) { return this.call('runWorkflow',{...request,...page}); }
  act(page, operation) { return this.call('act', { ...operation, ...page }); }
  diagnoseOperation(workspaceId, operationId) { return this.call('diagnoseOperation', {workspaceId, operationId}); }
  getOperation(workspaceId, operationId, {waitMs} = {}) {
    return this.call('getOperation', { workspaceId, operationId, ...(waitMs !== undefined && {waitMs}) });
  }
  cancelOperation(workspaceId, operationId) {
    return this.call('cancelOperation', { workspaceId, operationId });
  }
  handOff(workspaceId) { return this.call('handOff', { workspaceId }); }
  closeWorkspace(workspaceId) { return this.call('closeWorkspace', { workspaceId }); }
  close() {
    // Agent.destroy() closes sockets, but can assign a new one to a queued request.
    this.#lifetime.abort(responseLost());
    this.#lifetime = new AbortController();
    this.agent.destroy();
    if (this.#waitAgent !== this.agent) this.#waitAgent.destroy();
  }
}

export async function localRequest(socket, credentials, endpoint, method, params, agent, signal) {
    const body = JSON.stringify({ method, params });
    let token;
    try {
      token = (await readFile(credentials, {encoding:'utf8', signal})).trim();
    } catch {
      signal?.throwIfAborted();
      throw unavailable();
    }
    if (!token) throw unavailable();
    return new Promise((resolve, reject) => {
      const req = request({
        socketPath: socket,
        method: 'POST',
        path: endpoint,
        headers: {
          authorization: 'Bearer ' + token,
          'content-type': 'application/json',
          'content-length': Buffer.byteLength(body),
        },
        agent, signal,
      }, res => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', chunk => { data += chunk; });
        res.once('error', () => reject(signal?.aborted ? signal.reason : responseLost()));
        res.on('end', () => {
          let reply;
          try { reply = JSON.parse(data); } catch {}
          if (typeof reply?.error?.code === 'string') {
            reject(new OpenBrowserError(reply.error.code, reply.error.message || reply.error.code,
              reply.error.details, reply.error.nextAction));
          } else if (res.statusCode === 200 && reply && Object.hasOwn(reply, 'result')) {
            resolve(reply.result);
          } else {
            reject(new OpenBrowserError('INVALID_RESPONSE', t("The local service returned an unrecognized response.")));
          }
        });
      });
      // A failed connect cannot have delivered the request. A reset on an
      // established (including reused) socket can follow a committed write.
      req.once('error', error => {
        if (signal?.aborted) reject(signal.reason);
        else reject(error.syscall === 'connect' ? unavailable() : responseLost());
      });
      req.setTimeout(limits.clientTimeoutMs, () => {
        reject(new OpenBrowserError('REQUEST_TIMEOUT', t("Timed out waiting for the service. Look up dispatched actions by operationId.")));
        req.destroy();
      });
      req.end(body);
    });
  }
