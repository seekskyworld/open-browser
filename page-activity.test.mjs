import { t as msg } from './i18n.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { launchBrowser } from './control.mjs';
import { pageActivity } from './page-activity.mjs';

test('agent activity labels remain readable and disappear with the active input', async t => {
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage({ reducedMotion: 'reduce', viewport: {width: 640, height: 320} });
  const origin = 'http://activity.test';
  await page.route(origin + '/', route => route.fulfill({ contentType: 'text/html', body: '<button>Save</button>' }));
  await page.goto(origin);
  const effects = pageActivity();
  effects.track(page, await page.context().newCDPSession(page), 'w', 'p');
  const update = (mode, generation, running) => effects.update({
    workspaceId: 'w', pages: [{pageId: 'p', origin}], mode, controlGeneration: generation,
    activity: {running: running ? [{pageId: 'p', state: 'running'}] : []},
  });
  const target = (x, actionKind) => effects.target({
    workspaceId: 'w', pageId: 'p', origin, x, y: 64, actionKind, controlGeneration: 'first',
  });
  const cursor = page.locator('[data-open-browser-agent-cursor]');
  update('agent', 'first', true);
  target(80, 'click');
  await cursor.waitFor();
  const runningEdge = page.locator('[data-open-browser-activity="running"]');
  await runningEdge.waitFor();
  assert.equal(await runningEdge.evaluate(el => getComputedStyle(el).pointerEvents), 'none');
  assert.equal(await page.evaluate(() => document.elementFromPoint(1, 1)?.closest?.('[data-open-browser-activity]') || null), null);
  assert.equal(await cursor.textContent(), 'Agent · ' + msg('Click'));
  assert.equal(await cursor.evaluate(el => getComputedStyle(el).clipPath), 'none');
  assert.equal(await cursor.evaluate(el => getComputedStyle(el).transitionDuration), '0s');
  const firstCursor = await cursor.elementHandle();
  target(615, 'hover');
  await page.waitForFunction(label => document.querySelector('[data-open-browser-agent-cursor]')?.textContent.includes(label), msg('Hover'));
  assert.ok(await firstCursor.evaluate(el => el.isConnected));
  assert.ok(await cursor.evaluate(el => el.lastElementChild.getBoundingClientRect().right <= innerWidth));
  update('agent', 'first', false);
  target(70, 'drag');
  await cursor.waitFor({state: 'detached'});
  const edge = page.locator('[data-open-browser-activity]');
  await page.locator('[data-open-browser-activity="idle"]').waitFor();
  assert.equal(await edge.evaluate(el => el.getAnimations().length), 0);
  update('transferring', 'second', false);
  await edge.waitFor({state: 'detached'});
  update('human', 'second', false);
  await page.waitForFunction(() => document.querySelector('[data-open-browser-activity], [data-open-browser-agent-cursor], [data-open-browser-target]') === null);
  assert.equal(await page.evaluate(() => document.elementFromPoint(20, 20)?.closest?.('[data-open-browser-activity], [data-open-browser-agent-cursor], [data-open-browser-target]') || null), null);
  assert.equal(await page.evaluate(() => document.elementFromPoint(20, 20)?.tagName), 'BUTTON');
  update('agent', 'third', true);
  await page.locator('[data-open-browser-activity="running"]').waitFor();
  target(70, 'drag');
  await effects.release('p');
  assert.equal(await page.locator('[data-open-browser-target], [data-open-browser-activity], [data-open-browser-agent-cursor]').count(), 0);
});

test('activity bursts deliver the last captured view even with a failing host', async () => {
  const { ActivityNotifier } = await import('./activity-notifier.mjs');
  const tab = {id: 'p', page: {url: () => 'https://example.org/', isClosed: () => false}};
  const ws = {id: 'w', mode: 'agent', pages: new Map([['p', tab]]), origins: new Set(['https://example.org']),
    jobs: new Set(), credentials: new Map(), credentialRequests: new Map()};
  const phases = [];
  const first = Promise.withResolvers();
  const notifier = new ActivityNotifier(view => {
    phases.push(view.mode);
    if (phases.length === 1) return first.promise;
  }, () => true);
  for (let i = 0; i < 20; i++) notifier.notify(ws);
  await Promise.resolve();
  assert.deepEqual(phases, ['agent']);
  first.reject(new Error('host disconnected'));
  ws.mode = 'human';
  notifier.notify(ws);
  ws.mode = 'agent';
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(phases, ['agent', 'human']);
  notifier.notify(ws);
  notifier.clear(ws.id);
  await Promise.resolve();
  assert.deepEqual(phases, ['agent', 'human']);
});
