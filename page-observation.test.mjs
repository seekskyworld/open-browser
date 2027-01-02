import { allowFixtureLoopback } from './benchmarks/loopback-fixture.mjs';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import test from 'node:test';
import { launchBrowser } from './control.mjs';
import { BrowserService } from './engine-service.mjs';

test('workspace observation and scoped network permissions in Chromium', async t => {
  const servers = [];
  async function site(handler) {
    const server = createServer(handler);
    servers.push(server);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return 'http://127.0.0.1:' + server.address().port;
  }
  const requests = [];
  const passiveHeaders = [];
  const assets = await site((req, res) => {
    requests.push(req.url);
    passiveHeaders.push(req.headers);
    res.setHeader('set-cookie','asset_tracking=1; Path=/');
    res.writeHead(200, { 'content-type': 'text/css' }).end('body { color: black; }');
  });
  const frame = await site((req, res) => res.writeHead(200, { 'content-type': 'text/html' })
    .end('<p>frame-' + (req.url === '/private' ? 'hidden' : 'authorized') + '</p><button>Frame button</button>'));
  const root = await site((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' }).end(
      '<label>Color<select aria-label="Select color" onchange="document.querySelector(\'output\').textContent=this.value">' +
      '<option value="blue">Blue</option><option value="green">Green</option></select></label><output>Choose</output>' +
      '<input type="password" value="never-print-this"><button onclick="setTimeout(()=>document.querySelector(\'output\').textContent=\'Ready\',150)">Next</button>' +
      '<link rel="stylesheet" href="' + assets + '/style.css"><script src="' + assets + '/run.js"></script>' +
      '<iframe onload="this.dataset.loaded=1" src="' + frame + '/visible"></iframe><iframe hidden src="' + frame + '/private"></iframe>' +
      '<iframe sandbox src="' + frame + '/opaque"></iframe><iframe src="' + assets + '/denied-frame"></iframe>');
  });
  const browser = await launchBrowser();
  const service = new BrowserService(browser);
  t.after(async () => {
    await service.shutdown();
    await browser.close();
    for (const server of servers) {
      server.closeAllConnections();
      await new Promise(resolve => server.close(resolve));
    }
  });
  const call = (method, params) => service.call(method, params, 'fixture');
  const ws = await call('createWorkspace', { name: '测试任务', allowedOrigins: [root, frame] });
  await allowFixtureLoopback(service.workspaces.get(ws.workspaceId).context, root);
  const handle = await call('open', { workspaceId: ws.workspaceId, url: root });
  // openPage waits for the main document commit. Exercise frame privacy
  // only after the visible child has actually finished navigating.
  const livePage = service.workspaces.get(ws.workspaceId).pages.get(handle.pageId).page;
  await livePage.locator('iframe[data-loaded="1"]').waitFor();
  const snapshot = (includeFrames = false) => call('observe', { ...handle, includeFrames });
  const workspace = () => call('getWorkspace', {workspaceId: ws.workspaceId});
  const grant = (origin, scope, controlGeneration = ws.controlGeneration) =>
    call('grantOrigin', {workspaceId: ws.workspaceId, origin, scope, controlGeneration});
  async function act(before, actions, observeAfter, timeoutMs) {
    const operationId = randomUUID();
    const request = { ...handle, controlGeneration: before.controlGeneration, documentId: before.documentId,
      operationId, actions, observeAfter, ...(timeoutMs && {timeoutMs}) };
    let receipt = await call('act', request);
    const deadline = Date.now() + 6000;
    while (['queued','running'].includes(receipt.state) && Date.now() < deadline) {
      await delay(20);
      receipt = await call('getOperation', {workspaceId: ws.workspaceId, operationId});
    }
    return receipt;
  }

  await t.test('default observation confines text and controls to the top page', async () => {
    const view = await snapshot();
    assert.ok(!view.frames);
    assert.doesNotMatch(JSON.stringify(view), /never-print-this|Frame button|frame-authorized/);
  });
  await t.test('explicit frame reading honors origin, visibility and opaque sandbox; returns no action handles', async () => {
    const view = await snapshot(true);
    assert.deepEqual(view.frames, [{origin: frame, text: 'frame-authorized Frame button'}]);
  });
  await t.test('blocked request summaries omit URL paths and describe the denied type', async () => {
    const view = await snapshot();
    assert.ok(view.blockedRequests.some(r => r.origin === assets && r.resourceType === 'stylesheet' && r.reason === 'origin_denied'));
    assert.doesNotMatch(JSON.stringify(view.blockedRequests), /style\.css|run\.js/);
  });
  await t.test('grants require a matching recorded origin, scope and current control generation', async () => {
    await assert.rejects(grant(root, 'resource'), {code: 'origin_not_requested'});
    await assert.rejects(grant(assets, 'resource', 'stale'), {code: 'stale_control'});
    assert.ok((await workspace()).blockedOrigins.some(r => r.origin === assets && r.scope === 'resource'));
    assert.deepEqual(await grant(assets, 'resource'), {origin: assets, scope: 'resource', granted: true});
  });
  await t.test('resource-only grant loads CSS and keeps script, document and credential scopes closed', async () => {
    const context = service.workspaces.get(ws.workspaceId).context;
    await context.addCookies([{url:assets,name:'existing_session',value:'private'}]);
    const h = await call('open', {workspaceId: ws.workspaceId, url: root + '/fresh'});
    // A request reaching the server does not mean Chromium has processed its response.
    const fresh = service.workspaces.get(ws.workspaceId).pages.get(h.pageId).page;
    await fresh.waitForFunction(url => Array.from(document.styleSheets).some(sheet => sheet.href === url), assets + '/style.css');
    await fresh.waitForLoadState('load');
    const view = await call('observe', h);
    assert.ok(requests.includes('/style.css'));
    assert.ok(passiveHeaders.every(h => !h.cookie && !h.authorization && !h.referer));
    assert.ok(!(await context.cookies(assets)).some(c => c.name === 'asset_tracking'));
    assert.ok(!requests.includes('/run.js') && !requests.includes('/denied-frame'));
    assert.ok(view.blockedRequests.some(r => r.resourceType === 'script'));
    await assert.rejects(call('open', {workspaceId: ws.workspaceId, url: assets}), {code: 'origin_denied'});
    await assert.rejects(call('setCredential', {workspaceId: ws.workspaceId, origin: assets,
      credentialRef: 'x', value: 'test'}), {code: 'origin_denied'});
  });
  await t.test('a declared passive origin works from the first page load', async () => {
    const other = await call('createWorkspace', { name: '测试任务', allowedOrigins: [root], resourceOrigins: [assets]});
    await allowFixtureLoopback(service.workspaces.get(other.workspaceId).context, root);
    const seen = requests.length;
    await call('open', {workspaceId: other.workspaceId, url: root});
    // openPage resolves on commit. The parser may not have requested CSS yet.
    for (let i = 0; i < 100 && !requests.slice(seen).includes('/style.css'); i++) await delay(20);
    assert.ok(requests.slice(seen).includes('/style.css'));
  });
  await t.test('select exposes option choices and returns a fresh full observation', async () => {
    const view = await snapshot(), select = view.elements.find(e => e.role === 'combobox');
    assert.deepEqual(select.options, [{label:'Blue',value:'blue'},{label:'Green',value:'green'}]);
    const receipt = await act(view, [{kind:'select', ref:select.ref, value:'green'}], 'full');
    assert.equal(receipt.state, 'completed');
    assert.equal(receipt.phase, 'completed');
    assert.equal(receipt.totalSteps, 1);
    assert.match(receipt.observation.text, /green/);
  });
  await t.test('only a hit-testable native select over a painted label is exposed', async () => {
    await livePage.evaluate(() => {
      const box = document.createElement('div');
      box.id = 'styled-selects';
      const choice = (name, extra = '', style = '', face = 'English') => `
        <label style="position:relative;display:inline-flex;width:100px;height:30px">
          <select aria-label="${name}" style="position:absolute;inset:0;opacity:0;${style}" ${extra}>
            <option value="en">English</option><option value="fr">Français</option>
          </select>
          <span aria-hidden="true" style="pointer-events:none;width:100%">${face}</span>
        </label>`;
      box.innerHTML = choice('Language') + choice('Disabled','disabled') + choice('Inert','inert') +
        choice('Hidden','aria-hidden="true"') + choice('Private','data-open-browser-private') +
        choice('No face','','','') + choice('No pointer','','pointer-events:none') +
        choice('Hidden CSS','','visibility:hidden') + choice('Obscured','','','<b style="position:absolute;inset:0;pointer-events:auto">Cover</b>') +
        '<div style="opacity:0">' + choice('Invisible parent') + '</div>' +
        '<div style="position:absolute;left:-500px">' + choice('Offscreen') + '</div>';
      box.onchange = e => { box.dataset.changes = (box.dataset.changes || '') + e.target.value; };
      document.body.prepend(box);
    });
    try {
      const full = await snapshot();
      assert.deepEqual(full.elements.filter(el => el.role === 'combobox').map(el => el.name), ['Language','Select color']);
      const locate = () => call('observe', {...handle, brief:true, expand:['options','geometry'],
        locator:{role:'combobox',name:'Language'}});
      const view = await locate();
      assert.equal(view.match.status, 'unique');
      const [select] = view.elements;
      assert.equal(select.geometry.hit, true);
      assert.deepEqual(select.options.map(item => item.value), ['en','fr']);
      const receipt = await act(view, [{kind:'select',ref:select.ref,value:'fr'}], 'full');
      assert.equal(receipt.state, 'completed', JSON.stringify(receipt.error));
      assert.equal(await livePage.evaluate(() => document.querySelector('#styled-selects').dataset.changes), 'fr');
      const stale = await locate();
      await livePage.evaluate(() => { document.querySelector('#styled-selects span').hidden = true; });
      const blocked = await act(stale, [{kind:'select',ref:stale.elements[0].ref,value:'en'}], 'full', 600);
      assert.notEqual(blocked.state, 'completed');
      assert.equal(await livePage.evaluate(() => document.querySelector('#styled-selects').dataset.changes), 'fr');
    } finally {
      await livePage.evaluate(() => document.querySelector('#styled-selects').remove());
    }
  });
  await t.test('action delta reports visible changes after a bounded wait', async () => {
    const view = await snapshot(), button = view.elements.find(e => e.name === 'Next');
    const receipt = await act(view, [{kind:'click',ref:button.ref},{kind:'wait',text:'Ready',timeoutMs:2000}], 'delta');
    assert.equal(receipt.completedSteps,2);
    assert.equal(receipt.phase, 'completed');
    assert.equal(receipt.totalSteps, 2);
    assert.equal(receipt.delta.textChanged,true);
    assert.match(receipt.delta.text,/Ready/);
    assert.match(receipt.outcome.after.documentId, /^[0-9a-f-]{36}$/);
    assert.equal(receipt.outcome.after.textChanged, true);
    assert.match(receipt.outcome.after.text, /Ready/);
  });
  await t.test('a wait timeout has a definite failure with no mutating step', async () => {
    const result = await act(await snapshot(), [{kind:'wait',text:'absent',timeoutMs:70}]);
    assert.equal(result.error,'wait_timeout');
    assert.equal(result.completedSteps,0);
  });
  await t.test('wait rejects an oversized timeout before submission', async () => {
    await assert.rejects(act(await snapshot(), [{kind:'wait',text:'x',timeoutMs:10001}]),{code:'invalid_actions'});
  });
  await t.test('native handoff reports a covered target without dispatching input', async () => {
    const view = await snapshot();
    const tab = service.workspaces.get(ws.workspaceId).pages.get(handle.pageId);
    const ref = view.elements.find(el => el.name === 'Next').ref;
    await tab.page.evaluate(() => {
      const cover = document.createElement('aside');
      cover.style.cssText = 'position:fixed;inset:0;z-index:9999';
      document.body.append(cover);
      document.querySelector('button').addEventListener('click', () => { document.title = 'unexpected click'; }, {once:true});
    });
    const operation = {...handle, documentId:view.documentId, controlGeneration:view.controlGeneration,
      operationId:'covered-button', actions:[{kind:'click',ref}]};
    await call('act', operation);
    await service.workspaces.get(ws.workspaceId).tail;
    const beforeTakeover = await call('getOperation', operation);
    assert.equal(beforeTakeover.state, 'failed');
    assert.equal(beforeTakeover.error, 'target_obscured');
    assert.equal(beforeTakeover.obstruction?.element, 'aside');
    assert.equal(beforeTakeover.obstruction?.inDialog, false);
    assert.equal(beforeTakeover.obstruction?.nextAction, 'observe_target');
    assert.equal(beforeTakeover.obstruction?.inputGuard, 'not_required');
    assert.ok(beforeTakeover.obstruction?.obstructionBounds?.width > 0);
    assert.equal(beforeTakeover.obstruction.nextAction, 'observe_target');
    assert.equal(typeof beforeTakeover.obstruction.inputGuard, 'string');
    assert.ok(beforeTakeover.obstruction.obstructionBounds.width > 0);
    await tab.page.evaluate(() => document.querySelector('aside')?.remove());
    await call('takeControl', handle);
    const receipt = await call('getOperation', operation);
    assert.equal(receipt.state, 'failed');
    assert.equal(receipt.completedSteps, 0);
    assert.notEqual(await tab.page.title(), 'unexpected click');
    await call('returnToAgent', {workspaceId:ws.workspaceId});
  });
  await t.test('a past action snapshot cannot be read after human takeover', async () => {
    const view = await snapshot();
    const result = await act(view,[{kind:'wait',text:'Ready'}],'full');
    assert.ok(result.observation);
    await call('takeControl',handle);
    const past = await call('getOperation',{workspaceId:ws.workspaceId,operationId:result.operationId});
    assert.ok(!past.observation);
    await call('returnToAgent',{workspaceId:ws.workspaceId});
    assert.ok(!(await call('getOperation',{workspaceId:ws.workspaceId,operationId:result.operationId})).observation);
  });
  await t.test('navigation approval is specific to the blocked destination', async () => {
    const w = await workspace();
    await grant(assets,'navigation',w.controlGeneration);
    const opened = await call('open',{workspaceId:ws.workspaceId,url:assets});
    assert.ok(opened.pageId);
  });
});

test('native labels expose actionable visible targets and keep private names and values out of observations', async t => {
  const html = `<form>
    <label for="visible">Visible <span data-open-browser-private>private-inline-name</span></label>
    <label for="visible" hidden>hidden-label-name</label>
    <input id="visible" value="private-input-value">
    <label>Wrapped <input type="password" value="private-password"></label>
    <label for="styled">Remember <span>me</span><span aria-hidden="true">hidden-caption</span></label>
    <input hidden id="styled" type="checkbox" onchange="document.querySelector('output').textContent=String(this.checked)">
    <output>unchecked</output>
    <label for="disabled">Disabled control</label><input hidden disabled id="disabled" type="checkbox">
    <label for="fieldset">Disabled fieldset</label><fieldset disabled><input hidden id="fieldset" type="checkbox"></fieldset>
    <label for="aria">Disabled owner</label><div aria-disabled="true"><input hidden id="aria" type="radio"></div>
    <label for="inert">Inert owner</label><div inert><input hidden id="inert" type="checkbox"></div>
    <label for="private">Private control</label><div data-open-browser-private><input hidden id="private" type="checkbox"></div>
    <label for="none">Orphan label</label>
    <label for="metadata">Hidden metadata</label><input type="hidden" id="metadata" value="private-metadata">
    <label data-open-browser-private for="styled">private-label-name</label>
    <button type="button">Continue <span data-open-browser-private>private-button-name</span></button>
  </form>`;
  const server = createServer((_req,res)=>res.writeHead(200,{'content-type':'text/html'}).end(html));
  server.listen(0,'127.0.0.1'); await once(server,'listening');
  const origin='http://127.0.0.1:'+server.address().port;
  const browser=await launchBrowser(), service=new BrowserService(browser);
  t.after(async()=>{
    await service.shutdown();
    await browser.close();
    server.closeAllConnections();
    await new Promise(resolve=>server.close(resolve));
  });
  const call=(method,params)=>service.call(method,params,'owner');
  const {workspaceId}=await call('createWorkspace',{name:'测试任务',allowedOrigins:[origin]});
  const page=await call('open',{workspaceId,url:origin});
  const owner=await call('observe',page), reader=await call('observeReadOnly',page);
  for(const view of [owner,reader]) {
    assert.deepEqual(view.elements.map(({role,name})=>[role,name]),[
      ['textbox','Visible'],['textbox','Wrapped'],['label','Remember me'],['button','Continue']]);
    assert.doesNotMatch(JSON.stringify(view),/private-inline-name|hidden-label-name|private-input-value|private-password|hidden-caption|private-metadata|private-label-name|private-button-name/);
  }
  assert.ok(reader.elements.every(element=>!element.ref));
  const operationId=randomUUID();
  await call('act',{...page,documentId:owner.documentId,controlGeneration:owner.controlGeneration,operationId,
    actions:[{kind:'click',ref:owner.elements.find(element=>element.role==='label').ref}]});
  await service.workspaces.get(workspaceId).tail;
  assert.equal((await call('getOperation',{workspaceId,operationId})).state,'completed');
  assert.match((await call('observe',page)).text,/Remember me true/);
});

test('semantic pointer actions preserve real event order and state', async t => {
  const server = createServer((_req, res) => res.writeHead(200, {'content-type':'text/html'}).end(`
    <style>#scroll { height: 40px; overflow: auto } #space { height: 180px }</style>
    <button id="hover" onmouseenter="this.dataset.hovered='yes'">Hover</button>
    <button id="double" ondblclick="this.dataset.double='yes'">Double</button>
    <input id="press" aria-label="Press" onkeydown="this.dataset.key=event.key">
    <input id="fill" aria-label="Fill">
    <div id="source" role="button" aria-label="Source" draggable="true">Source</div><div id="target" role="button" aria-label="Target" ondragover="event.preventDefault()" ondrop="this.dataset.dropped='yes'">Target</div>
    <div id="scroll" role="region" aria-label="Scroll area"><div id="space"><button id="scroll-target">Scroll target</button></div></div>`));
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const browser = await launchBrowser(), service = new BrowserService(browser);
  t.after(async () => {
    await service.shutdown(); await browser.close(); server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  const call = (method, params) => service.call(method, params, 'pointer-test');
  const workspace = await call('createWorkspace', { name: '测试任务', allowedOrigins:[origin]});
  const page = await call('open', {workspaceId:workspace.workspaceId, url:origin});
  const view = await call('observe', page);
  const ref = name => view.elements.find(element => element.name === name).ref;
  async function act(action) {
    const operationId = randomUUID();
    const receipt = await call('act', {...page, documentId:view.documentId, controlGeneration:view.controlGeneration, operationId, actions:[action]});
    await service.workspaces.get(workspace.workspaceId).tail;
    return call('getOperation', {workspaceId:workspace.workspaceId, operationId});
  }
  assert.equal((await act({kind:'hover', ref:ref('Hover')})).state, 'completed');
  assert.equal((await act({kind:'doubleClick', ref:ref('Double')})).state, 'completed');
  assert.equal((await act({kind:'press', ref:ref('Press'), key:'Enter'})).state, 'completed');
  const filled = await act({kind:'fill', ref:ref('Fill'), value:'open-browser'});
  assert.equal(filled.fillOutcome, 'exact');
  assert.equal((await act({kind:'scroll', ref:ref('Scroll target'), deltaY:120})).state, 'completed');
  const source = ref('Source'), target = ref('Target');
  const drag = await act({kind:'drag', ref:source, toRef:target});
  assert.ok(['completed', 'outcome_unknown'].includes(drag.state));
  const site = service.workspaces.get(workspace.workspaceId).pages.get(page.pageId).page;
  assert.equal(await site.locator('#hover').getAttribute('data-hovered'), 'yes');
  assert.equal(await site.locator('#double').getAttribute('data-double'), 'yes');
  assert.equal(await site.locator('#scroll').evaluate(node => node.scrollTop > 0), true);
});

test('act with observeBefore keeps the requested observation scope for action deltas', async t => {
  const siblings = Array.from({length:50}, (_, index) => `<button>Sibling ${index + 1}</button>`).join('');
  const server = createServer((_req, res) => res.writeHead(200, {'content-type':'text/html'}).end(
    '<button id="apply" aria-pressed="false" onclick="this.setAttribute(\'aria-pressed\',\'true\')">Apply</button>' + siblings));
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const browser = await launchBrowser(), service = new BrowserService(browser);
  t.after(async () => {
    await service.shutdown(); await browser.close(); server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  const call = (method, params) => service.call(method, params, 'scope-test');
  const workspace = await call('createWorkspace', {name:'Scoped delta', allowedOrigins:[origin]});
  const page = await call('open', {workspaceId:workspace.workspaceId, url:origin});
  const before = await call('observe', {...page, name:'Apply'});
  const result = await call('act', {observeBefore:true,
    ...page, name:'Apply', operationId:randomUUID(),
    actions:[{kind:'click', ref:before.elements[0].ref}], observeAfter:'delta', waitMs:3000,
  });
  assert.equal(result.receipt.state, 'completed');
  assert.deepEqual(result.receipt.delta.added, []);
  assert.deepEqual(result.receipt.delta.removed, []);
  assert.equal(result.receipt.delta.changed.length, 1);
  assert.equal(result.receipt.delta.changed[0].name, 'Apply');
  assert.equal(result.receipt.delta.changed[0].pressed, true);
});

test('observation exposes and operates common ARIA controls', async t => {
  const html = `<div role="menuitem" tabindex="0" aria-label="Router options" style="display:block;width:120px;height:24px" onclick="document.querySelector('#result').textContent='menu'">Router</div>
    <div role="slider" tabindex="0" aria-label="Zoom level" aria-valuemin="0" aria-valuemax="100" aria-valuenow="50" aria-orientation="horizontal" style="display:block;width:120px;height:24px"
      onkeydown="if(event.key==='ArrowRight')this.setAttribute('aria-valuenow',String(Number(this.getAttribute('aria-valuenow'))+1))"></div>
    <div role="treeitem" tabindex="0" aria-label="Mesh layer" aria-level="1" style="display:block;width:120px;height:24px" onclick="document.querySelector('#result').textContent='tree'">Mesh</div>
    <div role="combobox" tabindex="0" aria-label="Material picker" style="display:block;width:120px;height:24px">Material</div>
    <output id="result"></output>`;
  const server = createServer((_req, res) => res.writeHead(200, {'content-type':'text/html'}).end(html));
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const browser = await launchBrowser(), service = new BrowserService(browser);
  t.after(async () => {
    await service.shutdown(); await browser.close(); server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  const call = (method, params) => service.call(method, params, 'aria-test');
  const workspace = await call('createWorkspace', {name:'ARIA controls', allowedOrigins:[origin]});
  const page = await call('open', {workspaceId:workspace.workspaceId, url:origin});
  async function act(view, action) {
    const operationId = randomUUID();
    await call('act', {...page, documentId:view.documentId, controlGeneration:view.controlGeneration,
      operationId, actions:[action]});
    await service.workspaces.get(workspace.workspaceId).tail;
    return call('getOperation', {workspaceId:workspace.workspaceId, operationId});
  }
  const view = await call('observe', page);
  assert.deepEqual(view.elements.map(({role,name}) => [role,name]), [
    ['menuitem','Router options'], ['slider','Zoom level'], ['treeitem','Mesh layer'], ['combobox','Material picker'],
  ]);
  assert.equal(view.elements.find(element => element.role === 'combobox').options, undefined);
  const slider = view.elements.find(element => element.role === 'slider');
  assert.equal(slider.valueMin, 0);
  assert.equal(slider.valueMax, 100);
  assert.equal(slider.valueNow, 50);
  assert.equal(slider.orientation, 'horizontal');
  assert.equal((await act(view, {kind:'click', ref:view.elements[0].ref})).state, 'completed');
  const afterMenu = await call('observe', page);
  assert.equal((await service.workspaces.get(workspace.workspaceId).pages.get(page.pageId).page.locator('#result').textContent()), 'menu');
  assert.equal((await act(afterMenu, {kind:'press', ref:afterMenu.elements.find(element => element.role === 'slider').ref, key:'ArrowRight'})).state, 'completed');
  const afterSlider = await call('observe', page);
  assert.equal(afterSlider.elements.find(element => element.role === 'slider').valueNow, 51);
  assert.equal((await act(afterSlider, {kind:'click', ref:afterSlider.elements.find(element => element.role === 'treeitem').ref})).state, 'completed');
  assert.equal(await service.workspaces.get(workspace.workspaceId).pages.get(page.pageId).page.locator('#result').textContent(), 'tree');
});

test('reobserving reordered identical buttons preserves their targets and retires a replacement', async t => {
  const server = createServer((_req, res) => res.writeHead(200, {'content-type':'text/html'}).end(
    '<button id="first">Pick</button><button id="second">Pick</button><output></output>' +
    '<script>document.onclick = event => document.querySelector("output").textContent = event.target.id</script>'
  ));
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const browser = await launchBrowser(), service = new BrowserService(browser);
  t.after(async () => {
    await service.shutdown();
    await browser.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  const call = (method, params) => service.call(method, params, 'owner');
  const {workspaceId} = await call('createWorkspace', { name: '测试任务' });
  const page = await call('open', {workspaceId, url:'http://127.0.0.1:' + server.address().port});
  const original = await call('observe', page);
  const site = service.workspaces.get(workspaceId).pages.get(page.pageId).page;
  await site.evaluate(() => {
    const second = document.getElementById('second');
    document.body.prepend(second);
    const first = document.getElementById('first');
    first.replaceWith(first.cloneNode(true));
  });
  const current = await call('observe', page);
  assert.equal(current.elements[0].ref, original.elements[1].ref);
  assert.notEqual(current.elements[1].ref, original.elements[0].ref);
  async function click(ref) {
    const operationId = randomUUID();
    await call('act', {...page, documentId:original.documentId, controlGeneration:original.controlGeneration,
      operationId, actions:[{kind:'click',ref}]});
    await service.workspaces.get(workspaceId).tail;
    return call('getOperation', {workspaceId, operationId});
  }
  assert.equal((await click(original.elements[0].ref)).error, 'stale_ref');
  assert.equal((await click(original.elements[1].ref)).state, 'completed');
  assert.equal(await site.locator('output').textContent(), 'second');
});

test('act with observeBefore reports scope_changed when navigation invalidates the delta scope', async t => {
  const server = createServer((req, res) => {
    res.writeHead(200, {'content-type': 'text/html; charset=utf-8'});
    if (req.url === '/next') return res.end('<main>Destination page</main><button>Done</button>');
    res.end('<main>Start page</main><a href="/next">Continue</a>');
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const browser = await launchBrowser(), service = new BrowserService(browser);
  t.after(async () => {
    await service.shutdown();
    await browser.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  const call = (method, params) => service.call(method, params, 'owner');
  const {workspaceId} = await call('createWorkspace', {name: 'Scope change test', allowedOrigins: [origin]});
  const page = await call('open', {workspaceId, url: origin + '/'});
  const initial = await call('observe', page);
  const link = initial.elements.find(el => el.name === 'Continue');
  assert.ok(link?.ref);
  const result = await call('act', {observeBefore:true,
    ...page, operationId: 'navigate-scope', waitMs: 5000, observeAfter: 'delta',
    actions: [{kind: 'click', ref: link.ref}],
  });
  assert.equal(result.receipt.state, 'completed');
  assert.equal(result.receipt.scopeStatus, 'scope_changed');
  assert.equal(result.receipt.scopeChanged, true);
  assert.equal(result.receipt.delta, undefined);
  assert.match(result.receipt.observation?.text || '', /Destination page/);
  assert.notEqual(result.receipt.observation?.documentId, result.observation.documentId);
  const stored = await call('getOperation', {workspaceId, operationId: 'navigate-scope'});
  assert.equal(stored.scopeStatus, 'scope_changed');
  assert.equal(stored.scopeChanged, true);
});

test('a targeted Enter stops if the page redirects focus and never activates the other button', async t => {
  const server = createServer((_req, res) => res.writeHead(200, {'content-type':'text/html'}).end(`
    <button id="first" onfocus="document.querySelector('#other').focus()">First</button>
    <button id="other" onclick="this.textContent='Wrong'">Other</button>
    <button id="last" onclick="this.textContent='Continued'">Last</button>`));
  server.listen(0, '127.0.0.1'); await once(server,'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const browser = await launchBrowser(), service = new BrowserService(browser);
  t.after(async () => {
    await service.shutdown(); await browser.close(); server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  const call = (method, params) => service.call(method, params, 'key-target');
  const {workspaceId,pageId} = await call('open',{name:'Focus transfer',url:origin});
  const page = {workspaceId,pageId};
  const view = await call('observe',page);
  const press = name => ({kind:'press',key:'Enter',ref:view.elements.find(e => e.name === name).ref});
  const request = {...page,operationId:randomUUID(),waitMs:5000,actions:[press('First'),press('Last')]};
  const {receipt} = await call('act',{...request,observeBefore:true});
  assert.deepEqual((await call('observe',page)).elements.map(e=>e.name), ['First','Other','Last']);
  assert.notEqual(receipt.state,'completed');
  assert.equal(receipt.completedSteps,0);
  assert.equal((await call('act',{...request,observeBefore:true})).receipt.state, receipt.state);
});

test('keyboard workflows check the page after each action and stop on an unmet condition', async t => {
  const server = createServer((_req, res) => res.writeHead(200, {'content-type':'text/html'}).end(`
    <button onclick="this.textContent='One done'">One</button>
    <button onclick="this.textContent='Two done'">Two</button>
    <button onclick="this.textContent='Wrong'">Three</button>`));
  server.listen(0,'127.0.0.1'); await once(server,'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const browser = await launchBrowser(), service = new BrowserService(browser);
  t.after(async () => {
    await service.shutdown(); await browser.close(); server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  const call = (method,params) => service.call(method,params,'key-workflow');
  const {workspaceId,pageId} = await call('open',{name:'Step conditions',url:origin});
  const page = {workspaceId,pageId};
  // A late navigation event can invalidate the first observation after open.
  // Re-read once before creating the workflow. Never replay a key press.
  const {documentId,controlGeneration} = await call('observe',page).catch(error => {
    if (error.code !== 'stale_observation') throw error;
    return call('observe',page);
  });
  const target = name => ({role:'button',name});
  const press = name => ({kind:'press',key:'Enter',target:target(name)});
  const expect = name => ({kind:'expect',target:target(name),timeoutMs:100});
  const run = steps => call('act',{...page,documentId,controlGeneration,operationId:randomUUID(),
    workflow:{version:1,origin,steps}});
  await assert.rejects(run([{...press('One'),key:''}]),{code:'invalid_workflow'});
  const observe = t.mock.method(service, 'observe');
  const pair = await run([expect('One'),press('One'),expect('One done')]);
  const finished = await call('getOperation',{workspaceId,operationId:pair.operationId,waitMs:5000});
  assert.equal(finished.completedSteps,3);
  assert.deepEqual(observe.mock.calls.map(call => call.arguments[3]), [false,true]);
  observe.mock.resetCalls();
  const tab = service.workspaces.get(workspaceId).pages.get(pageId);
  const reads = t.mock.method(tab.nativePage,'evaluateIsolatedInFrame');
  const burst = await run([press('One done'),expect('One done'),press('One done'),expect('One done')]);
  const after = await call('getOperation',{workspaceId,operationId:burst.operationId,waitMs:5000});
  assert.equal(after.completedSteps,4);
  const expressions=reads.mock.calls.map(c=>c.arguments[1]);
  assert.equal(expressions.filter(s=>s.includes('?.arm(')).length,2);
  assert.equal(expressions.filter(s=>s.includes('?.check(')).length,0);
  observe.mock.resetCalls();
  const {operationId} = await run([press('One done'),expect('One done'),press('Two'),expect('Missing'),press('Missing'),press('Three')]);
  const receipt = await call('getOperation',{workspaceId,operationId,waitMs:5000});
  assert.equal(receipt.error,'wait_timeout');
  assert.equal(receipt.completedSteps,3);
  assert.deepEqual(observe.mock.calls.slice(0,3).map(call => call.arguments[3]), [false,true,false]);
  assert.deepEqual((await call('observe',page)).elements.map(e=>e.name),['One done','Two done','Three']);
});

test('label discovery is scoped to the current observation and tree', async t => {
  const browser = await launchBrowser({headless:true});
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent('<input id="a" placeholder="Fallback"><div id="host"></div>');
  await page.evaluate(() => {
    document.querySelector('#host').attachShadow({mode:'open'}).innerHTML =
      '<label for="b">Shadow</label><input id="b">';
  });
  const {inspectDocument} = await import('./page-observation.mjs');
  const names = async () => (await page.evaluate(inspectDocument, {summaryOnly:true})).details.map(el => el.name);
  assert.deepEqual(await names(), ['Fallback','Shadow']);
  await page.evaluate(() => document.body.insertAdjacentHTML('afterbegin','<label for="a">New</label>'));
  assert.deepEqual(await names(), ['New','Shadow']);
  await page.evaluate(() => { document.querySelector('label').hidden = true; });
  assert.deepEqual(await names(), ['Fallback','Shadow']);
});

test('waiting on guarded actions and workflows does not change identity or repeat writes', async t => {
  const server = createServer((_req,res) => res.writeHead(200,{'content-type':'text/html'}).end(
    '<button onclick="document.querySelector(\'output\').textContent=++count">Add</button><output>0</output><script>let count=0</script>'));
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const browser = await launchBrowser({headless:true});
  const service = new BrowserService(browser);
  t.after(async () => {
    await service.shutdown();
    await browser.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  const call = (method,params) => service.call(method,params,'guarded-wait');
  const page = await call('open',{name:'Wait for receipt',url:origin});
  const {documentId,controlGeneration,elements} = await call('observe',page);
  const ids = {...page,documentId,controlGeneration};
  const actions = [{kind:'click',ref:elements.find(e=>e.name==='Add').ref},{kind:'wait',text:'1'}];
  const request = {...ids,actions,operationId:'first',observeAfter:'delta'};
  await assert.rejects(call('act',{...request,waitMs:10001}),{code:'invalid_params'});
  const initial = await call('act',{...request,waitMs:1});
  assert.ok(['queued','running','completed'].includes(initial.state));
  const done = await call('act',{...request,waitMs:5000});
  assert.equal(done.state,'completed');
  assert.equal(done.completedSteps,2);
  assert.equal((await call('act',request)).state,'completed');
  const workflow = {version:1,origin,steps:[{kind:'click',target:{role:'button',name:'Add'}}]};
  const flow = {...ids,workflow,operationId:'second',waitMs:5000};
  assert.equal((await call('act',flow)).state,'completed');
  assert.equal((await call('act',{...flow,waitMs:100})).state,'completed');
  assert.match((await call('observe',page)).text,/Add\s+2/);
});

test('a stale direct read rejects before the client observes the replacement document', async t => {
  const server = createServer((req,res) => res.writeHead(200, {'content-type':'text/html'})
    .end(req.url === '/next' ? '<button>Current</button>' : '<button>Previous</button>'));
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const origin = 'http://127.0.0.1:' + server.address().port;
  const browser = await launchBrowser(), service = new BrowserService(browser);
  t.after(async () => {
    await service.shutdown();
    await browser.close();
    server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
  });
  const call = (method,params) => service.call(method,params,'read-race');
  const {workspaceId,pageId} = await call('open',{name:'Redirect',url:origin+'/start'});
  const tab = service.workspaces.get(workspaceId).pages.get(pageId);
  const initial = tab.documentId;
  const adapter = service.nativeAdapter;
  const read = adapter.observeControls.bind(adapter);
  const reads = t.mock.method(adapter,'observeControls');
  reads.mock.mockImplementationOnce(async (...args) => {
    const result = await read(...args);
    assert.equal(result.elements[0].name,'Previous');
    await tab.page.goto(origin+'/next');
    await tab.page.waitForLoadState('load');
    return result;
  });
  await assert.rejects(call('observe',{workspaceId,pageId}),{code:'stale_observation'});
  assert.equal(reads.mock.callCount(),1,'do not silently cross documents');
  const view = await call('observe',{workspaceId,pageId});
  assert.equal(reads.mock.callCount(),2);
  assert.notEqual(view.documentId,initial);
  assert.equal(view.documentId,tab.documentId);
  assert.deepEqual(view.elements.map(e=>e.name),['Current']);
});
