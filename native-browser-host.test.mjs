import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { backgroundCaptureArgs, createNativeBrowserSurface, launchNativeBrowser, NativeBrowserContext, nativeStartupTimeout } from './native-browser-host.mjs';

test('native power policy stays intact except for explicit Mac compatibility mode', () => {
  const args=Object.freeze(['--enable-features=A','--disable-features=B,C']);
  for (const platform of ['darwin','linux','win32']) {
    for (const mode of ['','0','true','invalid'])
      assert.equal(backgroundCaptureArgs(args,false,platform,mode),args);
    assert.equal(backgroundCaptureArgs(args,true,platform,'1'),args);
    if (platform!=='darwin') assert.equal(backgroundCaptureArgs(args,false,platform,'1'),args);
  }
  const bounded=backgroundCaptureArgs(args,false,'darwin','1');
  assert.deepEqual(bounded,['--enable-features=A,ForceMacVSyncTimerForDebugging',
    '--disable-features=B,C,TopChromeWebUIPrerendering']);
  assert.deepEqual(backgroundCaptureArgs(bounded,false,'darwin','1'),bounded);
  assert.deepEqual(backgroundCaptureArgs([],false,'darwin','1'),
    ['--enable-features=ForceMacVSyncTimerForDebugging','--disable-features=TopChromeWebUIPrerendering']);
});

test('only translated Intel launches get the cold-start allowance and explicit budgets always win', () => {
  for (const platform of ['darwin','linux','win32']) for (const arch of ['arm64','x64']) {
    for (const model of ['Apple M5 Pro','Intel Core','']) {
      const intelMac = platform === 'darwin' && arch === 'x64';
      const expected = intelMac ? (model === 'Apple M5 Pro' ? 150_000 : 90_000) : 15_000;
      assert.equal(nativeStartupTimeout(undefined, platform, arch, model), expected);
      for (const budget of [1,750,15_000,90_000])
        assert.equal(nativeStartupTimeout(budget, platform, arch, model), budget);
    }
  }
});

test('native browser host starts Chromium, owns targets and flushes NetLog on close', async t => {
  const {mkdtemp, readFile, rm} = await import('node:fs/promises');
  const {tmpdir} = await import('node:os');
  const {join} = await import('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'ob-flush-'));
  t.after(() => rm(dir, {recursive:true, force:true}));
  const log = join(dir, 'netlog.json');
  const host = await launchNativeBrowser({headless:true, args:['--log-net-log=' + log]});
  try {
    if (process.platform === 'darwin') {
      const command = execFileSync('ps', ['-p', String(host.process.pid), '-o', 'command='], {encoding:'utf8'});
      assert.match(command, /--use-mock-keychain/);
      assert.match(command, /--password-store=basic/);
      assert.doesNotMatch(command,/ForceMacVSyncTimerForDebugging|--disable-frame-rate-limit|--disable-renderer-backgrounding/);
    }
    const page = await host.createTarget('data:text/html,<title>native</title><button>Run</button>');
    for (let attempt = 0; attempt < 40 && !(await page.title()); attempt++) await new Promise(resolve => setTimeout(resolve, 25));
    assert.equal(await page.title(), 'native');
    const targets = await host.listTargets();
    assert.ok(targets.some(target => target.targetId === page.targetId));
    await page.close();
    assert.equal(host.targets.pages.has(page.targetId), false);
  } finally {
    await host.close();
  }
  assert.equal(host.closed, true);
  assert.ok(JSON.parse(await readFile(log, 'utf8')).events.length > 0);
});

test('newPage waits for the first navigation listeners even when the target was indexed early', async () => {
  const connection = new EventEmitter();
  const ready = Promise.withResolvers(), pending = Promise.withResolvers();
  const targetInfo = {targetId:'first', type:'page', url:'about:blank'};
  const native = Object.assign(new EventEmitter(), {
    targetId:targetInfo.targetId, targetInfo, enablePageEvents:async()=>{},
    async send(method) {
      if (method === 'Network.enable') { pending.resolve(); await ready.promise; }
    },
  });
  const context = new NativeBrowserContext({
    connection, targets:{attach:async()=>native}, createTarget:async()=>native,
  }, {isDefault:true});
  connection.emit('event',{method:'Target.targetCreated',params:{targetInfo}});
  await pending.promise;
  let returned=false;
  const created=context.newPage().then(page=>{ returned=true; return page; });
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(returned,false);
  ready.resolve();
  const page=await created;
  assert.equal(page,context.pages()[0]);
  let closed=0;
  page.on('close',()=>closed++);
  assert.equal(native.listenerCount('cdpEvent'),1);
  await context.close();
  connection.emit('event',{method:'Target.targetDestroyed',params:{targetId:targetInfo.targetId}});
  await page.close();
  assert.equal(closed,1);
  assert.equal(native.listenerCount('cdpEvent'),0);
});

test('temporary CDP sessions detach without closing the page session', async () => {
  const host = await launchNativeBrowser({headless:true});
  let surface;
  try {
    surface = await createNativeBrowserSurface(host);
    const native = await host.createTarget('data:text/html,<title>session</title>');
    let page;
    for (let attempt = 0; attempt < 20 && !page; attempt++) {
      page = surface.context.pages().find(candidate => candidate.nativePage.targetId === native.targetId);
      if (!page) await new Promise(resolve => setTimeout(resolve, 25));
    }
    assert.ok(page);
    for (let attempt = 0; attempt < 40 && (await page.title()) !== 'session'; attempt++)
      await new Promise(resolve => setTimeout(resolve, 25));
    const session = await surface.context.newCDPSession(page);
    assert.equal((await session.send('Target.getTargetInfo')).targetInfo.targetId, page.nativePage.targetId);
    await session.detach();
    assert.equal(page.isClosed(), false);
    assert.equal(await page.title(), 'session');
  } finally {
    await surface?.context.close().catch(() => {});
    await host.close();
  }
});

test('NativeBrowserContext initialize tolerates a deferred restored tab whose Page.enable times out', async () => {
  const connection = new EventEmitter();
  connection.send = async method => {
    assert.equal(method, 'Target.getBrowserContexts');
    return {defaultBrowserContextId:'default'};
  };
  const makePage = (targetId, url, failPageEnable) => {
    const page = new EventEmitter();
    page.targetId = targetId;
    page.sessionId = 'session-' + targetId;
    page.targetInfo = {targetId, url};
    page.closed = false;
    page.enablePageEvents = async options => {
      assert.equal(options?.timeoutMs, 750);
      if (failPageEnable) throw Object.assign(new Error('CDP Page.enable timed out'), {code: 'cdp_error'});
    };
    page.send = async () => ({});
    page.close = async () => { page.closed = true; };
    return page;
  };
  const pages = new Map([
    ['private', makePage('private', 'https://private.invalid/', false)],
    ['lazy-popup', makePage('lazy-popup', 'chrome-extension://id/popup.html#tab-1', true)],
    ['live-tab', makePage('live-tab', 'http://127.0.0.1:1234/resume', false)],
  ]);
  const host = {
    connection,
    targets: {
      listAllTargets: async () => [
        {browserContextId:'private',targetId:'private',type:'page'},
        {browserContextId:'default',targetId: 'lazy-popup', type: 'page', url: 'chrome-extension://id/popup.html#tab-1'},
        {browserContextId:'default',targetId: 'live-tab', type: 'page', url: 'http://127.0.0.1:1234/resume'},
      ],
      attach: async targetId => pages.get(targetId),
    },
  };
  const context = new NativeBrowserContext(host, {isDefault: true});
  await context.initialize();
  assert.deepEqual(context.pages().map(page => page.url()).sort(), [
    'chrome-extension://id/popup.html#tab-1',
    'http://127.0.0.1:1234/resume',
  ]);
  await context.close();
});


test('macOS desktop keeps a new profile on the system Keychain and does not switch unmarked native profiles', {skip:process.platform!=='darwin'},async t=>{
  const {mkdtemp,rm,writeFile,readFile,mkdir}=await import('node:fs/promises');
  const {tmpdir}=await import('node:os');
  const {join}=await import('node:path');
  const dir=await mkdtemp(join(tmpdir(),'ob-storage-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const env={...process.env,OPEN_BROWSER_STATE_DIR:dir,OPEN_BROWSER_BUILD_PROFILE:'dev',OPEN_BROWSER_PROFILE:'default'};
  delete env.OPEN_BROWSER_TEST_ENGINE;
  const setup=()=>execFileSync(process.execPath,['--input-type=module','-e',
    `import {preparePersistentProfile,persistentProfile} from '${new URL('./native-browser-config.mjs',import.meta.url)}';
     await preparePersistentProfile();console.log(persistentProfile)`],{env,encoding:'utf8'}).trim();
  const script=join(dir,'launch'),log=join(dir,'args');
  await writeFile(script,'#!/bin/sh\nprintf "%s\\n" "$@" > "'+log+'"\nexit 7\n',{mode:0o700});
  async function check(profile,mock) {
    await assert.rejects(launchNativeBrowser({userDataDir:profile,executablePath:script}),{code:'browser_start_failed'});
    const args=(await readFile(log,'utf8')).split('\n');
    assert.equal(args.includes('--use-mock-keychain'),mock);
    assert.equal(args.includes('--password-store=basic'),mock);
  }
  const profile=setup();
  await check(profile,false);
  await check(setup(),false);
  await writeFile(join(profile,'.open-browser-keychain'),'unrecognized');
  await assert.rejects(launchNativeBrowser({userDataDir:profile,executablePath:script}),/Invalid Open Browser keychain mode/);
  await rm(profile,{recursive:true});
  await mkdir(join(profile,'Default'),{recursive:true});
  await writeFile(join(profile,'Default','Preferences'),'{}');
  await check(setup(),true);
});

test('only a fresh temporary profile can retry a transient early exit once',{skip:process.platform==='win32'},async t=>{
  const {launchNativeBrowser}=await import('./native-browser-host.mjs');
  const {mkdtemp,readFile,writeFile,rm}=await import('node:fs/promises');
  const {tmpdir}=await import('node:os');
  const {join}=await import('node:path');
  const dir=await mkdtemp(join(tmpdir(),'open-browser-test-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const log=join(dir,'attempts'),script=join(dir,'exit');
  await writeFile(script,'#!/bin/sh\necho "$1" >> "'+log+'"\nexit 7\n',{mode:0o700});
  for(const userDataDir of [undefined,dir]){
    await writeFile(log,'');
    await assert.rejects(launchNativeBrowser({userDataDir,executablePath:script,timeoutMs:2000}),{code:'browser_start_failed'});
    const attempts=(await readFile(log,'utf8')).trim().split('\n');
    assert.equal(attempts.length,userDataDir?1:2);
    assert.equal(new Set(attempts).size,attempts.length);
  }
});

test('browser connection diagnostics are opt-in and distinguish an external host from project CDP', async t=>{
  const {BrowserService}=await import('./engine-service.mjs');
  const browser=await launchNativeBrowser({headless:true});
  const {browser:surface}=await createNativeBrowserSurface(browser);
  const service=new BrowserService(surface);
  t.after(async()=>{await service.shutdown();await browser.close()});
  const caps=probeBrowser=>service.call('capabilities',{probeBrowser},'diagnostic');
  assert.equal((await caps(false)).connection,undefined);
  const {connection}=await caps(true);
  assert.equal(connection.service,'ready');
  assert.equal(connection.browser,'ready');
  assert.match(connection.engineVersion,/^\d+\./);
  assert.equal(connection.externalCUA,'unverified');
  await browser.close();
  assert.equal((await caps(true)).connection.browser,'unavailable');
});

test('background page follows its target ID through delayed setup and a late marker', async () => {
  const marker = 'about:blank#open-browser-late';
  let checks=0;
  const connection = new EventEmitter();
  const native = Object.assign(new EventEmitter(), {
    targetId:'target', targetInfo:{targetId:'target', browserContextId:'context', url:''},
    send:async()=>({}), info:async()=>({...native.targetInfo, url:++checks===1?'about:blank':marker}),
  });
  let ready;
  native.enablePageEvents = () => new Promise(resolve=>{ ready=resolve; });
  const context = new NativeBrowserContext({connection,targets:{attach:async()=>native}}, {browserContextId:'context'});
  connection.emit('event',{method:'Target.targetCreated',params:{targetInfo:{...native.targetInfo,type:'page'}}});
  await new Promise(resolve=>setImmediate(resolve));
  let resolved=false;
  const pending=context.resolveCreatedPage('target',marker).then(page=>{resolved=true;return page;});
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(resolved,false);
  ready();
  assert.equal((await pending).nativePage,native);
  await assert.rejects(context.resolveCreatedPage('target',marker+'-other'));
  native.targetInfo.browserContextId='other';
  await assert.rejects(context.resolveCreatedPage('target',marker));
});

test('restored profiles cannot claim the active profile console by registering first', async () => {
  const connection = new EventEmitter();
  connection.send = async method => {
    assert.equal(method,'Target.getBrowserContexts');
    return {defaultBrowserContextId:'active'};
  };
  const targets = ['secondary','active'].map(id=>({
    type:'service_worker',targetId:id,browserContextId:id,url:'chrome-extension://test/worker.js',
  }));
  const attached = [];
  const {context} = await createNativeBrowserSurface({connection,targets:{
    listAllTargets:async()=>targets,
    attachAny:async id=>{ attached.push(id); return {targetId:id,send:async()=>({})}; },
  }});
  try {
    assert.deepEqual(attached,['active']);
    assert.equal(context.targetBrowserContextId,'active');
  } finally { await context.close(); }
});

test('Mac persistent startup retries the same handshake twice without spawning a second browser',
  {skip:process.platform !== 'darwin'}, async t=>{
  const {DirectCdpConnection} = await import('./direct-cdp.mjs');
  const {mkdtemp,rm} = await import('node:fs/promises');
  const {tmpdir} = await import('node:os');
  const {join} = await import('node:path');
  const userDataDir = await mkdtemp(join(tmpdir(),'ob-handshake-'));
  t.after(()=>rm(userDataDir,{recursive:true,force:true}));
  const connect = DirectCdpConnection.prototype.connect;
  const endpoints = [];
  let fail = 2;
  t.mock.method(DirectCdpConnection.prototype,'connect',function(options){
    if (!this.connected) {
      endpoints.push(this.endpoint);
      if (fail-- > 0) throw Error('simulated handshake timeout');
    }
    return connect.call(this,options);
  });
  const host = await launchNativeBrowser({userDataDir});
  try {
    assert.equal(endpoints.length,3);
    assert.ok(endpoints[0]);
    assert.equal(new Set(endpoints).size,1);
  } finally { await host.close(); }
  endpoints.length = 0;
  fail = 10;
  await assert.rejects(launchNativeBrowser({userDataDir}),/simulated handshake timeout/);
  assert.equal(endpoints.length,3);
  assert.equal(new Set(endpoints).size,1);
});
