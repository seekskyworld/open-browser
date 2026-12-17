import test from 'node:test';
import assert from 'node:assert/strict';
import {cp,mkdtemp,readFile,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {setTimeout as delay} from 'node:timers/promises';
import {persistentEngineExecutable,persistentExtensionDir,preparePersistentProfile,workerUrl} from './native-browser-config.mjs';
import {launchNativeBrowser,createNativeBrowserSurface} from './native-browser-host.mjs';

test('Console keeps the same new-tab provider across a main extension upgrade',{skip:process.platform!=='darwin'},async t=>{
  const root=await mkdtemp(path.join(tmpdir(),'ob-upgrade-'));
  t.after(()=>rm(root,{recursive:true,force:true,maxRetries:5}));
  const profile=path.join(root,'profile'), dir=path.join(root,'extension');
  const file=path.join(profile,'Default','Secure Preferences');
  const id='nmmkiajhmdgkdcipihfbfaoempjnfmbh';
  await cp(persistentExtensionDir,dir,{recursive:true});
  const manifestPath=path.join(dir,'manifest.json');
  const manifest=JSON.parse(await readFile(manifestPath));
  const launch=async()=>{
    await preparePersistentProfile(profile);
    const host=await launchNativeBrowser({executablePath:await persistentEngineExecutable(),userDataDir:profile,
      headless:process.env.OB_TEST_UI!=='1',args:['--load-extension='+dir+','+path.join(dir,'console')]});
    try {
      const {context}=await createNativeBrowserSurface(host);
      try {
        const page=await context.newPage();
        await page.goto('chrome://newtab/');
        await page.bringToFront();
        await delay(1000);
        const worker=context.serviceWorkers().find(w=>w.url()===workerUrl);
        assert.equal(await worker.evaluate(()=>chrome.runtime.getManifest().version),manifest.version);
        if (manifest.permissions.includes('downloads'))
          assert.equal(await worker.evaluate(()=>typeof chrome.downloads?.search),'function');
        assert.equal(await page.evaluate(()=>location.href),'chrome-extension://'+id+'/index.html');
      } finally { await context.close(); }
    } finally { await host.close(); }
    return JSON.parse(await readFile(file));
  };
  const {permissions,version}=manifest;
  const parts=version.split('.').map(Number);
  parts[parts.length-1]=Math.max(0,parts.at(-1)-1);
  manifest.version=parts.join('.');
  manifest.permissions=permissions.filter(name=>name!=='downloads');
  await writeFile(manifestPath,JSON.stringify(manifest));
  const prefs=await launch();
  const before=prefs.extensions.settings[id];
  assert.ok(before);
  manifest.version=version;
  manifest.permissions=permissions;
  await writeFile(manifestPath,JSON.stringify(manifest));
  const after=(await launch()).extensions.settings[id];
  assert.equal(after.path,before.path);
  assert.equal(after.ack_ntp_bubble,before.ack_ntp_bubble);
});
