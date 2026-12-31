import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createServer} from 'node:http';
import {once} from 'node:events';

test('source session reuses tabs and restores local groups with independent control',async t=>{
  const state = await mkdtemp(path.join(tmpdir(),'ob-resume-'));
  process.env.OPEN_BROWSER_STATE_DIR=state;
  process.env.OPEN_BROWSER_RESTORE_WORKSPACES='1';
  const {startApplication}=await import('./service.mjs');
  const {OpenBrowserClient}=await import('./sdk.mjs');
  const site=createServer((req,res)=>res.writeHead(200,{'Content-Type':'text/html'}).end('<main>'+req.url+'</main>'));
  let app;
  t.after(async()=>{await app?.close();site.closeAllConnections();site.close();await rm(state,{recursive:true,force:true,maxRetries:5});});
  site.listen(0,'127.0.0.1');await once(site,'listening');
  const origin='http://127.0.0.1:'+site.address().port;
  const start=()=>startApplication({headless:true,mode:'chromium'});
  app=await start();
  const api=new OpenBrowserClient();
  const one=await api.open({name:'First',url:origin+'/one',allowedOrigins:[origin]});
  const {workspaceId}=one;
  const {documentId,controlGeneration}=await api.observe(one);
  const reuse={...one,documentId,controlGeneration,url:origin+'/changed'};
  await assert.rejects(api.open({...reuse,url:'https://example.invalid/'}),{code:'origin_denied'});
  assert.deepEqual(await api.open(reuse),one);
  await assert.rejects(api.open(reuse),{code:'stale_document'});
  const two=await api.open({workspaceId,url:origin+'/two'});
  const other=await api.open({name:'Second',url:origin+'/other'});
  const focus = async handle => {
    const {documentId,controlGeneration}=await api.observe(handle);
    return {...handle,activate:{documentId,controlGeneration}};
  };
  // A desktop reattach must work without raising the browser window.
  const original = app.sharedContext.pages().find(page => page.url() === origin+'/changed');
  assert.ok(original);
  t.mock.method(original, 'bringToFront', () => assert.fail('reattach raised the window'));
  const fresh=await focus(one);
  const reattach=params=>api.workspace({method:'reattachPage',params});
  await assert.rejects(reattach({...one,activate:{documentId,controlGeneration}}),{code:'stale_document'});
  assert.equal((await reattach(fresh)).overview.visibility,'visible');
  assert.equal((await reattach(await focus(two))).overview.visibility,'visible');
  assert.equal((await reattach(one)).overview.visibility,'hidden');
  const beforeHandoff=await focus(other);
  await api.workspace({method:'handOff',params:other});
  await assert.rejects(reattach(beforeHandoff),{code:'workspace_under_user_control'});
  const ordinary=await app.sharedContext.newPage();
  await ordinary.goto(origin+'/manual');
  const {tabId}=(await api.workspace({method:'listOrdinaryTabs'})).find(t=>t.origin===origin);
  const manual=await api.workspace({method:'createWorkspace',params:{name:'Manual'}});
  const {pageId}=await api.workspace({method:'moveTabToWorkspace',params:{workspaceId:manual.workspaceId,tabId}});
  const handle={workspaceId:manual.workspaceId,pageId};
  await api.workspace({method:'handOff',params:handle});
  const checkManual=async()=>{
    const restored=await api.workspace({method:'getWorkspace',params:{workspaceId:manual.workspaceId}});
    assert.equal(restored.pages[0].pageId,pageId);
    assert.equal(restored.pages[0].mode,'human');
    await assert.rejects(api.observe(handle),{code:'workspace_under_user_control'});
  };
  await new Promise(resolve=>setTimeout(resolve,500));
  await app.close();
  // Simulate a sign-in redirect replacing the saved navigation entry.
  const {DatabaseSync}=await import('node:sqlite');
  const db=new DatabaseSync(path.join(state,'open-browser-access.sqlite'));
  try {
    assert.equal(db.prepare("UPDATE managed_resume SET entry=? WHERE task=? AND mode='human'").run('1'.repeat(64),other.workspaceId).changes,1);
    assert.equal(db.prepare("UPDATE human_resume SET entry=? WHERE task=?").run('0'.repeat(64),manual.workspaceId).changes,1);
  } finally { db.close(); }
  app=await start();
  await checkManual();
  const list=await api.workspace({method:'getWorkspace',params:{}});
  assert.equal(list.length,3);
  assert.equal(list.find(w=>w.workspaceId===other.workspaceId)?.pages[0].pageId,other.pageId);
  await assert.rejects(api.observe(other),{code:'workspace_under_user_control'});
  assert.deepEqual(list.find(w=>w.workspaceId===workspaceId).pages.map(p=>p.pageId).sort(),[one.pageId,two.pageId].sort());
  assert.equal(list.find(w=>w.workspaceId===other.workspaceId).pages[0].mode,'human');
  assert.match((await api.observe(one)).text,/changed/);
  assert.notEqual((await api.observe(one)).controlGeneration,controlGeneration);
  // Let Chromium flush the temporary profile, then simulate a browser crash.
  await new Promise(resolve=>setTimeout(resolve,3000));
  app.sharedContext.host.process.kill('SIGKILL');
  await app.closed;
  app=await start();
  await checkManual();
  assert.equal((await api.workspace({method:'getWorkspace',params:{}})).length,3);
  assert.match((await api.observe(one)).text,/changed/);
  await app.sharedContext.host.connection.send('Browser.close').catch(()=>{});
  await app.closed;
  app=await start();
  await checkManual();
  assert.equal((await api.workspace({method:'getWorkspace',params:{}})).length,3);
  const info=await api.workspace({method:'getWorkspace',params:{workspaceId:manual.workspaceId}});
  const {workerUrl}=await import('./native-browser-config.mjs');
  const worker=app.sharedContext.serviceWorkers().find(w=>w.url()===workerUrl);
  const group=()=>worker.evaluate(async()=>{
    const groups=await chrome.tabGroups.query({});
    return groups.find(g=>g.title.endsWith(' · Manual')) ?? null;
  });
  assert.equal((await group()).color,'green');
  const returned=await app.hostCall('returnToAgent',{...handle,controlGeneration:info.controlGeneration});
  assert.equal(returned.observation.pageId,pageId);
  assert.match((await api.observe(handle)).text,/manual/);
  for(let i=0;i<40 && (await group())?.color==='green';i++)
    await new Promise(resolve=>setTimeout(resolve,50));
  const active=await group();
  assert.ok(active && active.color!=='green',JSON.stringify(active));
  const receipt=await api.workspace({method:'finishWorkspace',params:{
    workspaceId:handle.workspaceId,keepPageIds:[pageId],operationId:'finish-restored'}});
  assert.equal(receipt.state,'completed');
  assert.equal(await group(),null);
});
