import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { outputLimits } from './output-store.mjs';
import { installRecordingMask } from './visual-page.mjs';
import { fail, publicError } from './workspace-state.mjs';

// Chromium emits fragmented MP4. Track IDs and timescales are independent,
// and the first track can be audio. Count only video samples as frames.
export function recordingInfo(data, elapsedMs, expectedAudio) {
  const tracks=new Map();
  let media=false;
  const containers={moov:'root',trak:'moov',mdia:'trak',moof:'root',traf:'moof'};
  function scan(start,end,parent,track) {
    let base=0;
    for (let i=start; i<end;) {
      if (i+8>end) fail('recording_invalid');
      const size=data.readUInt32BE(i), type=data.toString('ascii',i+4,i+8);
      if (size<8 || i+size>end) fail('recording_invalid');
      if (containers[type]===parent) {
        const child=type==='trak' ? {ticks:0,samples:0} : track;
        scan(i+8,i+size,type,child);
        if (type==='trak') {
          if (!child.id || tracks.has(child.id) || !child.scale || !['vide','soun'].includes(child.kind))
            fail('recording_invalid');
          tracks.set(child.id,child);
        }
      }
      if ((parent==='trak' && type==='tkhd') || (parent==='mdia' && type==='mdhd')) {
        const offset=data[i+8]===1 ? 28 : 20;
        if (size<offset+4 || data[i+8]>1) fail('recording_invalid');
        track[type==='tkhd'?'id':'scale']=data.readUInt32BE(i+offset);
      }
      if (parent==='mdia' && type==='hdlr' && size>=20) track.kind=data.toString('ascii',i+16,i+20);
      if (parent==='traf' && type==='tfhd') {
        if (size<16 || track) fail('recording_invalid');
        track=tracks.get(data.readUInt32BE(i+12));
        if (!track) fail('recording_invalid');
      }
      if (parent==='traf' && type==='tfdt') {
        if (size<16 || data[i+8]>1 || (data[i+8]===1 && size<20)) fail('recording_invalid');
        base=data[i+8]===1 ? Number(data.readBigUInt64BE(i+12)) : data.readUInt32BE(i+12);
      }
      if (parent==='traf' && type==='trun') {
        if (!track || size<16) fail('recording_invalid');
        const flags=data.readUIntBE(i+9,3), count=data.readUInt32BE(i+12);
        const stride=4*[256,512,1024,2048].filter(bit=>flags&bit).length;
        let pos=i+16+(flags&1 ? 4 : 0)+(flags&4 ? 4 : 0);
        if (!(flags&256) || pos+count*stride>i+size) fail('recording_invalid');
        for (let n=0;n<count;n++,pos+=stride) base+=data.readUInt32BE(pos);
        if (!Number.isSafeInteger(base)) fail('recording_invalid');
        track.ticks=Math.max(track.ticks,base);
        track.samples+=count;
      }
      if (parent==='root' && type==='mdat' && size>8) media=true;
      i+=size;
    }
  }
  if (data.toString('ascii',4,8)!=='ftyp') fail('recording_invalid');
  scan(0,data.length,'root');
  const all=[...tracks.values()];
  const video=all.find(t=>t.kind==='vide'), audio=all.find(t=>t.kind==='soun');
  if (!media || !video || all.length!==1+Number(!!audio) ||
      (expectedAudio!==undefined && expectedAudio!==!!audio)) fail('recording_invalid');
  const duration=t=>Math.round(t.ticks*1000/t.scale);
  for (const track of all) {
    const ms=duration(track);
    if (!track.samples || !Number.isSafeInteger(ms)) fail('recording_invalid');
    if (ms>elapsedMs+2500 || ms<Math.max(1,elapsedMs*0.8)) fail('recording_incomplete');
  }
  return {frames:video.samples,durationMs:duration(video)};
}

async function readMovie(session,handle,check) {
  const chunks=[];
  let bytes=0;
  for (;;) {
    check();
    const {data,base64Encoded,eof}=await session.send('IO.read',{handle,size:512*1024});
    const chunk=Buffer.from(data,base64Encoded?'base64':'utf8');
    bytes+=chunk.length;
    if (bytes>outputLimits.maxOutputBytes) fail('output_too_large');
    chunks.push(chunk);
    if (eof) return Buffer.concat(chunks,bytes);
    if (!chunk.length) fail('recording_empty_chunk');
  }
}

export async function recordVisual(service,ws,tab,actor,{action,recordingId,fps=30,durationMs=60000,audio}) {
  const authority=()=>service.visual.authority(ws,tab,actor,'agent');
  const auth=authority();
  const previous=tab.recording;
  if (action==='status' || action==='stop') {
    if (audio!==undefined) fail('invalid_params');
    if (!recordingId || previous?.info.recordingId!==recordingId || previous.actor!==actor)
      fail('recording_not_found');
    if (action==='stop') await previous.stop?.();
    return {...previous.info};
  }
  if (audio===undefined) audio=true;
  if (typeof audio!=='boolean' || action!=='start' || recordingId!==undefined || !Number.isInteger(fps) || fps<1 || fps>30 ||
      !Number.isInteger(durationMs) || durationMs<1000 || durationMs>300000) fail('invalid_params');
  if (previous?.stop) fail('recording_active');
  const info={workspaceId:ws.id,pageId:tab.id,recordingId:randomUUID(),fps,audio,state:'recording'};
  let session,mask,stream,timer,awake,started,cancelled;
  const recording={info,actor,origin:auth.origin,stop,cancel};
  tab.recording=recording;
  function check() {
    if (cancelled) fail(cancelled);
    if (service.stopped || tab.recording!==recording || ws.securityChallenge ||
        JSON.stringify(authority())!==JSON.stringify(auth)) fail('stale_control');
  }
  function cancel(code='stale_control') {
    cancelled=code;
    if (started!==undefined) void stop();
  }
  function stop() {
    return recording.closing ??= finish();
  }
  function releasePower() {
    clearTimeout(timer);
    awake?.kill();
    awake=undefined;
  }
  async function cleanup() {
    releasePower();
    await mask?.remove().catch(()=>{});
    if (stream) await session.send('IO.close',{handle:stream}).catch(()=>{});
    await session?.detach().catch(()=>{});
    delete recording.stop;
    delete recording.cancel;
  }
  async function finish() {
    info.state='stopping';
    const elapsed=performance.now()-started;
    try {
      // Reading, checking and publishing the file need no power assertion.
      const stopped=await session.send('Page.stopScreenRecording').finally(releasePower);
      check();
      if (stopped.stream!==stream) fail('recording_invalid');
      await mask.verify();
      await mask.remove();
      mask=undefined;
      const data=await readMovie(session,stream,check);
      const meta=recordingInfo(data,elapsed,audio);
      check();
      const output=await service.outputs.publishRecording(ws.id,data,check);
      service.store.remember(ws.owner,ws.id,'output',output.id);
      Object.assign(info,meta,{state:'completed',outputId:output.id,mimeType:'video/mp4',bytes:data.length});
    } catch (error) {
      info.state='failed';
      info.error=cancelled || publicError(error);
    } finally {
      await cleanup();
      if (!service.stopped) service.store.event(ws.owner,ws.id,'recordVisual',info.state,null,null,info);
    }
  }
  try {
    session=await tab.page.context().newCDPSession(tab.page);
    check();
    mask=await installRecordingMask(session,auth.origin,durationMs);
    check();
    const result=await session.send('Page.startScreenRecording',{
      captureArea:'target',audio,frameRate:fps,maxWidth:1920,maxHeight:1080,
    });
    stream=result.stream;
    if (!stream) fail('recording_unavailable');
    started=performance.now();
    check();
    if (process.platform==='darwin') {
      // Keep the CPU awake only for the capture. Never wake the display.
      awake=spawn('/usr/bin/caffeinate',['-i','-w',String(process.pid),'-t',String(Math.ceil(durationMs/1000)+5)],
        {stdio:'ignore'});
      awake.on('error',()=>cancel('recording_unavailable'));
    }
    timer=setTimeout(stop,durationMs);
    timer.unref();
    service.store.event(ws.owner,ws.id,'recordVisual','running',null,null,info);
    return {...info};
  } catch (error) {
    if (started!==undefined) { cancel(publicError(error)); await recording.closing; }
    else await cleanup();
    delete tab.recording;
    if (error.code===-32601) fail('recording_unavailable');
    throw error;
  }
}
