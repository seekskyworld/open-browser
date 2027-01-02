import { t } from '../i18n.mjs';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { cp, chmod, copyFile, mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { copyApplication, fileSha256, root } from './package-assets.mjs';
import { chromiumBuild } from '../chromium-metadata.mjs';
import { prepareEngine } from './build-engine.mjs';
import { checkEngine } from '../runtime.mjs';
import { buildProfile } from '../build-profile.mjs';

const platforms = {
  'linux-x64': { node: 'linux-x64.tar.xz',
    nodeHash: 'cdeb8670a0c81f51b4dc4ac61919f9b1ad917b304bf8221eb939570663d240f8' },
  'win32-x64': { node: 'win-x64.zip',
    nodeHash: '4a191082e9706866830379d577d2cc8a50c776fcd9436a8d061b063ed0d9a0e3' },
};
const platform = (process.argv[2]?.startsWith('--') ? undefined : process.argv[2]) || process.platform + '-' + process.arch;
const spec = platforms[platform];
if (!spec) throw new Error(t('Use node desktop/build-portable.mjs linux-x64 or win32-x64'));
const source = await prepareEngine(platform);
if (platform !== process.platform+'-'+process.arch) await prepareEngine();
await import('./prebuild.mjs');
const nodeVersion = '22.23.5';
const cache = path.join(root, '.open-browser', 'build-cache', 'portable');
const output = path.join(root, 'dist');
await mkdir(cache, { recursive: true });
await mkdir(output, { recursive: true });
const python = process.platform === 'win32' ? 'python' : 'python3';
const pythonArchive = (...args) => execFileSync(python, [path.join(root, 'desktop/portable-archive.py'), ...args], { stdio: 'inherit' });

async function cached(name, url, sum) {
  const file = path.join(cache, name);
  if (await fileSha256(file).catch(() => '') === sum) return file;
  const tmp = file + '.' + randomUUID();
  try {
    execFileSync(process.platform === 'win32' ? 'curl.exe' : 'curl', ['--fail', '--location', '--retry', '2', '--output', tmp, url], { stdio: 'inherit' });
    if (await fileSha256(tmp) !== sum) throw new Error('SHA-256 mismatch: ' + name);
    await rename(tmp, file);
    return file;
  } finally { await rm(tmp, { force: true }); }
}
const nodeName = 'node-v' + nodeVersion + '-' + spec.node;
const nodeArchive = await cached(nodeName, 'https://nodejs.org/dist/v' + nodeVersion + '/' + nodeName, spec.nodeHash);
const chromium = chromiumBuild(...platform.split('-'));
const staging = await mkdtemp(path.join(output, '.open-browser-portable-'));
const folder = 'open-browser-' + platform;
const bundle = path.join(staging, folder), app = path.join(bundle, 'app'), node = path.join(bundle, 'node');
const windows = platform === 'win32-x64';
try {
  await copyApplication(app);
  await mkdir(node);
  if (windows) {
    pythonArchive('extract', nodeArchive, staging);
    const upstream = path.join(staging, 'node-v' + nodeVersion + '-win-x64');
    for (const file of ['node.exe', 'LICENSE']) await copyFile(path.join(upstream, file), path.join(node, file));
  } else {
    const prefix = 'node-v' + nodeVersion + '-linux-x64';
    execFileSync('tar', ['-xf', nodeArchive, '-C', node, '--strip-components', '1', prefix + '/bin/node', prefix + '/LICENSE']);
  }
  const engine = path.join(app, '.open-browser', 'engine');
  await mkdir(engine, { recursive: true });
  await writeFile(path.join(app,'.open-browser-build-profile'),buildProfile+'\n');
  await cp(path.dirname(source),path.join(engine,chromium.directory),{recursive:true});
  execFileSync(python, [path.join(root, 'desktop/brand-locales.py'), path.join(engine, chromium.directory)], {stdio:'inherit'});
  if (windows) {
    const { brandWindowsIcons } = await import('./brand-windows-icons.mjs');
    const staged = path.join(engine, chromium.directory);
    await brandWindowsIcons(staged);
    await copyFile(path.join(root, 'desktop/icons/open-browser.ico'), path.join(bundle, 'open-browser.ico'));
    await copyFile(path.join(root, 'desktop/create-shortcut.ps1'), path.join(bundle, 'create-shortcut.ps1'));
    await copyFile(path.join(root, 'desktop/windows-launcher.cs'), path.join(bundle, 'windows-launcher.cs'));
    await writeFile(path.join(bundle, 'open-browser.cmd'), '@echo off\r\nset "OPEN_BROWSER_NATIVE_CDP=1"\r\nset "OPEN_BROWSER_NATIVE_LIFECYCLE=1"\r\n"%~dp0node\\node.exe" "%~dp0app\\service.mjs" --chromium %*\r\n');
  } else {
    await copyFile(path.join(root, 'desktop/install-menu-entry.mjs'), path.join(bundle, 'install-menu-entry.mjs'));
    await copyFile(path.join(app, 'browser-extension/icons/open-browser-48.png'),
      path.join(engine, chromium.directory, 'product_logo_48.png'));
    const launcher = path.join(bundle, 'open-browser');
    await writeFile(launcher, '#!/bin/sh\nset -eu\nbase=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)\n: "${OPEN_BROWSER_NATIVE_CDP:=1}"\n: "${OPEN_BROWSER_NATIVE_LIFECYCLE:=1}"\nexport OPEN_BROWSER_NATIVE_CDP OPEN_BROWSER_NATIVE_LIFECYCLE\nexec "$base/node/bin/node" "$base/app/service.mjs" --chromium "$@"\n');
    await chmod(launcher, 0o755);
  }
  await checkEngine(engine,{platform:platform.split('-')[0],arch:'x64',seal:true});
  await copyFile(path.join(root, 'Docs/desktop-packages.md'), path.join(bundle, 'README.md'));
  await copyFile(path.join(root, 'Docs/跨平台试用与发行.md'), path.join(bundle, 'README.zh-CN.md'));
  await copyFile(path.join(root, 'desktop/smoke-portable.mjs'), path.join(bundle, 'verify.mjs'));
  const name = folder + (windows ? '.zip' : '.tar.gz'), archive = path.join(staging, name);
  if (windows) pythonArchive('pack', bundle, archive);
  else execFileSync('tar', ['--no-xattrs', '-czf', archive, '-C', staging, folder], { env: { ...process.env, COPYFILE_DISABLE: '1' } });
  const hash = await fileSha256(archive);
  await rename(archive, path.join(output, name));
  await writeFile(path.join(output, name + '.sha256'), hash + '  ' + name + '\n');
  console.log(path.join(output, name), hash);
} finally { await rm(staging, { recursive: true, force: true }); }
