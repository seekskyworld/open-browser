import { popupTarget } from './popup-target.js';
import { errorLabel, phases } from './phase-labels.js';

const { t } = globalThis.openBrowserI18n;

const el = id => document.getElementById(id);
let selected = '', detail, request, selectedTab = '', revision = 0, busy = false, refreshing = false, contextTab = false;
const workspaceTitle = globalThis.openBrowserWorkspaceTitle;

async function call(method, params = {}) {
  const reply = await chrome.runtime.sendMessage({ method, params });
  if (!reply || reply.error) throw new Error(reply?.error || 'host_unavailable');
  return reply.result;
}

function notify(text = '') {
  el('notice').textContent = text;
  el('notice').hidden = !text;
}

function describe(w, mode = w.mode) {
  if (w.activity?.needsHumanVerification) return t("Human verification required");
  if (mode === 'human') return t("Human in control");
  if (mode === 'transferring') return t("Transferring");
  if (w.activity?.needsCredential) return t("Waiting for credentials");
  const current = w.activity?.current;
  const stage = current?.dispatchState;
  if (stage) return stage === 'dispatched' ? t("Dispatched") : t("Waiting for page");
  return phases[current?.phase] || phases[w.activity?.phase] || t("Agent in control");
}

function options(node, entries, value) {
  const signature = JSON.stringify(entries);
  if (node.dataset.signature !== signature) {
    node.replaceChildren(...entries.map(([id, title]) => new Option(title, id)));
    node.dataset.signature = signature;
  }
  node.value = value;
}

function showCredential(next) {
  const previous = JSON.stringify(request);
  request = next;
  if (previous !== JSON.stringify(next)) el('secret').value = '';
  el('credential').hidden = !next;
  if (!next) return;
  el('credential-target').textContent = next.origin + ' · ' + next.credentialRef;
  el('save').textContent = t("Bind credential");
}

let popupTabId, ordinaryTarget, tokenTimer, standalone = false, initialized = false;
function clearToken() {
  clearTimeout(tokenTimer);
  el('adopt-token').value = '';
  el('adopt-result').hidden = true;
}
el('adopt-task').onchange = () => { clearToken(); el('adopt-manual').disabled = !el('adopt-task').value; };
el('new-task').onsubmit = event => {
  event.preventDefault();
  const input = el('new-task-name');
  const name = input.value.trim();
  if (name) return authorizeTab(undefined, true, name);
  input.value = '';
  input.reportValidity();
};
function authorizeTab(workspaceId, bindOnApproval, name) {
  return perform(async () => {
    clearToken();
    const {id:targetId, origin} = ordinaryTarget;
    const reply = await call('offerCurrentTab',{workspaceId, tabId:popupTabId,
      targetId, origin, bindOnApproval, name});
    if (bindOnApproval && reply.pageId) {
      notify(t("This tab is now assigned to the selected task."));
      return;
    }
    el('adopt-token').value = JSON.stringify({workspaceId:reply.workspaceId,adoptionToken:reply.adoptionToken});
    el('adopt-result').hidden = false;
    el('adopt-token').select();
    tokenTimer = setTimeout(clearToken, Math.max(0, reply.expiresAt - Date.now()));
  });
}
el('adopt-manual').onclick = () => authorizeTab(el('adopt-task').value, false);

let deliveryKey = '', finishId;
function renderDelivery(w) {
  const originLabels = {download:t("Allow downloads only"),resource:t("Load static resources"),navigation:t("Allow navigation and page actions")};
  const blocks = (w.blockedOrigins || []).filter(item => originLabels[item.scope]);
  el('blocked').replaceChildren(...blocks.map(item => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'secondary';
    button.textContent = t("For this task: {0} · {1}", originLabels[item.scope], item.origin);
    button.onclick = () => perform(() => call('grantOrigin',{workspaceId:w.workspaceId,
      controlGeneration:w.controlGeneration,origin:item.origin,scope:item.scope}));
    return button;
  }));
  const key = JSON.stringify([w.workspaceId, w.controlGeneration, w.pages.map(p => p.pageId)]);
  if (deliveryKey === key) return;
  deliveryKey = key;
  finishId = crypto.randomUUID();
  el('delivery').open = false;
  el('keep').replaceChildren(...w.pages.map(p => {
    const label = document.createElement('label'), input = document.createElement('input');
    input.type = 'checkbox';
    input.checked = true;
    input.disabled = p.ownership === 'user';
    input.value = p.pageId;
    input.onchange = () => { finishId = crypto.randomUUID(); };
    label.append(input, ' ' + (p.title || p.origin || t("Page")));
    return label;
  }));
}
el('finish').onclick = () => perform(async () => {
  const keepPageIds = [...el('keep').querySelectorAll('input:checked')].map(input => input.value);
  const receipt = await call('finishWorkspace',{workspaceId:selected,keepPageIds,operationId:finishId,
    controlGeneration:detail.controlGeneration});
  if (receipt.state !== 'completed') { notify(t("Delivery needs verification · {0}", receipt.operationId)); return; }
  notify(t("Pages kept: {0} · Pages closed: {1}", receipt.keptPageIds.length, receipt.closedPageIds.length));
  render(null);
});

function clearDiagnostic() {
  const link = el('diagnostic-export');
  if (link.hasAttribute('href')) URL.revokeObjectURL(link.href);
  link.removeAttribute('href');
  link.hidden = true;
}
el('diagnostic-export-button').onclick = () => perform(async () => {
  clearDiagnostic();
  const workspaceId = selected;
  const history = await call('exportWorkspaceHistory', {workspaceId, limit: 100, maxItems: 1000});
  const text = JSON.stringify({ ...history,
    operations: (history.operations || []).filter(item => item.error || ['failed', 'outcome_unknown', 'cancelled'].includes(item.state)),
  }, null, 2) + '\n';
  const link = el('diagnostic-export');
  link.href = URL.createObjectURL(new Blob([text], {type:'application/json'}));
  link.hidden = false;
  link.textContent = t("Download error log");
  link.click();
});

function render(w) {
  if (detail?.workspaceId !== w?.workspaceId) {
    clearDiagnostic();
  }

  detail = w;
  el('workspace').hidden = !w;
  el('empty').hidden = !!w;
  el('context-selection').hidden = contextTab || !w;
  el('status').textContent = t("No workspaces");
  if (!w) { showCredential(null); return; }
  renderDialogs(w);
  renderDelivery(w);
  const pages = w.pages || [];
  if (standalone && !selectedTab) selectedTab = pages[0]?.pageId || '';
  const page = pages.find(p => p.pageId === selectedTab);
  options(el('pages'), pages.map((p, i) => [p.pageId, (i+1) + ' · ' + (p.title || p.origin || t("Page"))]), selectedTab);
  if (!page) {
    el('workspace').hidden = !standalone;
    el('control').disabled = true;
    el('uploads').hidden = true;
    el('page-details').textContent = '';
    el('status').textContent = t("The original tab was closed or detached.");
    showCredential(null);
    return;
  }
  const sync = page.lastSyncedAt ? t("Last synced {0}", new Date(page.lastSyncedAt).toLocaleTimeString(globalThis.openBrowserI18n.locale)) : '';
  el('page-details').textContent = [page.origin, page.syncState === 'sync_pending' ? t("Syncing") : sync].filter(Boolean).join(' · ');
  el('status').textContent = t("{0} · Profile {1}", describe(w, page.mode), w.profileId);
  el('control').textContent = page.unlockPending ? t("Retry takeover") : page.mode === 'human' ? t("Hand back to agent") : t("Take over this tab");
  el('control').disabled = busy || (page.mode === 'transferring' && !page.unlockPending);
  el('uploads').hidden = page.mode !== 'agent';
  el('upload-origin').textContent = page.origin || '';
  const credential = w.activity?.credentialRequest;
  showCredential(page.mode === 'agent' && credential?.pageId === selectedTab ? credential : null);
}

async function sync() {
  if (refreshing || busy) return;
  refreshing = true;
  const serial = revision;
  try {
    if (!contextTab && Number.isInteger(popupTabId)) {
      const mapping = await popupTarget(chrome.storage.session, popupTabId);
      if (serial !== revision) return;
      if (mapping) {
        contextTab = true;
        selected = mapping.workspaceId;
        selectedTab = mapping.pageId;
        clearToken();
      }
    }
    if (!contextTab && !standalone) {
      const list = await call('getWorkspace');
      const target = (await chrome.debugger.getTargets()).find(t => t.type === 'page' && t.tabId === popupTabId);
      const origin = URL.parse(target?.url);
      if (serial !== revision) return;
      render(null);
      if (!origin || !['http:', 'https:'].includes(origin.protocol)) {
        el('adoption').hidden = true;
        return;
      }
      if (ordinaryTarget?.id !== target.id || ordinaryTarget?.origin !== origin.origin) clearToken();
      ordinaryTarget = {id:target.id, origin:origin.origin};
      const tasks = list.filter(w => w.pageAvailability === 'unregistered' && w.mode === 'agent');
      el('adoption').hidden = false;
      el('empty').hidden = true;
      el('status').textContent = t("Ordinary tab");
      el('adopt-site').textContent = origin.origin;
      const actions = el('assign-tasks');
      const signature = JSON.stringify([ordinaryTarget,tasks.map(w=>[w.workspaceId,workspaceTitle(w)])]);
      if (actions.dataset.signature !== signature) {
        actions.dataset.signature = signature;
        actions.replaceChildren(...tasks.map(w => {
          const button=document.createElement('button');
          button.type='button';
          button.dataset.assignTask=w.workspaceId;
          button.textContent=t("Give to {0}",workspaceTitle(w)+' · '+w.workspaceId.slice(0,8));
          button.onclick=()=>authorizeTab(w.workspaceId,true);
          return button;
        }));
      }
      el('backup').hidden = !tasks.length;
      const chooser = el('adopt-task');
      options(chooser, tasks.map(w => [w.workspaceId, workspaceTitle(w) + ' · ' + w.workspaceId.slice(0,8)]),
        tasks.some(w => w.workspaceId === chooser.value) ? chooser.value : tasks.length === 1 ? tasks[0].workspaceId : '');
      el('adopt-manual').disabled = !chooser.value;
      return;
    }
    el('adoption').hidden = true;
    const list = contextTab ? (selected ? [await call('getWorkspace', {workspaceId: selected })] : []) : await call('getWorkspace');
    if (serial !== revision) return;
    if (contextTab && !list.some(w => w.workspaceId === selected)) { render(null); return; }
    if (!list.some(w => w.workspaceId === selected)) {
      selectedTab = '';
      selected = (list.find(w => w.activity?.needsCredential) || list[0])?.workspaceId || '';
    }
    const titles = list.map(workspaceTitle);
    const entries = list.map((w, index) => {
      const title = titles[index];
      const duplicate = titles.indexOf(title) !== titles.lastIndexOf(title);
      const suffix = duplicate ? ' · ' + w.workspaceId.slice(0, 8) : '';
      return [w.workspaceId, title + suffix + ' · ' + describe(w)];
    });
    options(el('workspaces'), entries, selected);
    const w = contextTab ? list[0] || null : selected ? await call('getWorkspace', { workspaceId: selected }) : null;
    const [captureReply, downloads, uploads] = w ? await Promise.all([
      call('visualStatus',{workspaceId:selected,pageId:selectedTab}).catch(()=>({})),
      call('listDownloads',{workspaceId:selected}),
      call('listUploads',{workspaceId:selected}),
    ]) : [{}, [], []];
    const {lastCapture:capture,recording} = captureReply;
    if (serial === revision) {
      render(w);
      el('upload-list').replaceChildren(...uploads.map(file=>{
        const button=document.createElement('button');
        button.textContent=t("Revoke {0} · {1}", file.name, file.origin);
        button.onclick=()=>perform(()=>call('revokeUpload',{workspaceId:w.workspaceId,fileId:file.fileId}));
        return button;
      }));
      renderDownloads(downloads);
      const status=el('visual-status');
      status.hidden=!capture && !recording;
      if (recording) {
        status.textContent = recording.audio
          ? t("Recording tab with audio · {0} · {1}", recording.principalId, recording.origin)
          : t("Recording tab · {0} · {1}", recording.principalId, recording.origin);
      } else if (capture) {
        const { x, y, width, height } = capture.clip;
        status.textContent = t("Last capture · {0} · {1} · {2}", capture.principalId, capture.origin, `(${x}, ${y}) ${width} × ${height}`);
      }
    }
  } catch (error) {
    if (serial === revision) {
      render(null);
      if (contextTab && error.message === 'workspace_not_found') {
        el('status').textContent = t("The task ended or the service restarted.");
        notify(t("Reopen the extension on the tab you want to authorize."));
      } else {
        el('status').textContent = t("Connection failed");
        notify(errorLabel(error.message));
      }
    }
  } finally {
    refreshing = false;
    if (!busy && serial !== revision) void sync();
  }
}

function renderDialogs(w) {
  const panel = el('dialogs'), items = w.pendingDialogs || [];
  const signature = JSON.stringify([w.workspaceId,w.pages.map(p=>[p.pageId,p.mode,p.controlGeneration]),items]);
  if (panel.dataset.signature === signature) return;
  panel.dataset.signature = signature;
  panel.replaceChildren(...items.map(item => {
    const row = document.createElement('div');
    const caption = document.createElement('span');
    const labels = [];
    const bindLabel = renderLabel => { labels.push(renderLabel); renderLabel(); };
    row.updateLanguage = () => labels.forEach(renderLabel => renderLabel());
    bindLabel(() => {
      caption.textContent = [item.origin, {alert:t('Alert'), confirm:t('Confirmation'), prompt:t('Prompt')}[item.type] || item.type, item.message].join(' · ');
    });
    row.append(caption);
    const page = w.pages.find(p => p.pageId === item.pageId);
    if (!page) return row;
    if (page.mode === 'agent') {
      const take = document.createElement('button');
      bindLabel(() => { take.textContent = t("Take over to respond"); });
      take.onclick = () => {
        take.disabled = true;
        void call('takeControl',{workspaceId:w.workspaceId,pageId:item.pageId,controlGeneration:page.controlGeneration})
          .catch(error=>notify(errorLabel(error.message))).finally(()=>void sync());
      };
      row.append(take);
      return row;
    }
    const input = document.createElement('input');
    if (item.type === 'prompt') {
      bindLabel(() => { input.placeholder = t("Reply"); });
      input.maxLength = 2048;
      row.append(input);
    }
    for (const accept of [true,false]) {
      const button = document.createElement('button');
      bindLabel(() => { button.textContent = accept ? t("OK") : t("Cancel"); });
      button.onclick = () => perform(() => call('respondDialog',{workspaceId:w.workspaceId,pageId:item.pageId,
        dialogId:item.dialogId,controlGeneration:page.controlGeneration,accept,
        ...(accept && item.type === 'prompt' && {text:input.value})}));
      row.append(button);
    }
    return row;
  }));
}

export function updateLanguage() {
  if (!initialized) return;
  for (const row of el('dialogs').children) row.updateLanguage();
  if (detail && !busy) render(detail);
  void sync();
}

function renderDownloads(items) {
  el('downloads').hidden = !items.length;
  const labels = {receiving:t("Downloading"),saving:t("Saving"),ready:t("Ready to keep"),failed:t("Failed"),cancelled:t("Cancelled"),kept:t("Kept")};
  el('download-list').replaceChildren(...items.map(item => {
    const row = document.createElement('p');
    row.textContent = item.filename + ' · ' + labels[item.state] + ' ';
    function button(label, handler) {
      const action = document.createElement('button');
      action.type = 'button';
      action.textContent = label;
      action.onclick = () => perform(handler);
      row.append(action);
    }
    const params = {workspaceId:item.workspaceId,downloadId:item.downloadId};
    if (item.state === 'ready' || item.state === 'kept')
      button(item.state === 'kept' ? t("Show saved location") : t("Keep file"), async () => notify((await call('keepDownload',params)).path));
    if (item.state === 'receiving' || item.state === 'ready') button(t("Cancel"), () => call('cancelDownload',params));
    return row;
  }));
}

async function perform(action) {
  if (busy) return;
  busy = true;
  revision++;
  notify();
  const enabled = [...document.querySelectorAll('button:enabled, select:enabled, input:enabled')];
  for (const element of enabled) element.disabled = true;
  try { await action(); } catch (error) { notify(errorLabel(error.message)); }
  finally {
    busy = false;
    for (const element of enabled) element.disabled = false;
    render(detail);
    void sync();
  }
}

el('workspaces').onchange = event => {
  selected = event.target.value;
  selectedTab = '';
  revision++;
  render(null);
  void sync();
};
el('pages').onchange = event => { selectedTab = event.target.value; render(detail); };
let uploadTarget;
function selectedUploadTarget() {
  const target = detail?.pages.find(page=>page.pageId===selectedTab);
  if (!target || target.mode!=='agent' || detail.workspaceId!==selected || target.origin==='null') return null;
  return {workspaceId:detail.workspaceId,pageId:target.pageId,controlGeneration:target.controlGeneration,
    documentId:target.documentId,origin:target.origin};
}
for (const picker of [el('upload-file'),el('upload-folder')]) {
  picker.onclick = event => {
    uploadTarget = selectedUploadTarget();
    if (!uploadTarget) event.preventDefault();
  };
  picker.onchange = () => {
    const files = Array.from(picker.files);
    picker.value='';
    const target=uploadTarget, current=selectedUploadTarget();
    uploadTarget=null;
    if (!files.length) return;
    if (!target || !current || Object.keys(target).some(key=>target[key]!==current[key])) {
      notify(t("The page or control changed. Select the file again."));
      return;
    }
    void perform(async()=>{
      if (files.some(file=>file.size>8*1024*1024)) throw Error(t("Each file must be 8 MiB or smaller."));
      if (files.length>128 || files.reduce((sum,file)=>sum+file.size,0)>64*1024*1024)
        throw Error(t("Select up to 128 files totalling at most 64 MiB."));
      // Snapshot the entire selection before publishing any individual file.
      const contents=await Promise.all(files.map(file=>new Promise((resolve,reject)=>{
        const reader=new FileReader();
        reader.onload=()=>resolve(reader.result.split(',')[1]);
        reader.onerror=()=>reject(Error(t("Could not read the file.")));
        reader.readAsDataURL(file);
      })));
      const created=[];
      try {
        for (const [index,file] of files.entries()) {
          const grant=await call('grantUpload',{...target,name:file.name,mimeType:file.type,data:contents[index]});
          created.push(grant.fileId);
        }
      } catch (error) {
        await Promise.allSettled(created.map(fileId=>call('revokeUpload',{workspaceId:target.workspaceId,fileId})));
        throw error;
      }
      notify(t("Files available for this task on {0}: {1}", target.origin, files.length));
    });
  };
}
el('control').onclick = () => perform(async () => {
  const page = detail?.pages.find(p => p.pageId === selectedTab);
  if (!page || detail.workspaceId !== selected) return;
  await call(page.mode === 'human' ? 'returnToAgent' : 'takeControl',
    {workspaceId:selected, pageId:page.pageId, controlGeneration:page.controlGeneration});
});
el('credential').onsubmit = event => {
  event.preventDefault();
  const value = el('secret').value;
  el('secret').value = '';
  if (!value || !request) return;
  const pending = request, workspaceId = selected;
  void perform(async () => {
    const w = await call('getWorkspace', { workspaceId });
    const fresh = w.activity?.credentialRequest;
    if (!fresh || fresh.controlGeneration !== pending.controlGeneration ||
        ['pageId', 'origin', 'credentialRef', 'operationId'].some(k => fresh[k] !== pending[k])) throw new Error(t("The credential request has changed."));
    await call('resolveCredential', { workspaceId, ...pending, value });
    notify(t("Credential bound. The agent can retry."));
  });
};

async function open() {
  const explicit = /^#tab-(\d+)(-delivery)?$/.exec(location.hash);
  standalone = !explicit && !!(await chrome.tabs.getCurrent());
  const tabId = popupTabId = standalone ? undefined : explicit ? Number(explicit[1]) : (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0]?.id;
  if (Number.isInteger(tabId)) {
    const key = 'tab:' + tabId;
    const owned = (await chrome.storage.session.get(key))[key];
    contextTab = Boolean(owned);
    if (owned) { selected = owned.workspaceId; selectedTab = owned.pageId; }
  }
  initialized = true;
  await sync();
  if (explicit?.[2] && detail) el('delivery').open = true;
}
void open().catch(() => sync());
chrome.runtime.onMessage.addListener((message, sender) => {
  if (sender.id === chrome.runtime.id && message?.event === 'workspaceChanged') {
    if (refreshing) revision++;
    else void sync();
  }
});
// Recover after a worker restart and refresh ancillary details such as file grants.
setInterval(sync, 5000);
