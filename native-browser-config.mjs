import manifest from './browser-extension/manifest.json' with {type:'json'};
import { execFile } from 'node:child_process';
import { copyFile, link, lstat, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { buildProfile, stableSourceBuild } from './build-profile.mjs';
import { stateDir } from './paths.mjs';
import { checkMacBundle, engineExecutable, installedSourceApp, legacyDevExecutable, localStable, testingMacEngine as testing } from './runtime.mjs';
import { verifyLocalMac } from './local-mac.mjs';

const run = promisify(execFile);
const extensionDir = fileURLToPath(new URL('./browser-extension', import.meta.url));
const mac = process.platform === 'darwin';
const isDevelopmentBuild = buildProfile === 'dev';
const defaultProfile = path.join(stateDir, mac ? 'open-browser-profile-v2' : 'open-browser-profile');
export const extensionId = 'ehmdmliolflappfnmopemgojhbiilmpl';

export const workerUrl = 'chrome-extension://' + extensionId + '/' + manifest.background.service_worker;
export const persistentProfile = defaultProfile;
export const persistentExtensionDir = extensionDir;
// Chromium can disable the new-tab provider when the user restores defaults.
// Keep it separate from the workspace extension and its control permissions.
// Keep the acknowledged Console at the same unpacked location when switching
// between the installed Mac app and a source service using its Stable profile.
const consoleDir = stableSourceBuild && installedSourceApp
  ? installedSourceApp.consoleDir
  : path.join(extensionDir, 'console');
export const persistentExtensionArgs = [
  '--load-extension=' + [extensionDir, consoleDir].join(','),
  '--open-browser-workspace-extension=' + extensionId,
];

// Publish the keychain choice atomically with a new desktop profile. Switching an
// existing profile between Chromium's two providers can invalidate its cookies.
const keychainMarker = '.open-browser-keychain';
export async function macKeychainArgs(profileDir) {
  if (!mac) return [];
  if (profileDir) {
    const mode = await readFile(path.join(profileDir, keychainMarker), 'utf8').catch(error => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (mode === 'system\n') {
      if (localStable) throw new Error('This profile uses the system Keychain. Start it with the Developer ID signed build.');
      return [];
    }
    if (mode !== null) throw new Error('Invalid Open Browser keychain mode');
  }
  // Temporary instances and unmarked profiles retain the previous native host mode.
  return ['--use-mock-keychain', '--password-store=basic'];
}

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
    if (localStable) await macKeychainArgs(profileDir);
    await normalizePreferences(profileDir);
    return;
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const staging = await mkdtemp(path.join(stateDir, '.open-browser-profile-v2-'));
  try {
    await seedProfile(staging);
    // Only Developer ID builds have a stable identity for Keychain access.
    if (!testing && !localStable) await writeFile(path.join(staging, keychainMarker), 'system\n', {flag:'wx', mode:0o600});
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
  preferences.ack_existing_ntp_extensions ??= true;
  const temporary = file + '.' + randomUUID();
  await writeFile(temporary, JSON.stringify(preferences), {flag:'wx', mode:0o600});
  await rename(temporary, file);
}

async function macPersistentEngine() {
  const here = fileURLToPath(new URL('./', import.meta.url));
  const appCode = path.join('Contents', 'Resources', 'app');
  const bundled = path.normalize(here).endsWith(path.sep + appCode + path.sep);
  if (!bundled && testing)
    return engineExecutable();
  if (localStable) {
    await macKeychainArgs(defaultProfile);
    const executable = await checkMacBundle(localStable.app);
    await verifyLocalMac(localStable, executable);
    return executable;
  }
  const devEngine = isDevelopmentBuild && !installedSourceApp;
  const outer = installedSourceApp?.app ?? (bundled ? path.resolve(here, '../../..') : path.join(here, 'dist', isDevelopmentBuild ? 'open-browser-dev.app' : process.arch === 'x64' ? 'open-browser-x64.app' : 'open-browser.app'));
  try {
    if (installedSourceApp) await run('/usr/bin/codesign', ['--verify', '--strict', outer]);
    const executable = await legacyDevExecutable() ?? await checkMacBundle(outer, process.arch, devEngine ? 'dev' : 'stable');
    const { stderr } = await run('/usr/bin/codesign', ['-dv', '--verbose=2', outer]);
    const team = /^TeamIdentifier=([A-Z0-9]{10})$/m.exec(stderr)?.[1];
    if (installedSourceApp && team !== '82T9SX2M8C') throw new Error('Unexpected installed engine publisher');
    if (!team) throw new Error('Developer ID team required');
    const requirement = 'identifier "local.open-browser' + (devEngine ? '-dev' : '') + '.chromium" and anchor apple generic and ' +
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
