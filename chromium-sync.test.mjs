import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';

const git = (cwd,...args)=>execFileSync('git',args,{cwd,encoding:'utf8',stdio:'pipe'}).trim();
const write = (file,text)=>{
  mkdirSync(path.dirname(file),{recursive:true});
  writeFileSync(file,text);
};
const read = file=>readFileSync(file,'utf8');
function setup(t,platform='darwin') {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(),"ob's patch test ")));
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  const src = path.join(dir,'Chromium src'), app = path.join(dir,'publisher');
  for (const repo of [src,app]) {
    git(dir,'init','-q',repo);
    git(repo,'config','user.email','fixture@example.invalid');
    git(repo,'config','user.name','Fixture');
    git(repo,'config','commit.gpgsign','false');
    git(repo,'config','core.autocrlf','false');
    git(repo,'config','core.hooksPath',path.join(repo,'.git/hooks'));
  }
  const key = 'components/os_crypt/common/keychain_password_mac.mm';
  const layout = 'chrome/browser/profiles/profile_impl.cc';
  const targets = [key,'content/browser/web_contents/web_contents_impl.cc',
    'ui/compositor/compositor.cc','ui/compositor/compositor.h','ui/compositor/compositor_unittest.cc',layout];
  for (const file of targets) write(path.join(src,file),'original\n');
  git(src,'add','.');
  git(src,'commit','-qm','baseline');
  // Bind the isolated copy to this small fixture rather than fetching Chromium in CI.
  const script = read(new URL('./desktop/sync-chromium.mjs',import.meta.url));
  write(path.join(app,'desktop/sync-chromium.mjs'),script.replace('platform = process.platform',"platform = '"+platform+"'"));
  write(path.join(app,'engine-patches.mjs'),read(new URL('./engine-patches.mjs',import.meta.url)).replace(/const revision = '[0-9a-f]+';/,
    "const revision = '"+git(src,'rev-parse','HEAD')+"';"));
  write(path.join(app,'desktop/chromium-hooks.mjs'),read(new URL('./desktop/chromium-hooks.mjs',import.meta.url)));
  function patch(name,file,text) {
    write(path.join(app,'desktop/patches/chromium-'+name+'.patch'),
      'diff --git a/'+file+' b/'+file+'\n--- a/'+file+'\n+++ b/'+file+'\n@@ -1 +1 @@\n-original\n+'+text+'\n');
  }
  patch('profile-layout',layout,'workspace layout');
  patch('macos-keychain-service',key,'open-browser Keychain');
  const update = value=>patch('macos-capture-clock',targets[1],value);
  update('capture');
  const aura = path.join(app,'desktop/patches/chromium-aura-capture.patch');
  write(aura,read(path.join(app,'desktop/patches/chromium-macos-capture-clock.patch')).replace('+capture','+OPEN_BROWSER_CAPTURE_BUILD'));
  function run(repo,name,...args) {
    return execFileSync(process.execPath,['desktop/'+name+'.mjs',...args],{
      cwd:repo,encoding:'utf8',stdio:'pipe',env:{...process.env,CHROMIUM_SRC:src},
    });
  }
  return {app,src,dir,run,update,layout:path.join(src,layout),clock:path.join(src,targets[1]),key:path.join(src,key)};
}

test('sync applies all patches, skips repeats and never replaces local changes',t=>{
  const {app,src,run,update,clock,key,layout} = setup(t);
  const sync = (...args)=>run(app,'sync-chromium',...args);
  // Path aliases are fine, but a subdirectory of the right revision is not.
  assert.throws(()=>execFileSync(process.execPath,['desktop/sync-chromium.mjs'],{
    cwd:app,stdio:'pipe',env:{...process.env,CHROMIUM_SRC:path.join(src,'chrome')},
  }),/must point to Chromium/);
  assert.match(sync(),/updated: 3/);
  assert.equal(read(layout),'workspace layout\n');
  assert.match(sync(),/updated: 0/);
  assert.match(sync('dev'),/updated: 1/);
  assert.equal(read(key),'open-browser Dev Safe\n');
  update('capture v2');
  write(clock,'local edit\n');
  assert.throws(()=>sync(),/Local Chromium changes/);
  assert.equal(read(key),'open-browser Dev Safe\n');
  assert.equal(read(clock),'local edit\n');
  git(src,'add','.');
  assert.throws(()=>sync(),/Staged changes/);
  git(src,'commit','-qm','other revision');
  assert.throws(()=>sync(),/must point to Chromium/);
});

test('opt-in hook syncs an updated patch on pull and leaves other hooks alone',
  {skip:process.platform==='win32'},t=>{
  const {app,src,dir,run,update,clock} = setup(t);
  git(app,'add','.');
  git(app,'commit','-qm','initial');
  const clone = path.join(dir,'developer');
  git(dir,'clone','-q',app,clone);
  git(clone,'config','core.hooksPath',path.join(clone,'.git/hooks'));
  const hook = path.join(clone,'.git/hooks/post-merge');
  const hooks = (...args)=>run(clone,'chromium-hooks',...args);
  hooks();
  update('capture v2');
  git(app,'commit','-qam','update');
  git(clone,'pull','--ff-only');
  assert.equal(read(clock),'capture v2\n');
  assert.equal(git(src,'diff','--cached','--name-only'),'');
  hooks('off');
  assert.ok(!existsSync(hook));
  write(hook,'custom hook');
  assert.throws(()=>hooks(),/Existing hook/);
  assert.equal(read(hook),'custom hook');
});

for (const platform of ['linux','win32']) {
  test(platform+' updates the Aura marker without editing the macOS keychain', t=>{
    const {app,run,clock,key,layout} = setup(t,platform);
    const sync = (...args)=>run(app,'sync-chromium',...args);
    assert.match(sync(),/updated: 2/);
    assert.equal(read(layout),'workspace layout\n');
    const stable = read(clock);
    assert.match(stable,/^open-browser-capture-[a-f0-9]{64}/);
    assert.match(sync(),/updated: 0/);
    assert.match(sync('dev'),/updated: 1/);
    assert.notEqual(read(clock),stable);
    assert.match(sync('stable'),/updated: 1/);
    assert.equal(read(clock),stable);
    assert.equal(read(key),'original\n');
    write(clock,'local edit\n');
    assert.throws(()=>sync(),/Local Chromium changes/);
    assert.equal(read(clock),'local edit\n');
  });
}
