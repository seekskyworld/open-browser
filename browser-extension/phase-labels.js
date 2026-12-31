'use strict';

const { messageLabels } = globalThis.openBrowserI18n;

export const phases = messageLabels({
  idle: "Waiting for instructions", queued: "Queued", running: "Running", actionability: "Checking target",
  dispatching: "Dispatching", waiting: "Waiting for page", verifying: "Checking result",
  needs_credential: "Waiting for credentials", needs_human_verification: "Human verification required", completed: "Completed", failed: "Failed",
  cancelled: "Cancelled", outcome_unknown: "Outcome unknown",
  closed: "Closed", finished: "Completed", opened: "Opened", managed: "Managed",
  receiving: "Downloading", expired: "Expired", service_shutdown: "Service stopped",
  human_verification_required: "Human verification required",
});
export const modes = messageLabels({ agent: "Agent in control", human: "Human in control", transferring: "Transferring" });

export const kinds = messageLabels({
  open: "Open page", observe: "Observe page", act: "Page action", canvasSnapshot: "Canvas snapshot",
  captureVisual: "Screenshot", recordVisual: "Record tab", page_bound: "Tab assigned",
  visual_capture: "Screenshot", dispatch: "Dispatch", operation: "Operation", control: "Control",
  action: "Action", dialog: "Dialog", security: "Site verification", download: "Download",
  popup: "Popup", workspace_end: "Workspace ended",
});

const extensionErrors = messageLabels({
  profile_not_connected: "This browser profile is not connected to the local service. Open the profile running your agent tasks.",
  host_unavailable: "The local service is disconnected. Start Open Browser and click Refresh.",
  host_timeout: "Open Browser received the request but the service timed out. Check the app and try again.",
  queue_full: "The service is busy. Try again shortly.",
  stale_control: "Control has changed. Refresh the workspace and try again.",
  workspace_under_user_control: "The user controls this tab. Return control to the agent first.",
  stale_document: "The page binding has changed. Reopen the extension on the target tab.",
  origin_denied: "The site is outside this task’s allowed origins.",
  adoption_page_changed: "The current tab cannot be assigned to this workspace.",
  page_not_found: "This page has closed. Select the original tab again.",
  workspace_not_found: "The task ended or the service restarted.",
});
export const errorLabel = code => Object.hasOwn(extensionErrors, code) ? extensionErrors[code] : code;
