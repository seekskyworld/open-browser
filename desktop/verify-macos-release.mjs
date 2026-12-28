import { checkMacBundle } from '../runtime.mjs';
import { t } from "../i18n.mjs";
import { spawnSync } from 'node:child_process';
import { access, readFile } from 'node:fs/promises';
import { fileSha256 } from './package-assets.mjs';
import { assessRelease, releasePaths, run } from './macos-archive.mjs';

async function main() {
  if (process.argv.includes('--help') || process.argv.includes('-h')) {
    console.log(t("Usage: node desktop/verify-macos-release.mjs [app-path] [--zip zip-path] [--dmg dmg-path]"));
    return;
  }
  if (process.platform !== 'darwin') throw new Error(t("Run macOS release verification on a Mac."));
  const { app, zip, dmg } = releasePaths(process.argv.slice(2), { verify: true });
  await access(app);
  if (!app.endsWith('.app')) throw new Error(t("Select an .app bundle for verification."));
  await checkMacBundle(app,app.endsWith('-x64.app') ? 'x64' : 'arm64','stable');
  run('/usr/bin/codesign', ['--verify', '--strict', '--deep', '--verbose=2', app]);
  const details = spawnSync('/usr/bin/codesign', ['-d', '--verbose=4', app], { encoding: 'utf8' });
  if (details.status !== 0) throw new Error(details.stderr || t("Could not read the application signature."));
  const signatureDetails = details.stdout + details.stderr;
  if (!/CodeDirectory.*\bruntime\b/.test(signatureDetails))
    throw new Error(t("The application requires Hardened Runtime."));
  run('/usr/bin/xcrun', ['stapler', 'validate', app]);
  assessRelease(app);
  run('/usr/bin/codesign', ['--verify', '--strict', dmg]);
  run('/usr/bin/xcrun', ['stapler', 'validate', dmg]);
  assessRelease(dmg, true);
  for (const [kind, file] of [['ZIP', zip], ['DMG', dmg]]) {
    try {
      const checksumFile = file + '.sha256';
      const expected = (await readFile(checksumFile, 'utf8')).trim().split(/\s+/)[0];
      const actual = await fileSha256(file);
      if (expected !== actual) throw new Error(t("{0} SHA-256 mismatch: {1}", kind, file));
      console.log(`${file}\nSHA-256 ${actual}`);
    } catch (error) {
      if (error?.code === 'ENOENT') throw new Error(t("Missing notarized {0} or checksum: {1}", kind, file));
      throw error;
    }
  }
  console.log(t("macOS release verified: {0}", app));
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
