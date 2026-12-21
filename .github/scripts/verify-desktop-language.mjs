// Invoked in fresh processes by desktop-language.integration.test.mjs.
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import path from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';

const root = process.env.OPEN_BROWSER_QA_APP || fileURLToPath(new URL('../../', import.meta.url));
const fromApp = file => import(pathToFileURL(path.join(root, file)));
const { startApplication } = await fromApp('service.mjs');
const { OpenBrowserClient } = await fromApp('sdk.mjs');
const phase = process.argv[2];
const app = await startApplication({mode:phase === 'studio' ? 'web' : 'chromium', headless:process.env.OPEN_BROWSER_QA_HEADED !== '1'});
const context = app.sharedContext;
context?.setDefaultTimeout(15000);
const api = new OpenBrowserClient();
let site;
try {
  let cockpit = app.page;
  if (!cockpit) {
    // The new-tab provider embeds the console in a separate extension origin.
    // Check the embed and exercise the toolbar's standalone console entry.
    const home = context.pages()[0];
    const src = await home.locator('iframe[title="open-browser"]').getAttribute('src');
    assert.equal(src, 'chrome-extension://ehmdmliolflappfnmopemgojhbiilmpl/newtab.html');
    cockpit = await context.newPage();
    await cockpit.goto(src + '#standalone');
  }
  cockpit.setDefaultTimeout(15000);
  const select = cockpit.locator('#interface-language');
  const current = (preference, locale) => cockpit.waitForFunction(([value,lang]) =>
    document.documentElement.lang === lang && document.getElementById('interface-language')?.value === value &&
    !document.getElementById('interface-language').disabled, [preference,locale]);
  if (phase === 'studio') {
    await current('system','en');
    await cockpit.getByRole('button', {name:'Test missing password'}).click();
    await cockpit.getByRole('heading', {name:'Password needed'}).waitFor();
    await cockpit.locator('#insert-password').click();
    await cockpit.waitForFunction(() => Boolean(document.getElementById('password').value));
    const draft = await cockpit.locator('#password').inputValue();
    assert.ok(draft);
    const pageId = await cockpit.locator('#pages').inputValue();
    await select.selectOption('zh-CN');
    await current('zh-CN','zh-CN');
    assert.equal(await cockpit.locator('#password').inputValue(), draft);
    assert.equal(await cockpit.locator('#pages').inputValue(), pageId);
    await cockpit.locator('#submit-credential').click();
    await cockpit.locator('#snapshot').filter({hasText:'我的账号'}).waitFor();
    console.log('The web console retained the credential draft and completed sign-in after switching languages.');
  } else if (phase === 'override') {
    await cockpit.getByTitle('Language is set by OPEN_BROWSER_LOCALE.').waitFor();
    assert.equal(await select.isDisabled(), true);
    assert.equal(await select.inputValue(), 'en');
    const reply = await cockpit.evaluate(() => chrome.runtime.sendMessage({method:'setInterfaceLanguage',params:{preference:'en'}}));
    assert.equal(reply.error, 'language_overridden');
  } else if (phase === 'restore') {
    await current('zh-CN','zh-CN');
    await select.selectOption('system');
    await current('system','en');
    console.log('Restored saved Chinese in a new process, then switched back to the system language.');
  } else {
    await current('system','en');
    site = createServer((_req, res) => res.writeHead(200, {'Content-Type':'text/html; charset=utf-8'}).end(
      '<title>Refresh</title><button onclick="this.dataset.count=Number(this.dataset.count||0)+1">Save</button>'));
    site.listen(0, '127.0.0.1');
    await once(site, 'listening');
    const origin = 'http://127.0.0.1:' + site.address().port;
    const {workspaceId, pageId} = await api.open({name:'Refresh',agentName:'研测 Agent',url:origin});
    const handle = {workspaceId, pageId};
    const chosen = context.pages().find(page => page.url() === origin + '/');
    assert.ok(chosen);
    const first = await api.observe(handle);
    const other = await api.open({workspaceId, url:origin + '/other'});
    const otherPage = context.pages().find(page => page.url() === origin + '/other');
    const otherSnapshot = await api.observe(other);
    const {workerUrl} = await fromApp('native-browser-config.mjs');
    const worker = context.serviceWorkers().find(w => w.url() === workerUrl);
    const tabId = await worker.evaluate(async key => {
      const deadline = Date.now() + 15000;
      do {
        const record = (await chrome.storage.session.get(key))[key];
        if (Number.isInteger(record?.tabId)) return record.tabId;
        await new Promise(resolve => setTimeout(resolve, 50));
      } while (Date.now() < deadline);
      throw new Error('Timed out waiting for the workspace tab registration');
    }, 'page:' + workspaceId + ':' + pageId);
    const [panel] = await Promise.all([context.waitForEvent('page'), worker.evaluate(id => openWorkspacePanel(id), tabId)]);
    await panel.waitForURL(/popup\.html#tab-/);
    const control = panel.locator('#control');
    const delivery = panel.locator('#delivery');
    const keep = panel.locator('#keep input').first();
    await control.waitFor();
    await delivery.locator('summary').click();
    await keep.uncheck();
    // A marker also distinguishes an in-place update from a navigation.
    const start = await panel.evaluate(() => performance.timeOrigin);
    const blocked = await panel.evaluate(() => chrome.runtime.sendMessage({method:'setInterfaceLanguage',params:{preference:'en'}}));
    assert.equal(blocked.error,'invalid_request');
    const invalid = await cockpit.evaluate(() => chrome.runtime.sendMessage({method:'setInterfaceLanguage',params:{preference:'unknown'}}));
    assert.equal(invalid.error,'invalid_language');
    let generation = first.controlGeneration;
    for (const [language, take, give, refresh] of [
      ['en','Take over this tab','Hand back to agent','Refresh'],
      ['zh-CN','接管此页','交回 Agent','刷新'],
    ]) {
      await select.selectOption(language);
      await current(language, language);
      await cockpit.getByRole('button', {name:refresh, exact:true}).waitFor();
      await cockpit.getByText('研测 Agent · Refresh', {exact:true}).waitFor();
      await panel.getByRole('button', {name:take, exact:true}).waitFor();
      assert.equal(await panel.locator('html').getAttribute('lang'), language);
      assert.equal(await panel.evaluate(() => performance.timeOrigin), start);
      assert.equal((await api.workspace({method:'getWorkspace', params:{workspaceId}})).pages.find(p => p.pageId === pageId).controlGeneration, generation);
      assert.equal(await keep.isChecked(), false);
      assert.equal(await delivery.getAttribute('open'),'');
      const geometry = await panel.evaluate(() => {
        const width = document.documentElement.clientWidth;
        const controls = [...document.querySelectorAll('button,input,select,summary')].filter(element => element.checkVisibility());
        const outside = controls.filter(element => {
          const rect = element.getBoundingClientRect();
          return rect.left < 0 || rect.right > width + 1 || rect.width < 1 || rect.height < 1 ||
            (element.tagName === 'BUTTON' && element.scrollWidth > element.clientWidth + 1);
        }).map(element => element.id || element.textContent.trim());
        return {width, overflow:document.documentElement.scrollWidth - width, outside};
      });
      assert.ok(geometry.overflow <= 1, JSON.stringify(geometry));
      assert.deepEqual(geometry.outside, []);
      if (process.env.OPEN_BROWSER_QA_HEADED === '1') {
        assert.equal(await panel.evaluate(async () => (await chrome.windows.getCurrent()).type), 'popup');
        assert.ok(geometry.width <= 400, 'Expected a desktop-sized popup: ' + JSON.stringify(geometry));
      }
      if (process.env.OPEN_BROWSER_QA_ARTIFACTS)
        await panel.screenshot({path:path.join(process.env.OPEN_BROWSER_QA_ARTIFACTS,'popup-' + language + '.png')});
      await panel.getByRole('button', {name:take, exact:true}).click();
      await panel.getByRole('button', {name:give, exact:true}).waitFor();
      const mixed = await api.workspace({method:'getWorkspace', params:{workspaceId}});
      assert.equal(mixed.pages.find(p => p.pageId === pageId).mode, 'human');
      assert.equal(mixed.pages.find(p => p.pageId === other.pageId).mode, 'agent');
      assert.equal((await api.observe(other)).controlGeneration, otherSnapshot.controlGeneration);
      const sibling = await api.act({observeBefore:true, ...other, operationId:'other-' + language, waitMs:5000,
        actions:[{kind:'click', ref:otherSnapshot.elements.find(item => item.name === 'Save').ref}]});
      assert.equal(sibling.receipt.state, 'completed');
      assert.equal(await otherPage.locator('button').getAttribute('data-count'), language === 'en' ? '1' : '2');
      const modes = await worker.evaluate(async ws => Object.entries(await chrome.storage.session.get(null))
        .filter(([key, row]) => key.startsWith('tab:') && row.workspaceId === ws)
        .map(([,row]) => [row.pageId, row.mode]), workspaceId);
      assert.equal(new Map(modes).get(pageId), 'human');
      assert.equal(new Map(modes).get(other.pageId), 'agent');
      await assert.rejects(api.observe(handle), {code:'workspace_under_user_control'});
      await chosen.locator('button').click();
      await panel.getByRole('button', {name:give, exact:true}).click();
      const fresh = await api.workspace({method:'reattachPage', params:{waitMs:10000, ...handle}});
      assert.equal(fresh.pageId, pageId);
      assert.equal(fresh.documentId, first.documentId);
      assert.notEqual(fresh.controlGeneration, generation);
      generation = fresh.controlGeneration;
      const {receipt} = await api.act({observeBefore:true, ...handle, operationId:'verify-' + language, waitMs:5000,
        actions:[{kind:'click',ref:fresh.elements.find(item => item.name === 'Save').ref}]});
      assert.equal(receipt.state,'completed');
      assert.equal(await chosen.locator('button').getAttribute('data-count'), language === 'en' ? '2' : '4');
      await panel.getByRole('button', {name:take, exact:true}).waitFor();
      assert.equal(await keep.isChecked(), false, 'a tab handoff preserves the delivery selection');
      console.log(language + ' popup width ' + geometry.width + 'px; takeover, human click, return and agent click passed.');
    }
  }
} finally {
  api.close();
  await app.close();
  if (site) {
    site.closeAllConnections();
    await new Promise(resolve => site.close(resolve));
  }
}
