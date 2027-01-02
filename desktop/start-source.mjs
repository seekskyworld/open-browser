import {execFileSync} from 'node:child_process';
import {mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';

const profile = process.argv[2];
if (!['dev','stable'].includes(profile)) throw new Error('Expected dev or stable');
const local = process.argv.includes('--local');
const prepare = process.argv.includes('--prepare');
const macStable = process.platform === 'darwin' && profile === 'stable';
if (prepare && !macStable) throw new Error('--prepare requires macOS Stable');
if (local && (process.platform !== 'darwin' || profile !== 'stable' || process.env.OPEN_BROWSER_TEST_ENGINE === '1'))
  throw new Error('--local requires the macOS Stable profile without a test engine');
Object.assign(process.env, {
  OPEN_BROWSER_LOCAL_STABLE:local ? '1' : '0',
  OPEN_BROWSER_BUILD_PROFILE: profile, OPEN_BROWSER_RESTORE_WORKSPACES:'1', OPEN_BROWSER_AUTO_INSTALL_SKILLS:'0',
  OPEN_BROWSER_NATIVE_CDP:'1', OPEN_BROWSER_NATIVE_LIFECYCLE:'1',
  [profile === 'dev' ? 'OPEN_BROWSER_LOCAL_DEV' : 'OPEN_BROWSER_STABLE_SOURCE']:'1',
});
const root = fileURLToPath(new URL('../',import.meta.url));
const {installedSourceApp,localStable} = await import('../runtime.mjs');
const {ensureEngine} = await import('./ensure-engine.mjs');
const bundle = installedSourceApp ? null : localStable?.app ?? await ensureEngine();
if (process.platform === 'darwin') {
  // Verify the executable and signature before waking any existing desktop.
  const {persistentEngineExecutable} = await import('../native-browser-config.mjs');
  await persistentEngineExecutable();
}
const {wakeExisting} = await import('../paths.mjs');
// Supervisors must opt out of raising an existing window.
const background = process.argv.includes('--background');
if (background) process.env.OPEN_BROWSER_BACKGROUND_START = '1';
const wake = () => wakeExisting(1000, {show:!background, requireCurrent:true});
if (!prepare && await wake()) process.exit(0);
const prebuild = async () => { await import('./prebuild.mjs'); };
const options = {cwd:root, stdio:'inherit'};
if (process.platform === 'darwin') {
  const engine = installedSourceApp?.engine ?? path.join(bundle,'Contents/Resources/app/.open-browser/engine');
  const {prepareSourceLauncher,compileSourceLauncher} = await import('./source-launcher.mjs');
  if (macStable) {
    const launcher = await prepareSourceLauncher(root,{prebuild,force:prepare});
    if (prepare) { console.log(launcher); process.exit(0); }
    // Another launch may have acquired the profile during prebuild.
    if (await wake()) process.exit(0);
    execFileSync(launcher,[process.execPath, engine],options);
    process.exit(0);
  }
  await prebuild();
  const dir = mkdtempSync(path.join(tmpdir(),'open-browser-source-'));
  const launcher = path.join(dir,'open-browser-source');
  try {
    compileSourceLauncher(root,launcher);
    execFileSync(launcher,[process.execPath, engine],options);
  } finally { rmSync(dir,{recursive:true,force:true}); }
} else {
  await prebuild();
  execFileSync(process.execPath,['service.mjs','--chromium'],options);
}
