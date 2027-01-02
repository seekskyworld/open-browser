// Local opt-in only. Leave existing hook managers and third-party hooks intact.
import {execFileSync} from 'node:child_process';
import {existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, unlinkSync, writeFileSync} from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {syncChromium} from './sync-chromium.mjs';

const root = realpathSync(fileURLToPath(new URL('../',import.meta.url)));
const git = (...args) => execFileSync('git',args,{cwd:root,encoding:'utf8'}).trim();
const action = process.argv[2] ?? 'stable';
if (!['stable','dev','off'].includes(action)) throw new Error('Expected stable, dev or off');
if (realpathSync(git('rev-parse','--show-toplevel')) !== root)
  throw new Error('Run this from an Open Browser Git checkout.');
const hooks = path.resolve(root,git('rev-parse','--git-path','hooks'));
const local = path.join(git('rev-parse','--path-format=absolute','--git-common-dir'),'hooks');
if (hooks !== local || (existsSync(hooks) && realpathSync(hooks) !== hooks))
  throw new Error('Custom hooks directory detected. Use npm run chromium:pull instead.');
const marker = '#!/bin/sh\n# open-browser chromium:hooks\n';
const names = ['post-merge','post-rewrite'];
const owned = names.filter(name=>{
  const file = path.join(hooks,name);
  const info = lstatSync(file,{throwIfNoEntry:false});
  if (!info) return false;
  if (!info.isFile() || !readFileSync(file,'utf8').startsWith(marker))
    throw new Error('Existing hook at ' + file + '. Use npm run chromium:pull instead.');
  return true;
});
if (action === 'off') {
  for (const name of owned) unlinkSync(path.join(hooks,name));
} else {
  syncChromium(process.env.CHROMIUM_SRC,action);
  const shellPath = value => process.platform === 'win32'
    ? value.replaceAll('\\','/').replace(/^([A-Za-z]):/,(_,drive)=>'/'+drive.toLowerCase()) : value;
  const quote = value => "'" + value.replaceAll("'", "'\\''") + "'";
  const src = realpathSync(process.env.CHROMIUM_SRC);
  mkdirSync(hooks,{recursive:true});
  for (const name of names) {
    const file = path.join(hooks,name);
    const guard = name === 'post-rewrite' ? '[ "$1" = rebase ] || exit 0\n' : '';
    const script = marker + guard + `[ "$(pwd -P)" = ${quote(shellPath(root))} ] || exit 0
export CHROMIUM_SRC=${quote(src.replaceAll(path.sep,"/"))}
node desktop/sync-chromium.mjs ${action} || { echo "Open Browser updated but Chromium sync failed." >&2; exit 1; }
`;
    if (owned.includes(name)) unlinkSync(file);
    writeFileSync(file,script,{flag:'wx',mode:0o755});
  }
}
console.log('Chromium pull hooks:',action);
