import {execFileSync} from 'node:child_process';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const profile = process.argv[2];
if (!['dev','stable'].includes(profile)) throw new Error('Expected dev or stable');
Object.assign(process.env, {
  OPEN_BROWSER_BUILD_PROFILE: profile, OPEN_BROWSER_RESTORE_WORKSPACES:'1', OPEN_BROWSER_AUTO_INSTALL_SKILLS:'0',
  OPEN_BROWSER_NATIVE_CDP:'1', OPEN_BROWSER_NATIVE_LIFECYCLE:'1',
  [profile === 'dev' ? 'OPEN_BROWSER_LOCAL_DEV' : 'OPEN_BROWSER_STABLE_SOURCE']:'1',
});
const root = fileURLToPath(new URL('../',import.meta.url));
const {ensureEngine} = await import('./ensure-engine.mjs');
const bundle = await ensureEngine();
const {wakeExisting} = await import('../paths.mjs');
if (await wakeExisting(1000,true)) process.exit(0);
await import('./prebuild.mjs');
const options = {cwd:root, stdio:'inherit'};
if (process.platform === 'darwin') {
  const dir = mkdtempSync(path.join(tmpdir(),'open-browser-source-'));
  const launcher = path.join(dir,'open-browser-source');
  try {
    execFileSync('xcrun',['clang','-DOB_SOURCE','-fobjc-arc','-O2','-framework','AppKit',
      '-framework','CoreGraphics','desktop/Launcher.m','desktop/OBControlBar.m','-o',launcher],options);
    execFileSync(launcher,[process.execPath,path.join(bundle,'Contents/Resources/app/.open-browser/engine')],options);
  } finally { rmSync(dir,{recursive:true,force:true}); }
} else {
  execFileSync(process.execPath,['service.mjs','--chromium'],options);
}
