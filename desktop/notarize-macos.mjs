import { checkMacBundle } from '../runtime.mjs';
import { t } from "../i18n.mjs";
import { execFileSync } from 'node:child_process';
import { access } from 'node:fs/promises';
import path from 'node:path';
import { signingIdentity } from './sign.mjs';
import { writeChecksum } from './package-assets.mjs';
import { assessRelease, createDmg, createZip, releasePaths, run } from './macos-archive.mjs';

function usage() {
  console.log(t("Usage: node desktop/notarize-macos.mjs [app-path] [--zip zip-path] [--dmg dmg-path]\n\nSubmit the macOS app for notarization, staple its ticket and create the release ZIP and optional DMG. Set OPEN_BROWSER_NOTARY_PROFILE, use an App Store Connect API key, or use an Apple ID and app-specific password. Credentials are read from the environment or local keychain.\n"));
}

async function requirePath(target, label) {
  try {
    await access(target);
  } catch {
    throw new Error(t("{0} does not exist: {1}", label, target));
  }
}

function notaryCredentials() {
  const profile = process.env.OPEN_BROWSER_NOTARY_PROFILE;
  const key = process.env.OPEN_BROWSER_NOTARY_KEY || process.env.APPLE_API_KEY_PATH;
  const keyId = process.env.OPEN_BROWSER_NOTARY_KEY_ID || process.env.APPLE_API_KEY;
  const issuer = process.env.OPEN_BROWSER_NOTARY_ISSUER || process.env.APPLE_API_ISSUER;
  const appleId = process.env.OPEN_BROWSER_NOTARY_APPLE_ID || process.env.APPLE_ID;
  const teamId = process.env.OPEN_BROWSER_NOTARY_TEAM_ID || process.env.APPLE_TEAM_ID;
  const password = process.env.OPEN_BROWSER_NOTARY_PASSWORD || process.env.APPLE_PASSWORD;

  const hasApiKey = Boolean(key || keyId || issuer);
  const hasAppleId = Boolean(appleId || password);
  if (profile && (hasApiKey || hasAppleId || teamId))
    throw new Error(t("Use OPEN_BROWSER_NOTARY_PROFILE on its own."));
  if (hasApiKey && hasAppleId)
    throw new Error(t("Choose either API key or Apple ID notarization credentials."));
  if (profile) return ['--keychain-profile', profile];
  if (hasApiKey) {
    if (!key || !keyId) throw new Error(t("API key mode requires OPEN_BROWSER_NOTARY_KEY and OPEN_BROWSER_NOTARY_KEY_ID."));
    const args = ['--key', key, '--key-id', keyId];
    if (issuer) args.push('--issuer', issuer);
    return args;
  }
  if (!appleId && !teamId && !password) {
    throw new Error(t("Set OPEN_BROWSER_NOTARY_PROFILE, provide an API key, ") +
      t("or set OPEN_BROWSER_NOTARY_APPLE_ID, OPEN_BROWSER_NOTARY_TEAM_ID and an app-specific password."));
  }
  if (!appleId || !teamId) throw new Error(t("Apple ID mode requires OPEN_BROWSER_NOTARY_APPLE_ID and OPEN_BROWSER_NOTARY_TEAM_ID."));
  let resolvedPassword = password;
  if (!resolvedPassword) {
    const service = process.env.OPEN_BROWSER_NOTARY_PASSWORD_SERVICE || 'open-browser-notary';
    try {
      resolvedPassword = execFileSync('/usr/bin/security', [
        'find-generic-password', '-a', appleId, '-s', service, '-w'
      ], { encoding: 'utf8' }).trim();
    } catch {
      throw new Error(t("Store an app-specific password in keychain service {0} or set OPEN_BROWSER_NOTARY_PASSWORD.", service));
    }
  }
  if (!resolvedPassword) throw new Error(t("The app-specific password is empty."));
  return ['--apple-id', appleId, '--team-id', teamId, '--password', resolvedPassword];
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.includes('--help') || argv.includes('-h')) {
    usage();
    return;
  }
  if (process.platform !== 'darwin') throw new Error(t("Run macOS notarization on a Mac."));
  const parsed = releasePaths(argv);
  await requirePath(parsed.app, t("Application"));
  if (!parsed.app.endsWith('.app')) throw new Error(t("Select an .app bundle for notarization."));
  await checkMacBundle(parsed.app,parsed.app.endsWith('-x64.app') ? 'x64' : 'arm64','stable');
  run('/usr/bin/codesign', ['--verify', '--strict', '--deep', '--verbose=2', parsed.app]);

  const credentials = notaryCredentials();
  createZip(parsed.app, parsed.zip);
  function submitAndStaple(archive, target) {
    const args = ['notarytool', 'submit', archive, '--wait', '--output-format', 'json', ...credentials];
    if (process.env.OPEN_BROWSER_NOTARY_S3_ACCELERATION === '0') args.push('--no-s3-acceleration');
    let result;
    try {
      result = JSON.parse(execFileSync('/usr/bin/xcrun', args, { encoding: 'utf8', stdio:['ignore','pipe','pipe'] }));
    } catch {
      throw new Error(t("Apple notarization submission failed: ") + path.basename(archive));
    }
    console.log(path.basename(archive), result.id, result.status);
    if (result.status !== 'Accepted') throw new Error(t("Apple declined the notarization submission."));
    run('/usr/bin/xcrun', ['stapler', 'staple', target]);
    run('/usr/bin/xcrun', ['stapler', 'validate', target]);
  }
  submitAndStaple(parsed.zip, parsed.app);
  assessRelease(parsed.app);

  // The first archive is the notarization input. Recreate it after stapling so
  // the GitHub download contains the ticket and passes offline Gatekeeper checks.
  createZip(parsed.app, parsed.zip);
  const digest = await writeChecksum(parsed.zip);
  if (parsed.dmg) {
    await createDmg(parsed.app, parsed.dmg, `open-browser ${path.basename(parsed.app, '.app')}`);
    run('/usr/bin/codesign', ['--sign', signingIdentity(), '--timestamp', parsed.dmg]);
    submitAndStaple(parsed.dmg, parsed.dmg);
    assessRelease(parsed.dmg, true);
    const dmgDigest = await writeChecksum(parsed.dmg);
    console.log(`${parsed.dmg}\nSHA-256 ${dmgDigest}`);
  }
  console.log(`${parsed.zip}\nSHA-256 ${digest}`);
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
