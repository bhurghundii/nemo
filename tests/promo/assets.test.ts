import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright';
import { assetPaths, copyIntoTake, describeOwnAssets, findAssets, splitPaths, stageAssets } from '../../src/promo/assets.js';
import { renderFrames, writeRuntime } from '../../src/promo/render.js';

let tmp: string;
beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'nemo-assets-')));
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => { vi.restoreAllMocks(); rmSync(tmp, { recursive: true, force: true }); });
const ffmpeg = (...args: string[]) => execFileSync('ffmpeg', ['-y', '-v', 'error', ...args]);
const touch = (name: string) => { const f = join(tmp, name); writeFileSync(f, 'x'); return f; };

it('reads paths the way terminals paste them', () => {
  expect(splitPaths(`/a/my\\ logo.png '/b/two words.mp4' "/c/it's.png"  /d/don't.png, ~/e.svg`, false))
    .toEqual(['/a/my logo.png', '/b/two words.mp4', "/c/it's.png", "/d/don't.png", join(homedir(), 'e.svg')]);
  expect(splitPaths('C:\\pics\\a.png', true)).toEqual(['C:\\pics\\a.png']);
  expect(splitPaths('  ', false)).toEqual([]);
});

it('checks files up front and picks up the nemo-assets folder', () => {
  mkdirSync(join(tmp, 'nemo-assets', 'deep'), { recursive: true });
  const logo = touch('nemo-assets/deep/logo.png');
  touch('nemo-assets/notes.txt');
  touch('nemo-assets/.hidden.png');
  const song = touch('song.mp3');
  expect(assetPaths(tmp, [song, logo])).toEqual([song, logo]);
  expect(() => findAssets([touch('a.txt')])).toThrow('Supported');
  expect(() => findAssets([join(tmp, 'gone.png')])).toThrow('not found');
  expect(() => findAssets([song, touch('b.wav')])).toThrow('Only one music track');
});

it('names the file when it is damaged', async () => {
  await expect(stageAssets([touch('bad.png')], join(tmp, 'stage'))).rejects.toThrow('bad.png');
});

it('plays a clip frame by frame in captured video', async () => {
  // Black turning white, so brightness says which frame is showing.
  ffmpeg('-f', 'lavfi', '-i', 'color=black:s=64x64:r=30:d=1', '-vf', "geq=lum='50+N*5':cb=128:cr=128", '-pix_fmt', 'yuv420p', '-qp', '0', join(tmp, 'ramp.mp4'));
  ffmpeg('-f', 'lavfi', '-i', 'color=red:s=2000x1000', '-frames:v', '1', join(tmp, 'big one.png'));
  const own = await stageAssets([join(tmp, 'ramp.mp4'), join(tmp, 'big one.png'), touch('t.mp3')], join(tmp, 'stage'));
  expect(own.musicPath).toBe(join(tmp, 't.mp3'));
  expect(own.files.map((f) => f.description)).toEqual(['video clip, 1.0s, 64x64, silent', 'image, 2000x1000']);
  expect(own.files.every((f) => existsSync(f.preview!))).toBe(true);
  expect(describeOwnAssets(own.files, false)).toContain('preview at');

  const dir = join(tmp, 'take');
  mkdirSync(dir);
  const path = copyIntoTake(own.files[0], dir);
  const timeline = { bpm: 120, beatSec: 0.5, durationSec: 1, scenes: [{ id: 's', startSec: 0, endSec: 1 }] } as unknown as Parameters<typeof writeRuntime>[1];
  writeRuntime(dir, timeline, 'square', { [path]: { frames: 30, fps: 30 } });
  writeFileSync(join(dir, 'index.html'), `<body style="margin:0"><img id="c" style="width:1080px;height:1080px"><script src="gsap.min.js"></script><script src="nemo.js"></script>
    <script>const tl = gsap.timeline({ paused: true }); NEMO.clip(tl, document.getElementById('c'), '${path}', { at: 0.2 }); window.__timelines = { main: tl };</script>`);
  const browser = await chromium.launch();
  try {
    expect(await renderFrames(browser, dir, join(tmp, 'frames'), timeline, 'square')).toBe(30);
  } finally {
    await browser.close();
  }
  const raw = join(tmp, 'gray.raw');
  ffmpeg('-i', join(tmp, 'frames', '%05d.jpg'), '-vf', 'scale=1:1,format=gray', '-f', 'rawvideo', raw);
  const light = [...readFileSync(raw)];
  expect(light).toHaveLength(30);
  expect(Math.max(...light.slice(0, 7)) - light[0]).toBeLessThan(3); // waits for `at`
  for (let i = 7; i < 30; i++) expect(light[i]).toBeGreaterThan(light[i - 1]); // every frame is the right one
}, 60_000);
