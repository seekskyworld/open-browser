import { t } from "../i18n.mjs";
import { execFileSync } from 'node:child_process';
import { copyFile, mkdir, mkdtemp, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { copyApplication, fileSha256, root } from './package-assets.mjs';
import { checkEngine } from '../runtime.mjs';
import { signCode, signBundle, signingIdentity, verifyUpgrade } from './sign.mjs';
import { isDevelopmentBuild } from '../build-profile.mjs';
import { chromiumBuild, chromiumVersion } from '../chromium-metadata.mjs';
import { prepareEngine } from './build-engine.mjs';
import { localMacPaths, localMacId, localMacDigest } from '../local-mac.mjs';

const local = process.argv.includes('--local');
if (local && isDevelopmentBuild) throw new Error('Local macOS builds require the stable profile');
const archOption = process.argv.findIndex(value => value === '--arch');
const requestedArch = archOption >= 0 ? process.argv[archOption + 1] : process.env.OPEN_BROWSER_TARGET_ARCH || process.arch;
const compilerArch = requestedArch === 'x64' ? 'x86_64' : requestedArch;
const sums = {
  arm64: 'e7131995759b61a0170b646010d2ad35a5d37b4cb0d471f3e8317eac6f742f3d',
  x64: 'c53383238206b9ae4db23c5d8a63645e2e753bec8ab51a49cc81939aa64e9422',
};
if (process.platform !== 'darwin' || !sums[requestedArch]) throw new Error(t("macOS builds require arm64 or x64."));
if (archOption >= 0 && !requestedArch) throw new Error(t("--arch requires arm64 or x64."));
if (requestedArch !== process.arch)
  throw new Error(t("This Node process is {0}. Build {1} on matching macOS hardware, with x64 Node under Rosetta, or on an x64 CI runner.", process.arch, requestedArch));
process.env.OPEN_BROWSER_TARGET_ARCH = requestedArch;
const engineSource = await prepareEngine();
const prebuild = async () => { await import('./prebuild.mjs'); };
if (isDevelopmentBuild) await prebuild();
else {
  const {prepareSourceLauncher} = await import('./source-launcher.mjs');
  await prepareSourceLauncher(root,{prebuild,force:true});
}
const identity = local ? '-' : signingIdentity();
if (local) process.env.OPEN_BROWSER_CODESIGN_TIMESTAMP = 'none';
const build = chromiumBuild(process.platform, requestedArch);
const out = path.join(root, 'dist');
const cache = path.join(root, '.open-browser', 'build-cache');
await mkdir(out, { recursive: true });
await mkdir(cache, { recursive: true });
const filename = 'node-v22.23.5-darwin-' + requestedArch + '.tar.gz';
const archive = path.join(cache, filename);
if ((await fileSha256(archive).catch(() => '')) !== sums[requestedArch]) {
  const temp = archive + '.' + process.pid;
  execFileSync('curl', ['--fail', '--location', '--retry', '2', '--output', temp,
    'https://nodejs.org/dist/v22.23.5/' + filename], { stdio: 'inherit' });
  if (await fileSha256(temp) !== sums[requestedArch]) throw new Error(t('Node archive integrity check failed'));
  await rename(temp, archive);
}

const staging = await mkdtemp(path.join(out, '.open-browser-build-'));
const bundle = path.join(staging, 'open-browser.app');
const contents = path.join(bundle, 'Contents');
const resources = path.join(contents, 'Resources');
const app = path.join(resources, 'app');
const copyTree = (a, b) => execFileSync('ditto', ['--noqtn', '--noextattr', a, b]);
try {
  await mkdir(path.join(contents, 'MacOS'), { recursive: true });
  await mkdir(app, { recursive: true });
  const node = path.join(resources, 'node');
  await mkdir(node);
  const prefix = filename.slice(0, -7);
  execFileSync('tar', ['-xzf', archive, '-C', node, '--strip-components', '1',
    prefix + '/bin/node', prefix + '/LICENSE']);
  await copyFile(path.join(root, 'desktop/Info.plist'), path.join(contents, 'Info.plist'));
  if (local) {
    const outerInfo = path.join(contents, 'Info.plist');
    execFileSync('plutil', ['-replace', 'CFBundleIdentifier', '-string', localMacId, outerInfo]);
    execFileSync('plutil', ['-replace', 'CFBundleDisplayName', '-string', 'open-browser Local', outerInfo]);
    await writeFile(path.join(app, '.open-browser-local-stable'), 'local\n');
  } else if (isDevelopmentBuild) {
    const outerInfo = path.join(contents, 'Info.plist');
    execFileSync('plutil', ['-replace', 'CFBundleIdentifier', '-string', 'local.open-browser.desktop-dev', outerInfo]);
    execFileSync('plutil', ['-replace', 'CFBundleName', '-string', 'open-browser Dev', outerInfo]);
    execFileSync('plutil', ['-replace', 'CFBundleDisplayName', '-string', 'open-browser Dev', outerInfo]);
  }
  execFileSync('xcrun', ['clang', '-arch', compilerArch, '-fobjc-arc', '-O2', '-framework', 'AppKit', '-framework', 'CoreGraphics',
    path.join(root, 'desktop/Launcher.m'), path.join(root, 'desktop/OBControlBar.m'),
    '-o', path.join(contents, 'MacOS/open-browser')], { stdio: 'inherit' });
  await copyFile(path.join(root, 'desktop/icons/open-browser.icns'), path.join(resources, 'open-browser.icns'));
  for (const lang of ['en', 'zh-Hans']) {
    const folder = lang + '.lproj';
    await mkdir(path.join(resources, folder));
    await copyFile(path.join(root, 'desktop', folder, 'Localizable.strings'), path.join(resources, folder, 'Localizable.strings'));
  }
  await copyApplication(app);
  await writeFile(path.join(app, '.open-browser-build-profile'), (isDevelopmentBuild ? 'dev' : 'stable') + '\n');
  const engine = path.join(app, '.open-browser', 'engine');
  await mkdir(engine, { recursive: true });
  const packagedDirectory = path.join(engine, build.directory);
  await mkdir(packagedDirectory, {recursive:true});
  const originalBundle = path.join(packagedDirectory, 'Chromium.app');
  copyTree(path.resolve(engineSource, '../../..'), originalBundle);
  // Brand the packaged browser, which owns the visible window and Dock entry.
  const browserName = isDevelopmentBuild ? 'open-browser-dev.app' : 'open-browser.app';
  const browserBundle = path.join(path.dirname(originalBundle), browserName);
  await rename(originalBundle, browserBundle);
  const binary = path.join(browserBundle, 'Contents/MacOS/open-browser');
  await rename(path.join(path.dirname(binary), path.basename(engineSource)), binary);
  const plist = path.join(browserBundle, 'Contents/Info.plist');
  for (const key of ['CFBundleName', 'CFBundleDisplayName', 'CFBundleExecutable'])
    execFileSync('plutil', ['-replace', key, '-string', 'open-browser', plist]);
  execFileSync('plutil', ['-replace', 'CFBundleIdentifier', '-string', isDevelopmentBuild ? 'local.open-browser-dev.chromium' : 'local.open-browser.chromium', plist]);
  execFileSync('python3', [path.join(root, 'desktop/brand-locales.py'), browserBundle], { stdio: 'inherit' });
  {
    const framework = path.join(browserBundle, 'Contents/Frameworks/Chromium Framework.framework/Versions',
      chromiumVersion, 'Chromium Framework');
    const original = path.join(path.resolve(engineSource, '../../..'), path.relative(browserBundle, framework));
    if (await fileSha256(framework) !== await fileSha256(original))
      throw new Error('The staged framework differs from the local Chromium build.');
    execFileSync('xcrun', ['lipo', '-verify_arch', compilerArch, framework]);
    execFileSync('python3', [path.join(root, 'desktop/brand-keychain.py'), browserBundle]);
  }
  execFileSync('python3', [path.join(root, 'desktop/brand-macos-icons.py'), browserBundle], { stdio: 'inherit' });
  signCode(path.join(resources,'node/bin/node'),identity);
  signBundle(browserBundle, identity, true);
  // Seal after nested signing. Re-signing the framework would invalidate its digest.
  await checkEngine(engine,{branded:true,seal:true});
  signCode(bundle,identity);
  execFileSync('/usr/bin/codesign',['--verify','--strict','--deep',bundle],{stdio:'inherit'});
  await checkEngine(engine,{branded:true});
  const outputName = isDevelopmentBuild ? 'open-browser-dev.app' : requestedArch === 'arm64' ? 'open-browser.app' : 'open-browser-x64.app';
  const localPaths = localMacPaths(root, requestedArch);
  const target = local ? localPaths.app : path.join(out, outputName);
  const receipt = path.join(staging, 'local.sha256');
  if (local) await writeFile(receipt, await localMacDigest(bundle) + '\n', {mode:0o600});
  const priorEngine = path.join(target, 'Contents/Resources/app/.open-browser/engine');
  // Local builds never participate in Developer ID / Keychain upgrades.
  const entries = local ? [] : await readdir(priorEngine).catch(e => { if (e.code === 'ENOENT') return []; throw e; });
  for (const entry of entries.filter(name => /^engine-.*-darwin-(arm64|x64)\.json$/.test(name))) {
    const prior = JSON.parse(await readFile(path.join(priorEngine, entry), 'utf8'));
    if (prior.profileVersion !== 2) continue;
    const previousBrowser = path.resolve(priorEngine, prior.executable, '../../..');
    if (!previousBrowser.startsWith(priorEngine + path.sep) || !['open-browser.app', 'open-browser-x64.app', 'open-browser-dev.app'].includes(path.basename(previousBrowser)))
      throw new Error(t("Invalid previous Chromium path."));
    verifyUpgrade(previousBrowser, browserBundle);
  }
  const old = path.join(staging, 'previous.app');
  try { await rename(target, old); } catch (e) { if (e.code !== 'ENOENT') throw e; }
  try {
    await rename(bundle, target);
    if (local) {
      try { await rename(receipt, localPaths.receipt); }
      catch (error) { await rename(target, bundle); throw error; }
    }
  }
  catch (e) { await rename(old, target).catch(() => {}); throw e; }
  console.log(target);
} finally {
  await rm(staging, { recursive: true, force: true });
}
