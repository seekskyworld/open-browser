import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {NativeDialogController, NativeDownloadTracker, NativeFileChooser, NativePopupBridge, enableNativePopupTracking} from './native-browser-features.mjs';

class Bus extends EventEmitter {
  constructor() { super(); this.calls=[]; }
  async send(method, params={}) { this.calls.push({method, params}); return {}; }
  emitCdp(method, params, sessionId) { super.emit(method, params, {method, params, sessionId}); }
}

test('native dialog controller handles only its page session', async () => {
  const bus = new Bus();
  const page = {sessionId:'s1', send:bus.send.bind(bus)};
  const seen=[];
  const detach = await new NativeDialogController(bus).attach(page, dialog => seen.push(dialog));
  bus.emitCdp('Page.javascriptDialogOpening', {type:'prompt', message:'hello'}, 'other');
  bus.emitCdp('Page.javascriptDialogOpening', {type:'prompt', message:'hello', defaultPrompt:'x'}, 's1');
  assert.equal(seen.length,1);
  assert.equal(seen[0].type,'prompt');
  await seen[0].handle({accept:true,promptText:'ok'});
  assert.equal(bus.calls.at(-1).method,'Page.handleJavaScriptDialog');
  await detach();
  assert.equal(bus.calls.at(-1).method,'Page.disable');
});

test('native download tracker consumes begin and progress events', async () => {
  const bus = new Bus();
  const dir = await mkdtemp(path.join(tmpdir(),'open-browser-download-test-'));
  try {
    const tracker = new NativeDownloadTracker(bus,{downloadDir:dir});
    await tracker.enable();
    bus.emitCdp('Browser.downloadWillBegin',{guid:'g1',url:'https://example.test/a.pdf',suggestedFilename:'a.pdf'});
    bus.emitCdp('Browser.downloadProgress',{guid:'g1',receivedBytes:12,totalBytes:12,state:'completed',filePath:path.join(dir,'g1')});
    assert.deepEqual(tracker.get('g1'), {id:'g1',guid:'g1',url:'https://example.test/a.pdf',suggestedFilename:'a.pdf',state:'completed',receivedBytes:12,totalBytes:12,filePath:path.join(dir,'g1'),completedAt:tracker.get('g1').completedAt});
    await tracker.cancel('g1');
    assert.equal(bus.calls.some(call=>call.method==='Browser.setDownloadBehavior'),true);
    await tracker.close();
  } finally { await rm(dir,{recursive:true,force:true}); }
});

test('native download tracker scopes browserContextId, matches subframes and runs onClose once', async () => {
  const bus = new Bus();
  const dir = await mkdtemp(path.join(tmpdir(),'open-browser-download-ctx-'));
  let closedCount = 0;
  try {
    const frames = new Set(['main-1', 'sub-1']);
    const tracker = new NativeDownloadTracker(bus, {
      downloadDir: dir,
      browserContextId: 'ctx-42',
      matchFrame: id => frames.has(id),
      onClose: () => { closedCount++; },
    });
    await tracker.enable();
    const seen = [];
    tracker.on('begin', item => seen.push(item.guid));
    bus.emitCdp('Browser.downloadWillBegin', {guid:'other-tab', frameId:'foreign-9', url:'https://example.test/x.pdf'});
    bus.emitCdp('Browser.downloadWillBegin', {guid:'subframe-dl', frameId:'sub-1', url:'https://example.test/bill.csv'});
    assert.deepEqual(seen, ['subframe-dl']);
    await tracker.cancel('subframe-dl');
    const setCall = bus.calls.find(call => call.method === 'Browser.setDownloadBehavior');
    const cancelCall = bus.calls.find(call => call.method === 'Browser.cancelDownload');
    assert.equal(setCall.params.browserContextId, 'ctx-42');
    assert.equal(cancelCall.params.browserContextId, 'ctx-42');
    await tracker.close();
    await tracker.close();
    assert.equal(closedCount, 1);
  } finally { await rm(dir,{recursive:true,force:true}); }
});

test('native file chooser limits to absolute materialized paths', async () => {
  const bus = new Bus();
  const page = {sessionId:'s1', send:bus.send.bind(bus)};
  const seen=[];
  const chooser = new NativeFileChooser(bus);
  await chooser.attach(page, value => seen.push(value));
  bus.emitCdp('Page.fileChooserOpened',{backendNodeId:42,mode:'selectMultiple'},'s1');
  assert.equal(seen.length,1);
  await seen[0].setFiles(['/tmp/a.txt']);
  assert.equal(bus.calls.at(-1).method,'DOM.setFileInputFiles');
  await assert.rejects(() => seen[0].setFiles(['relative.txt']), error => error.code === 'invalid_file');
  await chooser.detach(page);
});

test('native popup tracking enables target discovery', async () => {
  const bus = new Bus();
  const tracking = await enableNativePopupTracking(bus);
  const created=[];
  tracking.onTargetCreated(value => created.push(value));
  bus.emitCdp('Target.targetCreated',{targetInfo:{targetId:'t1',type:'page'}});
  assert.deepEqual(created,[{targetId:'t1',type:'page'}]);
  assert.equal(bus.calls[0].method,'Target.setAutoAttach');
});

test('native popup bridge transfers only its armed binding payload', async () => {
  const bus = new Bus();
  const page = {sessionId:'s1', send:bus.send.bind(bus)};
  const seen=[];
  const bridge = new NativePopupBridge(bus);
  await bridge.attach(page, (token, url) => { seen.push([token,url]); });
  bus.emitCdp('Runtime.bindingCalled', {name:'__openBrowserPopupRequest',payload:JSON.stringify(['lease-1','https://example.test/popup'])}, 'other');
  bus.emitCdp('Runtime.bindingCalled', {name:'__openBrowserPopupRequest',payload:JSON.stringify(['lease-1','https://example.test/popup'])}, 's1');
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(seen,[['lease-1','https://example.test/popup']]);
  await bridge.arm(page,'lease-2');
  assert.ok(bus.calls.some(call => call.method === 'Runtime.evaluate' && call.params.expression.includes('lease-2')));
  await bridge.close();
});
