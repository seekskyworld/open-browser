import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';

test('browser-mode unauthorized attachment download is cancelled and surfaced as origin_denied', async t => {
  const state = await mkdtemp(path.join(tmpdir(), 'open-browser-download-origin-'));
  process.env.OPEN_BROWSER_STATE_DIR = state;
  process.env.OPEN_BROWSER_AUTO_INSTALL_SKILLS = '0';
  const { startApplication } = await import('./service.mjs');
  const { OpenBrowserClient } = await import('./sdk.mjs');
  let otherRequests = 0;
  const other = createServer((_req, res) => {
    otherRequests++;
    res.writeHead(200, {'Content-Type': 'text/plain', 'Content-Disposition': 'attachment; filename="secret.txt"'})
      .end('unauthorized payload');
  });
  other.listen(0, '127.0.0.1');
  await once(other, 'listening');
  const otherOrigin = 'http://127.0.0.1:' + other.address().port;
  const site = createServer((_req, res) => {
    res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8'})
      .end('<a href="' + otherOrigin + '/secret.txt?q-sign-algorithm=sha1&q-signature=TOPSECRET_COS_SIG&token=SECRET_TOK">External attachment</a>');
  });
  site.listen(0, '127.0.0.1');
  await once(site, 'listening');
  const origin = 'http://127.0.0.1:' + site.address().port;
  let app;
  t.after(async () => {
    await app?.close();
    for (const srv of [site, other]) {
      srv.closeAllConnections();
      await new Promise(resolve => srv.close(resolve));
    }
    await rm(state, {recursive: true, force: true, maxRetries: 6, retryDelay: 200});
  });
  app = await startApplication({headless: true, mode: 'chromium'});
  const sdk = new OpenBrowserClient();
  const caps = await sdk.capabilities();
  assert.equal(caps.runtime, 'native-cdp');
  assert.equal(caps.packaged, false);
  assert.match(caps.packageVersion, /^\d+\.\d+\.\d+/);
  const page = await sdk.open({name: 'Browser mode attachment', url: origin + '/'});
  const { nextCursor } = await sdk.eventCursor(page.workspaceId);
  const view = await sdk.observe(page);
  const ref = view.elements.find(el => el.name === 'External attachment')?.ref;
  assert.ok(ref);
  await sdk.act(page, {
    documentId: view.documentId,
    controlGeneration: view.controlGeneration,
    operationId: 'external-attachment',
    actions: [{kind: 'click', ref}],
  });
  const receipt = await sdk.getOperation(page.workspaceId, 'external-attachment', {waitMs: 10_000});
  assert.equal(receipt.state, 'completed');
  const blockedEvent = await sdk.waitForEvent(page, {after: nextCursor, kind: 'download', timeoutMs: 5000});
  assert.equal(blockedEvent.event?.state, 'origin_denied');
  assert.equal(otherRequests, 1);
  assert.deepEqual(await sdk.call('listDownloads', {workspaceId: page.workspaceId}), []);
  const observed = await sdk.observe(page);
  assert.ok(observed.blockedRequests.some(item => item.origin === otherOrigin && item.resourceType === 'download' && item.reason === 'origin_denied'));
  const workspace = await sdk.getWorkspace(page.workspaceId);
  assert.ok(workspace.blockedOrigins.some(item => item.origin === otherOrigin && item.resourceType === 'download' && item.reason === 'origin_denied'));
  const events = await sdk.call('listEvents', {workspaceId: page.workspaceId});
  assert.doesNotMatch(JSON.stringify([blockedEvent, observed.blockedRequests, workspace.blockedOrigins, events]),
    /TOPSECRET_COS_SIG|SECRET_TOK|q-signature|secret\.txt/);
  await delay(150);
  const stagedWorkspace = await readdir(path.join(state, 'open-browser-downloads', page.workspaceId)).catch(() => []);
  const stagedShared = await readdir(path.join(state, 'open-browser-downloads', 'shared')).catch(() => []);
  assert.deepEqual(stagedWorkspace, []);
  assert.deepEqual(stagedShared, []);

  // Adopted ordinary tabs use the same native download tracker and surface
  // cross-origin COS attachment denials without leaking signed URLs.
  const ordinary = await app.sharedContext.newPage();
  await ordinary.goto(origin + '/');
  const cdp = await app.sharedContext.newCDPSession(ordinary);
  const { targetInfo } = await cdp.send('Target.getTargetInfo');
  await cdp.detach();
  const adoptedWs = await sdk.createWorkspace({name: 'Adopted COS attachment'});
  const adoptedPage = await app.hostCall('offerCurrentTab', {
    workspaceId: adoptedWs.workspaceId,
    targetId: targetInfo.targetId,
    origin,
    bindOnApproval: true,
  });
  const adoptedCursor = await sdk.eventCursor(adoptedWs.workspaceId);
  const adoptedView = await sdk.reattachPage(adoptedPage);
  const adoptedRef = adoptedView.elements.find(el => el.name === 'External attachment')?.ref;
  assert.ok(adoptedRef);
  await sdk.act(adoptedPage, {
    documentId: adoptedView.documentId,
    controlGeneration: adoptedView.controlGeneration,
    operationId: 'adopted-external-attachment',
    actions: [{kind: 'click', ref: adoptedRef}],
  });
  const adoptedReceipt = await sdk.getOperation(adoptedWs.workspaceId, 'adopted-external-attachment', {waitMs: 10_000});
  assert.equal(adoptedReceipt.state, 'completed');
  const adoptedBlockedEvent = await sdk.waitForEvent(adoptedPage, {after: adoptedCursor.nextCursor, kind: 'download', timeoutMs: 5000});
  assert.equal(adoptedBlockedEvent.event?.state, 'origin_denied');
  assert.equal(otherRequests, 2);
  assert.deepEqual(await sdk.call('listDownloads', {workspaceId: adoptedWs.workspaceId}), []);
  const adoptedState = await sdk.getWorkspace(adoptedWs.workspaceId);
  assert.ok(adoptedState.blockedOrigins.some(item => item.origin === otherOrigin && item.resourceType === 'download' && item.reason === 'origin_denied'));
  assert.doesNotMatch(JSON.stringify([adoptedBlockedEvent, adoptedState.blockedOrigins]),
    /TOPSECRET_COS_SIG|SECRET_TOK|q-signature|secret\.txt/);
  await assert.rejects(
    app.hostCall('grantOrigin', {
      workspaceId: adoptedWs.workspaceId,
      origin: otherOrigin,
      scope: 'navigation',
      controlGeneration: adoptedState.controlGeneration,
    }),
    {code: 'single_tab_scope'},
  );
  await delay(150);
  const stagedAfterAdopted = await readdir(path.join(state, 'open-browser-downloads', 'shared')).catch(() => []);
  assert.deepEqual(stagedAfterAdopted, []);
  await sdk.closeWorkspace(adoptedWs.workspaceId);
  await sdk.closeWorkspace(page.workspaceId);
});
