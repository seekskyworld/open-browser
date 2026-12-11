import { execFile } from 'node:child_process';
import { copyFile, link, lstat, mkdir, mkdtemp, readFile, realpath, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { buildProfile } from './build-profile.mjs';
import { stateDir } from './paths.mjs';
import { engineExecutable } from './runtime.mjs';

const run = promisify(execFile);
const extensionDir = fileURLToPath(new URL('./browser-extension', import.meta.url));
const mac = process.platform === 'darwin';
const isDevelopmentBuild = buildProfile === 'dev';
const defaultProfile = path.join(stateDir, mac ? 'open-browser-profile-v2' : 'open-browser-profile');
const extensionId = 'ehmdmliolflappfnmopemgojhbiilmpl';

export const persistentProfile = defaultProfile;
export const persistentExtensionDir = extensionDir;

async function copyLegacyBookmarks(destination) {
  const legacy = path.join(stateDir, 'open-browser-profile', 'Default', 'Bookmarks');
  try { await copyFile(legacy, path.join(destination, 'Default', 'Bookmarks')); }
  catch (error) { if (error.code !== 'ENOENT') throw error; }
}

async function seedProfile(profileDir) {
  const directory = path.join(profileDir, 'Default');
  await mkdir(directory, {recursive: true, mode: 0o700});
  const temporary = path.join(directory, 'open-browser-preferences-' + randomUUID());
  const defaults = {ack_existing_ntp_extensions:true, vertical_tabs:{enabled:true}, bookmark_bar:{show_tab_groups:false},
    extensions:{pinned_extensions:[extensionId]}, autofill:{enabled:false, profile_enabled:false},
    credentials_enable_service:false, profile:{password_manager_enabled:false}, signin:{allowed:false}, sync:{disabled:true}};
  await writeFile(temporary, JSON.stringify(defaults), {flag:'wx', mode:0o600});
  try { await link(temporary, path.join(directory, 'Preferences')); }
  catch (error) { if (error.code !== 'EEXIST') throw error; }
  finally { await rm(temporary, {force:true}); }
}

export async function preparePersistentProfile(profileDir = defaultProfile) {
  if (!mac || path.resolve(profileDir) !== defaultProfile) {
    await seedProfile(profileDir);
    await normalizePreferences(profileDir);
    return;
  }
  await mkdir(stateDir, {recursive:true, mode:0o700});
  try {
    if (!(await lstat(profileDir)).isDirectory()) throw new Error('Invalid Open Browser profile directory');
    await normalizePreferences(profileDir);
    return;
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const staging = await mkdtemp(path.join(stateDir, '.open-browser-profile-v2-'));
  try {
    await seedProfile(staging);
    await copyLegacyBookmarks(staging);
    try { await rename(staging, profileDir); }
    catch (error) { if (!['EEXIST','ENOTEMPTY'].includes(error.code)) throw error; }
  } finally { await rm(staging, {recursive:true, force:true}); }
  await normalizePreferences(profileDir);
}

async function normalizePreferences(profileDir) {
  const file = path.join(profileDir, 'Default', 'Preferences');
  const raw = await readFile(file, 'utf8').catch(() => '{}');
  let preferences;
  try { preferences = JSON.parse(raw); } catch { preferences = {}; }
  preferences.bookmark_bar = {...preferences.bookmark_bar, show_tab_groups: false};
  const temporary = file + '.' + randomUUID();
  await writeFile(temporary, JSON.stringify(preferences), {flag:'wx', mode:0o600});
  await rename(temporary, file);
}

async function macPersistentEngine() {
  const here = fileURLToPath(new URL('./', import.meta.url));
  const appCode = path.join('Contents', 'Resources', 'app');
  const bundled = path.normalize(here).endsWith(path.sep + appCode + path.sep);
  const outer = bundled ? path.resolve(here, '../../..') : path.join(here, 'dist', isDevelopmentBuild ? 'open-browser-dev.app' : process.arch === 'x64' ? 'open-browser-x64.app' : 'open-browser.app');
  try {
    const engineDir = await realpath(path.join(outer, appCode, '.open-browser', 'engine'));
    const names = (await readdir(engineDir)).filter(name => name.startsWith('engine-') && name.endsWith(`-darwin-${process.arch}.json`));
    if (names.length !== 1) throw new Error('ambiguous engine manifest');
    const manifest = JSON.parse(await readFile(path.join(engineDir, names[0]), 'utf8'));
    if (manifest.profileVersion !== 2) throw new Error('v2 engine manifest required');
    const executable = await realpath(path.resolve(engineDir, manifest.executable));
    const relative = path.relative(engineDir, executable);
    const appName = isDevelopmentBuild ? 'open-browser-dev.app' : 'open-browser.app';
    if (relative.startsWith('..' + path.sep) || path.isAbsolute(relative) ||
        !relative.endsWith('/' + appName + '/Contents/MacOS/' + appName.slice(0, -4))) throw new Error('invalid branded engine path');
    const { stderr } = await run('/usr/bin/codesign', ['-dv', '--verbose=2', outer]);
    const team = /^TeamIdentifier=([A-Z0-9]{10})$/m.exec(stderr)?.[1];
    if (!team) throw new Error('Developer ID team required');
    const requirement = 'identifier "local.open-browser' + (isDevelopmentBuild ? '-dev' : '') + '.chromium" and anchor apple generic and ' +
      'certificate 1[field.1.2.840.113635.100.6.2.6] exists and ' +
      'certificate leaf[field.1.2.840.113635.100.6.1.13] exists and certificate leaf[subject.OU] = "' + team + '"';
    await run('/usr/bin/codesign', ['--verify', '-R=' + requirement, path.resolve(executable, '../../..')]);
    return executable;
  } catch (cause) {
    throw new Error('Persistent browsing on macOS requires a signed Open Browser v2 engine.', {cause});
  }
}

export function persistentEngineExecutable() {
  return mac ? macPersistentEngine() : engineExecutable();
}
