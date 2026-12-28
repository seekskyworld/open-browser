import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { launchBrowser } from './control.mjs';
import { BrowserService } from './engine-service.mjs';
import { recordingInfo } from './page-recording.mjs';
import { OutputStore } from './output-store.mjs';
import { checkAgentRequest } from './contract-validation.mjs';
import { resolveTool, toolRequest } from './api-contract.mjs';

test('page.recordVisual restricts options to the right operation and never accepts a path or desktop source', () => {
  const handle={workspaceId:'w',pageId:'p'};
  const start={...handle,action:'start'};
  const stop={...handle,action:'stop',recordingId:'r'};
  for (const params of [start,{...start,audio:true},{...start,audio:false,fps:30,durationMs:1000},stop,{...stop,action:'status'}]) {
    const request=toolRequest('recordVisual',params);
    assert.equal(request.method,'page');
    assert.deepEqual(resolveTool(request.method,request.params),{method:'recordVisual',params});
    assert.deepEqual(checkAgentRequest('recordVisual',params),params);
  }
  for (const params of [handle,{...handle,action:'stop'},{...start,recordingId:'r'},{...start,fps:31},
    {...start,durationMs:300001},{...start,audio:'true'},{...stop,audio:false},{...start,captureArea:'browserWindow'},
    {...start,path:'/tmp/test'},{...stop,fps:10},{...stop,action:'cancel'}])
    assert.throws(()=>checkAgentRequest('recordVisual',params),{code:'invalid_params'});
});

async function fixture(t) {
  const server=createServer((req,res)=>{
    res.setHeader('Content-Type','text/html');
    res.end(`<body style="background:green"><input type=password value="private">
      <div data-open-browser-private>PRIVATE</div><canvas width="128" height="64"></canvas>
      <script>const c=document.querySelector('canvas').getContext('2d');
      let n=0;setInterval(()=>{ c.fillStyle=++n%2?'blue':'red';c.fillRect(0,0,128,64) },80)</script>`);
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  const origin='http://127.0.0.1:'+server.address().port;
  const dir=await mkdtemp(path.join(tmpdir(),'ob-rec-'));
  const browser=await launchBrowser();
  const service=new BrowserService(browser);
  service.outputs=new OutputStore(dir);
  t.after(async()=>{
    await service.shutdown();await browser.close();
    server.closeAllConnections();server.close();
    await rm(dir,{recursive:true,force:true});
  });
  const call=(method,params,actor='owner')=>service.call(method,params,'owner',actor);
  const handle=await call('open',{name:'Record',url:origin});
  const ws=service.workspaces.get(handle.workspaceId);
  const tab=ws.pages.get(handle.pageId);
  const record=(action,params={},actor)=>call('recordVisual',{...handle,action,...params},actor);
  return {record,tab,ws,call,service,origin,handle};
}

async function readRecording(call,workspaceId,outputId) {
  const chunks=[];
  let offset=0;
  do {
    const part=await call('readOutput',{workspaceId,outputId,offset});
    chunks.push(Buffer.from(part.data,'base64'));
    offset=part.nextOffset;
  } while(offset!==null);
  return Buffer.concat(chunks);
}

test('record a real tab, allow actions, enforce masks and deliver one durable MP4',async t=>{
  const {record,tab,call,handle,ws}=await fixture(t);
  const {workspaceId}=handle;
  const {recordingId,audio}=await record('start');
  assert.equal(audio,true);
  const id={recordingId};
  assert.equal((await record('status',id)).state,'recording');
  assert.equal((await call('visualStatus',handle)).recording.principalId,'owner');
  assert.equal((await call('visualStatus',handle)).recording.audio,true);
  await assert.rejects(record('start'),{code:'recording_active'});
  await assert.rejects(record('stop',id,'peer'),{code:'recording_not_found'});
  assert.equal(await tab.page.evaluate(()=>getComputedStyle(document.querySelector('input')).filter),'opacity(0)');
  await tab.page.evaluate(()=>{
    const field=document.createElement('textarea');
    field.setAttribute('aria-label','Draft');
    document.body.append(field);
  });
  assert.equal(await tab.page.evaluate(()=>getComputedStyle(document.querySelector('textarea')).filter),'opacity(0)');
  const obs=await call('observe',handle);
  const ref=obs.elements.find(e=>e.role==='textbox' && e.name==='Draft')?.ref;
  assert.ok(ref);
  const operationId=crypto.randomUUID();
  await call('act',{...handle,documentId:obs.documentId,controlGeneration:obs.controlGeneration,operationId,
    actions:[{kind:'fill',ref,value:'hidden text'}]});
  await ws.tail;
  assert.equal((await call('getOperation',{workspaceId,operationId})).state,'completed');
  assert.equal(await tab.page.evaluate(()=>document.querySelector('textarea').value),'hidden text');
  assert.equal((await call('captureVisual',handle)).mimeType,'image/png');
  await delay(1100);
  const result=await record('stop',id);
  assert.equal(result.state,'completed',JSON.stringify(result));
  assert.ok(result.frames>1 && result.durationMs>=900);
  assert.equal(await tab.page.evaluate(()=>getComputedStyle(document.querySelector('input')).filter),'none');
  assert.deepEqual(await record('stop',id),result);
  assert.equal((await call('visualStatus',handle)).recording,undefined);
  await call('finishWorkspace',{workspaceId,operationId:crypto.randomUUID(),keepPageIds:[]});
  const [output]=await call('listOutputs',{workspaceId});
  assert.equal(output.id,result.outputId);
  assert.equal(output.parts[0].mimeType,'video/mp4');
  const data=await readRecording(call,workspaceId,output.id);
  assert.equal(data.length,result.bytes);
  assert.equal(result.audio,true);
  assert.deepEqual(recordingInfo(data,result.durationMs,true),{frames:result.frames,durationMs:result.durationMs});
  assert.throws(()=>recordingInfo(data,result.durationMs,false),{code:'recording_invalid'});
  assert.ok(data.includes(Buffer.from('soun')));
  assert.ok(result.frames<=Math.ceil(result.durationMs*result.fps/1000)+2,'exclude audio samples');
  const missingAudio=Buffer.from(data);
  missingAudio.write('vide',missingAudio.indexOf('soun'));
  assert.throws(()=>recordingInfo(missingAudio,result.durationMs,true),{code:'recording_invalid'});
  assert.throws(()=>recordingInfo(data,result.durationMs*3),{code:'recording_incomplete'});
  assert.throws(()=>recordingInfo(data.subarray(0,32),1),{code:'recording_invalid'});
});

test('decoded audio contains the target tab signal and excludes another playing tab',async t=>{
  if (spawnSync('ffmpeg',['-version']).error?.code==='ENOENT') return t.skip('ffmpeg unavailable');
  const {record,tab,ws,call,origin,handle:{workspaceId}}=await fixture(t);
  const sibling=await call('open',{workspaceId,url:origin+'/second'});
  for (const [source,hz] of [[tab,731],[ws.pages.get(sibling.pageId),1297]]) {
    await source.page.evaluate(async frequency=>{
      const ac=window.testAudio=new AudioContext();
      await ac.resume();
      const tone=ac.createOscillator(),gain=ac.createGain();
      gain.gain.value=0.002;
      tone.frequency.value=frequency;
      tone.connect(gain).connect(ac.destination);
      tone.start();
      tone.stop(ac.currentTime+10);
    },hz);
  }
  const {recordingId}=await record('start');
  await delay(1500);
  const clip=await record('stop',{recordingId});
  assert.equal(clip.state,'completed',JSON.stringify(clip));
  const input=await readRecording(call,workspaceId,clip.outputId);
  const pcm=execFileSync('ffmpeg',['-v','error','-i','pipe:0','-map','0:a:0','-ac','1',
    '-ar','48000','-f','f32le','pipe:1'],{input,timeout:10000,maxBuffer:2e6});
  // Check the middle half-second, away from encoder startup and final padding.
  const count=24000, start=Math.floor((pcm.length/4-count)/2);
  assert.ok(start>=0);
  function amplitude(hz) {
    let x=0,y=0;
    for (let i=0;i<count;i++) {
      const angle=i*2*Math.PI*hz/48000, sample=pcm.readFloatLE((start+i)*4);
      x+=sample*Math.cos(angle);
      y+=sample*Math.sin(angle);
    }
    return 2*Math.hypot(x,y)/count;
  }
  const target=amplitude(731);
  assert.ok(target>0.0004,'target audio missing');
  assert.ok(amplitude(1297)<target/30,'sibling audio leaked');
});

test('takeover, pixel revocation and invalid masks discard the recording and release the tab',async t=>{
  const {record,service,ws,tab,call,origin,handle}=await fixture(t);
  const {workspaceId}=handle;
  const permission=allow=>call('setPixelPermission',{workspaceId,principalId:'owner',origin,allow});
  await record('start');
  await delay(150);
  await permission(false);
  await tab.recording.closing;
  assert.equal(tab.recording.info.state,'failed');
  await assert.rejects(record('start'),{code:'visual_disabled'});
  await permission(true);
  const {recordingId}=await record('start');
  await tab.page.evaluate(()=>{document.adoptedStyleSheets=[];});
  assert.equal((await record('stop',{recordingId})).state,'failed');
  await record('start');
  await service.takePage(ws,tab.id,false);
  assert.equal(tab.recording.info.state,'failed');
  assert.equal(await tab.page.evaluate(()=>document.adoptedStyleSheets.length),0);
  assert.deepEqual(await call('listOutputs',{workspaceId}),[]);
});

test('a temporary inline override or navigation invalidates a clip, taking another tab does not',async t=>{
  const {record,service,ws,tab,call,origin,handle}=await fixture(t);
  const {workspaceId}=handle;
  const sibling=await call('open',{workspaceId,url:origin});
  const {recordingId}=await record('start');
  await service.takePage(ws,sibling.pageId,false);
  assert.equal((await record('status',{recordingId})).state,'recording');
  await tab.page.evaluate(()=>{
    const node=document.createElement('input');
    node.style.setProperty('filter','none','important');
    document.body.append(node);
  });
  await delay(150);
  await tab.page.evaluate(()=>document.body.lastChild.remove());
  assert.equal((await record('stop',{recordingId})).error,'visual_redaction_unavailable');
  await record('start');
  await tab.page.goto(origin+'/next');
  await tab.recording.closing;
  assert.equal(tab.recording.info.state,'failed');
  assert.deepEqual(await call('listOutputs',{workspaceId}),[]);
});

test('auto-stop publishes once, closing the workspace cancels an unfinished second clip',async t=>{
  const {record,call,handle,tab}=await fixture(t);
  const {workspaceId}=handle;
  const {recordingId}=await record('start',{durationMs:1000,fps:10,audio:false});
  for(let i=0;i<100 && !tab.recording.closing;i++) await delay(50);
  assert.ok(tab.recording.closing);
  await tab.recording.closing;
  const done=await record('status',{recordingId});
  assert.equal(done.state,'completed',JSON.stringify(done));
  assert.equal(done.audio,false);
  const part=await call('readOutput',{workspaceId,outputId:done.outputId,offset:0,limit:65536});
  const video=Buffer.from(part.data,'base64');
  assert.ok(video.includes(Buffer.from('vide')));
  assert.equal(video.includes(Buffer.from('soun')),false);
  await record('start');
  await call('closeWorkspace',{workspaceId});
  assert.equal(tab.recording.info.state,'failed');
  assert.deepEqual((await call('listOutputs',{workspaceId})).map(o=>o.id),[done.outputId]);
});
