import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { pathToFileURL } from 'node:url';
import { tmpdir } from 'node:os';
import path from 'node:path';

test('only the selected ordinary tab becomes manageable and ten handoffs retain its identity', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'ob-adopt-'));
  process.env.OPEN_BROWSER_STATE_DIR = dir;
  process.env.OPEN_BROWSER_AUTO_INSTALL_SKILLS = '0';
  const entry = file => process.env.OPEN_BROWSER_QA_APP
    ? pathToFileURL(path.join(process.env.OPEN_BROWSER_QA_APP,file)).href : new URL(file,import.meta.url).href;
  const {startApplication} = await import(entry('service.mjs'));
  const {OpenBrowserClient} = await import(entry('sdk.mjs'));
  const {extensionId} = await import(entry('chromium-host.mjs'));
  const {stateDir} = await import(entry('paths.mjs'));
  const site = createServer((req, res) => {
    if (req.url === '/login') {
      res.writeHead(302, {'set-cookie':'fixture_session=active; Max-Age=3600; HttpOnly; SameSite=Strict; Path=/',location:'/'});
      return res.end();
    }
    if (req.headers.cookie !== 'fixture_session=active') return res.writeHead(401).end('Sign in');
    res.writeHead(200, {'content-type':'text/html'});
    if (req.url === '/canvas') return res.end('<canvas aria-label="Game board" tabindex="0" onclick="this.dataset.click=1" onkeydown="this.dataset.key=event.key">Your browser does not support the canvas tag.</canvas><canvas data-open-browser-private aria-label="Private board"></canvas><canvas hidden></canvas>');
    res.end('<button onclick="this.dataset.clicked=1">Save</button><main class="react-flow"><div class="react-flow__node selected" data-id="draft">Draft</div><span class="react-flow__edge" data-id="ab">Draft to output</span></main><article data-message-author-role="assistant">Finished <b data-open-browser-private>private</b></article><a download href="/result">Report</a>');
  });
  site.listen(0,'127.0.0.1');
  await once(site,'listening');
  const origin = 'http://127.0.0.1:' + site.address().port;
  const api = new OpenBrowserClient();
  let app;
  t.after(async () => {
    api.close();
    await app?.close();
    site.closeAllConnections();
    await new Promise(resolve => site.close(resolve));
    await rm(dir, {recursive:true, force:true,maxRetries:6,retryDelay:200});
  });
  function recoverable() {
    const db = new DatabaseSync(path.join(stateDir, 'open-browser-access.sqlite'), {readOnly:true});
    try {
      return db.prepare('SELECT task FROM resumable_tabs WHERE expires > ?').all(Date.now() + 48 * 3600_000).map(row => row.task);
    } finally { db.close(); }
  }
  const start = () => startApplication({mode:'chromium',headless:true});
  app = await start();
  const ctx = app.sharedContext;
  const other = await ctx.newPage(), chosen = await ctx.newPage();
  await other.goto(origin + '/login');
  await chosen.goto(origin);
  const worker = ctx.serviceWorkers()[0];
  await chosen.bringToFront();
  const getActiveTarget = async worker => worker.evaluate(async () => {
    const [tab] = await chrome.tabs.query({active:true,lastFocusedWindow:true});
    return (await chrome.debugger.getTargets()).find(t => t.tabId === tab.id && t.type === 'page');
  });
  const target = await getActiveTarget(worker);
  const newTask = async () => ({workspaceId:(await api.workspace({method:'createWorkspace', params:{name:'Session review'}})).workspaceId});
  const ws = await newTask();
  await other.bringToFront();
  const otherTarget = await getActiveTarget(worker);
  const openMenu = async () => {
    const panelURL = 'chrome-extension://' + extensionId + '/popup.html#tab-' + target.tabId;
    await worker.evaluate(() => chrome.contextMenus.update('assign-tab', {enabled:true}));
    const created = ctx.waitForEvent('page', {timeout:5000});
    await worker.evaluate(async tabId => {
      await openTabMenu(await chrome.tabs.get(tabId));
    }, target.tabId);
    const panel = await created;
    await panel.waitForURL(panelURL, {timeout:3000});
    return panel;
  };
  assert.notEqual(otherTarget.tabId, target.tabId);
  const stale = await openMenu();
  const offer = (panel, params) => panel.evaluate(params => chrome.runtime.sendMessage({
    method:'offerCurrentTab', params,
  }), params);
  assert.equal((await offer(stale, {...ws,tabId:otherTarget.tabId,targetId:otherTarget.id,origin})).error, 'adoption_page_changed');
  await chosen.goto(origin.replace('127.0.0.1','localhost'));
  assert.equal((await offer(stale, {...ws,tabId:target.tabId,targetId:target.id,origin:origin.replace('127.0.0.1','localhost')})).error, 'adoption_page_changed');
  await stale.close();
  await chosen.goto(origin);
  await chosen.evaluate(() => { document.querySelector('button').textContent = 'Selected session'; });
  const panel = await openMenu();
  assert.deepEqual(recoverable(), []);
  assert.equal(await worker.evaluate(async id => (await chrome.tabs.get(id)).active, target.tabId), false);
  assert.equal(await panel.evaluate(() => document.querySelectorAll('#adopt-alias, #resume-tab').length), 0);
  const startTime = performance.now();
  const {nextCursor} = await api.activity({method:'listEvents', params:{cursorOnly:true, workspaceId:ws.workspaceId}});
  await panel.locator('[data-assign-task="'+ws.workspaceId+'"]').click({timeout:3000});
  const {event} = await api.activity({method:'waitForEvent', params:{after:nextCursor,kind:'page_bound',timeoutMs:3000, ...ws}});
  assert.ok(event);
  const page = {...ws,pageId:event.pageId};
  assert.deepEqual(recoverable(), [ws.workspaceId]);
  const first = await api.workspace({method:'reattachPage', params:page});
  t.diagnostic('user selection to first observation: ' + Math.round(performance.now()-startTime) + ' ms');
  assert.match(first.text,/Selected session/);

  await assert.rejects(api.open({workspaceId:ws.workspaceId, url:origin}), {code:'single_tab_scope'});
  const {receipt:clickReceipt} = await api.act({observeBefore:true, ...page, operationId:'select', waitMs:3000, observeAfter:'delta',
    actions:[{kind:'click',ref:first.elements.find(el => el.name === 'Selected session').ref}]});
  assert.equal(clickReceipt.state,'completed');
  assert.equal(await chosen.locator('button').getAttribute('data-clicked'),'1');
  let lastGeneration = first.controlGeneration;
  for (let i=0; i<10; i++) {
    const human = await api.workspace({method:'handOff', params:{workspaceId:ws.workspaceId}});
    if (i === 0) await assert.rejects(api.page({method:'captureVisual', params:page}), {code:'workspace_under_user_control'});
    await assert.rejects(api.workspace({method:'reattachPage', params:page}), {code:'workspace_under_user_control'});
    const waiting = api.workspace({method:'reattachPage', params:{waitMs:3000, ...page}});
    const returned = await app.hostCall('returnToAgent',{...page,controlGeneration:human.controlGeneration});
    assert.equal(returned.observation.pageId,page.pageId);
    const fresh = await waiting;
    assert.equal(fresh.pageId, first.pageId);
    assert.notEqual(fresh.controlGeneration, lastGeneration);
    assert.match(fresh.text,/Selected session/);
    lastGeneration = fresh.controlGeneration;
  }
  const state = await api.workspace({method:'getWorkspace', params:{workspaceId:ws.workspaceId}});
  await assert.rejects(api.workspace({method:'getWorkspace', params:{...ws,profileId:'different'}}),{code:'profile_mismatch'});
  assert.ok(!Object.hasOwn(state, 'accountAlias'));
  assert.equal(state.pages.length, 1);
  assert.equal(state.pages[0].readyForAgent,true);
  assert.equal(state.pages[0].syncState,'synced');
  assert.ok(state.pages[0].syncRevision >= 21);
  const canvas = await api.page({method:'canvasSnapshot', params:page});
  assert.deepEqual(canvas.nodes,[{id:'draft',label:'Draft',selected:true}]);
  assert.equal(canvas.edges[0].id, 'ab');
  assert.deepEqual(canvas.messages,[{role:'assistant',text:'Finished'}]);
  assert.deepEqual(canvas.attachments,[{label:'Report'}]);
  const adoptedCursor = await api.activity({method:'listEvents', params:{cursorOnly:true, workspaceId:ws.workspaceId}});
  const report = await api.observe(page);
  const reportRef = report.elements.find(element => element.name === 'Report')?.ref;
  assert.ok(reportRef);
  await api.act({documentId:report.documentId, controlGeneration:report.controlGeneration,
    operationId:'adopted-download', actions:[{kind:'click', ref:reportRef}], ...page});
  const adoptedDownload = await api.activity({method:'waitForEvent', params:{after:adoptedCursor.nextCursor, kind:'download', timeoutMs:3000, ...page}});
  assert.equal(adoptedDownload.event?.state, 'receiving');
  const adoptedDownloads = await api.files({method:'listDownloads', params:{workspaceId:ws.workspaceId}});
  assert.equal(adoptedDownloads.length, 1);
  for(let i=0;i<60 && !(await api.files({method:'listOutputs', params:{workspaceId:ws.workspaceId}})).length;i++) await new Promise(r=>setTimeout(r,50));
  assert.equal((await api.files({method:'listOutputs', params:{workspaceId:ws.workspaceId}})).length,1);
  await chosen.locator('.react-flow__node').evaluate(el=>el.classList.remove('selected'));
  assert.notEqual((await api.page({method:'canvasSnapshot', params:page})).snapshotVersion, canvas.snapshotVersion);
  await chosen.goto(origin + '/canvas');
  const board = await api.observe(page);
  assert.doesNotMatch(board.text, /does not support/);
  assert.equal(board.canvas?.inspect, 'canvasSnapshot');
  assert.equal(board.canvas.visualStatus, 'available');
  assert.equal(board.canvas.visual, 'captureVisual');
  const unsupported = await api.page({method:'canvasSnapshot', params:page});
  assert.deepEqual(unsupported.surfaces.map(s => s.label), ['Game board']);
  assert.equal(unsupported.surfaces[0].bounds.width, 300);
  assert.equal(unsupported.surfaces[0].bounds.height, 150);
  assert.equal(unsupported.reason,'canvas_without_semantic_adapter');
  assert.equal(unsupported.semanticStatus,'unsupported');
  assert.deepEqual(unsupported.fallback,{dom:'observe',visualStatus:'available',visual:'captureVisual'});
  for (const type of ['click','key']) {
    await new Promise(resolve => setTimeout(resolve,160));
    const frame = await api.page({method:'captureVisual', params:{region:{x:0,y:0,width:220,height:120}, ...page}});
    const operationId = 'canvas-' + type;
    await api.act({operationId,documentId:frame.documentId,controlGeneration:frame.controlGeneration,
      actions:[{kind:'spatial',frameId:frame.frameId,action:{type,x:40,y:40,...(type === 'key' && {keys:['a']})}}], ...page});
    const result = await api.activity({method:'getOperation', params:{workspaceId:ws.workspaceId, operationId, waitMs:3000}});
    assert.equal(result.state,'completed',JSON.stringify(result));
  }
  await panel.reload();
  const status = panel.locator('#visual-status');
  await status.waitFor({state:'visible',timeout:5000});
  assert.ok((await status.innerText()).includes(origin));
  assert.match(await status.innerText(),/220 × 120/);
  assert.equal(await panel.locator('#pixel-permission').count(),0);
  await panel.close();
  assert.equal(await chosen.locator('canvas[tabindex]').getAttribute('data-key'),'a');
  assert.equal(await chosen.locator('canvas[tabindex]').getAttribute('data-click'),'1');
  await chosen.goto(origin);
  const beforeBlock = await api.observe(page);
  const save = beforeBlock.elements.find(el => el.name === 'Save');
  await chosen.evaluate(() => {
    const cover = document.createElement('aside');
    cover.style.cssText = 'position:fixed;inset:0;z-index:10';
    cover.setAttribute('role','dialog');
    document.body.append(cover);
  });
  await api.act({documentId:beforeBlock.documentId,controlGeneration:beforeBlock.controlGeneration,
    operationId:'blocked',actions:[{kind:'click',ref:save.ref}], ...page});
  const blocked = await api.activity({method:'getOperation', params:{workspaceId:ws.workspaceId, operationId:'blocked', waitMs:8000}});
  assert.equal(blocked.error,'target_obscured');
  assert.equal(blocked.obstruction.element,'aside');
  assert.equal(blocked.obstruction.inDialog,true);
  assert.equal(blocked.obstruction.cause,'foreground_dialog');
  assert.equal(blocked.obstruction.nextAction,'inspect_dialog');
  assert.equal(typeof blocked.obstruction.inputGuard,'string');
  assert.ok(blocked.obstruction.obstructionBounds.width > 0);
  assert.ok(blocked.obstruction.dialogBounds.width > 0);
  await chosen.goto(origin.replace('127.0.0.1','localhost'));
  assert.match((await api.workspace({method:'reattachPage', params:page})).text,/Sign in/);
  await chosen.goto(origin);
  const preview = await api.workspace({method:'previewFinish', params:{workspaceId:ws.workspaceId,keepPageIds:[]}});
  assert.deepEqual(preview.keptPageIds,[page.pageId]);
  await assert.rejects(api.workspace({method:'finishWorkspace', params:{workspaceId:ws.workspaceId, keepPageIds:[], operationId:'stale-finish', previewId:'obsolete'}}),{code:'finish_preview_changed'});
  const receipt = await api.workspace({method:'finishWorkspace', params:{workspaceId:ws.workspaceId, keepPageIds:[], operationId:'done', previewId:preview.previewId}});
  assert.equal(receipt.state,'completed');
  assert.equal(chosen.isClosed(),false);
  assert.deepEqual(recoverable(), []);
  const next = await newTask();
  async function adopt(work) {
    const offer = await app.hostCall('offerCurrentTab',{...work,targetId:target.id,origin});
    return api.workspace({method:'adoptCurrentTab', params:{workspaceId:work.workspaceId, adoptionToken:offer.adoptionToken}});
  }
  const oldOffer = await app.hostCall('offerCurrentTab',{...next,targetId:target.id,origin});
  await chosen.reload();
  await assert.rejects(api.workspace({method:'adoptCurrentTab', params:{workspaceId:next.workspaceId, adoptionToken:oldOffer.adoptionToken}}),{code:'adoption_expired'});
  const adoptedAgain = await adopt(next);
  assert.deepEqual(recoverable(), [next.workspaceId]);
  await api.workspace({method:'closeWorkspace', params:{workspaceId:next.workspaceId}});
  assert.deepEqual(recoverable(), []);
  assert.equal(chosen.isClosed(),false);
  const last = await newTask();
  const finalPage = await adopt(last);
  await chosen.close();
  await assert.rejects(api.workspace({method:'reattachPage', params:finalPage}),{code:'page_not_found'});
  assert.equal((await api.workspace({method:'getWorkspace', params:{workspaceId:last.workspaceId}})).pageAvailability,'closed');
  assert.deepEqual(recoverable(), []);
  assert.equal(await other.locator('button').innerText(),'Save');
  const restartTarget = await ctx.newPage();
  await restartTarget.goto(origin + '/resume');
  await restartTarget.bringToFront();
  const restartWork = await newTask();
  const historyKey = await restartTarget.evaluate(() => navigation.currentEntry.key);
  const bound = await app.hostCall('offerCurrentTab',{...restartWork,targetId:(await getActiveTarget(worker)).id,origin,bindOnApproval:true});
  const live = await api.workspace({method:'reattachPage', params:bound});
  const saveBeforeRestart = await api.act({observeBefore:true, ...bound, operationId:'save-before-restart', waitMs:3000,
    actions:[{kind:'click',ref:live.elements.find(el => el.name === 'Save').ref}]});
  assert.equal(saveBeforeRestart.receipt.state,'completed');
  const handoff = await api.workspace({method:'handOff', params:{workspaceId:bound.workspaceId}});
  const returned = await app.hostCall('returnToAgent',{...bound,controlGeneration:handoff.controlGeneration});
  assert.equal(returned.observation.pageId,bound.pageId);
  await app.close();
  app = await start();
  const history = await api.activity({method:'getRecoverySummary', params:{workspaceId:next.workspaceId}});
  assert.equal(history.closeReason,'explicit_close');
  const restartHistory = await api.activity({method:'getRecoverySummary', params:{workspaceId:restartWork.workspaceId}});
  assert.equal(restartHistory.mode,'agent');
  assert.equal(restartHistory.pages[0].pageAvailability,'managed');
  assert.equal(restartHistory.pages[0].origin,origin);
  const fresh = await api.workspace({method:'reattachPage', params:bound});
  assert.notEqual(fresh.controlGeneration, live.controlGeneration);
  assert.notEqual(fresh.documentId,live.documentId);
  assert.match(fresh.text,/Save/);
  const restoredFrame = await api.page({method:'captureVisual', params:{region:{x:0,y:0,width:80,height:50}, ...bound}});
  assert.equal(restoredFrame.documentId,fresh.documentId);
  assert.equal(restoredFrame.controlGeneration,fresh.controlGeneration);
  const recovered = app.sharedContext.pages().find(p => p.url() === origin + '/resume');
  assert.equal(await recovered.evaluate(() => navigation.currentEntry.key),historyKey);
  const url=origin.replace('127.0.0.1','localhost')+'/after-restart';
  assert.deepEqual(await api.open({...bound,url,documentId:fresh.documentId,controlGeneration:fresh.controlGeneration}),
    {workspaceId:bound.workspaceId,pageId:bound.pageId});
  assert.match((await api.observe(bound)).text,/Sign in/);
  assert.deepEqual((await api.workspace({method:'getWorkspace'})).map(ws => ws.workspaceId),[restartWork.workspaceId]);
  assert.equal((await api.activity({method:'getRecoverySummary', params:{workspaceId:last.workspaceId}})).closeReason,'service_shutdown');
  assert.equal(history.pages[0].pageId,adoptedAgain.pageId);
  assert.equal(history.pages[0].lastDisposition,'released');
  assert.equal(history.pages[0].nextAction,'request_tab_selection');
});
