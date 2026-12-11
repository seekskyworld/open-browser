import assert from 'node:assert/strict';
import { copyFile, mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { releasePaths } from './desktop/macos-archive.mjs';
import { nestedCodePaths } from './desktop/sign.mjs';

test('release paths accept flags before the app and reject missing or duplicate arguments', () => {
  const app = path.resolve('App With Spaces.app'), zip = path.resolve('A.zip'), dmg = path.resolve('A.dmg');
  assert.deepEqual(releasePaths(['--zip', zip, app, '--dmg', dmg], { verify: true }), { app, zip, dmg });
  for (const args of [[app, app], ['--zip', '--dmg', dmg], ['--dmg']]) assert.throws(() => releasePaths(args));
});

test('signing discovers nested thin and universal binaries, skipping class files and symlinks', {
  skip: process.platform !== 'darwin',
}, async () => {
  const fixture = await mkdtemp(path.join(tmpdir(), 'open-browser-sign-scan-'));
  try {
    const nested = path.join(fixture, 'A Helper.app');
    await mkdir(nested);
    const universal = path.join(nested, 'executable');
    await copyFile('/usr/bin/true', universal);
    const thin = path.join(fixture, 'thin\nexecutable');
    await writeFile(thin, Buffer.from('cffaedfe000000000000000000000000', 'hex'));
    await writeFile(path.join(fixture, 'Foo.class'), Buffer.from('cafebabe0000003d0001000000000000', 'hex'));
    await writeFile(path.join(fixture, 'empty'), '');
    await symlink(thin, path.join(fixture, 'alias'));
    assert.deepEqual(nestedCodePaths(fixture), [universal, thin, nested]);
  } finally {
    await rm(fixture, { recursive: true, force: true });
  }
});
