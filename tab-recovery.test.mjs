import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { restoreApprovedTabs } from './tab-recovery.mjs';

test('restoreApprovedTabs bounds identify timeout, wakes deferred match, and restores active tab', async () => {
  const origin = 'https://app.example.test';
  const targetKey = '11111111-2222-3333-4444-555555555555';
  const activeKey = 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee';
  const targetHash = createHash('sha256').update(targetKey).digest('hex');
  const activations = [];
  const timeoutValues = [];
  const woken = new Set();

  function makePage({ targetId, url, key, visible = false, deferred = false, visibilityReady = false }) {
    const page = {
      nativePage: {
        targetId,
        async send(method, _params, options = {}) {
          if (options.timeoutMs !== undefined) timeoutValues.push(options.timeoutMs);
          const visibilityProbe = visibilityReady && (
            method === 'Page.getFrameTree' || method === 'Page.createIsolatedWorld' ||
            (method === 'Runtime.evaluate' && String(_params?.expression || '').includes('document.visibilityState') &&
              !String(_params?.expression || '').includes('window.navigation')));
          if (deferred && !woken.has(targetId) && !(visibilityReady && visibilityProbe)) {
            throw Object.assign(new Error(`CDP ${method} timed out after ${options.timeoutMs}ms`), { code: 'cdp_timeout' });
          }
          if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'f-' + targetId } } };
          if (method === 'Page.createIsolatedWorld') return { executionContextId: 7 };
          if (method === 'Runtime.evaluate') {
            const expression = String(_params?.expression || '');
            if (expression.includes('document.visibilityState') && !expression.includes('window.navigation'))
              return { result: { value: visible } };
            return { result: { value: expression.includes('visible')
              ? { key, visible } : key } };
          }
          if (method === 'Target.getTargetInfo') return { targetInfo: { targetId, url } };
          return {};
        },
      },
      url: () => url,
      context: () => sharedContext,
      async bringToFront() { activations.push(targetId); woken.add(targetId); },
    };
    page._key = key;
    page._visible = visible;
    page._deferred = deferred;
    return page;
  }

  const sharedContext = {
    host: {
      connection: {
        async send(method, params) {
          if (method === 'Target.activateTarget') {
            activations.push(params.targetId);
            woken.add(params.targetId);
          }
          return {};
        },
      },
    },
    pages: () => [deferredOther, deferredMatch, activeTab],
  };

  const deferredOther = makePage({ targetId: 't-other', url: origin + '/other', key: '99999999-8888-7777-6666-555555555555', deferred: true });
  const deferredMatch = makePage({ targetId: 't-match', url: origin + '/resume', key: targetKey, deferred: true });
  const activeTab = makePage({ targetId: 't-active', url: origin + '/active', key: activeKey, visible: true, deferred: true, visibilityReady: true });

  const adopted = [];
  const consumed = [];
  const workspaces = new Map();
  const engine = {
    sharedContext,
    workspaces,
    async create(_meta, _owner, id) { workspaces.set(id, { id, offer: null }); },
    async call(method, params) {
      if (method === 'offerCurrentTab') {
        const ws = workspaces.get(params.workspaceId);
        ws.offer = { targetId: params.targetId };
        return { adoptionToken: 'tok-1' };
      }
      if (method === 'closeWorkspace') workspaces.delete(params.workspaceId);
    },
  };
  const registry = {
    hasDelegates: () => false,
    db: {
      prepare(sql) {
        if (sql.startsWith('SELECT')) {
          return { all: () => [{ task: 'ws-1', page: 'page-1', origin, entry: targetHash, expires: Date.now() + 60_000, name: 'Resume', owner: 'local', agentName: 'Agent' }] };
        }
        return { run: id => { if (sql.includes('WHERE task=?')) consumed.push(id); } };
      },
    },
    async call(_engine, owner, method, params) {
      adopted.push({ owner, method, params, restoredPageId: workspaces.get(params.workspaceId)?.offer?.restoredPageId });
    },
  };

  await restoreApprovedTabs(engine, registry);

  assert.ok(timeoutValues.length > 0 && timeoutValues.every(ms => ms <= 2500));
  assert.deepEqual(consumed, []);
  assert.equal(adopted.length, 1);
  assert.equal(adopted[0].method, 'adoptCurrentTab');
  assert.equal(adopted[0].restoredPageId, 'page-1');
  assert.equal(activations.at(-1), 't-active', 'originally visible foreground tab must be restored');
});

test('Chromium session restore recovers a deep-background approved tab within readiness budget', { timeout: 45_000 }, async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'ob-bg-recovery-'));
  process.env.OPEN_BROWSER_STATE_DIR = dir;
  process.env.OPEN_BROWSER_AUTO_INSTALL_SKILLS = '0';
  const site = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
      .end(`<title>${req.url}</title><main>Page ${req.url}</main><button>Save</button>`);
  });
  site.listen(0, '127.0.0.1');
  await once(site, 'listening');
  const origin = 'http://127.0.0.1:' + site.address().port;
  const { startApplication } = await import('./service.mjs');
  const { OpenBrowserClient } = await import('./sdk.mjs');
  const api = new OpenBrowserClient();
  let app;
  t.after(async () => {
    api.close();
    await app?.close().catch(() => {});
    site.closeAllConnections();
    await new Promise(resolve => site.close(resolve));
    await rm(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 200 });
  });
  app = await startApplication({ mode: 'chromium', headless: true });
  const ctx = app.sharedContext;
  const tabs = [];
  for (let i = 0; i < 8; i++) {
    const page = await ctx.newPage();
    await page.goto(`${origin}/tab-${i}`);
    tabs.push(page);
  }
  const savedKey = await tabs[1].evaluate(() => navigation.currentEntry.key);
  await tabs[1].bringToFront();
  const cdp = await ctx.newCDPSession(tabs[1]);
  const { targetInfo } = await cdp.send('Target.getTargetInfo');
  await cdp.detach();
  const ws = await api.createWorkspace({ name: 'Background resume' });
  const bound = await app.hostCall('offerCurrentTab', {
    workspaceId: ws.workspaceId,
    targetId: targetInfo.targetId,
    origin,
    bindOnApproval: true,
    resumeOnRestart: true,
  });
  const before = await api.reattachPage(bound);
  for (let i = 4; i < 8; i++) await tabs[i].bringToFront();
  await app.close();

  const startedAt = Date.now();
  app = await startApplication({ mode: 'chromium', headless: true });
  const restartMs = Date.now() - startedAt;
  assert.ok(restartMs < 10_000, `expected restart under 10s readiness budget, got ${restartMs}ms`);
  const workspaces = await api.listWorkspaces();
  assert.deepEqual(workspaces.map(item => item.workspaceId), [ws.workspaceId]);
  const fresh = await api.reattachPage(bound);
  assert.equal(fresh.pageId, bound.pageId);
  assert.notEqual(fresh.controlGeneration, before.controlGeneration);
  assert.match(fresh.text, /Page \/tab-1/);
  const recoveredTab = app.sharedContext.pages().find(page => page.url() === `${origin}/tab-1`);
  assert.equal(await recoveredTab.evaluate(() => navigation.currentEntry.key), savedKey);
  const lastTab = app.sharedContext.pages().find(page => page.url() === `${origin}/tab-7`);
  assert.equal(await lastTab.evaluate(() => document.visibilityState), 'visible');
});
