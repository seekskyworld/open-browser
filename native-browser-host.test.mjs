import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import test from 'node:test';
import { createNativeBrowserSurface, launchNativeBrowser, NativeBrowserContext } from './native-browser-host.mjs';

test('native browser host starts Chromium and owns target lifecycle through CDP', async () => {
  const host = await launchNativeBrowser({headless:true});
  try {
    if (process.platform === 'darwin') {
      const command = execFileSync('ps', ['-p', String(host.process.pid), '-o', 'command='], {encoding:'utf8'});
      assert.match(command, /--use-mock-keychain/);
      assert.match(command, /--password-store=basic/);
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
    ['lazy-popup', makePage('lazy-popup', 'chrome-extension://id/popup.html#tab-1', true)],
    ['live-tab', makePage('live-tab', 'http://127.0.0.1:1234/resume', false)],
  ]);
  const host = {
    connection,
    targets: {
      listAllTargets: async () => [
        {targetId: 'lazy-popup', type: 'page', url: 'chrome-extension://id/popup.html#tab-1'},
        {targetId: 'live-tab', type: 'page', url: 'http://127.0.0.1:1234/resume'},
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

