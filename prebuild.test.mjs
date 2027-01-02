import test from 'node:test';
import assert from 'node:assert/strict';
import {EventEmitter} from 'node:events';
import {spawnSync} from 'node:child_process';
import {copyFile, cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {trackDownloadFrames} from './native-browser-features.mjs';
import {findInstalledMacApp} from './installed-mac.mjs';
import {chromiumBuild} from './chromium-metadata.mjs';

test('source launch, Console and control bar use the same architecture-specific Mac app', () => {
  const home = '/Users/test account';
  const files = new Set();
  const lookup = arch => findInstalledMacApp({arch, home, exists:file => files.has(file)});
  const install = (app, arch) => {
    app = path.normalize(app);
    const code = path.join(app, 'Contents/Resources/app');
    const engine = path.join(code, '.open-browser/engine');
    const consoleDir = path.join(code, 'browser-extension/console');
    files.add(path.join(engine, chromiumBuild('darwin', arch).manifest));
    files.add(path.join(consoleDir, 'manifest.json'));
    return {app, engine, consoleDir};
  };
  const arm = install('/Applications/open-browser.app', 'arm64');
  assert.equal(lookup('x64'), undefined);
  const intel = install(home + '/Applications/open-browser.app/Contents/Resources/open-browser-x64.app', 'x64');
  assert.deepEqual(lookup('x64'), intel);
  assert.deepEqual(lookup('arm64'), arm);
  const patched = install(home + '/Applications/open-browser.app', 'arm64');
  const select = marker => findInstalledMacApp({arch:'arm64',home,marker,exists:file=>files.has(file),
    read:file=>JSON.stringify(file.startsWith(patched.engine) ? {profile:'stable',marker:'current'} : {profileVersion:2})});
  assert.deepEqual(select('current'),patched);
  assert.equal(select('different'),undefined);
  files.delete(path.join(intel.consoleDir, 'manifest.json'));
  assert.equal(lookup('x64'), undefined);
});

test('removed iframe downloads expire, stay session-local and cannot cross a document change',()=>{
  let time = 0;
  const bus = new EventEmitter();
  const tree = {frame:{id:'main'},childFrames:[{frame:{id:'child'}}]};
  const frames = trackDownloadFrames(bus,'owner',tree,'main',()=>time);
  const emit = (name,params,sessionId='owner') => bus.emit('Page.'+name,params,{sessionId});
  emit('frameAttached',{frameId:'foreign'},'other');
  assert.equal(frames.has('foreign'),false);
  emit('frameDetached',{frameId:'child',reason:'remove'});
  time = 1999;
  assert.equal(frames.has('child'),true);
  time++;
  assert.equal(frames.has('child'),false);
  emit('frameAttached',{frameId:'recent'});
  emit('frameDetached',{frameId:'recent',reason:'remove'});
  emit('frameNavigated',{frame:{id:'other'}},'other');
  emit('frameNavigated',{frame:{id:'sibling',parentId:'main'}});
  assert.equal(frames.has('recent'),true);
  emit('frameNavigated',{frame:{id:'main'}});
  assert.equal(frames.has('recent'),false);
  assert.equal(frames.has('sibling'),false);
  assert.equal(frames.has('main'),true);
  frames.close();
  assert.deepEqual(bus.eventNames(),[]);
});

test('source and platform entry points check regressions before producing output',async()=>{
  for (const [file,firstBuildStep] of [
    ['start-source','await prepareSourceLauncher('],['build-macos','await mkdir(out'],['build-portable','await mkdir('],
  ]) {
    const code = await readFile(new URL('./desktop/'+file+'.mjs',import.meta.url),'utf8');
    const gate = code.indexOf("await import('./prebuild.mjs')");
    assert.ok(gate >= 0 && gate < code.indexOf(firstBuildStep),file);
  }
});

test('a failing prebuild check prevents the next build step',async t=>{
  const dir = await mkdtemp(path.join(tmpdir(),'ob-gate-'));
  t.after(()=>rm(dir,{recursive:true,force:true,maxRetries:5}));
  await mkdir(path.join(dir,'desktop'));
  await copyFile(new URL('./desktop/prebuild.mjs',import.meta.url),path.join(dir,'desktop/prebuild.mjs'));
  await cp(new URL('./desktop/patches/',import.meta.url),path.join(dir,'desktop/patches'),{recursive:true});
  for (const file of ['installed-mac.mjs', 'chromium-metadata.mjs', 'engine-patches.mjs'])
    await copyFile(new URL(file,import.meta.url),path.join(dir,file));
  await writeFile(path.join(dir,'desktop/verify-version.mjs'),"console.log('fixture-version-check');process.exitCode=1;");
  const run = () => spawnSync(process.execPath,['--input-type=module','-e',
    "await import('./desktop/prebuild.mjs'); console.log('compiler-started')"],{cwd:dir,encoding:'utf8'});
  const result = run();
  assert.ifError(result.error);
  assert.match(result.stdout,/fixture-version-check/);
  assert.notEqual(result.status,0);
  assert.doesNotMatch(result.stdout,/compiler-started/);

  // Use empty stand-ins so this fixture cannot recursively run the real gate.
  await writeFile(path.join(dir,'desktop/verify-version.mjs'),'');
  const engine = path.join(dir,'native-browser-config.mjs');
  if (process.platform === 'darwin') {
    await writeFile(engine,"export function persistentEngineExecutable(){throw Error('fixture-missing-engine')}");
    const missing = run();
    assert.notEqual(missing.status,0);
    assert.match(missing.stderr,/fixture-missing-engine/);
    assert.doesNotMatch(missing.stdout,/Prebuild checks:|compiler-started/);
  }
  await writeFile(engine,"export function persistentEngineExecutable(){}");
  for (const file of await readdir(new URL('./',import.meta.url))) {
    if (file.endsWith('.test.mjs')) await writeFile(path.join(dir,file),'');
  }
  const suite = path.join(dir,'native-browser-features.test.mjs');
  await writeFile(suite,"import test from 'node:test'; test('fixture-regression',()=>{throw Error('simulated regression')});");
  const failed = run();
  assert.ifError(failed.error);
  assert.match(failed.stdout,/fixture-regression/);
  assert.notEqual(failed.status,0);
  assert.doesNotMatch(failed.stdout,/compiler-started/);
  await writeFile(suite,'');
  const passed = run();
  assert.equal(passed.status,0,passed.stderr);
  assert.match(passed.stdout,/compiler-started/);
});

test('human handoff revokes agent recovery, rejects ambiguous tabs and drops finished tasks',async t=>{
  const {AccessRegistry} = await import('./access-registry.mjs');
  const {TabRecovery,restoreApprovedTabs} = await import('./tab-recovery.mjs');
  const dir = await mkdtemp(path.join(tmpdir(),'ob-handoff-'));
  const registry = new AccessRegistry(path.join(dir,'test.sqlite'));
  const {db} = registry;
  t.after(async()=>{ db.close(); await rm(dir,{recursive:true,force:true}); });
  db.exec("INSERT INTO tasks(id,owner,name) VALUES('task','local','Review')");
  const recovery = new TabRecovery(registry,true);
  const origin = 'https://example.test';
  const key = '11111111-2222-3333-4444-555555555555';
  const makePage = targetId => ({
    url:()=>origin+'/private?filter=local', isClosed:()=>false,
    nativePage:{async send(method,{expression}){
      if (method==='Page.getFrameTree') return {frameTree:{frame:{id:'root'}}};
      if (method==='Page.createIsolatedWorld') return {executionContextId:1};
      if (method==='Runtime.evaluate') return {result:{value:expression.includes('visible')?{key,visible:true}:key}};
      if (method==='Target.getTargetInfo') return {targetInfo:{targetId,url:origin}};
    }},
  });
  const tab = {id:'tab',documentId:'doc',page:makePage('one')};
  const ws = {id:'task',owner:'local',mode:'agent',adoptionConfirmed:true,singleTab:true,
    pages:new Map([[tab.id,tab]]),origins:new Set([origin]),jobs:new Set()};
  const counts = () => ['resumable_tabs','human_resume'].map(table=>
    db.prepare('SELECT count(*) AS n FROM '+table).get().n);
  await recovery.refresh(ws);
  assert.deepEqual(counts(),[1,0]);
  ws.mode='human';
  await recovery.refresh(ws);
  assert.deepEqual(counts(),[0,1]);
  assert.equal(db.prepare('SELECT origin FROM human_resume').get().origin,origin);
  let attempts=0;
  await restoreApprovedTabs({tabRecovery:recovery,workspaces:new Map(),
    sharedContext:{pages:()=>[tab.page,makePage('duplicate')]},create(){attempts++;}},registry);
  assert.equal(attempts,0);
  assert.deepEqual(counts(),[0,0]);
  const next = new TabRecovery(registry,true);
  await next.refresh(ws);
  assert.deepEqual(counts(),[0,1]);
  ws.finishing=true;
  await next.refresh(ws);
  assert.deepEqual(counts(),[0,0]);
});
