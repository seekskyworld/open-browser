import {readFile,writeFile} from 'node:fs/promises';
import path from 'node:path';
import { Data, Resource, NtExecutable, NtExecutableResource } from 'resedit';

// The pinned Chromium build carries the Explorer icon in the executable and the
// native window icon in chrome.dll. Both files in this distribution are unsigned.
const iconFile = new URL('./icons/open-browser.ico', import.meta.url);

export async function brandWindowsIcons(engine) {
  const ico = await readFile(iconFile);
  const images = Data.IconFile.from(ico).icons.map(frame => frame.data);
  for (const [name, id] of [['chrome.exe', 'IDR_MAINFRAME'], ['chrome.dll', 101]]) {
    const file = path.join(engine, name);
    const pe = NtExecutable.from(await readFile(file));
    const resources = NtExecutableResource.from(pe);
    if (!resources.entries.some(e => e.type === 14 && e.id === id && e.lang === 1033))
      throw new Error('Missing Chromium application icon in ' + name);
    Resource.IconGroupEntry.replaceIconsForResource(resources.entries, id, 1033, images);
    resources.outputResource(pe);
    await writeFile(file, Buffer.from(pe.generate()));
  }
}
