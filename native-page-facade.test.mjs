import assert from 'node:assert/strict';
import test from 'node:test';
import { EventEmitter } from 'node:events';
import { createNativePageFacade } from './native-page-facade.mjs';

test('native page facade exposes the small page surface', async () => {
  const calls = [];
  const native = {
    closed:false,
    targetInfo:{url:'https://example.test/'},
    async info() { return this.targetInfo; },
    async evaluateIsolated(expression) { calls.push(expression); return expression.includes('title') ? 'Native title' : true; },
    async navigate(url) { this.targetInfo.url = url; return {frameId:'f1'}; },
    async send(method) { calls.push(method); return {}; },
    async close() { this.closed = true; },
  };
  const page = createNativePageFacade(native);
  assert.equal(await page.title(), 'Native title');
  await page.goto('https://example.test/next');
  assert.equal(page.url(), 'https://example.test/next');
  await page.close();
  assert.equal(page.isClosed(), true);
  assert.ok(calls.length >= 1);
});

test('native page facade exposes and disposes Runtime bindings', async () => {
  const native = new EventEmitter();
  native.closed = false;
  native.sessionId = 'session';
  native.targetInfo = {url: 'https://example.test/'};
  native.calls = [];
  native.evaluate = async expression => { native.wrapper = expression; return undefined; };
  native.send = async (method, params) => {
    native.calls.push({method, params});
    if (method === 'Page.addScriptToEvaluateOnNewDocument') return {identifier: 'binding-script'};
    return {};
  };
  native.close = async () => { native.closed = true; };

  const page = createNativePageFacade(native);
  const received = [];
  const binding = await page.exposeBinding('capture', (source, value) => {
    received.push({source, value});
  });
  assert.match(native.wrapper, /JSON\.stringify/);
  native.emit('cdpEvent', {
    method: 'Runtime.bindingCalled',
    params: {name: 'capture', payload: JSON.stringify({id: 7})},
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(received.length, 1);
  assert.equal(received[0].source.page, page);
  assert.deepEqual(received[0].value, {id: 7});

  await binding.dispose();
  native.emit('cdpEvent', {
    method: 'Runtime.bindingCalled',
    params: {name: 'capture', payload: JSON.stringify({id: 8})},
  });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(received.length, 1);
  assert.ok(native.calls.some(call => call.method === 'Runtime.removeBinding'));
});

test('native page routes use stable glob matching for CDP requests', async () => {
  const native = new EventEmitter();
  native.closed = false;
  native.sessionId = 'session';
  native.targetInfo = {url: 'https://example.test/'};
  native.calls = [];
  native.on = native.on.bind(native);
  native.off = native.off.bind(native);
  native.send = async (method, params) => {
    native.calls.push({method, params});
    return {};
  };
  native.close = async () => { native.closed = true; };
  const page = createNativePageFacade(native);
  const seen = [];
  await page.route('https://example.test/api/**', route => {
    seen.push(route.request().url());
    return route.continue();
  });
  native.emit('cdpEvent', {method: 'Fetch.requestPaused', sessionId: 'session', params: {
    requestId: 'request-1', request: {url: 'https://example.test/api/v1/items', method: 'GET', headers: {}},
  }});
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(seen, ['https://example.test/api/v1/items']);
  assert.equal(native.calls.at(-1).method, 'Fetch.continueRequest');
  await page.close();
});

test('native page facade enables Runtime lazily and emits console events from CDP', async () => {
  const native = new EventEmitter();
  native.closed = false;
  native.sessionId = 'session';
  native.targetInfo = {url: 'https://example.test/'};
  native.calls = [];
  native.send = async (method, params) => {
    native.calls.push({method, params});
    return {};
  };
  native.close = async () => { native.closed = true; };

  const page = createNativePageFacade(native);
  const messages = [];
  page.on('console', message => messages.push({
    type: message.type(), text: message.text(), args: message.args(), location: message.location(),
  }));
  await new Promise(resolve => setImmediate(resolve));
  assert.ok(native.calls.some(call => call.method === 'Runtime.enable'));

  native.emit('cdpEvent', {
    method: 'Runtime.consoleAPICalled',
    sessionId: 'session',
    params: {
      type: 'warning',
      args: [{type: 'string', value: 'hello'}, {type: 'number', value: 42}],
      stackTrace: {callFrames: [{url: 'https://example.test/app.js', lineNumber: 12, columnNumber: 3}]},
      timestamp: 1234,
    },
  });
  assert.deepEqual(messages, [{
    type: 'warning',
    text: 'hello 42',
    args: ['hello', '42'],
    location: {url: 'https://example.test/app.js', lineNumber: 12, columnNumber: 3},
  }]);
  await page.close();
});

