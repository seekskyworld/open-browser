import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, rm, symlink } from 'node:fs/promises';
import path from 'node:path';
import { t } from '../i18n.mjs';
import { root } from './package-assets.mjs';

export function releasePaths(argv, { verify = false } = {}) {
  let app;
  const files = { zip: process.env.OPEN_BROWSER_NOTARY_ZIP, dmg: process.env.OPEN_BROWSER_NOTARY_DMG };
  for (let index = 0; index < argv.length; index++) {
    const arg = argv[index];
    if (arg === '--zip' || arg === '--dmg') {
      const value = argv[++index];
      if (!value || value.startsWith('--')) throw new Error(arg === '--zip'
        ? t('--zip requires a file path.') : t('--dmg requires a file path.'));
      files[arg.slice(2)] = value;
    } else if (arg.startsWith('--')) {
      throw new Error(t('Unknown argument: ') + arg);
    } else {
      if (app !== undefined) throw new Error(t('Specify a single application path.'));
      app = arg;
    }
  }
  app = path.resolve(app || process.env.OPEN_BROWSER_APP_PATH || path.join(root, 'dist/open-browser.app'));
  const arch = app.endsWith('-x64.app') ? 'x64' : app.endsWith('-arm64.app') ? 'arm64' :
    (verify && process.env.OPEN_BROWSER_TARGET_ARCH) || process.arch;
  const base = path.join(path.dirname(app), `open-browser-macos-${arch}`);
  return { app, zip: path.resolve(files.zip || base + '.zip'),
    dmg: files.dmg ? path.resolve(files.dmg) : verify ? base + '.dmg' : undefined };
}

export function run(command, args) {
  execFileSync(command, args, { stdio: 'inherit' });
}

export function createZip(app, zip) {
  run('/usr/bin/ditto', ['-c', '-k', '--keepParent', '--sequesterRsrc', app, zip]);
}

export async function createDmg(app, dmg, label) {
  const staging = await mkdtemp(path.join(path.dirname(dmg), '.open-browser-dmg-'));
  try {
    const contents = path.join(staging, 'contents');
    await mkdir(contents);
    run('/usr/bin/ditto', [app, path.join(contents, path.basename(app))]);
    await symlink('/Applications', path.join(contents, 'Applications'));
    run('/usr/bin/hdiutil', ['create', '-volname', label, '-srcfolder', contents, '-ov', '-format', 'UDZO', dmg]);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

export function assessRelease(file, dmg = false) {
  run('/usr/sbin/spctl', ['--assess', ...(dmg ? ['--type', 'open', '--context', 'context:primary-signature']
    : ['--type', 'execute']), '--verbose=4', file]);
}
