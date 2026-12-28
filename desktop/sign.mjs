import { t } from "../i18n.mjs";
import { execFileSync } from 'node:child_process';
import { closeSync, openSync, readSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const entitlements = process.env.OPEN_BROWSER_MACOS_ENTITLEMENTS ||
  fileURLToPath(new URL('./macos-entitlements.plist', import.meta.url));

// Mach-O and fat binaries can have either byte order and 32- or 64-bit headers.
const machHeaders = new Set([0xfeedface, 0xcefaedfe, 0xfeedfacf, 0xcffaedfe]);
const fatHeaders = new Set([0xcafebabe, 0xbebafeca, 0xcafebabf, 0xbfbafeca]);

export function nestedCodePaths(bundle) {
  const files = execFileSync('/usr/bin/find', [bundle, '-type', 'f', '-print0'], { maxBuffer: Infinity });
  const candidates = files.toString('utf8').split('\0').filter(Boolean);
  const header = Buffer.alloc(4);
  const machO = candidates.filter(file => {
    let fd;
    try {
      fd = openSync(file, 'r');
      if (readSync(fd, header, 0, 4, 0) !== 4) return false;
      const magic = header.readUInt32BE();
      if (machHeaders.has(magic)) return true;
      // A Java class, for example, shares the magic of a universal binary.
      return fatHeaders.has(magic) && execFileSync('/usr/bin/file', ['-b', file], { encoding: 'utf8' }).includes('Mach-O');
    } catch {
      return false;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  });
  const bundles = new Set();
  for (const file of machO) {
    let current = file;
    while (current.startsWith(bundle + '/') && current !== bundle) {
      if (/\.(app|framework|xpc|bundle)$/.test(current)) bundles.add(current);
      current = current.slice(0, current.lastIndexOf('/'));
    }
  }
  return [
    ...machO.sort((a, b) => b.length - a.length),
    ...[...bundles].sort((a, b) => b.length - a.length),
  ];
}

export function signCode(path, identity, preserveEntitlements = false) {
  const timestamp = process.env.OPEN_BROWSER_CODESIGN_TIMESTAMP === 'none'
    ? '--timestamp=none'
    : '--timestamp';
  const args = ['--force', timestamp, '--options', 'runtime', '--entitlements', entitlements, '--sign', identity];
  if (preserveEntitlements) args.push('--preserve-metadata=entitlements');
  for (let attempt = 0; ; attempt += 1) {
    try {
      execFileSync('/usr/bin/codesign', [...args, path], { stdio: 'inherit' });
      return;
    } catch (error) {
      if (timestamp === '--timestamp=none' || attempt >= 2) throw error;
      execFileSync('/bin/sleep', ['1']);
    }
  }
}

function signDeep(bundle, identity, preserveEntitlements = false) {
  const timestamp = process.env.OPEN_BROWSER_CODESIGN_TIMESTAMP === 'none'
    ? '--timestamp=none'
    : '--timestamp';
  const args = ['--deep', '--force', timestamp, '--options', 'runtime', '--entitlements', entitlements, '--sign', identity];
  if (preserveEntitlements) args.push('--preserve-metadata=entitlements');
  execFileSync('/usr/bin/codesign', [...args, bundle], { stdio: 'inherit' });
}

export function signingIdentity(requested = process.env.OPEN_BROWSER_SIGN_IDENTITY || process.env.APPLE_SIGNING_IDENTITY) {
  const listing = execFileSync('/usr/bin/security', ['find-identity', '-v', '-p', 'codesigning'], { encoding: 'utf8' });
  const identities = [...listing.matchAll(/^\s*\d+\) ([0-9A-F]{40}) "([^"]+)"\s*$/gm)];
  const matches = identities.filter(([, hash, name]) => name.startsWith('Developer ID Application:') &&
    (!requested || hash === requested.trim().toUpperCase() || name === requested.trim()));
  if (matches.length !== 1) throw new Error(
    t("Install a valid Developer ID Application certificate and its private key in the build keychain.") +
    t("List identities with security find-identity -v -p codesigning.") +
    t("If multiple Developer ID Application identities are available, set OPEN_BROWSER_SIGN_IDENTITY to the full certificate name or its 40-character SHA-1."));
  return matches[0][1];
}

export function signBundle(bundle, identity, nested = false) {
  try {
    for (const path of nestedCodePaths(bundle)) signCode(path, identity);
    signCode(bundle, identity, nested);
  } catch (error) {
    // Some Chromium x64 helper layouts reject an individual parent signature
    // until every nested code object is rewritten as one deep operation.
    signDeep(bundle, identity, nested);
  }
  execFileSync('/usr/bin/codesign', ['--verify', '--strict', '--deep', bundle], { stdio: 'inherit' });
}

export function verifyUpgrade(previous, candidate) {
  // Keychain ACLs use the requesting executable's designated requirement.
  // Validate each bundle against the other build, including certificate renewals
  // where the team and bundle identifier remain the same.
  for (const [origin, target] of [[previous, candidate], [candidate, previous]]) {
    const output = execFileSync('/usr/bin/codesign', ['-d', '-r-', origin], { encoding: 'utf8' });
    const line = output.split('\n').find(value => value.startsWith('designated => '));
    if (!line) throw new Error(t("Could not read the previous version's signing requirement."));
    const requirement = line.slice('designated => '.length);
    execFileSync('/usr/bin/codesign', ['--verify', '-R', '=' + requirement, target], { stdio: 'inherit' });
  }
}
