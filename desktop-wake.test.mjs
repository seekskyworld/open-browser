import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {createServer} from 'node:http';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';

const run = promisify(execFile);
async function until(check) {
  const deadline = Date.now()+5000;
  do {
    if (await check()) return;
    await delay(50);
  } while (Date.now()<deadline);
  assert.fail('condition did not become true');
}

const fixtureMode = process.argv.includes('--fixture');
if (!fixtureMode) test('offline startup and concurrent window requests need no worker, failed activation is reported', async () => {
  const {chromiumHost} = await import('./chromium-host.mjs');
  const calls = [];
  let fail = true;
  const shell = await chromiumHost({serviceWorkers:()=>[], host:{connection:{
    async send(method, params) {
      calls.push(method);
      if (method === 'Target.getTargets') return {targetInfos:[]};
      if (method === 'Target.createTarget') {
        assert.deepEqual(params, {url:'chrome://newtab/',newWindow:true});
        return {targetId:'one'};
      }
      if (method === 'Target.activateTarget' && fail) throw new Error('activation failed');
      return {windowId:1,bounds:{windowState:'normal',width:800,height:600}};
    }
  }}});
  await assert.rejects(shell.show(), /activation failed/);
  fail = false;
  calls.length = 0;
  await Promise.all(Array.from({length:8},()=>shell.show()));
  assert.equal(calls.filter(m=>m==='Target.createTarget').length,1);
  shell.stop();
});

if (!fixtureMode) test('without the extension a normal window works but a managed open never navigates', async t => {
  const {launchBrowser} = await import('./control.mjs');
  const {BrowserService} = await import('./engine-service.mjs');
  const {chromiumHost} = await import('./chromium-host.mjs');
  const browser = await launchBrowser();
  const context = browser.defaultContext;
  const shell = await chromiumHost(context);
  const engine = new BrowserService(browser, {sharedContext:context, groupTab:shell.groupTab,
    setInputGuard:shell.setInputGuard, inputGuardMode:shell.inputGuardMode});
  let requests = 0;
  const site = createServer((req,res)=>{ requests++; res.end('unexpected'); });
  t.after(async()=>{
    shell.stop();
    await engine.shutdown();
    await browser.close();
    site.close();
  });
  await new Promise(resolve=>site.listen(0,'127.0.0.1',resolve));
  await shell.show();
  const errors = [];
  t.mock.method(console,'error',(tag,entry)=>errors.push([tag,entry]));
  const url = 'http://127.0.0.1:'+site.address().port+'/?secret=do-not-log';
  await assert.rejects(engine.call('open',{name:'Unavailable',url},'test'),{code:'sync_pending'});
  assert.equal(requests,0);
  assert.equal(engine.workspaces.size,0);
  assert.doesNotMatch(JSON.stringify(errors),/do-not-log|127\.0\.0\.1/);
  const failure = JSON.parse(errors.find(([tag])=>tag==='[workspace.open]')[1]);
  assert.equal(failure.stage,'sync');
  assert.equal(failure.code,'extension_worker_timeout');
  assert.equal(failure.recovery,'closed');
  assert.ok(failure.elapsedMs < 10000);
  assert.equal(errors.filter(([tag])=>tag==='[extension.wake]').length,1);
  await shell.show();

  // Simulate a page-specific takeover during the awaited sync. Cleanup
  // must preserve that tab and no pending navigation may be dispatched.
  let owned;
  engine.groupTab = async (page, id, name, mode, agentName, pageId) => {
    owned = engine.workspaces.get(id);
    owned.pages.get(pageId).controlState = {mode:'human',generation:crypto.randomUUID(),control:new AbortController()};
  };
  await assert.rejects(engine.call('open',{name:'Handoff',url},'test'),{code:'workspace_under_user_control'});
  assert.equal(requests,0);
  assert.equal(engine.workspaces.get(owned.id),owned);
  assert.equal([...owned.pages.values()][0].page.isClosed(),false);
});

if (!fixtureMode) test('signed desktop reopens once and rebinds a stopped extension for MCP', {
  skip:process.platform !== 'darwin' || process.env.OPEN_BROWSER_QA_HEADED !== '1',
}, async t => {
  // Spawn a fresh process so all path imports use this disposable profile.
  const dir = await mkdtemp(path.join(tmpdir(),'ob-reopen-'));
  t.after(()=>rm(dir,{recursive:true,force:true,maxRetries:5}));
  const env = {...process.env,OPEN_BROWSER_STATE_DIR:dir,OPEN_BROWSER_PROFILE:'default',
    OPEN_BROWSER_AUTO_INSTALL_SKILLS:'0',OPEN_BROWSER_STABLE_SOURCE:'1',OPEN_BROWSER_BUILD_PROFILE:'stable'};
  delete env.NODE_TEST_CONTEXT;
  delete env.OPEN_BROWSER_CLIENT_TOKEN_FILE;
  const result = await run(process.execPath,['desktop-wake.test.mjs','--fixture'],{env,timeout:90000});
  t.diagnostic(result.stderr);
});

async function fixture() {
  const {startApplication} = await import('./service.mjs');
  const {workerUrl} = await import('./native-browser-config.mjs');
  const {toolRequest} = await import('./api-contract.mjs');
  const {wakeExisting} = await import('./paths.mjs');
  const site = createServer((req,res)=>res.end('<title>Wake fixture</title><button>Ready</button>'));
  await new Promise(resolve=>site.listen(0,'127.0.0.1',resolve));
  const app = await startApplication({mode:'chromium'});
  const mcp = new Client({name:'desktop-wake',version:'1.0.0'});
  try {
    const c = app.sharedContext;
    const conn = c.host.connection;
    const pages = async () => (await conn.send('Target.getTargets')).targetInfos.filter(t=>t.type==='page');
    assert.equal((await pages()).length,1);
    for (const p of c.pages()) await p.close();
    await until(async()=>!(await pages()).length);
    await delay(Number(process.env.OB_IDLE_MS || 500));
    const source = ['desktop/start-source.mjs','stable'];
    if (process.env.OPEN_BROWSER_LOCAL_STABLE === '1') source.push('--local');
    await run(process.execPath,[...source,'--background']);
    assert.equal((await pages()).length,0);
    await Promise.all(Array.from({length:4},()=>run(process.execPath,source)));
    assert.equal((await pages()).length,1);
    const [{targetId}] = await pages();
    const win = () => conn.send('Browser.getWindowForTarget',{targetId});
    const {windowId} = await win();
    await conn.send('Browser.setWindowBounds',{windowId,bounds:{windowState:'minimized'}});
    await until(async()=>(await win()).bounds.windowState==='minimized');
    await run(process.execPath,['service.mjs','--chromium','--desktop-bar']);
    assert.equal((await win()).bounds.windowState,'normal');
    assert.equal(await wakeExisting(),true);
    assert.equal((await pages()).length,1);
    const blank = await c.newPage();
    for (const p of c.pages()) if (p!==blank) await p.close();
    const session = await c.newCDPSession(blank);
    let versionId;
    conn.on('ServiceWorker.workerVersionUpdated', ({versions})=>{
      versionId = versions.find(v=>v.scriptURL===workerUrl)?.versionId ?? versionId;
    });
    await session.send('ServiceWorker.enable');
    await until(()=>versionId);
    const worker = ()=>c.serviceWorkers().find(w=>w.url()===workerUrl && !w.nativePage.closed);
    const old = worker();
    assert.ok(old);
    await mcp.connect(new StdioClientTransport({command:process.execPath,args:['mcp.mjs'],
      env:{OPEN_BROWSER_STATE_DIR:process.env.OPEN_BROWSER_STATE_DIR,OPEN_BROWSER_AUTO_INSTALL_SKILLS:'0'}}));
    // Opening a new tab can wake the extension automatically. Stop it after
    // target creation so the actual page-session startWorker path is exercised.
    const refresh = c.refreshExtensionWorker.bind(c);
    let stopped = false;
    c.refreshExtensionWorker = async () => {
      if (!stopped) {
        stopped = true;
        await session.send('ServiceWorker.stopWorker',{versionId});
        await until(async()=>!(await conn.send('Target.getTargets')).targetInfos.some(t=>t.url===workerUrl));
        await until(()=>!worker());
      }
      return refresh();
    };
    const call = async (method,args)=>{
      const wire = toolRequest(method,args);
      const response = await mcp.callTool({name:wire.method,arguments:wire.params});
      assert.ok(!response.isError,response.content[0].text);
      return JSON.parse(response.content[0].text);
    };
    const handle = await call('open',{name:'Wake fixture',url:'http://127.0.0.1:'+site.address().port});
    assert.ok(stopped && worker() && worker()!==old);
    assert.equal(await blank.evaluate(()=>document.visibilityState),'visible');
    const observed = await call('observe',handle);
    assert.ok(observed.documentId && observed.controlGeneration);
    await call('finishWorkspace',{workspaceId:handle.workspaceId,keepPageIds:[],operationId:crypto.randomUUID()});
    await until(async()=>(await pages()).length===1);
  } finally {
    await mcp.close();
    await app.close();
    site.closeAllConnections();
    site.close();
  }
}
if (fixtureMode) test('fixture',fixture);
