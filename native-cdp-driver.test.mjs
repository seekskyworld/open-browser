import assert from 'node:assert/strict';
import test from 'node:test';
import { createNativeTargetManager } from './native-cdp-driver.mjs';

class FakeTransport {
  constructor() {
    this.calls = [];
    this.targets = [{targetId: 'page-1', type: 'page', url: 'https://example.test/'}];
    this.text = '';
  }

  async send(method, params, sessionId) {
    this.calls.push({method, params, sessionId});
    switch (method) {
      case 'Target.getTargets': return {targetInfos: this.targets};
      case 'Target.attachToTarget': return {sessionId: 'session-1'};
      case 'Target.getTargetInfo': return {targetInfo: this.targets[0]};
      case 'Accessibility.getFullAXTree': return {nodes: [
        {nodeId: 'root', role: {value: 'RootWebArea'}, name: {value: 'Example'}, childIds: ['button']},
        {nodeId: 'button', backendDOMNodeId: 7, role: {value: 'button'}, name: {value: 'Save'}, properties: [{name: 'disabled', value: {value: false}}]},
      ]};
      case 'Accessibility.getPartialAXTree': return {nodes: [
        {nodeId: 'button', backendDOMNodeId: params.backendNodeId, role: {value: 'button'}, name: {value: 'Save'}},
      ]};
      case 'DOM.getBoxModel': return {model: {content: [0, 0, 0, 20, 100, 20, 100, 0]}};
      case 'DOM.resolveNode': return {object: {objectId: 'object-7'}};
      case 'Runtime.callFunctionOn': return {result: {value: true}};
      case 'Runtime.releaseObject': return {};
      case 'Runtime.evaluate': return {result: {value: this.text.includes('Ready')}};
      case 'Page.navigate': return {frameId: 'frame-1'};
      case 'Input.dispatchMouseEvent':
      case 'Input.dispatchKeyEvent': return {};
      case 'Target.detachFromTarget':
      case 'Target.closeTarget': return {};
      default: throw new Error(`Unexpected method ${method}`);
    }
  }
}

test('native target manager discovers, attaches and detaches page targets', async () => {
  const transport = new FakeTransport();
  const manager = createNativeTargetManager(transport);
  assert.deepEqual(await manager.pagesList(), transport.targets);
  const page = await manager.attachFirst({url: 'https://example.test/'});
  assert.equal(page.sessionId, 'session-1');
  assert.equal((await manager.attach('page-1')), page);
  await manager.detach(page);
  assert.equal(manager.pages.size, 0);
  assert.deepEqual(transport.calls.map(call => call.method), [
    'Target.getTargets', 'Target.getTargets', 'Target.attachToTarget', 'Target.getTargets', 'Target.detachFromTarget',
  ]);
});

test('native page supports accessibility snapshots and direct input operations', async () => {
  const transport = new FakeTransport();
  const page = await createNativeTargetManager(transport).attach('page-1');
  const snapshot = await page.snapshot({interestingOnly: true});
  assert.equal(snapshot.nodes.find(node => node.ref === '7').name, 'Save');
  assert.equal(snapshot.nodes.find(node => node.ref === '7').properties.disabled, false);
  await page.click(7);
  await page.fill(7, 'value');
  assert.deepEqual(await page.navigate('https://example.test/next'), {frameId: 'frame-1'});
  const methods = transport.calls.map(call => call.method);
  assert.ok(methods.includes('Input.dispatchMouseEvent'));
  assert.ok(methods.includes('Runtime.callFunctionOn'));
  assert.ok(methods.includes('Page.navigate'));
});

test('native page scopes accessibility snapshots through the partial-tree protocol', async () => {
  const transport = new FakeTransport();
  const page = await createNativeTargetManager(transport).attach('page-1');
  const snapshot = await page.snapshot({root: 7, interestingOnly: true});
  assert.deepEqual(snapshot.nodes.map(node => node.ref), ['7']);
  const request = transport.calls.find(call => call.method === 'Accessibility.getPartialAXTree');
  assert.deepEqual(request.params, {backendNodeId: 7, fetchRelatives: true, interestingOnly: true});
  await assert.rejects(page.snapshot({root: 0}), {name: 'TypeError'});
});

test('native page waitForText enforces timeout and resolves after a matching evaluation', async () => {
  const transport = new FakeTransport();
  const page = await createNativeTargetManager(transport).attach('page-1');
  await assert.rejects(page.waitForText('Missing', {timeoutMs: 2, pollMs: 1}), {code: 'wait_timeout'});
  transport.text = 'Ready';
  assert.equal(await page.waitForText('Ready', {timeoutMs: 10}), true);
});

test('native page validates unsafe navigation and stale operations', async () => {
  const transport = new FakeTransport();
  const page = await createNativeTargetManager(transport).attach('page-1');
  await assert.rejects(page.navigate('file:///tmp/private'), {code: 'invalid_url'});
  await page.close();
  await assert.rejects(page.evaluate('1 + 1'), {code: 'target_closed'});
});

test('native target manager evicts sessions after target lifecycle events', async () => {
  const transport = new FakeTransport();
  const manager = createNativeTargetManager(transport);
  const page = await manager.attach('page-1');
  manager.handleEvent({method: 'Target.targetInfoChanged', params: {
    targetInfo: {targetId: 'page-1', type: 'page', url: 'https://example.test/next'},
  }});
  assert.equal(page.targetInfo.url, 'https://example.test/next');
  manager.handleEvent({method: 'Target.detachedFromTarget', params: {sessionId: page.sessionId}});
  assert.equal(page.closed, true);
  assert.equal(manager.pages.size, 0);
  const replacement = await manager.attach('page-1');
  assert.notEqual(replacement, page);
  manager.handleEvent({method: 'Target.targetDestroyed', params: {targetId: 'page-1'}});
  assert.equal(replacement.closed, true);
  assert.equal(manager.pages.size, 0);
});

test('native page keyEvent maps digits, modifiers and navigation keys with virtual key codes', async () => {
  const transport = new FakeTransport();
  const page = await createNativeTargetManager(transport).attach('page-1');
  await page.keyboard.down('Shift');
  await page.keyboard.down('7');
  await page.keyboard.up('7');
  await page.keyboard.up('Shift');
  await page.keyboard.down('Home');
  await page.keyboard.up('Home');
  const keyCalls = transport.calls.filter(call => call.method === 'Input.dispatchKeyEvent').map(call => call.params);
  assert.equal(keyCalls[0].code, 'ShiftLeft');
  assert.equal(keyCalls[0].windowsVirtualKeyCode, 16);
  assert.equal(keyCalls[1].code, 'Digit7');
  assert.equal(keyCalls[1].windowsVirtualKeyCode, 55);
  assert.equal(keyCalls[4].code, 'Home');
  assert.equal(keyCalls[4].windowsVirtualKeyCode, 36);
});

test('native page click emulates focus, uses button none on mouseMoved, and returns on dialog event', async () => {
  const transport = new FakeTransport();
  const originalSend = transport.send.bind(transport);
  const manager = createNativeTargetManager(transport);
  const page = await manager.attach('page-1');
  transport.send = async (method, params = {}, sessionId) => {
    if (method === 'Input.dispatchMouseEvent' && params.type === 'mousePressed') {
      queueMicrotask(() => page.emit('cdpEvent', {method: 'Page.javascriptDialogOpening', params: {type: 'confirm', message: 'Save?'}}));
      return new Promise(() => {});
    }
    return originalSend(method, params, sessionId);
  };
  const result = await page.click(12);
  assert.equal(result.dialog, true);
  assert.ok(transport.calls.some(call => call.method === 'Emulation.setFocusEmulationEnabled' && call.params.enabled === true));
  const move = transport.calls.find(call => call.method === 'Input.dispatchMouseEvent' && call.params.type === 'mouseMoved');
  assert.equal(move?.params?.button, 'none');
});

test('native page click preserves obstruction diagnostics when the target changes before dispatch', async () => {
  const transport = new FakeTransport();
  const originalSend = transport.send.bind(transport);
  const manager = createNativeTargetManager(transport);
  const page = await manager.attach('page-1');
  transport.send = async (method, params = {}, sessionId) => {
    if (method === 'Runtime.callFunctionOn') return {result: {value: {
      targetBounds: {x: 10, y: 20, width: 80, height: 24},
      element: 'div', inDialog: true, cause: 'foreground_dialog', nextAction: 'inspect_dialog',
      obstructionBounds: {x: 5, y: 6, width: 120, height: 40},
      dialogBounds: {x: 1, y: 2, width: 200, height: 100},
    }}};
    return originalSend(method, params, sessionId);
  };
  await assert.rejects(page.click(12), error => {
    assert.equal(error.code, 'target_obscured');
    assert.deepEqual(error.obstruction, {
      targetBounds: {x: 10, y: 20, width: 80, height: 24},
      element: 'div', inDialog: true, cause: 'foreground_dialog', nextAction: 'inspect_dialog',
      obstructionBounds: {x: 5, y: 6, width: 120, height: 40}, dialogBounds: {x: 1, y: 2, width: 200, height: 100},
    });
    return true;
  });
});
