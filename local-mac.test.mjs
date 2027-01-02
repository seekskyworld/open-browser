import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync,spawnSync} from 'node:child_process';
import {chmod,mkdir,mkdtemp,readFile,rm,symlink,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {localMacPaths,localMacReceipt} from './local-mac.mjs';
import {stableMacBundle} from './installed-mac.mjs';

const mac = process.platform === 'darwin';

test('local Stable output never replaces a release, and its receipt must be a private regular file',async t=>{
  const root = await mkdtemp(path.join(tmpdir(),'ob-local-build-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const {app,receipt} = localMacPaths(root,'arm64');
  assert.notEqual(app,stableMacBundle(root,'arm64'));
  assert.notEqual(app,localMacPaths(root,'x64').app);
  assert.notEqual(receipt,localMacPaths(root,'x64').receipt);
  assert.ok(!receipt.startsWith(app + path.sep));
  if (!mac) return;
  await mkdir(path.dirname(receipt));
  await writeFile(receipt,'invalid\n',{mode:0o600});
  await assert.rejects(localMacReceipt(receipt),/Invalid local Stable receipt/);
  const digest = 'a'.repeat(64);
  await writeFile(receipt,digest+'\n');
  assert.equal(await localMacReceipt(receipt),digest);
  const link = path.join(root,'link');
  await symlink(receipt,link);
  await assert.rejects(localMacReceipt(link),/permissions/);
  await chmod(receipt,0o666);
  await assert.rejects(localMacReceipt(receipt),/permissions/);
});

test('local source mode is explicit, persistent and never switches a system Keychain profile',{skip:!mac},async t=>{
  const root = await mkdtemp(path.join(tmpdir(),'ob-local-profile-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const env = {...process.env,OPEN_BROWSER_STATE_DIR:root,OPEN_BROWSER_PROFILE:'default',
    OPEN_BROWSER_TEST_ENGINE:'0',OPEN_BROWSER_STABLE_SOURCE:'1',OPEN_BROWSER_BUILD_PROFILE:'stable'};
  const run = (code,extra={})=>execFileSync(process.execPath,['--input-type=module','-e',code],
    {env:{...env,...extra},encoding:'utf8'}).trim();
  const selected = "import {localStable} from './runtime.mjs'; console.log(!!localStable)";
  const local = {OPEN_BROWSER_LOCAL_STABLE:'1'};
  assert.equal(run(selected,local),'true');
  assert.equal(run(selected,{OPEN_BROWSER_LOCAL_STABLE:'0'}),'false');
  assert.equal(run(selected,{...local,OPEN_BROWSER_BUILD_PROFILE:'dev'}),'false');
  assert.equal(run(selected,{...local,OPEN_BROWSER_STABLE_SOURCE:'0'}),'false');
  assert.equal(run(selected,{...local,OPEN_BROWSER_TEST_ENGINE:'1'}),'false');
  const setup = "import {preparePersistentProfile,macKeychainArgs,persistentProfile} from './native-browser-config.mjs';";
  const launch = setup + 'await preparePersistentProfile(); console.log(JSON.stringify(await macKeychainArgs(persistentProfile)))';
  assert.deepEqual(JSON.parse(run(launch,local)),['--use-mock-keychain','--password-store=basic']);
  const dir = path.join(root,'open-browser-profile-v2');
  const prefs = path.join(dir,'Default/Preferences');
  await writeFile(prefs,'{"preserve":true}');
  assert.ok(JSON.parse(run(launch,local)).includes('--use-mock-keychain'));
  assert.equal(JSON.parse(await readFile(prefs,'utf8')).preserve,true);
  const marker = path.join(dir,'.open-browser-keychain');
  await writeFile(marker,'system\n');
  const saved = await readFile(prefs,'utf8');
  run(setup + "import assert from 'node:assert/strict'; await assert.rejects(preparePersistentProfile(),/system Keychain/)",local);
  assert.equal(await readFile(marker,'utf8'),'system\n');
  assert.equal(await readFile(prefs,'utf8'),saved);
  assert.deepEqual(JSON.parse(run(launch,{OPEN_BROWSER_LOCAL_STABLE:'0'})),[]);
  const denied = spawnSync(process.execPath,['desktop/start-source.mjs','stable','--local','--background'],
    {env:{...env,OPEN_BROWSER_TEST_ENGINE:'1'},encoding:'utf8',timeout:5000});
  assert.equal(denied.status,1);
  assert.match(denied.stderr,/without a test engine/);
});

test('Stable caches only a successful, unchanged source build and checks its executable', {skip:!mac}, async t=>{
  const {prepareSourceLauncher} = await import('./desktop/source-launcher.mjs');
  const root = await mkdtemp(path.join(tmpdir(),'ob-source-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const source = path.join(root,'service.mjs');
  await writeFile(source,'one');
  let tests = 0, builds = 0;
  const {writeFileSync} = await import('node:fs');
  const prepare = (options = {}) => prepareSourceLauncher(root,{
    prebuild:async()=>{tests++;},
    build:(_,file)=>writeFileSync(file,'compiler output '+(++builds)),
    ...options,
  });
  const file = await prepare();
  assert.equal(await prepare(),file);
  assert.deepEqual([tests,builds],[1,1]);
  await writeFile(file,'altered');
  await prepare();
  assert.equal(await readFile(file,'utf8'),'compiler output 2');
  await writeFile(source,'two');
  await assert.rejects(prepare({prebuild:async()=>{throw Error('gate failed');}}),/gate failed/);
  assert.equal(builds,2);
  await assert.rejects(prepare({prebuild:()=>writeFile(source,'mid-build')}),/changed during prebuild/);
  assert.equal(await readFile(file,'utf8'),'compiler output 2');
  await prepare();
  assert.equal(builds,4);
  await mkdir(path.join(root,'node_modules'));
  await writeFile(path.join(root,'node_modules','dependency.js'),'changed');
  await prepare();
  assert.equal(builds,5);
  await prepare({force:true});
  assert.equal(builds,6);
});
