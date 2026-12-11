import { t as msg } from './i18n.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtemp, rm } from 'node:fs/promises';
import { once } from 'node:events';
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
  const site = createServer((req, res) => {
    if (req.url === '/login') {
      res.writeHead(302, {'set-cookie':'fixture_session=active; Max-Age=3600; HttpOnly; SameSite=Strict; Path=/',location:'/'});
      return res.end();
    }
    if (req.headers.cookie !== 'fixture_session=active') return res.writeHead(401).end('Sign in');
    res.writeHead(200, {'content-type':'text/html'});
    if (req.url === '/canvas') return res.end('<canvas tabindex="0" onclick="this.dataset.click=1" onkeydown="this.dataset.key=event.key"></canvas>');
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
  const start = () => startApplication({mode:'chromium',headless:true});
  app = await start();
  const ctx = app.sharedContext;
  const other = await ctx.newPage(), chosen = await ctx.newPage();
  await other.goto(origin + '/login');
  await chosen.goto(origin);
  await chosen.evaluate(() => { document.querySelector('button').textContent = 'Selected session'; });
  const worker = ctx.serviceWorkers()[0];
  await chosen.bringToFront();
  const target = await worker.evaluate(async () => {
    const [tab] = await chrome.tabs.query({active:true, lastFocusedWindow:true});
    return (await chrome.debugger.getTargets()).find(t => t.tabId === tab.id && t.type === 'page');
  });
  const newTask = async () => ({workspaceId:(await api.createWorkspace({name:'Session review'})).workspaceId});
  const ws = await newTask();
  const panel = await ctx.newPage();
  await panel.goto('chrome-extension://' + extensionId + '/popup.html#tab-' + target.tabId);
  await chosen.bringToFront();
  await panel.locator('#adopt-alias').fill('Work');
  const startTime = performance.now();
  const {nextCursor} = await api.eventCursor(ws.workspaceId);
  await panel.locator('#adopt').click();
  const {event} = await api.waitForEvent(ws,{after:nextCursor,kind:'page_bound',timeoutMs:3000});
  assert.ok(event);
  const page = {...ws,pageId:event.pageId};
  const first = await api.reattachPage(page);
  t.diagnostic('user selection to first observation: ' + Math.round(performance.now()-startTime) + ' ms');
  assert.match(first.text,/Selected session/);

  await assert.rejects(api.openPage(ws.workspaceId,origin), {code:'single_tab_scope'});
  const {receipt:clickReceipt} = await api.observeAndAct(page, {operationId:'select', waitMs:3000, observeAfter:'delta',
    actions:[{kind:'click',ref:first.elements.find(el => el.name === 'Selected session').ref}]});
  assert.equal(clickReceipt.state,'completed');
  assert.equal(await chosen.locator('button').getAttribute('data-clicked'),'1');
  let lastGeneration = first.controlGeneration;
  for (let i=0; i<10; i++) {
    const human = await api.handOff(ws.workspaceId);
    await assert.rejects(api.reattachPage(page), {code:'workspace_under_user_control'});
    const waiting = api.reattachPage(page,{waitMs:3000});
    const returned = await app.hostCall('returnToAgent',{...page,controlGeneration:human.controlGeneration});
    assert.equal(returned.observation.pageId,page.pageId);
    const fresh = await waiting;
    assert.equal(fresh.pageId, first.pageId);
    assert.notEqual(fresh.controlGeneration, lastGeneration);
    assert.match(fresh.text,/Selected session/);
    lastGeneration = fresh.controlGeneration;
  }
  const state = await api.getWorkspace(ws.workspaceId);
  await assert.rejects(api.call('getWorkspace',{...ws,profileId:'different'}),{code:'profile_mismatch'});
  assert.equal(state.accountAlias, 'Work');
  assert.equal(state.pages.length, 1);
  assert.equal(state.pages[0].readyForAgent,true);
  assert.equal(state.pages[0].syncState,'synced');
  assert.ok(state.pages[0].syncRevision >= 21);
  const canvas = await api.canvasSnapshot(page);
  assert.deepEqual(canvas.nodes,[{id:'draft',label:'Draft',selected:true}]);
  assert.equal(canvas.edges[0].id, 'ab');
  assert.deepEqual(canvas.messages,[{role:'assistant',text:'Finished'}]);
  assert.deepEqual(canvas.attachments,[{label:'Report'}]);
  const adoptedCursor = await api.eventCursor(ws.workspaceId);
  const report = await api.observe(page);
  const reportRef = report.elements.find(element => element.name === 'Report')?.ref;
  assert.ok(reportRef);
  await api.act(page, {documentId:report.documentId, controlGeneration:report.controlGeneration,
    operationId:'adopted-download', actions:[{kind:'click', ref:reportRef}]});
  const adoptedDownload = await api.waitForEvent(page, {after:adoptedCursor.nextCursor, kind:'download', timeoutMs:3000});
  assert.equal(adoptedDownload.event?.state, 'receiving');
  const adoptedDownloads = await api.listDownloads(ws.workspaceId);
  assert.equal(adoptedDownloads.length, 1);
  await api.cancelDownload(ws.workspaceId, adoptedDownloads[0].downloadId);
  await chosen.locator('.react-flow__node').evaluate(el=>el.classList.remove('selected'));
  assert.notEqual((await api.canvasSnapshot(page)).snapshotVersion, canvas.snapshotVersion);
  await chosen.goto(origin + '/canvas');
  const unsupported = await api.canvasSnapshot(page);
  assert.equal(unsupported.reason,'canvas_without_semantic_adapter');
  assert.equal(unsupported.semanticStatus,'unsupported');
  assert.equal(unsupported.fallback.visualStatus,'pixel_permission_required');
  assert.equal(unsupported.fallback.grant,'extension_pixel_permission');
  await panel.reload();
  await panel.locator('#pixel-permission').filter({hasText:msg('Allow screenshots for this task · {0}', origin)}).click();
  assert.equal((await api.canvasSnapshot(page)).fallback.visual,'captureVisual');
  for (const type of ['click','key']) {
    await new Promise(resolve => setTimeout(resolve,160));
    const frame = await api.captureVisual(page,{region:{x:0,y:0,width:220,height:120}});
    const operationId = 'canvas-' + type;
    await api.act(page,{operationId,documentId:frame.documentId,controlGeneration:frame.controlGeneration,
      actions:[{kind:'spatial',frameId:frame.frameId,action:{type,x:40,y:40,...(type === 'key' && {keys:['a']})}}]});
    const result = await api.getOperation(ws.workspaceId,operationId,{waitMs:3000});
    assert.equal(result.state,'completed',JSON.stringify(result));
  }
  assert.equal(await chosen.locator('canvas').getAttribute('data-key'),'a');
  assert.equal(await chosen.locator('canvas').getAttribute('data-click'),'1');
  await chosen.goto(origin);
  const beforeBlock = await api.observe(page);
  const save = beforeBlock.elements.find(el => el.name === 'Save');
  await chosen.evaluate(() => {
    const cover = document.createElement('aside');
    cover.style.cssText = 'position:fixed;inset:0;z-index:10';
    cover.setAttribute('role','dialog');
    document.body.append(cover);
  });
  await api.act(page,{documentId:beforeBlock.documentId,controlGeneration:beforeBlock.controlGeneration,
    operationId:'blocked',actions:[{kind:'click',ref:save.ref}]});
  const blocked = await api.getOperation(ws.workspaceId,'blocked',{waitMs:8000});
  assert.equal(blocked.error,'target_obscured');
  assert.equal(blocked.obstruction.element,'aside');
  assert.equal(blocked.obstruction.inDialog,true);
  assert.equal(blocked.obstruction.cause,'foreground_dialog');
  assert.equal(blocked.obstruction.nextAction,'inspect_dialog');
  assert.equal(typeof blocked.obstruction.inputGuard,'string');
  assert.ok(blocked.obstruction.obstructionBounds.width > 0);
  assert.ok(blocked.obstruction.dialogBounds.width > 0);
  await chosen.goto(origin.replace('127.0.0.1','localhost'));
  await assert.rejects(api.reattachPage(page),{code:'origin_denied'});
  await chosen.goto(origin);
  const preview = await api.previewFinish(ws.workspaceId);
  assert.deepEqual(preview.keptPageIds,[page.pageId]);
  await assert.rejects(api.finishWorkspace(ws.workspaceId,[],'stale-finish','obsolete'),{code:'finish_preview_changed'});
  const receipt = await api.finishWorkspace(ws.workspaceId,[],'done',preview.previewId);
  assert.equal(receipt.state,'completed');
  assert.equal(chosen.isClosed(),false);
  const next = await newTask();
  async function adopt(work) {
    const offer = await app.hostCall('offerCurrentTab',{...work,targetId:target.id,origin});
    return api.adoptCurrentTab(work.workspaceId,offer.adoptionToken);
  }
  const oldOffer = await app.hostCall('offerCurrentTab',{...next,targetId:target.id,origin});
  await chosen.reload();
  await assert.rejects(api.adoptCurrentTab(next.workspaceId,oldOffer.adoptionToken),{code:'adoption_expired'});
  const adoptedAgain = await adopt(next);
  await api.closeWorkspace(next.workspaceId);
  assert.equal(chosen.isClosed(),false);
  const last = await newTask();
  const finalPage = await adopt(last);
  await chosen.close();
  await assert.rejects(api.reattachPage(finalPage),{code:'page_not_found'});
  assert.equal((await api.getWorkspace(last.workspaceId)).pageAvailability,'closed');
  assert.equal(await other.locator('button').innerText(),'Save');
  const restartTarget = await ctx.newPage();
  await restartTarget.goto(origin + '/resume');
  await restartTarget.bringToFront();
  const getActiveTarget = async worker => worker.evaluate(async () => {
    const [tab] = await chrome.tabs.query({active:true,lastFocusedWindow:true});
    return (await chrome.debugger.getTargets()).find(t => t.tabId === tab.id && t.type === 'page');
  });
  const restartWork = await newTask();
  const historyKey = await restartTarget.evaluate(() => navigation.currentEntry.key);
  const bound = await app.hostCall('offerCurrentTab',{...restartWork,targetId:(await getActiveTarget(worker)).id,origin,bindOnApproval:true,resumeOnRestart:true});
  const live = await api.reattachPage(bound);
  const saveBeforeRestart = await api.observeAndAct(bound,{waitMs:3000,
    actions:[{kind:'click',ref:live.elements.find(el => el.name === 'Save').ref}]});
  assert.equal(saveBeforeRestart.receipt.state,'completed');
  const handoff = await api.handOff(bound.workspaceId);
  const returned = await app.hostCall('returnToAgent',{...bound,controlGeneration:handoff.controlGeneration});
  assert.equal(returned.observation.pageId,bound.pageId);
  await app.close();
  app = await start();
  const history = await api.getRecoverySummary(next.workspaceId);
  assert.equal(history.closeReason,'explicit_close');
  const restartHistory = await api.getRecoverySummary(restartWork.workspaceId);
  assert.equal(restartHistory.mode,'agent');
  assert.equal(restartHistory.pages[0].pageAvailability,'managed');
  assert.equal(restartHistory.pages[0].origin,origin);
  const fresh = await api.reattachPage(bound);
  assert.notEqual(fresh.controlGeneration, live.controlGeneration);
  assert.notEqual(fresh.documentId,live.documentId);
  assert.match(fresh.text,/Save/);
  const recovered = app.sharedContext.pages().find(p => p.url() === origin + '/resume');
  assert.equal(await recovered.evaluate(() => navigation.currentEntry.key),historyKey);
  assert.deepEqual((await api.listWorkspaces()).map(ws => ws.workspaceId),[restartWork.workspaceId]);
  assert.equal((await api.getRecoverySummary(last.workspaceId)).closeReason,'service_shutdown');
  assert.equal(history.pages[0].pageId,adoptedAgain.pageId);
  assert.equal(history.pages[0].lastDisposition,'released');
  assert.equal(history.pages[0].nextAction,'request_tab_selection');
});
