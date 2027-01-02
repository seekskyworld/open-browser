import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {fileURLToPath} from 'node:url';
import {appendFile,mkdir,mkdtemp,realpath,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {checkEngine} from './runtime.mjs';
import {patches} from './engine-patches.mjs';
import {chromiumBuild,chromiumVersion} from './chromium-metadata.mjs';

test('browser:install reaches the Chromium builder and reports a missing checkout',async t=>{
  const dir = await mkdtemp(path.join(tmpdir(),'ob-install-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const missing = path.join(dir,'missing-checkout');
  const result = spawnSync(process.execPath,[fileURLToPath(new URL('./runtime.mjs',import.meta.url))],{
    env:{...process.env,CHROMIUM_SRC:missing},encoding:'utf8',timeout:15000,
  });
  assert.ifError(result.error);
  assert.equal(result.status,1,result.stderr);
  assert.match(result.stderr,/ENOENT/);
  assert.match(result.stderr,/missing-checkout/);
  assert.doesNotMatch(result.stderr,/unsettled top-level await/);
});

function header(platform,arch) {
  const bytes = Buffer.alloc(256);
  if (platform === 'darwin') {
    bytes.writeUInt32LE(0xfeedfacf);
    bytes.writeUInt32LE(arch === 'arm64' ? 0x0100000c : 0x01000007,4);
  } else if (platform === 'win32') {
    bytes.write('MZ');
    bytes.writeUInt32LE(128,60);
    bytes.writeUInt32LE(0x4550,128);
    bytes.writeUInt16LE(0x8664,132);
  } else {
    bytes.write('7f454c460201','hex');
    bytes.writeUInt16LE(62,18);
  }
  return bytes;
}
for (const target of ['darwin-arm64','darwin-x64','linux-x64','win32-x64']) {
  test(target+' rejects stock, wrong-profile, wrong-architecture and modified engines',async t=>{
    const [platform,arch] = target.split('-');
    const dir = await realpath(await mkdtemp(path.join(tmpdir(),'ob-engine-')));
    t.after(()=>rm(dir,{recursive:true,force:true}));
    const build = chromiumBuild(platform,arch);
    const exe = path.join(dir,build.directory,build.executable);
    const core = platform === 'darwin' ? path.resolve(exe,'../../Frameworks/Chromium Framework.framework/Versions',chromiumVersion,'Chromium Framework') :
      platform === 'win32' ? path.join(path.dirname(exe),'chrome.dll') : exe;
    const check = (seal=false,profile='stable')=>checkEngine(dir,{platform,arch,seal,profile});
    for (const file of new Set([exe,core])) {
      await mkdir(path.dirname(file),{recursive:true});
      await writeFile(file,header(platform,arch));
    }
    await writeFile(path.join(dir,build.manifest),JSON.stringify({profileVersion:2,executable:path.relative(dir,exe)}));
    await assert.rejects(check(),/unpatched/);
    await assert.rejects(check(true),/marker/);
    const {marker,patch} = patches(platform,'stable');
    assert.ok(patch.includes(marker));
    assert.equal(patch.includes('open-browser Keychain'),platform === 'darwin');
    await appendFile(core,marker);
    await check(true);
    assert.equal(await check(),exe);
    await assert.rejects(check(false,'dev'),/unpatched/);
    await assert.rejects(check(true,'dev'),/marker/);
    await appendFile(core,'changed');
    await assert.rejects(check(),/integrity/);
    await writeFile(exe,header(platform === 'linux' ? 'win32' : 'linux','x64'));
    await assert.rejects(check(true),/architecture/);
  });
}

test('browser:install reaches source validation without waiting on its own module', async t=>{
  const {spawnSync} = await import('node:child_process');
  const src = await mkdtemp(path.join(tmpdir(),'ob-empty-checkout-'));
  t.after(()=>rm(src,{recursive:true,force:true}));
  const result = spawnSync(process.execPath,['runtime.mjs'],{
    cwd:new URL('./',import.meta.url),encoding:'utf8',timeout:15000,
    env:{...process.env,CHROMIUM_SRC:src},
  });
  assert.equal(result.status,1,result.stderr);
  assert.match(result.stderr,/git rev-parse|CHROMIUM_SRC must point/);
});
