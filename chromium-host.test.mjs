import { t as msg } from './i18n.mjs';
import assert from 'node:assert/strict';
import { appendFile, cp, mkdtemp, readFile, rm, mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { chromiumHost, extensionId } from './chromium-host.mjs';
import { runInNewContext } from 'node:vm';
import { createNativeBrowserSurface, launchNativeBrowser } from './native-browser-host.mjs';
import { persistentEngineExecutable, persistentExtensionArgs, preparePersistentProfile, workerUrl } from './native-browser-config.mjs';
import { launchChromiumShell } from './chromium-shell.mjs';
import { BrowserService } from './engine-service.mjs';
import { desktopWorkspaces, extensionWorkspace, workspaceSyncView } from './workspace-state.mjs';

test('a reattached worker waits for the grouping handler and never replays a group', async t => {
  let waits = 0, detached = 0;
  const calls = [];
  const worker = {
    setTimeout(resolve, ms) {
      assert.equal(ms, 50);
      if (++waits === 2) worker.openBrowserGroup = info => calls.push(info.targetId);
      resolve();
    }
  };
  const shell = await chromiumHost({
    serviceWorkers: () => [],
    refreshExtensionWorker: () => ({
      evaluate: (fn, arg) => runInNewContext('(' + fn.toString() + ')(arg)', Object.assign(worker, {arg})),
    }),
    newCDPSession: async () => ({
      send: async () => ({targetInfo:{targetId:'tab'}}),
      detach: async () => { detached++; },
    }),
  });
  t.after(() => shell.stop());
  const group = () => shell.groupTab({}, 'workspace', 'Example', 'agent');
  await group();
  assert.equal(waits, 2);
  assert.deepEqual(calls, ['tab']);
  delete worker.openBrowserGroup;
  await assert.rejects(group(), /extension_group_not_ready/);
  assert.equal(waits, 42);
  assert.deepEqual(calls, ['tab']);
  assert.equal(detached, 2);
});

test('trusted extension sync preserves owner order, activity and page identity without reading page content', () => {
  let urlReads = 0;
  const workspaces = new Map();
  for (const [id, owner, mode] of [['a', 'one', 'agent'], ['b', 'two', 'human'], ['c', 'one', 'transferring']]) {
    const pageId = 'page-' + id;
    const tab = {id:pageId, title:'Page', page:{isClosed:() => false, url() { urlReads++; return 'https://example.org'; }}};
    const job = {kind:'act', pageId, stepKind:'click', dispatched:true, receipt:{state:'running', completedSteps:0}};
    workspaces.set(id, {id, owner, mode, agentName:owner, name:id, generation:'gen-' + id,
      pages:new Map([[pageId, tab]]), origins:new Set(['https://example.org']), credentials:new Map(),
      jobs:new Set(id === 'a' ? [job] : []), credentialRequests:new Map(id === 'c' ? [['pending', {}]] : []),
      securityChallenge:id === 'b' ? {provider:'fixture'} : null});
  }
  const expected = desktopWorkspaces(workspaces).map(ws => extensionWorkspace(ws));
  assert.equal(urlReads, 3);
  const sync = desktopWorkspaces(workspaces, workspaceSyncView);
  assert.equal(urlReads, 3);
  assert.deepEqual(sync, expected);
  assert.deepEqual(sync.map(ws => ws.workspaceId), ['a', 'c', 'b']);
  assert.equal(sync[0].currentPageId, 'page-a');
  assert.equal(sync[1].needsCredential, true);
  assert.equal(sync[2].needsHumanVerification, true);
  workspaces.get('a').pages.clear();
  workspaces.get('a').mode = 'human';
  workspaces.delete('c');
  const [transferred, second] = desktopWorkspaces(workspaces, workspaceSyncView);
  assert.deepEqual(transferred.pages, []);
  assert.equal(transferred.currentPageId, undefined);
  assert.equal(transferred.mode, 'human');
  assert.equal(second.workspaceId, 'b');
});

test('an existing profile replaces its cached listWorkspaces worker on first launch', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'open-browser-upgrade-'));
  let current, host;
  t.after(async () => {
    // Windows keeps profile files locked until the browser process exits.
    host?.stop();
    await current?.close();
    await rm(dir, {recursive:true, force:true, maxRetries:6, retryDelay:200});
  });
  const extensions = path.join(dir, 'extension');
  const profile = path.join(dir, 'profile');
  const source = new URL('./browser-extension/', import.meta.url);
  await cp(source, extensions, {recursive:true});
  const manifest = JSON.parse(await readFile(new URL('manifest.json', source)));
  manifest.version = '0.3.5';
  delete manifest.version_name;
  manifest.background.service_worker = 'worker.js';
  await writeFile(path.join(extensions, 'manifest.json'), JSON.stringify(manifest));
  // Recreate the incompatible cached allowlist without shipping an old extension.
  await appendFile(path.join(extensions, 'worker.js'), "\nnewtabMethods.delete('getWorkspace'); newtabMethods.add('listWorkspaces');\n");
  await preparePersistentProfile(profile);
  const executablePath = await persistentEngineExecutable();
  async function start() {
    const browser = await launchNativeBrowser({executablePath, userDataDir:profile, headless:true,
      args:['--load-extension=' + extensions + ',' + path.join(extensions, 'console')]});
    try {
      const {context} = await createNativeBrowserSurface(browser);
      return {context, close: async () => { await context.close(); await browser.close(); }};
    } catch (error) {
      await browser.close();
      throw error;
    }
  }
  const consoleManifest = path.join(extensions, 'console', 'manifest.json');
  const originalConsole = await readFile(consoleManifest, 'utf8');
  const checkConsole = async context => {
    const tab = await context.newPage();
    try {
      await tab.goto('chrome://newtab/');
      await tab.locator('iframe[title="open-browser"]').waitFor();
      assert.equal(await tab.evaluate(() => location.hostname), 'nmmkiajhmdgkdcipihfbfaoempjnfmbh');
    } finally { await tab.close(); }
  };
  const old = await start();
  try {
    await checkConsole(old.context);
    const page = await old.context.newPage();
    await page.goto('chrome-extension://' + extensionId + '/newtab.html#standalone');
    await page.getByText('invalid_request', {exact:true}).waitFor();
  } finally { await old.close(); }

  await cp(source, extensions, {recursive:true});
  assert.equal(await readFile(consoleManifest, 'utf8'), originalConsole);
  current = await start();
  await checkConsole(current.context);
  host = await chromiumHost(current.context);
  host.start(async method => method === 'listAgentHistory'
    ? [{workspaceId:'past', name:'Saved run', state:'completed'}] : []);
  const page = await current.context.newPage();
  await page.goto('chrome-extension://' + extensionId + '/newtab.html#standalone');
  // The console polls every 5 s. Allow a refresh plus scheduling time on
  // busy builders, but fail on a visible worker error as soon as it appears.
  await page.locator('#history article, #notice:not([hidden])').waitFor({timeout: 12_000});
  assert.equal(await page.evaluate(() => document.getElementById('notice').textContent), '');
  assert.match(await page.locator('#history').innerText(), /Saved run/);
  assert.equal(await page.evaluate(async () => (await chrome.runtime.sendMessage({
    method:'getWorkspace', params:{workspaceId:'past'}
  })).error), 'invalid_request');
});

test('Chromium new-tab cockpit shows running agents and history only', async () => {
  const stateDir = await mkdtemp(path.join(tmpdir(), 'open-browser-chromium-test-'));
  let context, host, engine, newtab;
  try {
    context = await launchChromiumShell({ profileDir: path.join(stateDir, 'profile'), headless: true });
    context.setDefaultTimeout(15_000);
    host = await chromiumHost(context);
    const worker = context.serviceWorkers().find(item => item.url() === workerUrl);
    await worker.evaluate(() => { globalThis.qaCallCount = (globalThis.qaCallCount || 0) + 1; });
    assert.equal(await worker.evaluate(() => globalThis.qaCallCount), 1);
    engine = new BrowserService(context.browser(), {
      sharedContext: context, groupTab: host.groupTab, releaseTab: host.releaseTab,
      onActivity: host.onActivity, onActionTarget: host.onActionTarget,
    });
    const call = (method, params = {}) => engine.call(method, params, 'local');
  let showUnnamed = false;
    host.start(async (method, params) => {
      if (method === 'listAgentHistory') return [{ workspaceId: 'history', agentName: '历史 Agent', name: '已完成任务', state: 'completed', createdAt: Date.now(), recentOperation: { kind: 'act', state: 'completed', completedSteps: 2 } }];
      if (method === 'listEvents') return { events: [{ kind: 'operation', state: 'completed', operationId: 'history-op', completedSteps: 2 }], nextCursor: 1 };
    if (method === 'getWorkspace' && showUnnamed) return [{ workspaceId: 'unnamed', agentName: 'Agent', name: '', mode: 'agent', pages: [], activity: {} }];
      return call(method, params);
    });
    const home = context.pages()[0];
    await home.locator('iframe[title="open-browser"]').waitFor();
    assert.equal(home.url(), 'chrome://newtab/');
    assert.equal(await home.evaluate(() => document.querySelector('iframe').src),
      'chrome-extension://' + extensionId + '/newtab.html');
    newtab = await context.newPage();
    await newtab.goto('chrome-extension://' + extensionId + '/newtab.html#standalone');
    await newtab.locator('#status').waitFor();
    await newtab.locator('#empty').waitFor();
    await newtab.getByText(msg('No agents are running.'), {exact:true}).waitFor();
    await newtab.getByText('历史 Agent · 已完成任务').waitFor();
    assert.equal(await newtab.evaluate(() => document.getElementById('app-version')?.textContent),
      'v' + JSON.parse(await readFile(new URL('./package.json', import.meta.url))).version);
    await newtab.getByRole('button', { name: msg("View activity") }).last().click();
    await newtab.getByText([msg('Operation'), msg('Completed')].join(' · ') + msg(' · Steps: {0}', 2) + ' · history-').waitFor();
    assert.match(await newtab.locator('#agent-prompt').inputValue(), /open-browser skill/i);
    assert.equal(await newtab.locator('#copy-prompt').innerText(), msg("Copy prompt"));
    await newtab.locator('#copy-prompt').click();
    await newtab.getByRole('button', { name: msg("Copied") }).waitFor();
    assert.equal(await newtab.locator('#profile-task, #start, #with-password').count(), 0);
    showUnnamed = true;
    await newtab.reload();
    await newtab.getByText('Agent · ' + msg('Untitled task')).waitFor();
    await newtab.getByText(msg("Name this task")).waitFor();
  } finally {
    host?.stop();
    await newtab?.close();
    await engine?.shutdown();
    await context?.close();
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('secondary Chromium profiles open the workspace console with vertical tabs and a pinned action', async t => {
  const userDataDir = await mkdtemp(path.join(tmpdir(),'open-browser-secondary-'));
  t.after(()=>rm(userDataDir,{recursive:true,force:true,maxRetries:6,retryDelay:200}));
  await preparePersistentProfile(userDataDir);
  const executablePath = await persistentEngineExecutable();
  const file = path.join(userDataDir,'Profile 1','Preferences');
  async function inspect() {
    const browser = await launchNativeBrowser({executablePath,userDataDir,headless:true,
      args:[...persistentExtensionArgs,'--profile-directory=Profile 1']});
    try {
      const {context} = await createNativeBrowserSurface(browser);
      let host;
      try {
        host = await chromiumHost(context);
        host.start(async method => method === 'listAgentHistory'
          ? [{workspaceId:'past', name:'Profile history', state:'completed'}] : []);
        const tab = await context.newPage();
        await tab.goto('chrome://newtab/');
        await tab.locator('iframe[title="open-browser"]').waitFor({timeout:5000});
        assert.equal(await tab.evaluate(() => document.querySelector('iframe').src),
          'chrome-extension://' + extensionId + '/newtab.html');
        await tab.goto('chrome-extension://' + extensionId + '/newtab.html#standalone');
        await tab.getByText('Profile history').waitFor({timeout:10000});
        const pinned = await tab.evaluate(async () => (await chrome.action.getUserSettings()).isOnToolbar);
        await tab.goto('chrome://settings/appearance');
        const vertical = await tab.evaluate(async () => (await chrome.settingsPrivate.getPref('vertical_tabs.enabled')).value);
        return {vertical,pinned};
      } finally { host?.stop(); await context.close(); }
    } finally { await browser.close(); }
  }
  assert.deepEqual(await inspect(),{vertical:true,pinned:true});
  const prefs = JSON.parse(await readFile(file,'utf8'));
  assert.equal(prefs.bookmark_bar.show_tab_groups,false);
  prefs.vertical_tabs.enabled = false;
  prefs.extensions.pinned_extensions = [];
  await writeFile(file,JSON.stringify(prefs));
  assert.deepEqual(await inspect(),{vertical:false,pinned:false});
  assert.deepEqual(JSON.parse(await readFile(file,'utf8')).extensions.pinned_extensions,[]);
});

test('a console without a profile connection reports it promptly and recovers on connection', async t => {
  const profileDir = await mkdtemp(path.join(tmpdir(),'open-browser-unconnected-'));
  t.after(()=>rm(profileDir,{recursive:true,force:true,maxRetries:6}));
  const context = await launchChromiumShell({profileDir,headless:true});
  let host;
  try {
    const page = await context.newPage();
    await page.goto('chrome-extension://' + extensionId + '/newtab.html#standalone');
    await page.locator('#notice:not([hidden])').waitFor({timeout:9000});
    assert.match(await page.locator('#notice').innerText(),/profile|资料/);
    host = await chromiumHost(context);
    host.start(async method => method === 'listAgentHistory'
      ? [{workspaceId:'saved',name:'Reconnected history',state:'completed'}] : []);
    await page.getByText('Reconnected history').waitFor({timeout:12000});
    assert.equal(await page.locator('#notice').innerText(),'');
  } finally { host?.stop(); await context.close(); }
});

test('existing Chromium profiles hide saved group chips while retaining bookmark bar settings', async () => {
  const profileDir = await mkdtemp(path.join(tmpdir(),'open-browser-layout-'));
  let context;
  try {
    const directory = path.join(profileDir,'Default');
    await mkdir(directory);
    const file = path.join(directory,'Preferences');
    await writeFile(file,JSON.stringify({bookmark_bar:{show_tab_groups:true,show_on_all_tabs:true},vertical_tabs:{enabled:true}}));
    context = await launchChromiumShell({profileDir,headless:true});
    const settings = await context.newPage();
    await settings.goto('chrome://settings/appearance');
    assert.equal(await settings.evaluate(async () => (await chrome.settingsPrivate.getPref('bookmark_bar.show_tab_groups')).value),false);
    await context.close();
    context = null;
    const stored = JSON.parse(await readFile(file,'utf8'));
    assert.equal(stored.bookmark_bar.show_tab_groups,false);
    assert.equal(stored.bookmark_bar.show_on_all_tabs,true);
    assert.equal(stored.ack_existing_ntp_extensions,true);
  } finally {
    await context?.close();
    await rm(profileDir,{recursive:true,force:true});
  }
});

test('native new tabs keep the omnibox empty and navigation never appends the console URL', async () => {
  const stateDir = await mkdtemp(path.join(tmpdir(), 'open-browser-new-tab-route-'));
  let context;
  try {
    context = await launchChromiumShell({ profileDir: path.join(stateDir, 'profile'), headless: true });
    const session = await context.browser().newBrowserCDPSession();
    const created = context.waitForEvent('page', { timeout: 10_000 });
    await session.send('Target.createTarget', { url: 'chrome://newtab/', background: true, focus: false });
    const page = await created;
    await page.locator('iframe[title="open-browser"]').waitFor();
    assert.equal(page.url(), 'chrome://newtab/');
    assert.equal(await page.evaluate(() => document.querySelector('iframe').src),
      'chrome-extension://' + extensionId + '/newtab.html');
    await page.goto('data:text/html,<title>typed</title>');
    assert.equal(await page.title(), 'typed');
    const {entries} = await page.nativePage.send('Page.getNavigationHistory');
    assert.ok(!entries.some(entry => entry.url === 'chrome-extension://' + extensionId + '/newtab.html'));
    const restored = context.waitForEvent('page', {timeout:10000});
    await session.send('Target.createTarget', {url:'chrome-extension://' + extensionId + '/newtab.html', background:true});
    const legacy = await restored;
    await legacy.waitForURL('chrome-extension://' + extensionId + '/newtab.html');
    const host = await chromiumHost(context);
    host.stop();
    await legacy.locator('iframe[title="open-browser"]').waitFor();
    assert.equal(await legacy.evaluate(() => document.querySelector('iframe').src),
      'chrome-extension://' + extensionId + '/newtab.html');
    const ordinary = await context.newPage();
    await ordinary.goto('data:text/html,<title>ordinary</title>');
    assert.equal(await ordinary.title(), 'ordinary');
    await session.detach();
  } finally {
    await context?.close();
    await rm(stateDir, { recursive: true, force: true });
  }
});

test('tab selection includes worker startup in its timeout and abandons late workers',async()=>{
  let online=true, selections=0, startupTimeout;
  const worker={url:()=>workerUrl,evaluate:async()=>{if(!online) selections++;}};
  const shell=await chromiumHost({
    serviceWorkers:()=>online?[worker]:[],
    waitForEvent:async(_,options)=>{
      startupTimeout=options.timeout;
      await new Promise(resolve=>setTimeout(resolve,60));
      return worker;
    },
  });
  online=false;
  try {
    await assert.rejects(shell.selectTab({nativePage:{targetId:'test'}},20),{code:'extension_worker_timeout'});
    await new Promise(resolve=>setTimeout(resolve,80));
    assert.ok(startupTimeout>0 && startupTimeout<=20);
    assert.equal(selections,0);
  } finally {shell.stop();}
});

test('a late target lookup cannot activate a tab after the caller times out',async()=>{
  const targets=Promise.withResolvers();
  const activated=[];
  const {runInNewContext}=await import('node:vm');
  const chrome={
    debugger:{getTargets:()=>targets.promise},
    tabs:{update:id=>activated.push(id)},
  };
  let lookup;
  const worker={url:()=>workerUrl,evaluate:(fn,arg)=>{
    if (!arg?.targetId) return Promise.resolve(true);
    // Simulate discovery finishing at the deadline in the worker's clock.
    lookup=runInNewContext('('+fn.toString()+')(arg)',{chrome,arg,Date:{now:()=>arg.deadline}});
    return lookup;
  }};
  const shell=await chromiumHost({serviceWorkers:()=>[worker]});
  try {
    await assert.rejects(shell.selectTab({nativePage:{targetId:'test'}},100),{code:'extension_worker_timeout'});
    targets.resolve([{type:'page',id:'test',tabId:42}]);
    assert.equal(await lookup,false);
    assert.deepEqual(activated,[]);
  } finally {shell.stop();}
});
