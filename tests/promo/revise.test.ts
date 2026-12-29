import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defineConfig } from '../../src/config.js';
import { getVideoDurationMs } from '../../src/media.js';
import type { AskOptions, Brain } from '../../src/promo/brain.js';
import { buildTimeline, type PromoTake } from '../../src/promo/plan.js';
import { writeRuntime } from '../../src/promo/render.js';
import { audioRequest, isHappy, loadTake, refinePick } from '../../src/promo/revise.js';

let tmp: string;
let log: string[];
beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'nemo-revise-')));
  log = [];
  for (const m of ['log', 'error'] as const) vi.spyOn(console, m).mockImplementation((s = '') => { log.push(String(s)); });
});
afterEach(() => { vi.restoreAllMocks(); rmSync(tmp, { recursive: true, force: true }); });

const take: PromoTake = {
  title: 'T', concept: 'c', look: 'l', palette: ['#000000'], music: { style: 'house', bpm: 120 },
  scenes: [{ id: 's1-a', beats: 2, energy: 1, onScreenText: 'SMALL', visual: 'v', voiceover: '' }],
} as unknown as PromoTake;
const html = `<body style="margin:0;background:#fff"><h1 id="t">SMALL</h1><script src="gsap.min.js"></script><script src="nemo.js"></script>
<script>const tl = gsap.timeline({ paused: true }); tl.to('#t', { x: 50, duration: NEMO.duration }); window.__timelines = { main: tl };</script>`;

/** A take from before take.json existed. */
function oldTake() {
  const dir = join(tmp, '.nemo', 'promo', 'app', 'take-1');
  const out = join(tmp, 'videos', 'promo', 'app');
  mkdirSync(join(dir, 'assets'), { recursive: true });
  mkdirSync(out, { recursive: true });
  writeFileSync(join(dir, 'index.html'), html);
  writeRuntime(dir, buildTimeline(take), 'square');
  writeFileSync(join(dir, '..', 'plan.json'), JSON.stringify({ directions: 'd', facts: [{ claim: 'imports Pinterest', source: 'a.ts' }], takes: [take] }));
  writeFileSync(join(out, 'take-1.mp4'), 'original');
  return { dir, out };
}

type Reply = { reply: string; edits: Array<{ find: string; replace: string }>; scenes: Array<{ id: string; voiceover: string; beats: number }> };
function run(answers: string[], replies: Reply[]) {
  const asked: AskOptions[] = [];
  const brain: Brain = {
    label: 'fake', readsFiles: true, sees: true, local: false, sourceBudget: 0,
    ask: async <T>(o: AskOptions) => { asked.push(o); return { data: replies.shift() as T, costUsd: 0.1 }; },
  };
  const done = refinePick({
    config: defineConfig({ outputDir: join(tmp, 'videos'), export: { preset: 'ultrafast' } }), name: 'app', take: 1, nemoDir: join(tmp, '.nemo'),
    ask: async () => answers.shift()!, llm: () => undefined, brains: { think: brain, build: brain },
  });
  return { asked, done };
}
const none: Reply = { reply: '', edits: [], scenes: [] };

it('knows a yes from feedback', () => {
  for (const s of ['', 'nope', "We're good!", 'perfect', 'its perfect', 'LGTM']) expect(isHappy(s), s).toBe(true);
  for (const s of ['good, but bigger text', 'no voiceover', 'less music', 'done is misspelled']) expect(isHappy(s), s).toBe(false);
});

it('spots requests to kill all sound, and nothing else', () => {
  for (const s of ['mute', 'kill the audio', 'Can you actually kill the audio?', 'no sound please']) expect(audioRequest(s), s).toBe('mute');
  for (const s of ['unmute', 'bring the audio back', 'turn the sound on']) expect(audioRequest(s), s).toBe('unmute');
  for (const s of ['mute the voice', 'kill the music', 'no audio and bigger text', 'mute the colours', '']) expect(audioRequest(s), s).toBeUndefined();
});

it('mutes and unmutes the pick without a model, and leaves the take alone', async () => {
  const { out } = oldTake();
  const source = join(out, 'take-1.mp4');
  execFileSync('ffmpeg', ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'color=red:s=64x64:d=1', '-f', 'lavfi', '-i', 'sine=d=1', '-pix_fmt', 'yuv420p', source]);
  const original = readFileSync(source);
  const picked = join(tmp, 'videos', 'app.mp4');
  const streams = () => execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', picked], { encoding: 'utf8' }).trim().split('\n');
  const { asked, done } = run(['kill the audio', 'good'], []);
  await done;
  expect(streams()).toEqual(['video']);
  await run(['mute', 'unmute', 'good'], []).done;
  expect(streams().sort()).toEqual(['audio', 'video']);
  expect(readFileSync(source).equals(original)).toBe(true);
  expect(asked).toHaveLength(0);
});

it('costs nothing when the user is happy', async () => {
  oldTake();
  const { asked, done } = run([''], []);
  await done;
  expect(asked).toHaveLength(0);
  expect(log.join()).not.toContain('bill');
});

it('makes the change as a new take, picks it, and asks again', async () => {
  const { dir, out } = oldTake();
  const { asked, done } = run(['bigger and longer', 'also blue', 'we good'], [
    { reply: 'Bigger now.', edits: [{ find: '>SMALL<', replace: '>BIG<' }, { find: 'nowhere', replace: 'x' }], scenes: [{ id: 's1-a', voiceover: '', beats: 4 }] },
    none,
    { reply: 'Blue now.', edits: [{ find: '#fff', replace: '#00f' }], scenes: [] },
    // The second look breaks it, so the first attempt has to survive.
    { reply: '', edits: [{ find: 'window.__timelines', replace: 'window.oops' }], scenes: [] },
  ]);
  await done;

  expect(readFileSync(join(dir, 'index.html'), 'utf8')).toBe(html);
  expect(readFileSync(join(out, 'take-1.mp4'), 'utf8')).toBe('original');
  expect(Math.abs(getVideoDurationMs(join(out, 'take-2.mp4')) - 2000)).toBeLessThan(100); // 4 beats, was 2
  expect(readFileSync(join(tmp, 'videos', 'app.mp4')).equals(readFileSync(join(out, 'take-3.mp4')))).toBe(true);
  const final = readFileSync(join(dir, '..', 'take-3', 'index.html'), 'utf8');
  expect(final).toContain('>BIG<');
  expect(final).toContain('#00f');
  expect(final).toContain('window.__timelines');

  expect(asked[0].prompt).toContain('bigger and longer');
  expect(asked[0].prompt).toContain('imports Pinterest');
  expect(asked[1].prompt).toContain('1 of your edits did not apply');
  expect(asked[2].prompt).toContain('- bigger and longer');
  expect(readFileSync(join(out, 'index.html'), 'utf8')).toContain('nemo pick app 3');
  expect(log.join('\n')).toContain('$0.40');
}, 90_000);

it('keeps the pick and cleans up when a change fails', async () => {
  const { dir, out } = oldTake();
  const broken = { reply: '', edits: [{ find: 'window.__timelines', replace: 'window.oops' }], scenes: [] };
  await run(['break it', 'good'], [broken, none]).done;
  expect(log.join('\n')).toContain('Take 1 is still your pick');
  expect(existsSync(join(dir, '..', 'take-2'))).toBe(false);
  expect(existsSync(join(out, 'take-2.mp4'))).toBe(false);
}, 60_000);

it('says so when the working files are gone', () => {
  expect(() => loadTake(join(tmp, 'nope'), 1)).toThrow('working files for take 1 are gone');
});
