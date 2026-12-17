import { t as msg } from './i18n.mjs';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

test('two Chromium workspaces download distinct PDFs with the same filename, automatically deliver both and clean up staging',async t=>{
  const state = await mkdtemp(path.join(tmpdir(),'open-browser-download-test-'));
  process.env.OPEN_BROWSER_STATE_DIR = state;
  const {startApplication} = await import('./service.mjs');
  const {OpenBrowserClient,localRequest} = await import('./sdk.mjs');
  const {socketPath,tokenPath,adminTokenPath,stateDir} = await import('./paths.mjs');
  const {writeFile} = await import('node:fs/promises');
  const {extensionId} = await import('./chromium-host.mjs');
  const downloads = new Map();
  const reports = new Map();
  let otherRequests = 0;
  const other = createServer((_req,res)=>{otherRequests++;res.writeHead(200,{'Content-Disposition':'attachment; filename=other.txt'}).end('other');});
  other.listen(0,'127.0.0.1'); await once(other,'listening');
  const otherOrigin = 'http://127.0.0.1:'+other.address().port;
  let lateResponse;
  const site = createServer(async (req,res)=>{
    const url = new URL(req.url,'http://localhost'), key = url.searchParams.get('key');
    if (url.pathname === '/late') { lateResponse = res; return; }
    if (url.pathname === '/redirect') return res.writeHead(302,{location:'/file?key='+key}).end();
    if (url.pathname === '/double') return res.writeHead(307,{location:'/redirect?key='+key}).end();
    if (url.pathname === '/file') {
      downloads.set(key, (downloads.get(key)||0) + 1);
      const report = await app.sharedContext.newPage();
      try {
        await report.setContent('<h1>Workspace report</h1><p>Account ' + (key.startsWith('alpha') ? 'alpha' : 'beta') + '</p>');
        const bytes = await report.pdf();
        reports.set(key,bytes);
        res.writeHead(200,{'Content-Type':'application/pdf','Content-Disposition':'attachment; filename="report.pdf"'}).end(bytes);
      } finally { await report.close(); }
    } else res.writeHead(200,{'Content-Type':'text/html; charset=utf-8'}).end('<a href="/file?key='+key+'">Download report</a> <a href="'+otherOrigin+'/file">Other origin</a> <a href="/late">Late report</a>');
  });
  site.listen(0,'127.0.0.1'); await once(site,'listening');
  const origin = 'http://127.0.0.1:'+site.address().port;
  let app;
  t.after(async()=>{
    await app?.close();
    for(const srv of [site,other]) {srv.closeAllConnections(); await new Promise(resolve=>srv.close(resolve));}
    await rm(state,{recursive:true,force:true,maxRetries:6,retryDelay:200});
  });
  app = await startApplication({headless:true,mode:'chromium'});
  const sdk = new OpenBrowserClient();
  const admin = (m,p)=>localRequest(socketPath,adminTokenPath,'/v1/admin',m,p);
  const make = async key=>{
    const {workspaceId} = await sdk.workspace({method:'createWorkspace', params:{name:key,allowedOrigins:[origin]}});
    const page = await sdk.open({workspaceId, url:origin+'/?key='+key});
    const tab = app.sharedContext.pages().find(item=>item.url()===origin+'/?key='+key);
    return {key,workspaceId,page,tab};
  };
  const [a,b] = await Promise.all([make('alpha'),make('beta')]);
  const click = async (task,name, expectCompletion = true) => {
    const view = await sdk.observe(task.page);
    const ref = view.elements.find(el=>el.name===name)?.ref;
    assert.ok(ref,name);
    let receipt = await sdk.call('act',{...task.page,documentId:view.documentId,controlGeneration:view.controlGeneration,
      operationId:crypto.randomUUID(),actions:[{kind:'click',ref}]});
    while (['queued','running'].includes(receipt.state)) {
      await delay(40);
      receipt = await sdk.activity({method:'getOperation', params:{workspaceId:task.workspaceId, operationId:receipt.operationId}});
    }
    if (expectCompletion) assert.equal(receipt.state,'completed',name+' '+JSON.stringify(receipt));
    return receipt;
  };
  const [files] = await Promise.all([
    Promise.all([a,b].map(task=>task.tab.waitForEvent('download',{timeout:30_000}))),
    Promise.all([click(a,'Download report'),click(b,'Download report')])
  ]);
  const temporary = await Promise.all(files.map(f=>f.path()));
  const get = task=>sdk.files({method:'listDownloads', params:{workspaceId:task.workspaceId}});
  async function ready(task) {
    for(let n=0;n<80;n++){const [file]=await get(task);if(file?.state==='kept')return file;await delay(50);}
    assert.fail('file not ready');
  }
  const [first,second] = await Promise.all([ready(a),ready(b)]);
  assert.equal(first.filename,'report.pdf'); assert.equal(second.filename,'report.pdf');
  assert.equal(first.mimeType,'application/pdf'); assert.equal(second.mimeType,'application/pdf');
  assert.notEqual(first.downloadId,second.downloadId);
  assert.equal(first.pageId,a.page.pageId); assert.equal(second.pageId,b.page.pageId);
  assert.equal(reports.get('alpha').subarray(0,5).toString(),'%PDF-');
  assert.equal(reports.get('beta').subarray(0,5).toString(),'%PDF-');
  assert.ok(!reports.get('alpha').equals(reports.get('beta')));
  assert.deepEqual(await readFile(temporary[0]),reports.get('alpha'));
  assert.deepEqual(await readFile(temporary[1]),reports.get('beta'));
  const entry = (task,id)=>({workspaceId:task.workspaceId,downloadId:id});
  await assert.rejects(sdk.files({method:'cancelDownload', params:entry(b,first.downloadId)}),{code:'download_not_found'});
  const grantee = await admin('pair',{name:'readonly'});
  const grantToken = path.join(state,'reader.token');await writeFile(grantToken,grantee.token);
  await admin('grant',{principalId:grantee.principalId,workspaceId:a.workspaceId,permission:'read'});
  const viewer = new OpenBrowserClient({tokenPath:grantToken});
  assert.deepEqual(await viewer.files({method:'listDownloads', params:{workspaceId:a.workspaceId}}),[first]);
  await assert.rejects(viewer.files({method:'listDownloads', params:{workspaceId:b.workspaceId}}),{code:'workspace_not_found'});
  await assert.rejects(viewer.files({method:'cancelDownload', params:entry(a,first.downloadId)}),{code:'forbidden'});
  await assert.rejects(localRequest(socketPath,tokenPath,'/v1/call','keepDownload',entry(a,first.downloadId)),{code:'forbidden'});

  assert.ok(first.outputId);
  assert.deepEqual((await sdk.files({method:'listOutputs', params:{workspaceId:a.workspaceId}})).map(o=>o.id),[first.outputId]);
  assert.deepEqual((await sdk.files({method:'listOutputs', params:{workspaceId:b.workspaceId}})).map(o=>o.id),[second.outputId]);
  const ui = await app.sharedContext.newPage();
  await ui.goto('chrome-extension://'+extensionId+'/popup.html');
  // The popup loads workspaces after navigation. Both reports have the same
  // name, so the selected task and its page must be ready before clicking.
  await ui.waitForFunction(id => Array.from(document.querySelector('#workspaces').options)
    .some(option => option.value === id), a.workspaceId);
  assert.equal(await ui.locator('#workspaces').selectOption(a.workspaceId), a.workspaceId);
  await ui.waitForFunction(id => document.querySelector('#pages').value === id, a.page.pageId);
  await ui.locator('#downloads summary').click();
  assert.equal(await ui.getByRole('button',{name:msg("Keep file")}).count(),0);
  await ui.getByRole('button',{name:msg("Show saved location")}).waitFor({timeout:5000});
  const saved = await app.hostCall('keepDownload',entry(a,first.downloadId));
  assert.ok(saved.path.startsWith(path.join(stateDir,'open-browser-deliveries',a.workspaceId,first.downloadId)+path.sep));
  assert.deepEqual(await readFile(saved.path),reports.get('alpha'));
  assert.equal(saved.output.parts[0].mimeType,'application/pdf');
  const outputs = await sdk.files({method:'listOutputs', params:{workspaceId:a.workspaceId}});
  assert.deepEqual(outputs,[saved.output]);
  const target=await sdk.observe(a.page);
  const prepare={...a.page,origin:new URL(a.tab.url()).origin,documentId:target.documentId,
    controlGeneration:target.controlGeneration,outputId:saved.output.id};
  await assert.rejects(viewer.files({method:'prepareUpload', params:prepare}),{code:'forbidden'});
  await assert.rejects(sdk.files({method:'prepareUpload', params:{...prepare,outputId:second.outputId}}),{code:'output_not_found'});
  const file=await sdk.files({method:'prepareUpload', params:prepare});
  assert.equal(file.name,first.filename);
  assert.equal(file.size,reports.get('alpha').length);
  assert.deepEqual(await sdk.files({method:'listUploads', params:{workspaceId:a.workspaceId}}),[file]);
  assert.deepEqual(await viewer.files({method:'listOutputs', params:{workspaceId:a.workspaceId}}),[saved.output]);
  assert.equal((await viewer.files({method:'readOutput', params:{workspaceId:a.workspaceId, outputId:saved.output.id, limit:64*1024}})).done,true);
  const firstChunk = await sdk.files({method:'readOutput', params:{workspaceId:a.workspaceId,outputId:saved.output.id,limit:32}});
  assert.equal(firstChunk.bytes,32);
  assert.equal(firstChunk.done,false);
  const remainder = await sdk.files({method:'readOutput', params:{workspaceId:a.workspaceId,outputId:saved.output.id,offset:firstChunk.nextOffset,limit:64*1024}});
  assert.equal(Buffer.concat([Buffer.from(firstChunk.data,'base64'),Buffer.from(remainder.data,'base64')]).compare(reports.get('alpha')),0);
  await click(b,'Other origin',false);
  assert.equal(otherRequests,0);
  assert.equal((await get(b)).length,1);
  assert.ok((await sdk.workspace({method:'getWorkspace', params:{workspaceId:b.workspaceId}})).blockedOrigins.some(item => item.origin === otherOrigin && item.reason === 'origin_denied'));
  await assert.rejects(sdk.files({method:'cancelDownload', params:entry(b,second.downloadId)}),{code:'download_already_kept'});
  assert.equal((await sdk.workspace({method:'finishWorkspace', params:{workspaceId:a.workspaceId, keepPageIds:[], operationId:'finish-a'}})).state,'completed');
  assert.deepEqual(await sdk.files({method:'listOutputs', params:{workspaceId:a.workspaceId}}),[saved.output]);
  const afterFinish = await sdk.files({method:'readOutput', params:{workspaceId:a.workspaceId, outputId:saved.output.id, limit:64*1024}});
  assert.equal(Buffer.from(afterFinish.data,'base64').compare(reports.get('alpha')),0);
  await sdk.workspace({method:'closeWorkspace', params:{workspaceId:b.workspaceId}});
  for (const file of temporary) await assert.rejects(stat(file),{code:'ENOENT'});
  assert.deepEqual(await readFile(saved.path),reports.get('alpha'));
  assert.deepEqual([...downloads.entries()].sort(),[['alpha',1],['beta',1]]);

  // Page.navigate reports ERR_ABORTED for an attachment in a managed popup.
  // Keep its tracker alive and deliver exactly once to the initiating page.
  const popup = await make('popup');
  await popup.tab.evaluate(()=>{ document.querySelector('a').target='_blank'; });
  const pageCount = app.sharedContext.pages().length;
  const receipt = await click(popup,'Download report');
  assert.equal(receipt.openedPageIds,undefined);
  const attachment = await ready(popup);
  assert.equal(attachment.pageId,popup.page.pageId);
  const copy = await sdk.files({method:'readOutput', params:{
    workspaceId:popup.workspaceId, outputId:attachment.outputId, limit:64*1024,
  }});
  assert.deepEqual(Buffer.from(copy.data,'base64'),reports.get('popup'));
  assert.equal(downloads.get('popup'),1);
  for(let n=0;n<80 && app.sharedContext.pages().length!==pageCount;n++) await delay(50);
  assert.equal(app.sharedContext.pages().length,pageCount);
  await sdk.workspace({method:'closeWorkspace', params:{workspaceId:popup.workspaceId}});

  // An async export creates a native temporary target outside the original
  // trusted click. Its attachment must be readable only in the opener's task.
  async function checkExport(key,route) {
    const url = origin+'/?key='+key;
    const page = await sdk.open({name:key,url});
    const task = {workspaceId:page.workspaceId,page,tab:app.sharedContext.pages().find(p=>p.url()===url)};
    await task.tab.evaluate(href=>{
      const button = document.createElement('button');
      button.textContent = 'Generate file';
      button.onclick = () => setTimeout(()=>{
        const link = document.createElement('a');
        link.href = href;
        link.target = '_blank';
        link.rel = 'opener';
        link.click();
      },50);
      document.body.append(button);
    },'/'+route+'?key='+key);
    await click(task,'Generate file');
    const result = await ready(task);
    assert.equal(result.pageId,task.page.pageId);
    const content = await sdk.files({method:'readOutput',params:{
      workspaceId:task.workspaceId,outputId:result.outputId,limit:64*1024,
    }});
    assert.deepEqual(Buffer.from(content.data,'base64'),reports.get(key));
    assert.equal(downloads.get(key),1);
    assert.equal((await get(task)).length,1);
    await sdk.workspace({method:'closeWorkspace',params:{workspaceId:task.workspaceId}});
  }
  await checkExport('async','file');
  await Promise.all([checkExport('alpha-redirect','redirect'),checkExport('beta-redirect','double')]);

  // A same-origin in-memory export exercises the real Chromium download
  // manager while bytes are still being copied to its temporary artifact.
  const active = await make('inflight');
  await active.tab.evaluate(()=>{
    const exportLink = document.createElement('a');
    exportLink.href = URL.createObjectURL(new Blob(Array(96).fill(new Uint8Array(1024*1024))));
    exportLink.download = 'large.bin';
    exportLink.textContent = 'Large export';
    document.body.append(exportLink);
  });
  const cancellation = active.tab.waitForEvent('download',{timeout:30_000}).then(async artifact=>{
    // Subscribe while Chromium still owns this artifact; some platforms release
    // its protocol handle as soon as the cancellation receipt is delivered.
    const failure = artifact.failure();
    const [started] = await get(active);
    assert.equal(started.state,'receiving');
    assert.equal((await sdk.files({method:'cancelDownload', params:{workspaceId:active.workspaceId, downloadId:started.downloadId}})).state,'cancelled');
    assert.match(await failure,/cancel/i);
    await assert.rejects(app.hostCall('keepDownload',entry(active,started.downloadId)),{code:'download_not_ready'});
    assert.equal((await get(active))[0].state,'cancelled');
  });
  await Promise.all([click(active,'Large export'),cancellation]);
  await sdk.workspace({method:'closeWorkspace', params:{workspaceId:active.workspaceId}});

  const late = await make('late');
  let lateDownloads = 0;
  late.tab.on('download',()=>lateDownloads++);
  // Start the request as the page would after an asynchronous form callback.
  // The fixture withholds attachment headers until after delivery.
  const before = await sdk.workspace({method:'getWorkspace', params:{workspaceId:late.workspaceId}});
  const denied = late.tab.waitForEvent('requestfailed',{predicate:r=>r.url().endsWith('/late'),timeout:8000});
  await late.tab.evaluate(()=>{setTimeout(()=>document.querySelector('[href="/late"]').click(),0);});
  for(let n=0;!lateResponse && n<80;n++) await delay(25);
  assert.ok(lateResponse);
  const finish = sdk.workspace({method:'finishWorkspace', params:{workspaceId:late.workspaceId, keepPageIds:[late.page.pageId], operationId:'finish-late'}});
  for(let n=0;n<80;n++) {
    const current = await sdk.workspace({method:'getWorkspace', params:{workspaceId:late.workspaceId}}).catch(()=>null);
    if (!current || current.controlGeneration !== before.controlGeneration) break;
    await delay(20);
  }
  lateResponse.writeHead(200,{'Content-Disposition':'attachment; filename=late.txt'}).end('late data');
  await denied;
  assert.equal((await finish).state,'completed');
  assert.equal(lateDownloads,0);
});

test('automatic delivery is idempotent, fails without publishing partial files, and excludes manual downloads',async t=>{
  const {WorkspaceDownloads}=await import('./downloads.mjs');
  const {stateDir}=await import('./paths.mjs');
  const {OutputStore}=await import('./output-store.mjs');
  const origin='https://files.example.test';
  const ws={id:crypto.randomUUID(),mode:'agent',origins:new Set([origin])};
  const root=path.join(stateDir,'open-browser-deliveries');
  const store=new OutputStore(root);
  const delivered=[];
  const files=new WorkspaceDownloads(ws,store,{onKept:(...ids)=>delivered.push(ids)});
  t.after(async()=>{
    await files.close();
    await rm(path.join(root,ws.id),{force:true,recursive:true});
  });
  const source=async id=>{
    const directory=path.join(stateDir,'open-browser-downloads',ws.id);
    const {mkdir,writeFile}=await import('node:fs/promises');
    await mkdir(directory,{recursive:true});
    const filePath=path.join(directory,id);
    await writeFile(filePath,id);
    return files.receiveNative('page',{id,url:origin+'/file',filePath,suggestedFilename:'same.txt'});
  };
  t.mock.method(store,'publishFile',async()=>{throw Object.assign(Error(),{code:'output_unavailable'})},{times:1});
  const id=await source('agent');
  files.updateNative('agent',{state:'completed'});
  files.updateNative('agent',{state:'completed'});
  await assert.rejects(files.keep(id),{code:'output_unavailable'});
  assert.equal(files.get(id).info.error,'delivery_failed');
  assert.deepEqual(await files.listOutputs(),[]);
  await assert.rejects(stat(path.join(root,ws.id,id,'same.txt')),{code:'ENOENT'});
  const [a,b]=await Promise.all([files.keep(id),files.keep(id)]);
  assert.equal(a.output.id,b.output.id);
  assert.deepEqual(delivered,[[id,a.output.id]]);
  ws.mode='human';
  const manual=await source('manual');
  ws.mode='agent';
  files.updateNative('manual',{state:'completed'});
  assert.equal(files.get(manual).info.state,'ready');
  assert.equal(files.get(manual).saving,undefined);
  assert.deepEqual(await files.listOutputs(),[a.output]);
});
