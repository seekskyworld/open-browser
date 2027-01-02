// Shared by the native build entry points and the source launcher. A failed
// child throws before the desktop launcher, archive or signing steps run.
import {execFileSync} from 'node:child_process';
import {existsSync, mkdtempSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {findInstalledMacApp,stableMacBundle} from '../installed-mac.mjs';
import {patches} from '../engine-patches.mjs';
import {chromiumBuild} from '../chromium-metadata.mjs';

const root = fileURLToPath(new URL('../',import.meta.url));
const state = mkdtempSync(path.join(tmpdir(),'ob-prebuild-'));
try {
  const env = {...process.env};
  // The launcher sets source and restoration flags. Let each fixture opt in
  // independently and never connect tests to an existing desktop session.
  for (const key of Object.keys(env)) if (key.startsWith('OPEN_BROWSER_')) delete env[key];
  // A nested Node test runner otherwise exits successfully without running tests.
  delete env.NODE_TEST_CONTEXT;
  Object.assign(env,{OPEN_BROWSER_STATE_DIR:state,OPEN_BROWSER_AUTO_INSTALL_SKILLS:'0'});
  const run = (...args) => execFileSync(process.execPath,args,{cwd:root,env,stdio:'inherit'});
  run('desktop/verify-version.mjs');
  const suites = [
    'prebuild.test.mjs','chromium-integrity.test.mjs','native-browser-features.test.mjs','native-cdp-adapter.test.mjs',
    'page-observation.test.mjs','observation-boundaries.test.mjs','observation-layers.test.mjs','access-registry.test.mjs',
  ];
  const mac = process.platform === 'darwin';
  env.OPEN_BROWSER_BUILD_PROFILE = process.env.OPEN_BROWSER_BUILD_PROFILE || 'stable';
  const profile = env.OPEN_BROWSER_BUILD_PROFILE;
  const prepared = mac && existsSync(path.join(root,'.open-browser/engine',profile,chromiumBuild().manifest));
  const stableBundle = mac && profile === 'stable' && existsSync(stableMacBundle(root));
  // During a build the staged app does not exist yet. Test the prepared
  // Chromium cache before attempting to run the signed desktop bundle.
  const source = mac && !prepared && (stableBundle || findInstalledMacApp({
    marker:profile === 'stable' ? patches('darwin',profile).marker : undefined,
  }));
  if (!source) env.OPEN_BROWSER_TEST_ENGINE = '1';
  if (mac) {
    if (profile === 'stable') env.OPEN_BROWSER_STABLE_SOURCE = '1';
    if (source && profile === 'dev') env.OPEN_BROWSER_LOCAL_DEV = '1';
    // Some CDP tests open local HTTP servers before launching the browser.
    // Check the same isolated engine first so a missing build cannot hang them.
    run('--input-type=module','-e',
      "import {persistentEngineExecutable} from './native-browser-config.mjs'; await persistentEngineExecutable()");
  }
  suites.push('downloads.test.mjs','downloads-origin.test.mjs','managed-popup.test.mjs',
    'ordinary-tabs.integration.test.mjs','tab-adoption.integration.test.mjs',
    'managed-restore.test.mjs','tab-recovery.test.mjs','tab-crash-recovery.test.mjs',
    'chromium-host.test.mjs');
  if (mac) suites.push('console-upgrade.test.mjs','desktop-bar.test.mjs','local-mac.test.mjs','native-browser-host.test.mjs');
  // Node can silently ignore a missing file when other test paths match.
  for (const file of suites) {
    if (!existsSync(path.join(root,file))) throw new Error('Missing prebuild suite: '+file);
  }
  console.log('Prebuild checks:',suites.join(' '));
  // Running concurrent browser fixtures can starve background popup and
  // download timers. Keep the production deadlines in these tests.
  run('--test','--test-concurrency=1',...suites);
} finally {
  rmSync(state,{recursive:true,force:true,maxRetries:5});
}
