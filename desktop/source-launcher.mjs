// Only macOS Stable source launches reuse this build. Engine and Keychain
// validation still runs independently on every launch, including cache hits.
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import {chmodSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync,
  readlinkSync, realpathSync, renameSync, rmSync, writeFileSync} from 'node:fs';
import {release} from 'node:os';
import path from 'node:path';

function inputs(root) {
  const hash = createHash('sha256');
  hash.update(JSON.stringify([process.arch,process.version,release()]));
  function visit(dir) {
    for (const name of readdirSync(path.join(root,dir)).sort()) {
      if (name === '.DS_Store') continue;
      if (!dir && !name.endsWith('.mjs') && !['package.json','package-lock.json',
        'desktop','browser-extension','studio','skills','node_modules'].includes(name)) continue;
      const relative = path.join(dir,name);
      const file = path.join(root,relative);
      const stat = lstatSync(file);
      if (stat.isDirectory()) { visit(relative); continue; }
      if (!stat.isFile() && !stat.isSymbolicLink()) throw new Error('Unexpected build input: '+relative);
      const data = stat.isSymbolicLink() ? Buffer.from(readlinkSync(file)) : readFileSync(file);
      hash.update(JSON.stringify([relative,stat.mode,data.length])).update(data);
    }
  }
  visit('');
  return hash.digest('hex');
}

function digest(file) {
  return createHash('sha256').update(readFileSync(file)).digest('hex');
}

function owned(file, directory = false) {
  const stat = lstatSync(file);
  return (directory ? stat.isDirectory() : stat.isFile()) &&
    stat.uid === process.getuid() && !(stat.mode & 0o022);
}

export function compileSourceLauncher(root, output) {
  const arch = process.arch === 'x64' ? 'x86_64' : process.arch;
  execFileSync('xcrun',['clang','-arch',arch,'-DOB_SOURCE','-fobjc-arc','-O2','-framework','AppKit',
    '-framework','CoreGraphics','desktop/Launcher.m','desktop/OBControlBar.m','-o',output],
    {cwd:root,stdio:'inherit'});
  execFileSync('/usr/bin/codesign',['--force','--sign','-',output]);
  execFileSync('/usr/bin/codesign',['--verify','--strict',output]);
}

export async function prepareSourceLauncher(root, {prebuild, force = false, build = compileSourceLauncher}) {
  root = realpathSync(root);
  const dir = path.join(root,'.open-browser','build-cache','source-stable-'+process.arch);
  mkdirSync(dir,{recursive:true,mode:0o700});
  if (!owned(dir,true) || realpathSync(dir) !== path.resolve(dir))
    throw new Error('Invalid source launcher cache directory');
  const launcher = path.join(dir,'open-browser-source');
  const receipt = path.join(dir,'build.json');
  const source = inputs(root);
  if (!force) {
    try {
      if (owned(receipt) && owned(launcher) && (lstatSync(launcher).mode & 0o100)) {
        const saved = JSON.parse(readFileSync(receipt,'utf8'));
        if (saved.source === source && saved.binary === digest(launcher)) return launcher;
      }
    } catch (error) {
      if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error;
    }
  }
  await prebuild();
  const stage = mkdtempSync(path.join(dir,'build-'));
  try {
    const output = path.join(stage,'open-browser-source');
    build(root,output);
    chmodSync(output,0o700);
    if (source !== inputs(root)) throw new Error('Source changed during prebuild. Run again.');
    const record = path.join(stage,'build.json');
    writeFileSync(record,JSON.stringify({source,binary:digest(output)})+'\n',{mode:0o600});
    renameSync(output,launcher);
    renameSync(record,receipt);
    return launcher;
  } finally { rmSync(stage,{recursive:true,force:true}); }
}
