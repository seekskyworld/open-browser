import {execFileSync} from 'node:child_process';
import {existsSync} from 'node:fs';
import {access,cp,mkdir,mkdtemp,readFile,readdir,rename,rm,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {buildProfile} from '../build-profile.mjs';
import {checkEngine,engineDir,engineExecutable} from '../runtime.mjs';
import {chromiumBuild} from '../chromium-metadata.mjs';
import {syncChromium} from './sync-chromium.mjs';

const native = process.platform+'-'+process.arch;
const tests = {
  darwin:['compositor_unittests','CompositorTestWithMessageLoop.CaptureClockRestoresLatestDisplay'],
  linux:['views_unittests','DesktopWindowTreeHostPlatformTest.ToggleMinimizeWithVideoCaptureLock'],
  win32:['aura_unittests','WindowTreeHostWithReleaseTest.VideoCaptureLockForcesVisible'],
};

async function stagePortable(src,out,dest,windows) {
  const file = path.join(src,'infra/archive_config',windows ? 'win-archive-rel.json' : 'linux-archive-rel.json');
  const [spec] = JSON.parse(await readFile(file,'utf8')).archive_datas;
  const files = new Set([...spec.files,...(spec.dirs || []),'locales']);
  if (windows) {
    files.add('chrome_renderer.dll');
    for (const f of await readdir(out)) if (f.endsWith('.manifest')) files.add(f);
  }
  for (const file of files) {
    if (['interactive_ui_tests.exe','setup.exe'].includes(file)) continue;
    const name = file.replaceAll('\\','/');
    if (path.isAbsolute(name) || name.split('/').includes('..')) throw new Error('Unexpected runtime asset path');
    const from = path.join(out,name);
    if (existsSync(from)) await cp(from,path.join(dest,name),{recursive:true,dereference:true});
  }
  for (const f of ['icudtl.dat','resources.pak','locales/en-US.pak','chrome_100_percent.pak',
    ...(windows ? ['chrome_elf.dll'] : ['chrome_sandbox','chrome_crashpad_handler'])]) await access(path.join(dest,f));
}

export async function prepareEngine(target=native) {
  const [platform,arch] = target.split('-');
  const build = chromiumBuild(platform,arch);
  if (target !== native) {
    // Cross-packaging can only consume a verified cache produced on that OS.
    return checkEngine(engineDir,{platform,arch}).catch(cause=>{
      throw new Error('First run npm run browser:install on '+target+' and transfer its verified engine cache.',{cause});
    });
  }
  if (!process.env.CHROMIUM_SRC) return engineExecutable();
  const cwd = path.resolve(process.env.CHROMIUM_SRC);
  const windows = platform === 'win32';
  const run = (cmd,args)=>execFileSync(cmd,args,{cwd,stdio:'inherit'});
  const tool = (cmd,...args)=>windows ? run('cmd.exe',['/d','/c',[cmd,...args].join(' ')]) : run(cmd,args);
  const dir = 'out/OpenBrowserCapture'+(arch === 'x64' ? '-x64' : '');
  const out = path.join(cwd,dir);
  const [suite,filter] = tests[platform];
  const changed = syncChromium(cwd,buildProfile);
  console.log('Chromium patch files updated:',changed.length,...changed);
  await mkdir(out,{recursive:true});
  if (!existsSync(path.join(out,'args.gn'))) {
    await writeFile(path.join(out,'args.gn'),'is_debug=false\nis_component_build=false\nsymbol_level=0\ndcheck_always_on=false\ntarget_cpu="'+arch+'"\n',{flag:'wx'});
  }
  if (!existsSync(path.join(out,'build.ninja'))) tool('gn','gen',dir);
  tool('autoninja','-C',dir,'-j','1','third_party/blink/renderer/bindings:generate_bindings_all');
  tool('autoninja','-C',dir,'chrome',suite,...(platform === 'linux' ? ['chrome_sandbox'] : []));
  const exe = path.join(out,suite+(windows ? '.exe' : ''));
  const args = ['--gtest_filter='+filter,'--gtest_fail_if_no_test_selected'];
  if (platform === 'linux' && !process.env.DISPLAY) run('xvfb-run',['-a',exe,...args]);
  else run(exe,args);
  if (syncChromium(cwd,buildProfile).length) throw new Error('Chromium sources changed during build. Rebuild required.');
  await mkdir(engineDir,{recursive:true});
  const temp = await mkdtemp(path.join(engineDir,'.stage-'));
  const staged = path.join(temp,build.directory);
  const dest = path.join(engineDir,build.directory);
  const old = path.join(temp,'previous');
  try {
    await mkdir(staged);
    if (platform === 'darwin') run('ditto',[path.join(out,'Chromium.app'),path.join(staged,'Chromium.app')]);
    else {
      await stagePortable(cwd,out,staged,windows);
      await cp(path.join(cwd,'LICENSE'),path.join(staged,'LICENSE'));
    }
    await checkEngine(temp,{seal:true});
    if (existsSync(dest)) await rename(dest,old);
    try {
      await rename(staged,dest);
      await rename(path.join(temp,build.manifest),path.join(engineDir,build.manifest));
    } catch (error) {
      if (existsSync(dest)) await rename(dest,staged);
      if (existsSync(old)) await rename(old,dest);
      throw error;
    }
    return await engineExecutable();
  } finally {
    if (existsSync(dest) || !existsSync(old)) await rm(temp,{recursive:true,force:true});
  }
}
