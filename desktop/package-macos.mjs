#!/usr/bin/env node
import { checkMacBundle } from '../runtime.mjs';
import { t } from '../i18n.mjs';

import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { root, writeChecksum } from './package-assets.mjs';
import { createDmg, createZip, run } from './macos-archive.mjs';

const packageInfo = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'));
const output = path.join(root, 'dist');

function option(name, fallback) {
  const index = process.argv.indexOf(name);
  return index >= 0 ? process.argv[index + 1] : fallback;
}

const arch = option('--arch', process.arch);
const format = option('--format', 'both');
if (!['arm64', 'x64'].includes(arch)) throw new Error(t('--arch must be arm64 or x64'));
if (!['dmg', 'zip', 'both'].includes(format)) throw new Error(t('--format must be dmg, zip or both'));
if (process.platform !== 'darwin') throw new Error(t('macOS packages must be created on macOS'));

const appName = arch === 'x64' ? 'open-browser-x64.app' : 'open-browser.app';
const app = path.join(output, appName);
const baseName = `open-browser-macos-${arch}`;
const packagePath = kind => path.join(output, `${baseName}.${kind}`);

await checkMacBundle(app,arch,'stable');
run('/usr/bin/codesign', ['--verify', '--strict', '--deep', app]);
if (format === 'zip' || format === 'both') {
  const zip = packagePath('zip');
  createZip(app, zip);
  await writeChecksum(zip);
  console.log(zip);
}

if (format === 'dmg' || format === 'both') {
  const dmg = packagePath('dmg');
  await createDmg(app, dmg, `open-browser ${packageInfo.version}`);
  await writeChecksum(dmg);
  console.log(dmg);
}
