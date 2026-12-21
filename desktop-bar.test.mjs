import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { OpenBrowserClient } from './sdk.mjs';
import { scopedBuildRoot } from './build-profile.mjs';

async function until(description, get) {
  // Desktop-bar startup competes with the other headed fixtures when the
  // complete unit suite runs. Keep the assertion bounded while allowing the
  // service and native window registration to finish under that load.
  const deadline = Date.now() + 30_000;
  do {
    const value = await get();
    if (value) return value;
    await delay(50);
  } while (Date.now() < deadline);
  assert.fail('Timed out waiting for ' + description);
}

test('desktop bar follows the foreground tab and validates clicks against the current window and lease', {
  skip: process.platform !== 'darwin' && 'Native bar is a macOS feature',
}, async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'ob-bar-'));
  const root = fileURLToPath(new URL('.', import.meta.url));
  const child = spawn(process.execPath, ['service.mjs', '--chromium', '--desktop-bar', '--headless'], {
    cwd: root, env: { ...process.env, OPEN_BROWSER_STATE_DIR: dir },
  });
  const exited = once(child, 'close');
  const site = createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html' });
    res.end('<title>Desktop Bar Fixture</title><main>Test workspace</main>');
  });
  t.after(async () => {
    if (child.exitCode === null && !child.signalCode) child.kill('SIGTERM');
    const deadline = setTimeout(() => child.kill('SIGKILL'), 6000);
    try { await exited; } finally { clearTimeout(deadline); }
    if (site.listening) {
      site.closeAllConnections();
      await new Promise(resolve => site.close(resolve));
    }
    await rm(dir, { force: true, recursive: true });
  });
  const frames = [];
  const diagnostics = [];
  child.stderr.on('data', chunk => diagnostics.push(chunk));
  createInterface({ input: child.stdout }).on('line', line => {
    try { frames.push(JSON.parse(line)); } catch { /* Ignore non-protocol diagnostics. */ }
  });
  const waitFrame = (description, match, from = 0) => until(description, () => {
    const frame = frames.slice(from).find(match);
    if (!frame && (child.exitCode !== null || child.signalCode)) {
      assert.fail('Service exited before ' + description + ': ' + Buffer.concat(diagnostics).toString().slice(-800));
    }
    return frame;
  });
  await waitFrame('ready', f => f.ready === true);
  const ordinary = f => f.event === 'desktop.bar' && f.bar === null;
  await waitFrame('hidden bar on ordinary new tab', ordinary);
  const api = new OpenBrowserClient({
    socketPath: path.join(scopedBuildRoot(dir), 'open-browser.sock'), tokenPath: path.join(scopedBuildRoot(dir), 'open-browser.token'),
  });
  site.listen(0, '127.0.0.1');
  await once(site, 'listening');
  const { workspaceId } = await api.workspace({method:'createWorkspace', params:{ name: 'Bar test', agentName: 'bar-fixture' }});
  const page = await api.open({workspaceId, url:'http://127.0.0.1:' + site.address().port});
  const active = (mode, from) => waitFrame(mode + ' active managed tab', f => f.event === 'desktop.bar' &&
    f.bar?.pageId === page.pageId && f.bar.workspaceId === workspaceId && f.bar.mode === mode, from).then(f => f.bar);
  function click(bar, patch = {}) {
    const { workspaceId, pageId, windowId, mode, controlGeneration } = bar;
    child.stdin.write(JSON.stringify({ event: 'desktop.bar.click', workspaceId, pageId,
      windowId, mode, controlGeneration, ...patch }) + '\n');
  }
  let from = frames.length;
  const handoff = await api.workspace({method:'handOff', params:{workspaceId}});
  const human = await active('human', from);
  assert.equal(human.agentName, 'bar-fixture');
  assert.equal(human.controlGeneration, handoff.controlGeneration);
  assert.ok(Number.isInteger(human.windowId));
  for (const field of ['left', 'top', 'width', 'height', 'viewportWidth']) assert.ok(Number.isFinite(human[field]), field);
  assert.ok(human.width > 0 && human.height > 0 && human.viewportWidth > 0);

  from = frames.length;
  click(human);
  const agent = await active('agent', from);
  assert.notEqual(agent.controlGeneration, human.controlGeneration);
  for (const patch of [{ windowId: agent.windowId + 1 }, { controlGeneration: human.controlGeneration }]) {
    click(agent, patch);
    // Ignored clicks have no acknowledgement. Check over multiple sync intervals.
    for (let i = 0; i < 5; i++) {
      await delay(200);
      const current = await api.workspace({method:'getWorkspace', params:{workspaceId}});
      assert.equal(current.mode, 'agent');
      assert.equal(current.controlGeneration, agent.controlGeneration);
    }
  }
  const background = await api.open({workspaceId, url:'http://127.0.0.1:' + site.address().port + '/background'});
  const before = await api.observe(background);
  from = frames.length;
  click(agent);
  const taken = await active('human', from);
  assert.notEqual(taken.controlGeneration, agent.controlGeneration);
  await assert.rejects(api.observe(page), { code: 'workspace_under_user_control' });
  assert.equal((await api.observe(background)).controlGeneration, before.controlGeneration);
  from = frames.length;
  click(taken);
  const returned = await active('agent', from);
  from = frames.length;
  assert.equal((await api.observe(background)).controlGeneration, before.controlGeneration);
  click(returned, { action: 'delivery' });
  await waitFrame('hidden bar after returning to the ordinary tab', ordinary, from);
  // The native bar is hidden as soon as the kept tab leaves the task group.
  // Workspace deletion follows after the finish receipt is persisted, so the
  // visibility event and the service query are intentionally not treated as
  // one atomic transition.
  await until('workspace closure', async () => {
    try {
      await api.workspace({method:'getWorkspace', params:{workspaceId}});
      return false;
    } catch (error) {
      if (error.code === 'workspace_not_found') return true;
      throw error;
    }
  });
});

test('AppKit control bar passes non-button clicks through without taking focus', {skip:process.platform!=='darwin'}, async t=>{
  const {execFileSync}=await import('node:child_process');
  const dir=await mkdtemp(path.join(tmpdir(),'ob-bar-test-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const binary=path.join(dir,'bar');
  const source=`#import "OBControlBar.m"
int main(void) {
 @autoreleasepool {
  [NSApplication sharedApplication];
  [NSApp setActivationPolicy:NSApplicationActivationPolicyProhibited];
  OBControlBar *bar=[[OBControlBar alloc] initWithEngineRoot:[NSURL fileURLWithPath:@"/tmp"] servicePID:0 send:^(NSDictionary *info){abort();}];
  NSCAssert(bar.panel.ignoresMouseEvents, @"bar must not intercept page input");
  NSCAssert(!bar.panel.visible, @"never present this test window");
  CGRect bounds = CGRectMake(0,0,1000,600);
  NSDictionary *(^window)(CGRect) = ^NSDictionary *(CGRect rect) {
    return @{(id)kCGWindowOwnerPID:@42, (id)kCGWindowLayer:@0,
             (id)kCGWindowBounds:CFBridgingRelease(CGRectCreateDictionaryRepresentation(rect))};
  };
  NSDictionary *preview = window(CGRectMake(0,576,500,24));
  NSCAssert(WindowListMatches(@[preview,window(bounds)],42,bounds), @"URL preview must not hide actions");
  NSCAssert(!WindowListMatches(@[window(CGRectMake(0,0,800,500)),window(bounds)],42,bounds), @"other window in front");
  for (NSString *mode in @[@"agent",@"human",@"transferring"]) {
    [bar update:@{@"mode":mode,@"workspaceId":@"w",@"pageId":@"p",@"controlGeneration":@"g",@"windowId":@1,
      @"left":@0,@"top":@0,@"width":@1000,@"height":@600,@"viewportWidth":@900}];
    for (NSNumber *width in @[@900,@320,@190]) {
      [bar layoutInBounds:bounds viewport:width.doubleValue screenTop:-4000];
      NSCAssert(NSWidth(bar.panel.frame) <= width.doubleValue, @"fit narrow windows");
      NSCAssert(!NSIntersectsRect(bar.toggle.window.frame,bar.delivery.window.frame), @"toggle clear of finish");
      NSCAssert(!NSIntersectsRect(bar.button.window.frame,bar.delivery.window.frame), @"buttons never overlap");
      for(NSButton *button in @[bar.button,bar.delivery]){
        NSCAssert(button.window!=bar.panel && button.window!=nil, @"separate input windows");
        NSCAssert(NSContainsRect(bar.panel.frame,button.window.frame),@"buttons stay in bounds");
        NSCAssert(NSWidth(button.frame)>=button.cell.cellSize.width &&
                  NSHeight(button.frame)>=button.cell.cellSize.height,@"full button title and bezel");
        NSCAssert(!button.window.visible && !button.window.canBecomeKeyWindow, @"no focus theft");
        NSCAssert(button.window.ignoresMouseEvents==!button.enabled,@"only active buttons accept input");
      }
      NSCAssert(bar.button.window!=bar.delivery.window,@"no click interception in the gap");
    }
    [bar toggleBar:nil];
    [bar layoutInBounds:bounds viewport:900 screenTop:-4000];
    NSCAssert(NSWidth(bar.panel.frame)<50 && NSContainsRect(bar.panel.frame,bar.toggle.window.frame), @"restore available");
    [bar toggleBar:nil];
  }
  [bar stop];
  NSLog(@"PASS AppKit pass-through and button windows");
 }
 return 0;
}
`;
  execFileSync('clang',['-fobjc-arc','-fblocks','-Idesktop','-DOB_SOURCE','-framework','Cocoa','-framework','QuartzCore',
    '-x','objective-c','-','-o',binary],{input:source});
  for (const locale of ['en','zh-Hans'])
    execFileSync(binary,{timeout:15000,stdio:'pipe',env:{...process.env,OPEN_BROWSER_LOCALE:locale}});
});
