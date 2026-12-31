import { t } from "./i18n.mjs";
import { readFile } from 'node:fs/promises';
import { Agent, request } from 'node:http';
import { pathsForProfile, profileId } from './paths.mjs';
import { parameterDetails } from './error-envelope.mjs';

import { agentMethods, limits, resolveTool, toolRequest, tools } from './api-contract.mjs';
export { agentMethods, tools };

/**
 * A short, machine-readable hint for the next safe operation after a common
 * service error. The hint never replaces the server error message.
 */
export const recoveryHints = Object.freeze({
  SERVICE_UNAVAILABLE: t("The request did not reach the service. Start Open Browser and check the local connection credentials before retrying."),
  RESPONSE_LOST: t("Use getWorkspace without an ID to list tasks, or with workspaceId for details. If there is an operationId, check getOperation. You can repeat reads."),
  TASK_NAME_REQUIRED: t("Give createWorkspace or open a clear, non-empty name, then create the task again."),
  REQUEST_TIMEOUT: t("Check getOperation with the same operationId before continuing."),
  stale_ref: t("Observe the page again and use the new ref for your action."),
  stale_document: t("Observe the current page again before acting."),
  stale_control: t("Call observe again for the current controlGeneration."),
  stale_observation: t("Observe the current page again to get its new document ID."),
  target_obscured: t("Check the receipt's obstruction and the foreground dialog in the current observation. Wait for it to clear before acting."),
  stale_visual_frame: t("Capture the stable target region again and act before the new frame expires."),
  target_ambiguous: t("Narrow the target with the observe locator or within."),
  target_missing: t("Observe again and verify the page state or target name."),
  navigation_failed: t("Observe the current page and its URL before retrying navigation."),
  origin_denied: t("Check blockedOrigins and the task scope. Use grantOrigin only for a recorded block in a multi-tab workspace."),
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
  outcome_unknown: t("Check getOperation and verify the site before retrying."),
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

// Check this before the general MCP schema so both clients report TASK_NAME_REQUIRED.
export function validateTaskName(method, params) {
  if (method !== 'createWorkspace' && (method !== 'open' || params.workspaceId !== undefined)) return false;
  if (typeof params.name === 'string' && params.name.trim()) return true;
  throw new OpenBrowserError('TASK_NAME_REQUIRED', t("Supply a non-empty task name when creating an agent workspace."),
    parameterDetails('$.name', 'must be a non-empty string', {
      type: 'object', required: ['name'], properties: { name: { type: 'string' } },
    }));
}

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

  async call(name, input = {}, {signal} = {}) {
    const {method, params, schema} = resolveTool(name, input);
    if (schema) return schema;
    let args = input;
    if (validateTaskName(method, params) && params.agentName === undefined)
      args = toolRequest(method, {...params, agentName:this.agentName}).params;
    // Pending receipts and waits must not starve cancellation or follow-up calls.
    const pool = method === 'waitForEvent' || params.waitMs > 0 ? this.#waitAgent : this.agent;
    const lifetime = this.#lifetime.signal;
    return localRequest(this.socketPath, this.tokenPath, '/v1/call', name, args, pool,
      signal ? AbortSignal.any([signal, lifetime]) : lifetime);
  }

  open(input, options) { return this.call('open', input, options); }
  observe(input, options) { return this.call('observe', input, options); }
  act(input, options) { return this.call('act', input, options); }
  workspace(input, options) { return this.call('workspace', input, options); }
  page(input, options) { return this.call('page', input, options); }
  files(input, options) { return this.call('files', input, options); }
  activity(input, options) { return this.call('activity', input, options); }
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
