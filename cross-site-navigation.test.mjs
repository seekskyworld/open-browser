import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {createServer} from 'node:http';
import {once} from 'node:events';

test('local tasks follow cross-site navigation and redirects without broadening explicit permissions',async t=>{
  const state = await mkdtemp(path.join(tmpdir(),'ob-navigation-'));
  process.env.OPEN_BROWSER_STATE_DIR=state;
  process.env.OPEN_BROWSER_RESTORE_WORKSPACES='1';
  process.env.OPEN_BROWSER_AUTO_INSTALL_SKILLS='0';
  const {startApplication}=await import('./service.mjs');
  const {OpenBrowserClient}=await import('./sdk.mjs');
  const site=createServer((req,res)=>{
    if(req.url==='/start') return res.writeHead(200,{'Content-Type':'text/html'}).end(
      '<a target="_blank" href="'+second+'/popup">Popup</a><iframe src="'+second+'/private-frame"></iframe>');
    if(req.url==='/redirect') return res.writeHead(302,{location:second+'/landed'}).end();
    res.writeHead(200,{'Content-Type':'text/html'}).end('<main>'+req.url+'</main><button onclick="this.textContent=123">Test</button>');
  });
  let app;
  t.after(async()=>{await app?.close();site.closeAllConnections();site.close();await rm(state,{recursive:true,force:true,maxRetries:5});});
  site.listen(0,'127.0.0.1');await once(site,'listening');
  const origin='http://127.0.0.1:'+site.address().port;
  const second=origin.replace('127.0.0.1','localhost');
  const start=()=>startApplication({headless:true,mode:'chromium'});
  app=await start();
  const api=new OpenBrowserClient();
  t.after(()=>api.close());
  const {workspaceId}=await api.workspace({method:'createWorkspace',params:{name:'Default workspace'}});
  await api.open({workspaceId,url:origin+'/first'});
  const next=await api.open({workspaceId,url:second+'/second'});
  assert.match((await api.observe(next)).text,/second/);
  const stateBefore=await api.observe(next);
  await api.workspace({method:'handOff',params:next});
  await assert.rejects(api.open({...next,url:origin+'/manual',documentId:stateBefore.documentId,
    controlGeneration:stateBefore.controlGeneration}),{code:'workspace_under_user_control'});
  await app.hostCall('returnToAgent',next);
  await api.workspace({method:'closeWorkspace',params:{workspaceId}});

  const free=await api.open({name:'Cross-site',url:origin+'/start'});
  const reuseTab=async (handle,url)=>{
    const {documentId,controlGeneration}=await api.observe(handle);
    return api.open({...handle,documentId,controlGeneration,url});
  };
  const before=await api.observe({...free,includeFrames:true});
  assert.doesNotMatch(JSON.stringify(before.frames || []),/private-frame/);
  const popup=await api.act({...free,documentId:before.documentId,controlGeneration:before.controlGeneration,
    operationId:'cross-site-popup',actions:[{kind:'click',ref:before.elements.find(el=>el.name==='Popup').ref}],waitMs:5000});
  assert.equal(popup.state,'completed');
  const child={workspaceId:free.workspaceId,pageId:popup.openedPageIds[0]};
  assert.match((await api.observe(child)).text,/popup/);
  assert.doesNotMatch(JSON.stringify((await api.observe({...free,includeFrames:true})).frames || []),/private-frame/);
  await app.hostCall('closePage',child);
  assert.deepEqual(await reuseTab(free,second+'/next'),free);
  assert.match((await api.observe(free)).text,/next/);
  const redirected=await api.open({workspaceId:free.workspaceId,url:origin+'/redirect'});
  const landed=await api.observe(redirected);
  assert.match(landed.text,/landed/);
  const article=await api.observe({...redirected,extract:{mode:'article'}});
  assert.deepEqual(article.data.rows,[['/landed']]);
  await api.act({...redirected,documentId:landed.documentId,controlGeneration:landed.controlGeneration,
    operationId:'verify-cross-site',actions:[{kind:'click',ref:landed.elements[0].ref}],waitMs:3000});
  assert.match((await api.observe(redirected)).text,/123/);
  const frame=await api.page({method:'captureVisual',params:{...redirected,region:{x:0,y:0,width:80,height:50}}});
  assert.equal(frame.origin,second);
  await assert.rejects(reuseTab(free,'file:///tmp/private'),{code:'invalid_url'});

  const strict=await api.open({name:'Scoped',url:origin+'/scope',allowedOrigins:[origin]});
  await assert.rejects(reuseTab(strict,second+'/denied'),{code:'origin_denied'});
  const ordinary=await app.sharedContext.newPage();
  await ordinary.goto(origin+'/adopt');
  const choice=(await api.workspace({method:'listOrdinaryTabs'})).find(t=>t.origin===origin);
  const restricted=await api.workspace({method:'createWorkspace',params:{name:'Limited',allowedOrigins:[second]}});
  await assert.rejects(api.workspace({method:'moveTabToWorkspace',params:{workspaceId:restricted.workspaceId,tabId:choice.tabId}}),
    {code:'origin_denied'});
  await api.workspace({method:'closeWorkspace',params:{workspaceId:restricted.workspaceId}});
  const task=await api.workspace({method:'createWorkspace',params:{name:'Assigned'}});
  const handle=await api.workspace({method:'moveTabToWorkspace',params:{workspaceId:task.workspaceId,tabId:choice.tabId}});
  assert.deepEqual(await reuseTab(handle,second+'/assigned'),handle);
  await assert.rejects(api.open({workspaceId:handle.workspaceId,url:second+'/extra'}),{code:'single_tab_scope'});
  await app.close();
  app=await start();
  assert.match((await api.observe(redirected)).text,/landed/);
  assert.match((await api.observe(handle)).text,/assigned/);
  assert.deepEqual(await reuseTab(handle,origin+'/returned'),handle);
  assert.deepEqual(await reuseTab(free,origin+'/back'),free);
  await assert.rejects(reuseTab(strict,second+'/denied'),{code:'origin_denied'});
});
