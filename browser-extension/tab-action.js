'use strict';

const defaultPopup = 'popup.html';
const tabKey = tabId => 'tab:' + tabId;
const runningTabs = new Set();
const activityFrames = ['▶', '▸', '▹', '▸'];
let animation, frame = 0;

function showRunning(tabId, running) {
  if (running) runningTabs.add(tabId);
  else runningTabs.delete(tabId);
  if (runningTabs.size && !animation) {
    animation = setInterval(() => {
      frame = (frame + 1) % activityFrames.length;
      for (const id of runningTabs) {
        chrome.action.setBadgeText({ tabId: id, text: activityFrames[frame] }).catch(() => showRunning(id, false));
      }
    }, 480);
  }
  if (!runningTabs.size && animation) { clearInterval(animation); animation = undefined; }
}

const actionStates = {
  running: ['▶', '#1556b0', "Running"],
  queued: ['…', '#6757a4', "In queue"],
  actionability: ['⌁', '#1556b0', "Checking target"],
  dispatching: ['▶', '#1556b0', "Dispatching"],
  waiting: ['…', '#6757a4', "Waiting for page"],
  verifying: ['✓', '#526675', "Checking result"],
  needs_credential: ['!', '#a72f24', "Waiting for credentials"],
  needs_human_verification: ['!', '#a75d08', "Human verification required"],
  needs_visual_permission: ['!', '#a75d08', "Screenshot permission required"],
  completed: ['✓', '#526675', "Completed"],
  failed: ['!', '#a72f24', "Action failed"],
  outcome_unknown: ['?', '#a75d08', "Outcome unknown"],
  cancelled: ['−', '#626977', "Cancelled"],
  idle: ['·', '#626977', "Waiting for instructions"],
  human: ["H", '#176344', "Human in control"],
  transferring: ['↔', '#926407', "Transferring"],
};

async function writeAction(tabId, record) {
  await localeReady;
  const key = tabKey(tabId);
  if (!record) {
    showRunning(tabId, false);
    await chrome.storage.session.remove(key);
    if (!await chrome.tabs.get(tabId).catch(() => null)) return;
    await Promise.all([
      chrome.action.setPopup({ tabId, popup: defaultPopup }),
      chrome.action.setTitle({ tabId, title: t("Open Browser Workspace") }),
      chrome.action.setBadgeText({ tabId, text: '' }),
    ]);
    return;
  }
  await chrome.storage.session.set({ [key]: record });
  const phase = record.mode !== 'agent' ? record.mode : record.needsHumanVerification ? 'needs_human_verification' : record.needsVisualPermission ? 'needs_visual_permission' : record.needsCredential ? 'needs_credential' : record.phase;
  showRunning(tabId, ['running', 'actionability', 'dispatching', 'waiting', 'verifying'].includes(phase));
  const [text, color, status] = actionStates[phase] || actionStates.idle;
  const panel = phase === 'needs_credential' || phase === 'needs_human_verification' || phase === 'needs_visual_permission' || phase === 'transferring' || !record.controlGeneration;
  const steps = { click: t("Click"), fill: t("Fill"), fillCredential: t("Fill credential") };
  const step = phase === 'running' && record.dispatchState ? (record.dispatchState === 'dispatched' ? t("Dispatched") : t("Waiting for page")) : phase === 'running' ? steps[record.stepKind] : '';
  const hint = record.mode === 'human' ? t("Click to return control to the agent") : panel ? t("Click to open the workspace panel") : t("Click to take over");
  await Promise.all([
    chrome.action.setBadgeText({ tabId, text: t(text) }),
    chrome.action.setBadgeBackgroundColor({ tabId, color }),
    chrome.action.setTitle({ tabId, title: (record.agentName || 'Agent') + ' · ' + (step || t(status)) + ' · ' + hint }),
    chrome.action.setPopup({ tabId, popup: panel ? defaultPopup : '' }),
  ]);
}

async function registerAction(tabId, state) {
  if (!state.pageId) return;
  const key = tabKey(tabId);
  const existing = (await chrome.storage.session.get(key))[key];
  const same = existing?.targetId === state.targetId && existing?.workspaceId === state.workspaceId && existing?.pageId === state.pageId;
  const record = { ...(same ? existing : {}), ...state, tabId };
  if (same && existing.mode !== state.mode && !state.controlGeneration) delete record.controlGeneration;
  await writeAction(tabId, record);
}

// Reconcile only records registered by the host, independent of user tab-group edits.
async function syncTabActions(byId, slots) {
  await Promise.all(Object.entries(slots).filter(([key]) => key.startsWith('tab:')).map(([key, previous]) =>
    forWorkspace(previous.workspaceId, async () => {
      const current = (await chrome.storage.session.get(key))[key];
      if (!current || current.targetId !== previous.targetId) return;
      const state = byId.get(current.workspaceId);
      const pageIds = state?.pageIds || state?.pages?.map(p => typeof p === 'string' ? p : p.pageId);
      // The service can publish an intermediate snapshot while a workspace is
      // being rebound after a panel reload. Preserve the binding until an
      // explicit release or page close confirms that it is gone.
      if (!state) return;
      if (pageIds && !pageIds.includes(current.pageId)) return writeAction(current.tabId, null);
      const working = ['running', 'queued'].includes(state.phase);
      const running = state.running?.find(job => job.pageId === current.pageId);
      const phase = running ? (running.phase || 'running') : working && current.pageId !== state.currentPageId ? 'idle' : state.phase;
      const record = { ...current, mode: state.mode, agentName: state.agentName, phase,
        stepKind: running ? (running.stepKind || state.stepKind) : null,
        dispatchState: running ? (running.dispatchState || state.dispatchState) : null,
        needsCredential: state.needsCredential, controlGeneration: state.controlGeneration };
      if (JSON.stringify(record) !== JSON.stringify(current)) await writeAction(current.tabId, record);
    })));
}

chrome.tabs.onRemoved.addListener(tabId => {
  showRunning(tabId, false);
  void chrome.storage.session.remove(tabKey(tabId));
});

async function openWorkspacePanel(tabId, delivery = false) {
  const url = chrome.runtime.getURL(defaultPopup) + (Number.isInteger(tabId) ? '#tab-' + tabId + (delivery ? '-delivery' : '') : '');
  const size = {width:380, height:510};
  const panel = await chrome.windows.create({ url, type: 'popup', ...size, focused: true });
  // Chromium can apply its startup window size to a newly created popup.
  if (panel.width !== size.width || panel.height !== size.height)
    await chrome.windows.update(panel.id, size);
}

const toggling = new Set();

async function clickTabAction(tab) {
  const key = tabKey(tab.id);
  const record = (await chrome.storage.session.get(key))[key];
  if (!record) return openWorkspacePanel(tab.id);
  if (toggling.has(record.workspaceId)) return;
  toggling.add(record.workspaceId);
  try {
    const workspace = await hostRequest('getWorkspace', { workspaceId: record.workspaceId });
    if (!workspace.pages.some(p => p.pageId === record.pageId) || workspace.mode !== record.mode ||
        workspace.controlGeneration !== record.controlGeneration || workspace.mode === 'transferring' ||
        (workspace.mode === 'agent' && workspace.activity?.needsCredential)) return openWorkspacePanel(tab.id);
    const target = { workspaceId: record.workspaceId, pageId: record.pageId, controlGeneration: record.controlGeneration };
    await hostRequest(workspace.mode === 'human' ? 'returnToAgent' : 'takeControl', target);
  } catch {
    await openWorkspacePanel(tab.id);
  } finally {
    toggling.delete(record.workspaceId);
  }
}

chrome.action.onClicked.addListener(clickTabAction);
chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.create({ id: 'workspace-panel', title: t("Workspace panel"), contexts: ['action'] });
});
chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId === 'workspace-panel') void openWorkspacePanel(tab?.id);
});
