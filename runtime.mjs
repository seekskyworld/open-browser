import {createHash} from 'node:crypto';
import {createReadStream, existsSync} from 'node:fs';
import {readFile, realpath, stat, writeFile} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath, pathToFileURL} from 'node:url';
import {buildProfile} from './build-profile.mjs';
import {chromiumBuild, chromiumVersion} from './chromium-metadata.mjs';
import {patches} from './engine-patches.mjs';

const root = fileURLToPath(new URL('./',import.meta.url));
const bundled = existsSync(path.join(root,'.open-browser-build-profile'));
export const engineDir = path.join(root,'.open-browser','engine',bundled ? '' : buildProfile);
const checked = new Map();

async function fingerprint(file, marker, platform, arch) {
  const info = await stat(file,{bigint:true});
  const key = [info.dev,info.ino,info.size,info.mtimeNs,info.ctimeNs,marker,platform,arch].join(':');
  if (checked.get(file)?.key === key) return checked.get(file).digest;
  const hash = createHash('sha256');
  let found = !marker, tail = Buffer.alloc(0), first = true;
  for await (const chunk of createReadStream(file,{highWaterMark:1024*1024})) {
    if (first) {
      first = false;
      const valid = platform === 'darwin' ? chunk.readUInt32LE() === 0xfeedfacf &&
        chunk.readUInt32LE(4) === (arch === 'arm64' ? 0x0100000c : 0x01000007) :
        platform === 'linux' ? chunk.toString('hex',0,6) === '7f454c460201' && chunk.readUInt16LE(18) === 62 :
        chunk.toString('ascii',0,2) === 'MZ' && chunk.readUInt32LE(chunk.readUInt32LE(60)) === 0x4550 &&
        chunk.readUInt16LE(chunk.readUInt32LE(60)+4) === 0x8664;
      if (!valid) throw new Error('Wrong Chromium architecture: ' + file);
    }
    hash.update(chunk);
    if (!found) {
      found = chunk.includes(marker) || Buffer.concat([tail,chunk.subarray(0,marker.length)]).includes(marker);
      tail = chunk.subarray(-marker.length);
    }
  }
  if (first || !found) throw new Error('Missing current Chromium patch marker: ' + file);
  const digest = hash.digest('hex');
  checked.set(file,{key,digest});
  return digest;
}

// Derive paths and patch identity independently of the on-disk manifest.
export async function checkEngine(dir,{platform=process.platform,arch=process.arch,profile=buildProfile,
  branded=false,seal=false}={}) {
  const build = chromiumBuild(platform,arch);
  const base = await realpath(dir);
  const mac = platform === 'darwin';
  const executable = mac && branded ?
    'open-browser'+(profile === 'dev' ? '-dev' : '')+'.app/Contents/MacOS/open-browser' : build.executable;
  const binary = path.join(base,build.directory,executable);
  const core = mac ? path.resolve(binary,'../../Frameworks/Chromium Framework.framework/Versions',chromiumVersion,'Chromium Framework') :
    platform === 'win32' ? path.join(path.dirname(binary),'chrome.dll') : binary;
  const {marker} = patches(platform,profile);
  const manifest = path.join(base,build.manifest);
  const entry = {profileVersion:2, executable:path.relative(base,binary).split(path.sep).join('/'),profile,marker};
  const saved = seal ? null : JSON.parse(await readFile(manifest,'utf8'));
  if (!seal && Object.keys(entry).some(k=>entry[k] !== saved?.[k])) throw new Error('Outdated or unpatched Chromium manifest');
  const hashes = [];
  for (const file of new Set([binary,core])) {
    if (await realpath(file) !== file) throw new Error('Unexpected Chromium symlink: '+file);
    hashes.push(await fingerprint(file,file === core ? marker : '',platform,arch));
  }
  if (seal) await writeFile(manifest,JSON.stringify({...entry,hashes})+'\n');
  else if (JSON.stringify(hashes) !== JSON.stringify(saved.hashes)) throw new Error('Chromium integrity check failed');
  return binary;
}

export function checkMacBundle(app,arch=process.arch,profile=buildProfile) {
  return checkEngine(path.join(app,'Contents/Resources/app/.open-browser/engine'),{platform:'darwin',arch,profile,branded:true});
}

export async function engineExecutable() {
  try { return await checkEngine(engineDir,{branded:bundled}); }
  catch (cause) {
    throw new Error('Patched Chromium required. '+(bundled ? 'Reinstall Open Browser.' :
      'Set CHROMIUM_SRC and run npm run browser:install.'),{cause});
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // The source builder imports this module. Finish evaluating it before waiting for the builder.
  const prepared = bundled ? engineExecutable() :
    import('./desktop/build-engine.mjs').then(({prepareEngine}) => prepareEngine());
  prepared.then(console.log).catch(error => {
    console.error(error);
    process.exitCode = 1;
  });
}
