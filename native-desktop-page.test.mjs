import assert from 'node:assert/strict';
import test from 'node:test';
import { DesktopFrames, pageInput, pageLocation } from './desktop-page.mjs';

function fixture() {
  const calls = [];
  const history = {entries:[{id:1,url:'https://example.test/'},{id:2,url:'https://example.test/next'}],currentIndex:0};
  const nativePage = {
    targetInfo:{url:'https://example.test/'},
    closed:false,
    async send(method, params) {
      calls.push({method, params});
      if (method === 'Page.getNavigationHistory') return history;
      if (method === 'Page.getLayoutMetrics') return {cssVisualViewport:{clientWidth:800,clientHeight:600}};
      if (method === 'Page.captureScreenshot') return {data:Buffer.from('jpeg').toString('base64')};
      return {};
    },
    async info() { return this.targetInfo; },
    mouse:{move:async()=>{},down:async()=>{},up:async()=>{},wheel:async()=>{}},
    keyboard:{down:async()=>{},up:async()=>{},insertText:async()=>{}},
    async title() { return 'Example'; },
  };
  const page = {isClosed:()=>false, url:()=>nativePage.targetInfo.url, viewportSize:()=>null};
  const tab = {id:'page',page,nativePage,documentId:'doc',heldKeys:new Set(),heldButtons:new Set()};
  const ws = {pages:new Map([['page',tab]]),mode:'human',generation:'gen',inputPending:0,inputTail:Promise.resolve(),origins:new Set(['https://example.test'])};
  return {calls,nativePage,tab,ws};
}

test('native desktop input dispatches through the bound CDP page', async () => {
  const {calls,tab,ws} = fixture();
  await pageInput(ws,tab,{documentId:'doc',controlGeneration:'gen',event:{type:'text',text:'hello'}});
  await pageInput(ws,tab,{documentId:'doc',controlGeneration:'gen',event:{type:'mouseDown',x:10,y:20}});
  await pageInput(ws,tab,{documentId:'doc',controlGeneration:'gen',event:{type:'mouseUp',x:10,y:20}});
  assert.equal(tab.heldButtons.size,0);
  assert.deepEqual(calls.map(call => call.method), ['Page.getLayoutMetrics','Page.getLayoutMetrics']);
});

test('native desktop location reads the browser navigation history', async () => {
  const {calls,tab,ws} = fixture();
  const location = await pageLocation(ws,tab);
  assert.deepEqual(location,{url:'https://example.test/',canGoBack:false,canGoForward:true});
  assert.equal(calls[0].method,'Page.getNavigationHistory');
});

test('native desktop frames capture from the compositor session', async () => {
  const {calls,tab,ws} = fixture();
  const frame = await new DesktopFrames().capture(ws,tab,{width:800,height:600});
  assert.equal(frame.data,Buffer.from('jpeg').toString('base64'));
  assert.ok(calls.some(call => call.method === 'Page.captureScreenshot'));
});
