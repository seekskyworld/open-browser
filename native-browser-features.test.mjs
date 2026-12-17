import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {popupDownloads, NativeDialogController, NativeDownloadTracker, NativeFileChooser, NativePopupBridge, enableNativePopupTracking} from './native-browser-features.mjs';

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
    bus.emitCdp('Browser.downloadWillBegin', {guid:'subframe-dl', frameId:'sub-1', url:'https://example.test/bill.csv'});
    bus.emitCdp('Browser.downloadWillBegin', {guid:'unbound', url:'https://example.test/bill.csv'});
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

test('temporary download target requires opener, session and exact one-shot URL', () => {
  const bus=new Bus();
  let clock=0;
  const pop=popupDownloads(bus,'s','opener',()=>clock);
  const url='https://example.test/export.csv?q=1';
  const open=(session='s',openerId='opener')=>{
    bus.emitCdp('Page.windowOpen',{url},session);
    bus.emitCdp('Target.targetCreated',{targetInfo:{type:'page',targetId:'child',openerId,url:''}});
  };
  open('foreign');
  assert.equal(pop.take('child',url),false);
  open('s','other');
  assert.equal(pop.take('child',url),false);
  open();
  assert.equal(pop.take('child',url+'2'),false);
  open();
  bus.emitCdp('Target.targetInfoChanged',{targetInfo:{targetId:'child',url:'https://example.test/'}});
  assert.equal(pop.take('child',url),false);
  open();
  clock+=16000;
  assert.equal(pop.take('child',url),false);
  open();
  bus.emitCdp('Target.targetDestroyed',{targetId:'child'});
  assert.equal(pop.take('child',url),true);
  assert.equal(pop.take('child',url),false);
  pop.close();
  assert.equal(bus.listenerCount('Page.windowOpen'),0);
});

test('interleaved exports remain isolated across documents, workspaces and identical filenames', () => {
  const bus = new Bus();
  let time = 0;
  const a = popupDownloads(bus,'one','A',()=>time);
  const b = popupDownloads(bus,'two','B',()=>time);
  const url = id => 'https://reports.example/export.csv?job='+id;
  const request = id => bus.emitCdp('Page.windowOpen',{url:url(id)},'one');
  const child = id => bus.emitCdp('Target.targetCreated',{targetInfo:{type:'page',targetId:id,openerId:'A',url:''}});
  child('first');
  request(1);
  request(2);
  child('second');
  assert.equal(b.take('second',url(2)),false);
  assert.equal(a.take('second',url(2)),true);
  assert.equal(a.take('first',url(1)),true);
  child('replay');
  assert.equal(a.take('replay',url(1)),false);
  request(3);
  time+=2001;
  child('late');
  assert.equal(a.take('late',url(3)),false);
  request(4);
  child('old');
  bus.emitCdp('Page.frameNavigated',{frame:{}},'one');
  assert.equal(a.take('old',url(4)),false);
  a.close(); b.close();
  assert.equal(bus.listenerCount('Target.targetCreated'),0);
});

test('redirects require the exact original and final addresses from one active target',async()=>{
  const {createHash}=await import('node:crypto');
  const hash=url=>createHash('sha256').update(url).digest('hex');
  const start='https://app.example/export?job=1', final='https://cdn.example/file.zip';
  const record={initial:hash(start),final:hash(final)};
  const bus=new Bus();
  let clock=0;
  const pop=popupDownloads(bus,'session','parent',()=>clock);
  const open=()=>{
    bus.emitCdp('Page.windowOpen',{url:start+'#ignored'},'session');
    bus.emitCdp('Target.targetCreated',{targetInfo:{type:'page',targetId:'popup',openerId:'parent',url:''}});
  };
  for (const invalid of [null,{}, {...record,initial:hash(start+'1')},{...record,final:hash(final+'2')}]) {
    open();
    assert.equal(await pop.take('popup',final,async()=>invalid),false);
  }
  open();
  assert.equal(await pop.take('popup',final,async()=>{throw Error('worker offline');}),false);
  for (const invalidate of [
    ()=>bus.emitCdp('Page.frameNavigated',{frame:{}},'session'),
    ()=>bus.emitCdp('Target.targetInfoChanged',{targetInfo:{targetId:'popup',url:start}}),
    ()=>{clock+=16000;},
  ]) {
    open();
    const pending=pop.take('popup',final,async()=>record);
    invalidate();
    assert.equal(await pending,false);
  }
  open();
  let calls=0;
  const lookup=async()=>{calls++;return record;};
  assert.equal(pop.take('foreign',final,lookup),false);
  assert.equal(await pop.take('popup',final,lookup),true);
  assert.equal(pop.take('popup',final,lookup),false);
  open();
  assert.equal(pop.take('popup',start,lookup),true);
  assert.equal(calls,1);
  pop.close();
});

test('download progress before attribution is delivered once and cannot outlive its tracker',async()=>{
  for(const outcome of ['accepted','rejected','closed']) {
    const bus=new Bus(), gate=Promise.withResolvers(), events=[];
    const tracker=new NativeDownloadTracker(bus,{downloadDir:tmpdir(),matchFrame:()=>gate.promise});
    tracker.on('begin',item=>events.push(item.state));
    tracker.on('complete',item=>events.push(item.state));
    const start={frameId:'popup',guid:'g1',url:'https://cdn.example/a'};
    const result=tracker.onEvent('begin',start);
    bus.emitCdp('Browser.downloadWillBegin',start);
    bus.emitCdp('Browser.downloadProgress',{guid:'g1',state:'inProgress',receivedBytes:1});
    bus.emitCdp('Browser.downloadProgress',{guid:'g1',state:'completed',receivedBytes:42});
    assert.deepEqual(tracker.list(),[]);
    if(outcome==='closed') await tracker.close();
    gate.resolve(outcome!=='rejected');
    await result;
    assert.deepEqual(events,outcome==='accepted'?['receiving','completed']:[]);
    if(outcome==='accepted') assert.equal(tracker.get('g1').receivedBytes,42);
    await tracker.close();
  }
});

test('a delayed redirect lookup cannot satisfy a later operation on the same page', async () => {
  const {BrowserService} = await import('./engine-service.mjs');
  const service = Object.create(BrowserService.prototype);
  const bus = new Bus(), gate = Promise.withResolvers(), operations = [];
  service.nativeAdapter = {createDownloadTracker: async (_,options) =>
    new NativeDownloadTracker(bus,{...options,matchFrame:()=>gate.promise})};
  service.store = {event:(_owner,_workspace,_kind,_state,id)=>operations.push(id)};
  const job = id => ({pageId:'page',dispatched:true,receipt:{operationId:id},pendingDownloads:new Set()});
  const first = job('first'), next = job('next');
  const tab = {id:'page',nativePage:{},page:new EventEmitter()};
  const ws = {id:'ws',jobs:new Set([first]),downloads:{receiveNative:(_,item)=>item.id}};
  await service.installNativeDownloadTracker(ws,tab);
  const tracker = tab.nativeDownloadTracker;
  const begin = guid => tracker.onEvent('begin',{frameId:'popup',guid,url:'https://cdn.example/report'});
  const started = begin('before');
  ws.jobs.clear();
  const idle = begin('idle');
  ws.jobs.add(next);
  gate.resolve(true);
  await Promise.all([started,idle]);
  assert.deepEqual(operations,['first',undefined]);
  assert.deepEqual([...first.pendingDownloads],['before']);
  assert.equal(next.pendingDownloads.size,0);
  await tracker.close();
});
