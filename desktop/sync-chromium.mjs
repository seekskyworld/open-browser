// Materialize the desired files in a temporary index. Never stage a developer's edits.
import {execFileSync} from 'node:child_process';
import {mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';

import {patches, revision} from '../engine-patches.mjs';

const keychain = 'components/os_crypt/common/keychain_password_mac.mm';
const capture = 'content/browser/web_contents/web_contents_impl.cc';
const commonFiles = [capture,'chrome/browser/profiles/profile_impl.cc'];
const macFiles = [keychain,...commonFiles,
  ...['compositor.cc','compositor.h','compositor_unittest.cc'].map(name=>'ui/compositor/'+name)];

export function syncChromium(src, profile = 'stable', platform = process.platform) {
  if (!src) throw new Error('Set CHROMIUM_SRC to the root of a dedicated Chromium src checkout.');
  const plan = patches(platform,profile);
  const files = platform === 'darwin' ? macFiles : commonFiles;
  // Windows TEMP may use an 8.3 alias (RUNNER~1) while Git reports the long
  // path. Resolve both through the OS before comparing the checkout roots.
  const cwd = realpathSync.native(src);
  const env = {...process.env};
  // A pull hook inherits repository-local Git variables from Open Browser.
  for (const key of execFileSync('git',['rev-parse','--local-env-vars'],{cwd,encoding:'utf8'}).trim().split('\n'))
    delete env[key];
  env.GIT_NO_REPLACE_OBJECTS = '1';
  const git = (args,input) => execFileSync('git',args,{cwd,env,input,encoding:'utf8',maxBuffer:8*1024*1024});
  if (realpathSync.native(git(['rev-parse','--show-toplevel']).trim()) !== cwd ||
      git(['rev-parse','HEAD']).trim() !== revision)
    throw new Error('CHROMIUM_SRC must point to Chromium src at ' + revision);
  if (git(['diff','--cached','--name-only','HEAD','--',...files]))
    throw new Error('Staged changes in Chromium patch targets. Use a separate clean checkout.');

  const tree = git(['ls-tree','-z','HEAD','--',...files]);
  const original = Object.fromEntries(tree.split('\0').filter(Boolean).map(line=>{
    const [meta,file] = line.split('\t');
    return [file,meta.split(' ')[2]];
  }));
  const state = path.join(git(['rev-parse','--absolute-git-dir']).trim(),'open-browser-capture.json');
  let previous = {};
  try {
    const saved = JSON.parse(readFileSync(state,'utf8'));
    if (saved.revision === revision) previous = saved.hashes;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  const temp = mkdtempSync(path.join(tmpdir(),'ob-chromium-'));
  try {
    env.GIT_INDEX_FILE = path.join(temp,'index');
    git(['update-index','-z','--index-info'],tree);
    let alternate;
    if (plan.alternate) {
      git(['apply','--cached','-'],plan.alternate);
      alternate = git(['rev-parse',':'+keychain]).trim();
      git(['update-index','-z','--index-info'],tree);
    }
    git(['apply','--cached','-'],plan.patch);
    if (git(['ls-files','-z']).split('\0').filter(Boolean).some(file=>!files.includes(file)))
      throw new Error('Unexpected Chromium patch target');
    const hashes = {};
    const changed = [];
    for (const file of files) {
      hashes[file] = git(['rev-parse',':'+file]).trim();
      if (realpathSync.native(path.join(cwd,file)) !== path.join(cwd,file))
        throw new Error('Unexpected symbolic link in Chromium patch path: ' + file);
      const current = git(['hash-object','--',file]).trim();
      if (current === hashes[file]) continue;
      if (current !== original[file] && current !== previous[file] &&
          !(file === keychain && current === alternate))
        throw new Error('Local Chromium changes in ' + file + '. Use a clean checkout or reconcile the changes first.');
      changed.push(file);
    }
    if (changed.length) {
      // One Git transaction checks all hunks before writing any of them.
      const diff = git(['diff','-R','--no-color','--no-ext-diff','--no-textconv','--no-renames','--src-prefix=a/','--dst-prefix=b/','--',...changed]);
      git(['apply','--whitespace=nowarn','-'],diff);
    }
    if (git(['diff','--name-only','--',...files])) throw new Error('Chromium patch verification failed');
    if (files.some(file=>previous[file] !== hashes[file])) {
      const pending = state + '.' + process.pid;
      writeFileSync(pending,JSON.stringify({revision,hashes})+'\n',{flag:'wx'});
      renameSync(pending,state);
    }
    return changed;
  } finally {
    rmSync(temp,{recursive:true,force:true});
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const changed = syncChromium(process.env.CHROMIUM_SRC, process.argv[2]);
  console.log('Chromium patch files updated:',changed.length,...changed);
}
