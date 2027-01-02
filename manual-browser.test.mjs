import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, readdir, rm, symlink, writeFile, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { manualBrowserArgs } from './manual-browser.mjs';

test('manual launches share only their own directory and never start an agent session', async t => {
  const root = await mkdtemp(path.join(tmpdir(),'ob-manual-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const profile = path.join(root,'manual-browser-profile');
  const args = await manualBrowserArgs(root);
  assert.deepEqual(args.filter(x=>x.startsWith('--user-data-dir=')),['--user-data-dir='+profile]);
  assert.deepEqual(args.filter(x=>!x.startsWith('--')),['chrome://newtab/']);
  assert.doesNotMatch(args.join(' '),/remote-debugging|enable-automation|load-extension|mock-keychain|password-store|headless|user-agent/i);
  await writeFile(path.join(profile,'sentinel'),'manual');
  assert.deepEqual(await manualBrowserArgs(root),args);
  assert.equal(await readFile(path.join(profile,'sentinel'),'utf8'),'manual');
  assert.deepEqual(await readdir(root),['manual-browser-profile']);
  if (process.platform !== 'win32') {
    await rm(profile,{recursive:true});
    await symlink(root,profile);
    await assert.rejects(manualBrowserArgs(root),/Invalid manual profile/);
  }
});

test('manual launcher rejects implicit Stable launches and command-line navigation before opening a window', () => {
  const script = fileURLToPath(new URL('./manual-browser.mjs',import.meta.url));
  for (const [profile,args] of [['stable',[]],['stable',['--manual','https://example.invalid/']],['dev',['https://example.invalid/']]]) {
    const result = spawnSync(process.execPath,[script,...args],{
      env:{...process.env,OPEN_BROWSER_BUILD_PROFILE:profile},encoding:'utf8'});
    assert.equal(result.status,1);
    assert.match(result.stderr,/Manual browsing requires/);
  }
});
