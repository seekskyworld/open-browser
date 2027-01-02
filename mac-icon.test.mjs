import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtemp, readFile, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {PNG} from 'pngjs';

test('macOS app icons retain rounded corners and transparent margins at every scale',
  {skip:process.platform !== 'darwin'}, async t => {
    const dir = await mkdtemp(path.join(tmpdir(), 'ob-icon-'));
    t.after(() => rm(dir, {recursive:true, force:true}));
    const iconset = path.join(dir, 'app.iconset');
    execFileSync('iconutil', ['-c', 'iconset', 'desktop/icons/open-browser.icns', '-o', iconset]);
    for (const size of [16, 32, 128, 256, 512]) {
      for (const scale of [1, 2]) {
        const name = `icon_${size}x${size}${scale === 2 ? '@2x' : ''}.png`;
        const {width, height, data} = PNG.sync.read(await readFile(path.join(iconset, name)));
        assert.equal(width, size * scale, name);
        assert.equal(height, width, name);
        const alpha = (x, y) => data[(y * width + x) * 4 + 3];
        const mid = width / 2;
        assert.equal(alpha(mid, mid), 255, name);
        for (const edge of [0, width - 1]) {
          assert.equal(alpha(edge, mid), 0, name);
          assert.equal(alpha(mid, edge), 0, name);
        }
        // Just inside the tile's bounding square, only the corners are clear.
        const inset = Math.floor(width * 0.12);
        for (const x of [inset, width - 1 - inset]) {
          for (const y of [inset, width - 1 - inset]) assert.equal(alpha(x, y), 0, name);
        }
        assert.ok(alpha(Math.ceil(width * 0.12), mid) > 240, name);
      }
    }
  });
