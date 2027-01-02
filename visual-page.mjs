import { canNavigate } from './network-policy.mjs';
import { pageControl } from './page-control.mjs';
import { createHash, randomUUID } from 'node:crypto';
import { PNG } from 'pngjs';
import { setTimeout as delay } from 'node:timers/promises';

const maxPixels = 2_400_000;
const frameLifetime = 8000;
export const visualActions = Object.freeze(['click','hover','drag','scroll','key','keyDown','keyRenew','keyUp','tap','text']);
const maxKeyHoldMs = 5000;
const fail = code => { throw Object.assign(new Error(code), {code}); };
const hash = value => createHash('sha256').update(value).digest('hex');
const finite = Number.isFinite;
const inRect = (x,y,r) => x >= r.x && y >= r.y && x < r.x+r.width && y < r.y+r.height;

function rectangle(rect,viewport) {
  if (!rect || !['x','y','width','height'].every(k => Number.isSafeInteger(rect[k])) ||
      rect.x<0 || rect.y<0 || rect.width<1 || rect.height<1 || rect.x+rect.width>viewport.width ||
      rect.y+rect.height>viewport.height || rect.width*rect.height>maxPixels) fail('invalid_visual_region');
  return {x:rect.x,y:rect.y,width:rect.width,height:rect.height};
}

// Use the browser's DOM/layout snapshot, including closed shadow trees. The
// page's DOM prototypes cannot redefine these node IDs or layout coordinates.
async function isolatedContext(session) {
  const {frameTree}=await session.send('Page.getFrameTree');
  const {executionContextId}=await session.send('Page.createIsolatedWorld',{
    frameId:frameTree.frame.id,worldName:'open-browser-visual'});
  return executionContextId;
}

async function measure(session, contextId, guarded=false) {
  const {cssVisualViewport:v}=await session.send('Page.getLayoutMetrics');
  const viewport={width:Math.floor(v.clientWidth),height:Math.floor(v.clientHeight),scrollX:v.pageX,scrollY:v.pageY,
    scale:v.scale,zoom:v.zoom || 1,offsetX:v.offsetX,offsetY:v.offsetY,deviceScaleFactor:(await session.send('Runtime.evaluate',{expression:'window.devicePixelRatio',contextId})).result.value};
  if (![viewport.scale,viewport.zoom,viewport.deviceScaleFactor].every(n=>finite(n)&&n>0)) fail('unsupported_visual_zoom');
  const {documents,strings} = await session.send('DOMSnapshot.captureSnapshot',{
    computedStyles:['visibility','filter','-webkit-box-reflect','backdrop-filter','opacity'],includePaintOrder:true });
  const doc = documents[0];
  if (!doc || doc.nodes.nodeName.length > 30000 || doc.layout.nodeIndex.length > 18000) fail('visual_layout_limit');
  const sensitive = new Set(), shadowHosts = new Set();
  for (const node of doc.nodes.shadowRootType?.index || []) {
    // Built-in controls have UA shadow trees, and custom closed shadow hosts
    // may contain private controls. Mask the entire host.
    shadowHosts.add(doc.nodes.parentIndex[node]);
  }
  for(let i=0;i<doc.nodes.nodeName.length;i++) {
    const tag = strings[doc.nodes.nodeName[i]];
    const values = doc.nodes.attributes[i] || [];
    let privateNode = ['INPUT','TEXTAREA','SELECT','IFRAME','FRAME','OBJECT','EMBED'].includes(tag) || shadowHosts.has(i);
    for(let a=0;a<values.length;a+=2) {
      const name=strings[values[a]], value=strings[values[a+1]];
      if(name==='data-open-browser-private' || (name==='contenteditable' && value!=='false') ||
          (name==='autocomplete' && /^(cc-|one-time-code)/.test(value))) privateNode=true;
    }
    if(privateNode || sensitive.has(doc.nodes.parentIndex[i])) sensitive.add(i);
  }
  const masks=[],layout=[],hiddenNodes=new Set(), canvases=[];
  let complexPaint=false;
  for(let j=0;j<doc.layout.nodeIndex.length;j++) {
    const node = doc.layout.nodeIndex[j], b = doc.layout.bounds[j];
    const [visibility,filter,reflection,backdrop,opacity] = doc.layout.styles[j].map(k=>strings[k]);
    // A zero-alpha filter suppresses paint while keeping form controls
    // discoverable for semantic input during a recording.
    const filtered=sensitive.has(node) && filter==='opacity(0)';
    if(opacity==='0' || filtered) hiddenNodes.add(node);
    if (strings[doc.nodes.nodeName[node]] === 'CANVAS' && b[2] > 0 && b[3] > 0 &&
        visibility === 'visible' && opacity !== '0' && !sensitive.has(node))
      canvases.push(doc.nodes.backendNodeId[node]);
    layout.push([doc.nodes.backendNodeId[node],b,doc.layout.paintOrders[j],visibility]);
    if ([!filtered && filter,reflection,backdrop].some(v=>v && v!=='none')) complexPaint=true;
    if(sensitive.has(node)) masks.push({x:b[0]/viewport.zoom-viewport.scrollX-2,y:b[1]/viewport.zoom-viewport.scrollY-2,
      width:b[2]/viewport.zoom+4,height:b[3]/viewport.zoom+4});
  }
  if(guarded) {
    for(const node of doc.layout.nodeIndex) {
      if(!sensitive.has(node)) continue;
      let parent=node;
      while(parent>=0 && !hiddenNodes.has(parent)) parent=doc.nodes.parentIndex[parent];
      if(parent<0) fail('visual_redaction_unavailable');
    }
  }
  if(masks.length && complexPaint) fail('visual_redaction_unavailable');
  const protectedNodes=new Set([...sensitive].map(i=>doc.nodes.backendNodeId[i]));
  const hosts=[...new Set([...shadowHosts].map(i=>strings[doc.nodes.nodeName[i]].toLowerCase()))];
  const signature=hash(JSON.stringify([viewport,layout,masks]));
  // Applying opacity:0 to private nodes can allocate new paint layers. Compare
  // public paint order by rank only across that transition. Keep exact checks
  // within each state, including the unmasked check before input.
  let maskSignature=signature;
  if (masks.length) {
    const ranks = new Map();
    for (const [id,,order] of layout) if (!protectedNodes.has(id)) ranks.set(order,0);
    [...ranks.keys()].sort((a,b)=>a-b).forEach((order,i)=>ranks.set(order,i));
    for (const row of layout) row[2]=protectedNodes.has(row[0]) ? null : ranks.get(row[2]);
    maskSignature=hash(JSON.stringify([viewport,layout,masks]));
  }
  return {viewport,masks,protectedNodes,hosts,canvases,signature,maskSignature};
}

// Read the current compositor surface. CDP's screenshot clip can temporarily
// change the visual viewport and reset a user's pinch zoom. Crop the surface
// locally and expose exactly one sample for each requested CSS pixel.
async function capturePixels(session,clip,v) {
  const ratio=v.deviceScaleFactor*v.scale;
  const width=Math.round(v.width*ratio),height=Math.round(v.height*ratio);
  if (width*height>16_000_000) fail('visual_frame_too_large');
  const {data}=await session.send('Page.captureScreenshot',{format:'png',fromSurface:true,captureBeyondViewport:false});
  const raw=Buffer.from(data,'base64');
  if(raw.length<24 || raw.readUInt32BE(16)*raw.readUInt32BE(20)>16_000_000) fail('visual_frame_too_large');
  const source=PNG.sync.read(raw);
  // Metrics are rounded down to whole CSS pixels. Headless Chromium can keep
  // a classic scrollbar gutter in the compositor surface while excluding it
  // from cssVisualViewport.clientWidth. Permit that bounded gutter, plus a
  // fractional last pixel, while continuing to reject changed frame height
  // or an arbitrary surface mismatch.
  const widthAllowance = Math.max(Math.ceil(ratio), 32 * Math.ceil(ratio));
  if(Math.abs(source.width-width)>widthAllowance || Math.abs(source.height-height)>Math.ceil(ratio))
    fail('visual_geometry_changed');
  // At native scale the crop is a row copy. Still re-encode the masked pixels below.
  const image=new PNG({width:clip.width,height:clip.height});
  if (ratio === 1 && clip.x + clip.width <= source.width && clip.y + clip.height <= source.height) {
    PNG.bitblt(source, image, clip.x, clip.y, clip.width, clip.height, 0, 0);
    return image;
  }
  const input=new Uint32Array(source.data.buffer,source.data.byteOffset,source.data.length/4);
  const output=new Uint32Array(image.data.buffer,image.data.byteOffset,image.data.length/4);
  for(let y=0;y<image.height;y++) {
    const sy=Math.min(source.height-1,Math.floor((clip.y+y+0.5)*ratio));
    for(let x=0;x<image.width;x++) {
      const sx=Math.min(source.width-1,Math.floor((clip.x+x+0.5)*ratio));
      output[y*image.width+x]=input[sy*source.width+sx];
    }
  }
  return image;
}

const opaqueBlack = Buffer.from([0, 0, 0, 255]);
function redactImage(png,clip,masks) {
  for(const m of masks) {
    const left=Math.max(0,Math.floor(m.x-clip.x)), right=Math.min(png.width,Math.ceil(m.x+m.width-clip.x));
    const top=Math.max(0,Math.floor(m.y-clip.y)), bottom=Math.min(png.height,Math.ceil(m.y+m.height-clip.y));
    if (left >= right) continue;
    for (let y=top; y<bottom; y++)
      png.data.fill(opaqueBlack, (y*png.width+left)*4, (y*png.width+right)*4);
  }
  const clean = PNG.sync.write(png);
  if(clean.length>3*1024*1024) fail('visual_frame_too_large');
  return clean;
}

// Suppress private paint in the renderer as well as blacking out its known
// bounds. A moving control, overflowing glyph, or frame cannot paint its
// visible content between the two layout measurements. The isolated world
// keeps the stylesheet and DOM access independent of page JS prototypes.
function maskScope(initial) {
  const selectors=['input','textarea','select','iframe','frame','object','embed','[data-open-browser-private]',
    '[contenteditable]:not([contenteditable="false" i])','[autocomplete*="cc-" i]','[autocomplete*="one-time-code" i]'];
  for(const host of initial.hosts) {
    if(!/^[a-z][a-z0-9-]*$/.test(host)) fail('visual_redaction_unavailable');
    selectors.push(host);
  }
  return ':is('+selectors.join(',')+')';
}

function maskRule(scope,paint='opacity:0') {
  return scope+', '+scope+' *, '+scope+'::before, '+scope+'::after {'+paint+'!important;transition:none!important}';
}

async function maskedCapture(session,contextId,clip,initial) {
  const rule=maskRule(maskScope(initial));
  const {result}=await session.send('Runtime.evaluate',{contextId,expression:`(() => {
    const sheet=new CSSStyleSheet();sheet.replaceSync(${JSON.stringify(rule)});
    document.adoptedStyleSheets=[...document.adoptedStyleSheets,sheet];return sheet;
  })()`});
  if(!result.objectId) fail('visual_redaction_unavailable');
  try {
    const before=await measure(session,contextId,true);
    if(before.maskSignature!==initial.maskSignature) fail('stale_visual_frame');
    const data=await capturePixels(session,clip,before.viewport);
    const after=await measure(session,contextId,true);
    if(before.signature!==after.signature) fail('stale_visual_frame');
    return redactImage(data,clip,before.masks);
  } finally {
    await session.send('Runtime.callFunctionOn',{objectId:result.objectId,
      functionDeclaration:'function(){ document.adoptedStyleSheets=document.adoptedStyleSheets.filter(sheet=>sheet!==this) }'})
      .catch(()=>{});
  }
}

// The recorder consumes the compositor directly. Suppress private paint before
// its first frame and keep the guard in place until the encoder has stopped.
export async function installRecordingMask(session,origin,durationMs) {
  const contextId=await isolatedContext(session);
  const initial=await measure(session,contextId);
  const scope=maskScope(initial);
  const rule=maskRule(scope,'filter:opacity(0)');
  const {result}=await session.send('Runtime.evaluate',{contextId,expression:`(() => {
    if (self.origin!==${JSON.stringify(origin)}) return null;
    const sheet=new CSSStyleSheet();
    sheet.replaceSync(${JSON.stringify(rule)});
    const expected=sheet.cssRules[0].cssText;
    document.adoptedStyleSheets=[...document.adoptedStyleSheets,sheet];
    let intact=true;
    const check=()=>intact &&= document.adoptedStyleSheets.includes(sheet) &&
      sheet.cssRules.length===1 && sheet.cssRules[0].cssText===expected && !sheet.disabled;
    // Fail closed even if a transient control overrides the mask and is
    // removed before the final DOM snapshot. Inspect only changed subtrees.
    const scope=${JSON.stringify(scope)};
    function inspect(node) {
      if (node.nodeType!==1 || !node.isConnected) return;
      if (node.matches(scope) && getComputedStyle(node).filter!=='opacity(0)') intact=false;
    }
    const observer=new MutationObserver(changes=>{
      if (!check()) return;
      for (const change of changes) {
        if (change.type==='attributes') inspect(change.target);
        for (const node of change.addedNodes) {
          if (node.nodeType!==1) continue;
          inspect(node);
          node.querySelectorAll(scope).forEach(inspect);
        }
      }
    });
    observer.observe(document,{childList:true,attributes:true,subtree:true});
    let frame;
    function watch(){if(check()) frame=requestAnimationFrame(watch)}
    watch();
    // A disconnected service must not leave the page permanently masked.
    const expiry=setTimeout(remove,${durationMs+30000});
    function remove(){
      intact=false;
      clearTimeout(expiry);
      cancelAnimationFrame(frame);
      observer.disconnect();
      document.adoptedStyleSheets=document.adoptedStyleSheets.filter(s=>s!==sheet);
    }
    return {check,remove};
  })()`});
  const objectId=result.objectId;
  if(!objectId) fail('visual_redaction_unavailable');
  async function verify() {
    await measure(session,contextId,true);
    const {result}=await session.send('Runtime.callFunctionOn',{objectId,
      functionDeclaration:'function(){return this.check()}'});
    if(result.value!==true) fail('visual_redaction_unavailable');
  }
  async function remove() {
    await session.send('Runtime.callFunctionOn',{objectId,functionDeclaration:'function(){this.remove()}'});
  }
  try {
    await verify();
    // Wait for a painted frame so the first sample cannot be the pre-mask surface.
    await session.send('Page.captureScreenshot',{format:'jpeg',quality:1,fromSurface:true,captureBeyondViewport:false});
    return {verify,remove};
  } catch(error) { await remove().catch(()=>{});throw error; }
}

export function validateVisualAction(action) {
  if(action?.type==='keyUp' && Object.keys(action).length===1) return;
  const types={keyDown:['key','holdMs'],keyRenew:['holdId','holdMs'],click:[],hover:[],tap:[],drag:['toX','toY'],scroll:['deltaX','deltaY'],key:['keys','holdMs'],text:['text']};
  if(!action || !Object.hasOwn(types,action.type) || !finite(action.x) || !finite(action.y) ||
      Object.keys(action).some(k=>!['type','x','y',...types[action.type]].includes(k))) fail('invalid_visual_action');
  if(action.type==='keyDown'||action.type==='keyRenew') {
    if(!Number.isSafeInteger(action.holdMs)||action.holdMs<100||action.holdMs>maxKeyHoldMs) fail('invalid_visual_action');
    if(action.type==='keyDown' ? typeof action.key!=='string'||!/^(?:[a-z0-9]|ArrowLeft|ArrowRight|ArrowUp|ArrowDown|Space)$/.test(action.key)
      : typeof action.holdId!=='string'||!action.holdId||action.holdId.length>160) fail('invalid_visual_action');
  }
  if(action.type==='drag' && ![action.toX,action.toY].every(finite)) fail('invalid_visual_action');
  if(action.type==='scroll' && ![action.deltaX,action.deltaY].every(v=>finite(v)&&Math.abs(v)<=1600)) fail('invalid_visual_action');
  if (action.type === 'key') {
    const validKeys = Array.isArray(action.keys) && action.keys.length > 0 && action.keys.length <= 3 &&
      action.keys.every((key, index) => typeof key === 'string' &&
        (index < action.keys.length - 1 ? /^(Control|Shift|Alt|Meta)$/.test(key) :
          /^(Tab|Enter|Escape|Space|Backspace|Delete|ArrowLeft|ArrowRight|ArrowUp|ArrowDown|Home|End|[a-z0-9])$/.test(key)));
    if (!validKeys) fail('invalid_visual_action');
  }
  if(action.type==='key' && action.holdMs !== undefined &&
      (!Number.isSafeInteger(action.holdMs) || action.holdMs < 1 || action.holdMs > maxKeyHoldMs))
    fail('invalid_visual_action');
  if(action.type==='text' && (typeof action.text!=='string'||!action.text.length||action.text.length>2048)) fail('invalid_visual_action');
}

export class VisualPages {
  constructor(nativeAdapter, withAgentInput) {
    this.nativeAdapter = nativeAdapter;
    this.dispatch = withAgentInput ?? ((_tab,work)=>work());
  }

  // One lease per tab. The first one-use frame UUID identifies this key for
  // its entire lifetime. Only renewal consumes another live-canvas frame.
  holds = new WeakMap();

  activeHold(tab) { return this.holds.has(tab); }

  checkHold(ws,tab,actor,id) {
    const hold=this.holds.get(tab);
    if(!hold || hold.id!==id || hold.actor!==actor || hold.ws!==ws || hold.releasing ||
       hold.documentId!==tab.documentId || hold.controlGeneration!==pageControl(ws, tab).generation ||
       hold.grant!==this.authority(ws,tab,actor,'agent').grant || performance.now()>=hold.deadline)
      fail('stale_key_hold');
    return hold;
  }

  expire(tab,hold,ms) {
    clearTimeout(hold.timer);
    hold.deadline=performance.now()+ms;
    hold.timer=setTimeout(hold.stop,ms);
    hold.timer.unref?.();
  }

  async release(tab) {
    const hold=this.holds.get(tab);
    if(!hold) return;
    if(hold.releasing) return hold.releasing;
    clearTimeout(hold.timer);
    clearInterval(hold.watch);
    hold.signal.removeEventListener('abort',hold.stop);
    hold.releasing=Promise.resolve().then(async()=>{
      try {
        await hold.down.catch(()=>{});
        const current=()=>!tab.page.isClosed() && tab.documentId===hold.documentId &&
          hold.page.documentGeneration===hold.generation;
        if(current()) await this.dispatch(tab,async()=>{
          if(current()) await hold.page.keyboard.up(hold.key);
        });
      } catch(error) {
        if(!tab.page.isClosed() && tab.documentId===hold.documentId) {
          tab.keyReleaseUnknown=true;
          throw error;
        }
      } finally {
        this.holds.delete(tab);
        await hold.dispose().catch(()=>{});
      }
    });
    return hold.releasing;
  }

  begin(ws,tab,actor,frame,action,page,session,objectId,dispose) {
    const hold={ws,actor,documentId:frame.documentId,controlGeneration:pageControl(ws, tab).generation,grant:frame.grant,
      id:frame.frameId,origin:frame.origin,canvas:frame.canvasId,signal:pageControl(ws, tab).control.signal,key:action.key,
      page,generation:page.documentGeneration,dispose};
    // A callback that outlives its document must never stop a newer hold.
    hold.stop=()=>{if(this.holds.get(tab)===hold) void this.release(tab).catch(()=>{});};
    this.holds.set(tab,hold);
    hold.signal.addEventListener('abort',hold.stop,{once:true});
    this.expire(tab,hold,action.holdMs);
    hold.watch=setInterval(async()=>{
      if(hold.checking || hold.releasing) return;
      hold.checking=true;
      try {
        this.checkHold(ws,tab,actor,hold.id);
        const {result}=await session.send('Runtime.callFunctionOn',{objectId,returnByValue:true,
          functionDeclaration:'function(){return this.isConnected && document.activeElement===this && !this.closest("[inert],[data-open-browser-private]")}'});
        if(result?.value!==true) hold.stop();
      } catch { hold.stop(); }
      finally { hold.checking=false; }
    },80);
    hold.watch.unref?.();
    hold.down=page.keyboard.down(hold.key);
    return hold.down.catch(error=>{hold.stop();throw error;});
  }

  revokeHolds(ws,actor,origin) {
    for(const tab of ws.pages?.values() ?? []) {
      const recording=tab.recording;
      if(recording?.actor===actor && (!origin || recording.origin===origin)) recording.cancel?.();
      const hold=this.holds.get(tab);
      if(hold?.actor===actor && (!origin || hold.origin===origin)) hold.stop();
    }
  }
  permissions = new WeakMap();
  frames = new WeakMap();
  active = 0;
  enabled = process.env.OPEN_BROWSER_DISABLE_VISUAL !== '1';

  revokeActor(ws, principalId) {
    this.revokeHolds(ws,principalId);
    const grants=this.permissions.get(ws);
    if(!grants) return;
    for(const key of grants.keys()) if(JSON.parse(key)[0]===principalId) grants.delete(key);
  }

  grantsFor(ws) {
    let grants=this.permissions.get(ws);
    if(!grants){ grants=new Map(); this.permissions.set(ws,grants); }
    return grants;
  }

  permission(ws, {principalId,origin,allow}) {
    const u=URL.parse(origin);
    if(typeof principalId!=='string'||!principalId||principalId.length>160||typeof allow!=='boolean'||
      !u||!['http:','https:'].includes(u.protocol)||u.origin!==origin||!canNavigate(ws, origin)) fail('invalid_pixel_permission');
    this.revokeHolds(ws,principalId,origin);
    this.grantsFor(ws).set(JSON.stringify([principalId,origin]),allow ? {id:randomUUID(),explicit:true} : null);
    return {principalId,origin,allow};
  }

  authority(ws,tab,actor,mode) {
    if(!this.enabled) fail('visual_disabled');
    if(pageControl(ws, tab).mode!==mode || ws.finishing) fail('stale_control');
    if(ws.pages.get(tab.id)!==tab || tab.page.isClosed()) fail('page_not_found');
    const url=URL.parse(tab.page.url());
    if(!url || !['http:','https:'].includes(url.protocol)||url.username||url.password||!canNavigate(ws, url.origin)) fail('origin_denied');
    if(typeof actor!=='string' || !actor) fail('forbidden');
    // Task access covers agent screenshots. Keep an epoch per caller and origin
    // so revocation invalidates in-flight captures, frames and held keys.
    const grants=this.grantsFor(ws), key=JSON.stringify([actor,url.origin]);
    let grant=grants.get(key);
    if(grant===null || (mode!=='agent' && !grant?.explicit)) fail('visual_disabled');
    if(!grant) {
      grant={id:randomUUID(),explicit:false};
      grants.set(key,grant);
    }
    return {origin:url.origin,grant:grant.id,documentId:tab.documentId,controlGeneration:pageControl(ws, tab).generation};
  }

  async capture(ws,tab,actor,params,mode) {
    const auth=this.authority(ws,tab,actor,mode);
    if(params.ref!==undefined && params.region!==undefined) fail('invalid_visual_region');
    if(tab.visualBusy || this.active>=3 || Date.now()-(tab.visualCaptureAt||0)<150) fail('frame_busy');
    tab.visualCaptureAt=Date.now(); tab.visualBusy=true; this.active++;
    let session;
    let visualHandle;
    try {
      visualHandle = this.nativeAdapter?.visualHandle ? await this.nativeAdapter.visualHandle(tab) : null;
      session = visualHandle?.session || await tab.page.context().newCDPSession(tab.page);
      const contextId=await isolatedContext(session);
      const initial=await measure(session,contextId);
      const v=initial.viewport;
      if (params.liveCanvas && initial.canvases.length !== 1) fail('visual_canvas_ambiguous');
      let region=params.region;
      if(params.ref!==undefined) {
        let bounds;
        if (tab.nativeRefs?.has(params.ref)) {
          const backendNodeId = Number(tab.nativeRefs.get(params.ref));
          const model = await session.send('DOM.getBoxModel', {backendNodeId}).catch(() => null);
          const quad = model?.model?.content || model?.model?.border;
          if (Array.isArray(quad) && quad.length >= 8) {
            const xs=[quad[0],quad[2],quad[4],quad[6]], ys=[quad[1],quad[3],quad[5],quad[7]];
            bounds={x:Math.min(...xs),y:Math.min(...ys),width:Math.max(...xs)-Math.min(...xs),height:Math.max(...ys)-Math.min(...ys)};
          }
        }
        if(!bounds) fail('stale_ref');
        region={x:Math.floor(bounds.x-v.offsetX),y:Math.floor(bounds.y-v.offsetY),width:Math.ceil(bounds.width),height:Math.ceil(bounds.height)};
      }
      const clip=rectangle(region ?? {x:0,y:0,width:v.width,height:v.height},v);
      const pixels=await maskedCapture(session,contextId,clip,initial);
      const final=await measure(session,contextId);
      const current=this.authority(ws,tab,actor,mode);
      if(JSON.stringify(auth)!==JSON.stringify(current)||initial.signature!==final.signature) fail('stale_visual_frame');
      await (visualHandle?.detach?.() || session.detach());session=null;visualHandle=null;
      if(JSON.stringify(auth)!==JSON.stringify(this.authority(ws,tab,actor,mode))) fail('stale_visual_frame');
      ws.lastVisualCapture={pageId:tab.id,principalId:actor,origin:auth.origin,clip,at:Date.now()};
      const frameId=randomUUID();
      this.frames.set(tab,{...auth,actor,mode,clip,frameId,expires:Date.now()+frameLifetime,signature:initial.signature,
        // Retain only a digest, so changed paint on canvas is detected without saving its pixels.
        pixelDigest:hash(pixels), canvasId:params.liveCanvas ? initial.canvases[0] : null});
      return {workspaceId:ws.id,pageId:tab.id,frameId,documentId:auth.documentId,controlGeneration:auth.controlGeneration,
        origin:auth.origin,mimeType:'image/png',data:pixels.toString('base64'),clip,viewport:{width:v.width,height:v.height},
        pixelWidth:clip.width,pixelHeight:clip.height,scale:v.scale,zoom:v.zoom,deviceScaleFactor:v.deviceScaleFactor};
    } finally { if(session) await (visualHandle?.detach?.() || session.detach()).catch(()=>{}); tab.visualBusy=false; this.active--; }
  }

  async input(ws,tab,actor,params,mode,dispatch=()=>{}) {
    const auth=this.authority(ws,tab,actor,mode);
    const frame=this.frames.get(tab);
    const check=()=>{
      const live=this.authority(ws,tab,actor,mode);
      if(!frame||frame.actor!==actor||frame.mode!==mode||live.grant!==frame.grant||live.origin!==frame.origin||
        frame.frameId!==params.frameId||frame.expires<Date.now()||tab.documentId!==params.documentId||
        auth.documentId!==frame.documentId||pageControl(ws, tab).generation!==params.controlGeneration||auth.controlGeneration!==frame.controlGeneration)
        fail('stale_visual_frame');
    };
    check(); validateVisualAction(params.action);
    if(params.action.type==='keyUp') fail('invalid_visual_action');
    const persistent=['keyDown','keyRenew'].includes(params.action.type);
    if(persistent && (mode!=='agent'||!frame.canvasId)) fail('visual_target_denied');
    if(tab.visualBusy || this.active>=3) fail('frame_busy');
    tab.visualBusy=true;this.active++;
    this.frames.delete(tab);
    let session;
    let visualHandle;
    const {page}=tab, action=params.action;
    const held=[];
    let button=false,touch=false;
    try {
      visualHandle = this.nativeAdapter?.visualHandle ? await this.nativeAdapter.visualHandle(tab) : null;
      session = visualHandle?.session || await page.context().newCDPSession(page);
      const inputPage = page.nativePage || visualHandle?.page || page;
      const executionContextId=await isolatedContext(session);
      const layout=await measure(session,executionContextId);
      if(layout.signature!==frame.signature) fail('stale_visual_frame');
      if (!frame.canvasId) {
        const pixels=await maskedCapture(session,executionContextId,frame.clip,layout);
        if(hash(pixels)!==frame.pixelDigest || (await measure(session,executionContextId)).signature!==layout.signature)
          fail('stale_visual_frame');
      }
      async function point(x,y,verifyFocus=false) {
        check();
        if(!inRect(x,y,frame.clip) || layout.masks.some(m=>inRect(x,y,m))) fail('visual_target_denied');
        const hitX=x+layout.viewport.offsetX,hitY=y+layout.viewport.offsetY;
        const expression=`(() => {
          const node=document.elementFromPoint(${hitX},${hitY});
          if(!node || node.closest('input, textarea, select, iframe, frame, object, embed, [data-open-browser-private], [contenteditable]:not([contenteditable="false" i]), [inert], [disabled], [aria-disabled="true"]')) return null;
          const active=document.activeElement;
          if(${verifyFocus} && (!active || active===document.body || (active!==node && !active.contains(node)))) return null;
          return node;
        })()`;
        const {result}=await session.send('Runtime.evaluate',{expression,contextId:executionContextId});
        if(!result.objectId) fail('visual_target_denied');
        const {node}=await session.send('DOM.describeNode',{objectId:result.objectId});
        if(!node.backendNodeId || (frame.canvasId && frame.canvasId !== node.backendNodeId) || layout.protectedNodes.has(node.backendNodeId)) fail('visual_target_denied');
        check();
        return result.objectId;
      }
      const objectId=await point(action.x,action.y,persistent || ['key','text'].includes(action.type));
      if(action.type==='drag') for(let i=1;i<=12;i++) await point(action.x+(action.toX-action.x)*i/12,action.y+(action.toY-action.y)*i/12);
      check();
      if(action.type==='keyRenew'){
        const hold=this.checkHold(ws,tab,actor,action.holdId);
        if(hold.canvas!==frame.canvasId) fail('stale_key_hold');
        dispatch();
        this.expire(tab,hold,action.holdMs);
        return {accepted:true};
      }
      if(this.activeHold(tab)) fail('key_hold_active');
      dispatch();
      if(action.type==='keyDown'){
        const bound=session,handle=visualHandle;
        session=null;visualHandle=null;
        await this.begin(ws,tab,actor,frame,action,inputPage,bound,objectId,async()=>{
          await bound.send('Runtime.releaseObject',{objectId}).catch(()=>{});
          await (handle?.detach?.() || bound.detach());
        });
      } else if(action.type==='tap') {
        await session.send('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[{x:action.x,y:action.y}]});
        touch=true;check();await session.send('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});touch=false;
      } else if(action.type==='key') {
        for(const key of action.keys){check();await inputPage.keyboard.down(key);held.push(key);}
        if (action.holdMs) {
          await delay(action.holdMs, undefined, {signal: pageControl(ws, tab).control?.signal}).catch(() => {});
          check();
        }
      } else if(action.type==='text') await inputPage.keyboard.insertText(action.text);
      else {
        await inputPage.mouse.move(action.x,action.y);
        await point(action.x,action.y);
        if(action.type==='scroll') await inputPage.mouse.wheel(action.deltaX,action.deltaY);
        if(['click','drag'].includes(action.type)) {
          await inputPage.mouse.down();button=true;
          if(action.type==='drag') for(let i=1;i<=12;i++) {
            const x=action.x+(action.toX-action.x)*i/12,y=action.y+(action.toY-action.y)*i/12;
            await point(x,y);await inputPage.mouse.move(x,y);
          }
          check();await inputPage.mouse.up();button=false;
        }
      }
      return {accepted:true};
    } finally {
      const inputPage = page.nativePage || visualHandle?.page || page;
      for(const key of held.reverse()) await inputPage.keyboard.up(key).catch(()=>{});
      if(button){await inputPage.mouse.move(-1,-1).catch(()=>{});await inputPage.mouse.up().catch(()=>{});}
      if(touch) await session.send('Input.dispatchTouchEvent',{type:'touchCancel',touchPoints:[]}).catch(()=>{});
      if(session) await (visualHandle?.detach?.() || session.detach()).catch(()=>{});
      tab.visualBusy=false;this.active--;
    }
  }
}
