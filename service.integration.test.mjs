import { toolRequest } from './api-contract.mjs';
import { t as msg } from './i18n.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { request } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const projectDir = fileURLToPath(new URL('./', import.meta.url));

async function cli(method, params, stateDir, options = {}) {
  if (!method.startsWith('admin.')) ({method, params} = toolRequest(method, params));
  const child = spawn(process.execPath, [path.join(projectDir, 'cli.mjs'), method], {
    env: { ...process.env, OPEN_BROWSER_STATE_DIR: stateDir, ...options.env },
  });
  const finished = once(child, 'close');
  let output = '';
  let errors = '';
  child.stdout.setEncoding('utf8').on('data', chunk => { output += chunk; });
  child.stderr.setEncoding('utf8').on('data', chunk => { errors += chunk; });
  child.stdin.end(JSON.stringify(params));
  const status = (await finished)[0];
  if(options.error) { assert.equal(status,1); return JSON.parse(errors).error.code; }
  assert.equal(status, 0, errors);
  return JSON.parse(output);
}

async function tryAnonymousRequest(socketPath) {
  return new Promise((resolve, reject) => {
    const req = request({ socketPath, path: '/v1/call', method: 'POST' }, res => {
      res.resume();
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    req.end(JSON.stringify({ method: 'getWorkspace' }));
  });
}

test('a CLI-created page survives process exit and can be observed by an authorized MCP client', async () => {
  const stateDir = await mkdtemp(path.join(tmpdir(), 'ob-service-'));
  const original = process.env.OPEN_BROWSER_STATE_DIR;
  const mcp = new Client({ name: 'open-browser-integration', version: '0.1.0' });
  let app;
  try {
    process.env.OPEN_BROWSER_STATE_DIR = stateDir;
    const { startApplication } = await import('./service.mjs');
    const { socketPath } = await import('./paths.mjs');
    app = await startApplication({ headless: true, mode: 'web' });
    assert.equal(await tryAnonymousRequest(socketPath), 403);

    const workspace = await cli('createWorkspace', { name: '测试任务' }, stateDir);
    const handle = await cli('open', {
      workspaceId: workspace.workspaceId, url: app.studio.demoUrl,
    }, stateDir);
    assert.equal(handle.workspaceId, workspace.workspaceId);
    await mcp.connect(new StdioClientTransport({
      command: process.execPath, args: [path.join(projectDir, 'mcp.mjs')],
      env: { OPEN_BROWSER_STATE_DIR: stateDir },
    }));
    const observation = await mcp.callTool({ name: 'observe', arguments: handle });
    assert.ok(!observation.isError, observation.content[0].text);
    const snapshot = JSON.parse(observation.content[0].text);
    assert.ok(snapshot.documentId && snapshot.controlGeneration);
    assert.ok(snapshot.elements.some(el => el.role === 'button' && el.name.includes(msg("Sign in"))));
    assert.ok(!JSON.stringify(snapshot).includes(app.studio.demoAccount.password));
    const readerToken = path.join(stateDir,'reader-token');
    const {principalId} = await cli('admin.pair',{name:'visual-reader',tokenFile:readerToken},stateDir);
    const readerEnv={OPEN_BROWSER_CLIENT_TOKEN_FILE:readerToken};
    const readerMcp=new Client({name:'visual-readonly',version:'1.0.0'});
    const {OpenBrowserClient}=await import('./sdk.mjs');
    const reader=new OpenBrowserClient({tokenPath:readerToken});
    const scope={principalId,workspaceId:handle.workspaceId};
    const origin=new URL(app.studio.demoUrl).origin;
    const fileArgs={...handle,origin,documentId:snapshot.documentId,controlGeneration:snapshot.controlGeneration,
      name:'task.txt',data:Buffer.from('Task output').toString('base64')};
    const prepared=await mcp.callTool({name:'files',arguments:{method:'prepareUpload',params:fileArgs}});
    assert.ok(!prepared.isError,prepared.content[0].text);
    const taskFile=JSON.parse(prepared.content[0].text);
    assert.ok(taskFile.fileId);
    assert.equal(taskFile.size,11);
    assert.deepEqual(await cli('listUploads',handle,stateDir),[taskFile]);
    assert.equal(Object.hasOwn(taskFile,'data'),false);
    const region={x:0,y:0,width:80,height:50};
    const args={...handle,region};
    try {
      await readerMcp.connect(new StdioClientTransport({command:process.execPath,args:[path.join(projectDir,'mcp.mjs')],
        env:{OPEN_BROWSER_STATE_DIR:stateDir,...readerEnv}}));
      async function denied(code) {
        await assert.rejects(reader.page({method:'captureVisual', params:{region, ...handle}}),{code});
        assert.equal(await cli('captureVisual',args,stateDir,{env:readerEnv,error:true}),code);
        const response=await readerMcp.callTool({name:'page',arguments:{method:'captureVisual',params:args}});
        assert.equal(response.isError,true);
        assert.equal(JSON.parse(response.content[0].text).code,code);
      }
      await denied('workspace_not_found');
      const openExisting=()=>reader.open({workspaceId:handle.workspaceId,url:app.studio.demoUrl});
      await assert.rejects(openExisting(),{code:'workspace_not_found'});
      await cli('admin.grant',{...scope,permission:'read'},stateDir);
      await assert.rejects(openExisting(),{code:'forbidden'});
      await assert.rejects(reader.page({method:'recordVisual',params:{...handle,action:'start'}}),{code:'forbidden'});
      assert.equal((await reader.workspace({method:'getWorkspace'})).length,1);
      assert.equal((await reader.workspace({method:'getWorkspace',params:{workspaceId:handle.workspaceId}})).pages.length,1);
      const deniedUpload=await readerMcp.callTool({name:'files',arguments:{method:'prepareUpload',params:fileArgs}});
      assert.equal(deniedUpload.isError,true);
      assert.equal(JSON.parse(deniedUpload.content[0].text).code,'forbidden');
      // Pixel equality across transports needs the same active compositor surface.
      // The temporary headless browser can initially display its studio window.
      const browser=app.page.context().browser();
      const target=browser.contexts().flatMap(context=>context.pages()).find(page=>page.url()===app.studio.demoUrl);
      assert.ok(target,'temporary demo page is open');
      await target.bringToFront();
      await target.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
      const frame=await reader.page({method:'captureVisual', params:{region, ...handle}});
      assert.equal(frame.mimeType,'image/png');
      await new Promise(r=>setTimeout(r,160));
      const cliFrame=await cli('captureVisual',args,stateDir,{env:readerEnv});
      assert.equal(cliFrame.data,frame.data);
      await new Promise(r=>setTimeout(r,160));
      const response=await readerMcp.callTool({name:'page',arguments:{method:'captureVisual',params:args}});
      assert.ok(!response.isError);
      assert.equal(response.content[0].type,'image');
      assert.equal(response.content[0].data,frame.data);
      assert.deepEqual(JSON.parse(response.content[1].text).clip,region);
      await assert.rejects(reader.act({operationId:'readonly',actions:[], ...handle}),{code:'forbidden'});
      await cli('admin.setPixelPermission',{...scope,origin,allow:false},stateDir);
      await denied('visual_disabled');
      await cli('admin.setPixelPermission',{...scope,origin,allow:true},stateDir);
      await cli('admin.revoke',scope,stateDir);
      await denied('workspace_not_found');
      await cli('admin.grant',{...scope,permission:'read'},stateDir);
      assert.equal((await reader.page({method:'captureVisual', params:{region, ...handle}})).mimeType,'image/png');
    } finally { await readerMcp.close(); }
    const quick = await cli('open',{name:'快捷入口授权',url:app.studio.demoUrl},stateDir);
    assert.equal((await cli('captureVisual',{workspaceId:quick.workspaceId,pageId:quick.pageId,region},stateDir)).mimeType,'image/png');
    const start=await mcp.callTool({name:'page',arguments:{method:'recordVisual',params:{...quick,action:'start'}}});
    assert.ok(!start.isError,start.content[0].text);
    const {recordingId,audio}=JSON.parse(start.content[0].text);
    assert.equal(audio,true);
    await new Promise(resolve=>setTimeout(resolve,1100));
    const clip=await cli('recordVisual',{...quick,action:'stop',recordingId},stateDir);
    assert.equal(clip.state,'completed',JSON.stringify(clip));
    assert.equal(clip.mimeType,'video/mp4');
    assert.equal(clip.audio,true);
    await cli('closeWorkspace',{workspaceId:quick.workspaceId},stateDir);
    const listing = await mcp.listTools();
    for (const name of ['takeControl', 'returnToAgent', 'setCredential', 'previewPage', 'showPage']) {
      assert.ok(!listing.tools.some(tool => tool.name === name));
      await assert.rejects(mcp.callTool({ name, arguments: { workspaceId: handle.workspaceId } }));
    }
    const closed = await mcp.callTool({name:'workspace',arguments:{method:'closeWorkspace',params:{workspaceId:handle.workspaceId}}});
    assert.ok(!closed.isError, closed.content[0].text);
    const workspaces = await cli('getWorkspace', {}, stateDir);
    assert.ok(!JSON.stringify(workspaces).includes(handle.workspaceId));
  } finally {
    await mcp.close();
    await app?.close();
    if (original === undefined) delete process.env.OPEN_BROWSER_STATE_DIR;
    else process.env.OPEN_BROWSER_STATE_DIR = original;
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('a second service for the same profile is rejected without disturbing the owner', async () => {
  const stateDir = await mkdtemp(path.join(tmpdir(), 'ob-single-owner-'));
  const original = process.env.OPEN_BROWSER_STATE_DIR;
  let app;
  try {
    process.env.OPEN_BROWSER_STATE_DIR = stateDir;
    const { startApplication } = await import('./service.mjs');
    const paths = await import('./paths.mjs');
    app = await startApplication({ headless: true, mode: 'web' });
    assert.equal((await readFile(paths.pidPath, 'utf8')).trim(), String(process.pid));
    await assert.rejects(startApplication({ headless: true, mode: 'web' }), error =>
      error?.code === 'EADDRINUSE');
    assert.equal((await readFile(paths.pidPath, 'utf8')).trim(), String(process.pid));
  } finally {
    await app?.close();
    await assert.rejects(readFile(path.join(stateDir, 'open-browser.pid')));
    if (original === undefined) delete process.env.OPEN_BROWSER_STATE_DIR;
    else process.env.OPEN_BROWSER_STATE_DIR = original;
    await rm(stateDir, { recursive: true, force: true });
  }
});
