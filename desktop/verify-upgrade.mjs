// Run using the new package's Node runtime. Arguments are the prior and candidate package app directories.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const [oldApp,newApp] = process.argv.slice(2);
assert.ok(oldApp && newApp);
// A changed worker with an unchanged build can leave Chromium running its cached worker.
const [before,after]=await Promise.all([oldApp,newApp].map(async dir=>{
  const file=path.join(dir,'browser-extension','manifest.json');
  return JSON.parse(await readFile(file,'utf8'));
}));
if (before.background?.service_worker!==after.background?.service_worker)
  assert.notEqual(after.version,before.version,'Increment the internal extension build for a changed service worker');
const state = await mkdtemp(path.join(tmpdir(),'open-browser-upgrade-'));
process.env.OPEN_BROWSER_STATE_DIR = state;
// Neither test package should become the user's default Skill during an upgrade check.
process.env.OPEN_BROWSER_AUTO_INSTALL_SKILLS = '0';
delete process.env.OPEN_BROWSER_PROFILE;
delete process.env.OPEN_BROWSER_CLIENT_TOKEN_FILE;
const site = createServer((req,res) => {
  res.setHeader('content-type','text/html;charset=utf-8');
  if (req.url === '/login') res.setHeader('set-cookie','ticket=fixture-user; Max-Age=1800; Path=/; HttpOnly; SameSite=Lax');
  res.end('<title>Local account</title><p>' + (req.headers.cookie?.includes('ticket=fixture-user') ? 'signed in' : 'welcome') +
    '</p><label>Draft<textarea></textarea></label>');
});
site.listen(0,'127.0.0.1'); await once(site,'listening');
const origin = 'http://127.0.0.1:'+site.address().port;
const headed = process.env.OPEN_BROWSER_QA_HEADED === '1';
let app;
async function launch(dir) {
  const mod = name => pathToFileURL(path.resolve(dir,name)).href;
  const {startApplication} = await import(mod('service.mjs'));
  app = await startApplication({headless:!headed,mode:'chromium'});
  const {OpenBrowserClient} = await import(mod('sdk.mjs'));
  return new OpenBrowserClient();
}

try {
  const previous = await launch(oldApp);
  // Seed a real receipt with the SDK shipped by the prior installation.
  const task = {name:'prior release'};
  const url = origin + '/login';
  const v3 = typeof previous.workspace === 'function';
  const {workspaceId} = v3 ? await previous.workspace({method:'createWorkspace', params:task})
    : await previous.createWorkspace(task);
  const page = v3 ? await previous.open({workspaceId, url}) : await previous.openPage(workspaceId, url);
  const delivery = {workspaceId, keepPageIds:[page.pageId], operationId:'prior-delivery'};
  if (v3) await previous.workspace({method:'finishWorkspace', params:delivery});
  else await previous.finishWorkspace(workspaceId, delivery.keepPageIds, delivery.operationId);
  await app.close(); app = null;
  const current = await launch(newApp);
  const receipt = await current.activity({method:'getOperation', params:{workspaceId, operationId:'prior-delivery'}});
  assert.equal(receipt.state,'completed');
  assert.deepEqual(receipt.keptPageIds,[page.pageId]);
  const {version} = JSON.parse(await readFile(path.join(newApp, 'package.json'), 'utf8'));
  const about = await app.sharedContext.newPage();
  await about.goto('chrome://settings/help');
  const versionLine = await about.evaluate(async () => {
    for (let i = 0; i < 100; i++) {
      const roots = [document];
      for (const root of roots) for (const el of root.querySelectorAll('*')) {
        if (el.shadowRoot) roots.push(el.shadowRoot);
        if (!el.children.length && /\b\d+\.\d+\.\d+\.\d+\b/.test(el.innerText)) return el.innerText;
      }
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  });
  assert.ok(versionLine?.startsWith('open-browser ' + version + ' · Chromium '), versionLine);
  const {extensionId} = await import(pathToFileURL(path.resolve(newApp,'chromium-host.mjs')).href);
  await about.goto('chrome-extension://' + extensionId + '/newtab.html#standalone');
  await about.locator('#history .history-title').filter({hasText:'prior release'}).waitFor();
  await about.locator('#history .record-button').first().click();
  await about.locator('#history .timeline-row').first().waitFor();
  assert.equal(await about.locator('#app-version').innerText(), 'v' + version);
  await about.close();
  const editor = await app.sharedContext.newPage();
  await editor.goto(origin+'/account');
  assert.match(await editor.locator('p').innerText(),/signed in/);
  await editor.bringToFront();
  await editor.locator('textarea').focus();
  const cdp = await app.sharedContext.newCDPSession(editor);
  await cdp.send('Emulation.setFocusEmulationEnabled',{enabled:false});
  await cdp.send('Emulation.setPageScaleFactor',{pageScaleFactor:1.5});
  assert.equal(await editor.evaluate(()=>visualViewport.scale),1.5);
  // Exercise Chromium composition on a real text control, including committing the composition.
  await cdp.send('Input.imeSetComposition',{text:'输入',selectionStart:2,selectionEnd:2});
  await cdp.send('Input.insertText',{text:'输入'});
  const handles = await Promise.all(['left','right'].map(async name => {
    const ws = await current.workspace({method:'createWorkspace', params:{name,agentName:name}});
    const handle = await current.open({workspaceId:ws.workspaceId, url:origin+'/work'});
    const snapshot = await current.observe(handle);
    assert.match(snapshot.text,/signed in/);
    await current.workspace({method:'finishWorkspace', params:{workspaceId:ws.workspaceId, keepPageIds:[], operationId:name+'-done'}});
    return handle;
  }));
  assert.equal(handles.length,2);
  assert.equal(await editor.locator('textarea').inputValue(),'输入');
  assert.equal(await editor.evaluate(()=>document.activeElement.tagName),'TEXTAREA');
  if (headed) assert.ok(await editor.evaluate(()=>document.hasFocus()),'background tasks must preserve front editor focus');
  console.log(JSON.stringify({platform:process.platform,headed,upgradeLogin:true,priorReceipt:true,
    pageZoom:1.5,chromiumComposition:'committed',backgroundWorkspaces:2}));
} finally {
  await app?.close();
  site.closeAllConnections(); await new Promise(resolve=>site.close(resolve));
  await rm(state,{recursive:true,force:true,maxRetries:6,retryDelay:200});
}
