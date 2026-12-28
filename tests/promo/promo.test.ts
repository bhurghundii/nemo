import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright';
import { defineConfig } from '../../src/config.js';
import { createWavBuffer } from '../../src/tts/engine.js';
import { getVideoDimensions, getVideoDurationMs } from '../../src/media.js';
import { buildClaudeArgs, parseClaudeOutput, type AskOptions, type AskResult, type Brain } from '../../src/promo/brain.js';
import { encodeStereoWav, MUSIC_SAMPLE_RATE, synthesizeBeat } from '../../src/promo/beat.js';
import { buildTimeline, normalizeTake, resolveAsset, resolveInRepo, type PromoPlan, type PromoTake } from '../../src/promo/plan.js';
import type { RepoContext } from '../../src/promo/context.js';
import { applyEdits } from '../../src/promo/prompts.js';
import { buildEncodeArgs, isAllowedRequest, writeRuntime } from '../../src/promo/render.js';
import { pickTake, renderGallery, runPromo } from '../../src/promo/index.js';
import { canLaunchChromium, describeWithCapability } from '../helpers/capability.js';

const scene = (id: string, over = {}) => ({ id, beats: 2, energy: 2, onScreenText: id, visual: 'v', voiceover: '', ...over });
const take = (over: Partial<PromoTake> = {}): PromoTake => ({
  title: 'T', concept: 'C', look: 'L', palette: ['#000'], music: { style: 'house', bpm: 120 },
  scenes: [scene('Hook'), scene('End', { energy: 3 })], ...over,
});

let tmp: string;
beforeEach(() => { tmp = mkdtempSync(join(tmpdir(), 'nemo-promo-')); });
afterEach(() => { rmSync(tmp, { recursive: true, force: true }); vi.restoreAllMocks(); });

describe('timeline', () => {
  it('lays scenes end to end on the beat grid', () => {
    const t = buildTimeline(take());
    expect(t.scenes.map((s) => [s.startSec, s.endSec])).toEqual([[0, 1], [1, 2]]);
    expect(t.durationSec).toBe(2);
  });

  it('stretches a scene to whole beats when the voiceover needs longer', () => {
    const t = buildTimeline(take(), { Hook: 1.4 });
    expect(t.scenes[0].beats).toBe(4);
    expect(t.scenes[0].voiceEndSec!).toBeLessThan(t.scenes[0].endSec);
    expect(t.scenes[1].startSec).toBe(2);
    expect(t.scenes[1].voiceStartSec).toBeUndefined();
  });

  it('clamps model numbers, de-duplicates ids and drops speech in silent mode', () => {
    const n = normalizeTake(take({
      music: { style: 'polka' as never, bpm: 900 },
      scenes: [scene('A b', { beats: -3, energy: 9, voiceover: 'hi' }), scene('A b')],
    }), { voice: false });
    expect(n.music).toEqual({ style: 'house', bpm: 170 });
    expect(n.scenes.map((s) => s.id)).toEqual(['s1-a-b', 's2-a-b']);
    expect(n.scenes[0]).toMatchObject({ beats: 1, energy: 3, voiceover: '' });
  });
});

describe('repo confinement', () => {
  it('rejects paths and symlinks that leave the repo, and non-asset files', () => {
    const repo = join(tmp, 'repo');
    mkdirSync(repo);
    writeFileSync(join(tmp, 'secret.png'), 'x');
    writeFileSync(join(repo, 'logo.png'), 'x');
    writeFileSync(join(repo, '.env'), 'KEY=1');
    symlinkSync(join(tmp, 'secret.png'), join(repo, 'link.png'));
    expect(resolveAsset(repo, 'logo.png')).toBeDefined();
    expect(resolveAsset(repo, '../secret.png')).toBeUndefined();
    expect(resolveAsset(repo, 'link.png')).toBeUndefined();
    expect(resolveAsset(repo, '.env')).toBeUndefined();
    expect(resolveInRepo(repo, 'missing.ts')).toBeUndefined();
  });

  it('lets a composition load only its own files and Google Fonts', () => {
    const dir = join(tmp, 'take');
    mkdirSync(dir);
    writeFileSync(join(dir, 'a.js'), '');
    writeFileSync(join(tmp, 'outside.js'), '');
    expect(isAllowedRequest(pathToFileURL(join(dir, 'a.js')).href, dir)).toBe(true);
    expect(isAllowedRequest(pathToFileURL(join(tmp, 'outside.js')).href, dir)).toBe(false);
    expect(isAllowedRequest('https://fonts.googleapis.com/css2?family=Inter', dir)).toBe(true);
    expect(isAllowedRequest('https://fonts.googleapis.com.evil.test/x', dir)).toBe(false);
    expect(isAllowedRequest('http://127.0.0.1:3000/', dir)).toBe(false);
  });

  it('gives the model read-only tools', () => {
    const args = buildClaudeArgs({ prompt: '', schema: {}, cwd: '.', addDirs: ['/x'] });
    expect(args[args.indexOf('--tools') + 1]).toBe('Read,Grep,Glob');
    expect(args).toContain('--restricted');
    expect(args).toContain('--strict-mcp-config');
  });
});

describe('claude output', () => {
  it('returns structured data and surfaces errors', () => {
    expect(parseClaudeOutput('{"structured_output":{"a":1},"total_cost_usd":0.5}')).toEqual({ data: { a: 1 }, costUsd: 0.5 });
    expect(() => parseClaudeOutput('{"is_error":true,"result":"Not logged in"}')).toThrow('Not logged in');
    expect(() => parseClaudeOutput('')).toThrow('unreadable');
  });

  it('applies only edits that match exactly once', () => {
    expect(applyEdits('a b b', [
      { find: 'a', replace: '$& c' }, { find: 'b', replace: 'x' }, { find: 'zz', replace: '' }, { find: '', replace: 'y' },
    ])).toEqual({ html: '$& c b b', applied: 1, skipped: 3 });
  });
});

describe('soundtrack', () => {
  it('is deterministic, exactly as long as the video, and never clips', () => {
    const t = buildTimeline(take());
    const a = synthesizeBeat(t, 'trap', 7);
    expect(a.left.length).toBe(2 * MUSIC_SAMPLE_RATE);
    expect(Buffer.from(a.left.buffer).equals(Buffer.from(synthesizeBeat(t, 'trap', 7).left.buffer))).toBe(true);
    const peak = a.left.reduce((m, v) => Math.max(m, Math.abs(v)), 0);
    expect(peak).toBeGreaterThan(0.2);
    expect(peak).toBeLessThan(1);
    expect(encodeStereoWav(a).length).toBe(44 + a.left.length * 4);
  });
});

describe('encode arguments', () => {
  const base = { framesDir: 'f', outputPath: 'o.mp4', durationSec: 2, crf: 16, preset: 'slow' };
  it('ducks music under voice, and omits audio when there is none', () => {
    expect(buildEncodeArgs({ ...base, musicPath: 'm.wav', voice: [{ path: 'v.wav', startSec: 1 }] }).join(' ')).toContain('sidechaincompress');
    expect(buildEncodeArgs({ ...base, voice: [] })).not.toContain('[a]');
  });
});

describe('picking', () => {
  it('copies the take, allows changing your mind, and protects unrelated videos', () => {
    const dir = join(tmp, 'promo', 'app');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'take-1.mp4'), 'one');
    writeFileSync(join(dir, 'take-2.mp4'), 'two');
    writeFileSync(join(tmp, 'app.mp4'), 'mine');
    expect(() => pickTake('app', 1, tmp)).toThrow('not from this promo');
    rmSync(join(tmp, 'app.mp4'));
    pickTake('app', 1, tmp);
    expect(readFileSync(pickTake('app', 2, tmp), 'utf8')).toBe('two');
    expect(() => pickTake('app', 3, tmp)).toThrow('No take 3');
  });

  it('escapes model text in the gallery', () => {
    const html = renderGallery('app', '<b>', 'vertical', [{ number: 1, title: '<script>x', concept: '', videoPath: '/v/take-1.mp4', durationSec: 1 }]);
    expect(html).not.toContain('<script>x');
    expect(html).not.toContain('<b>');
  });
});

describeWithCapability(await canLaunchChromium(), 'a Chromium binary')('motion kit in the page', () => {
  it('draws the same frame whatever order frames are captured in', async () => {
    writeFileSync(join(tmp, 'index.html'), `<!doctype html><body style="margin:0;width:1080px;height:1080px;overflow:hidden">
      <div id="stage" style="position:absolute;left:0;top:0;width:2400px;height:2400px;background:repeating-linear-gradient(45deg,#123,#123 40px,#f80 40px,#f80 80px)"></div>
      <script src="gsap.min.js"></script><script src="nemo.js"></script><script>
      const tl = gsap.timeline({ paused: true }); window.__timelines = { main: tl };
      const stops = [{ at: 0, x: 300, y: 300 }, { at: 0.8, x: 1900, y: 1500, click: true }];
      NEMO.camera(tl, stage, NEMO.follow(stops, { zoom: 1.5 })); NEMO.cursor(tl, stage, stops);</script></body>`);
    writeRuntime(tmp, buildTimeline(take()), 'square');
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage({ viewport: { width: 1080, height: 1080 } });
      const errors: string[] = [];
      page.on('pageerror', (e) => errors.push(e.message));
      await page.goto(pathToFileURL(join(tmp, 'index.html')).href);
      const at = async (t: number) => {
        // Block body: returning the timeline would make Playwright serialize all of GSAP.
        await page.evaluate((s) => { (window as unknown as { __timelines: { main: { seek(t: number, s: boolean): void } } }).__timelines.main.seek(s, false); }, t);
        return {
          shot: (await page.screenshot()).toString('base64'),
          blur: await page.evaluate(() => document.getElementById('stage')!.style.filter),
        };
      };
      const moving = await at(0.45);
      const settled = await at(1.9);
      expect(errors).toEqual([]);
      expect(moving.blur).toContain('url(');
      expect(settled.blur).toBe('none');
      expect(moving.shot).not.toBe(settled.shot);
      expect((await at(0.45)).shot).toBe(moving.shot);
    } finally {
      await browser.close();
    }
  }, 60_000);
});

describeWithCapability(await canLaunchChromium(), 'a Chromium binary')('runPromo', () => {
  const page = (body: string) => `<!doctype html><body style="margin:0;background:#103050"><h1 id="t" style="color:#fff;font-size:200px">HELLO</h1>
    <script src="gsap.min.js"></script><script src="nemo.js"></script><script>${body}</script></body>`;
  const GOOD = page(`const tl = gsap.timeline({ paused: true });
    tl.fromTo('#t', { x: 0 }, { x: 300, duration: NEMO.duration, ease: 'none' }); window.__timelines = { main: tl };`);
  const BROKEN = page('BROKEN_MARKER();');

  it('delivers the working takes, repairs broken ones, and reports the ones it cannot', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    const repo = join(tmp, 'repo');
    mkdirSync(repo);
    writeFileSync(join(repo, 'README.md'), 'hi');
    const context: RepoContext = {
      product: 'My App', summary: 's', audience: 'a', assets: [], screens: [], look: { colors: [], fonts: [], notes: '' },
      workflows: [{ name: 'w', steps: ['x'], source: 'README.md' }],
      facts: [{ claim: 'real', source: 'README.md:1' }, { claim: 'made up', source: 'nope.md' }],
    };
    const plan: Pick<PromoPlan, 'facts' | 'takes'> = {
      facts: [{ claim: 'also made up', source: 'gone.ts' }],
      takes: [
        take({ title: 'good', scenes: [scene('a', { voiceover: 'hello' }), scene('b')] }),
        take({ title: 'repairable' }),
        take({ title: 'hopeless' }),
      ],
    };
    const calls: AskOptions[] = [];
    const ask = async <T>(o: AskOptions): Promise<AskResult<T>> => {
      calls.push(o);
      const answer = (data: unknown) => ({ data: data as T, costUsd: 1 });
      const wants = (o.schema as { properties: object }).properties;
      if ('workflows' in wants) return answer(context);
      if ('takes' in wants) return answer(plan);
      if ('html' in wants) return answer({ html: o.prompt.includes('"title": "good"') ? GOOD : BROKEN });
      if (o.prompt.includes('"title": "repairable"')) {
        return answer({ notes: 'fixed', edits: [{ find: 'BROKEN_MARKER();', replace: GOOD.split('<script>')[1].split('</script>')[0] }] });
      }
      return answer({ notes: '', edits: [] });
    };
    const brain: Brain = { label: 'fake', readsFiles: true, sees: true, local: false, sourceBudget: 0, ask };
    const config = defineConfig({
      outputDir: join(tmp, 'videos'), export: { preset: 'ultrafast', crf: 30 },
      tts: { engine: { generate: async () => createWavBuffer(new Float32Array(12000).fill(0.1)) } },
    });
    const result = await runPromo({
      directions: 'go big', config, repo, takes: 3, durationSec: 5, format: 'square', voice: true, music: true,
      reviewRounds: 1, argoDir: join(tmp, '.argo'), brains: { think: brain, build: brain },
    });

    expect(result.name).toBe('my-app');
    expect(result.takes.map((t) => t.title)).toEqual(['good', 'repairable']);
    expect(result.failures).toMatchObject([{ number: 3, title: 'hopeless' }]);
    expect(result.failures[0].error).toContain('BROKEN_MARKER');
    expect(result.usage.costUsd).toBe(calls.length);
    const composing = calls.find((c) => 'html' in (c.schema as { properties: object }).properties)!;
    expect(composing.prompt).toContain('real');
    expect(composing.prompt).not.toContain('made up');

    const video = result.takes[0].videoPath;
    expect(getVideoDimensions(video)).toEqual({ width: 1080, height: 1080 });
    expect(Math.abs(getVideoDurationMs(video) - 2000)).toBeLessThan(100);
    expect(execFileSync('ffprobe', ['-v', 'error', '-show_entries', 'stream=codec_type', '-of', 'csv=p=0', video], { encoding: 'utf8' })).toContain('audio');
    // Frames really advance with the timeline.
    const hashes = execFileSync('ffmpeg', ['-v', 'error', '-i', video, '-map', '0:v', '-vf', 'fps=2', '-f', 'framemd5', '-'], { encoding: 'utf8' })
      .split('\n').filter((l) => l && !l.startsWith('#')).map((l) => l.split(',').pop());
    expect(new Set(hashes).size).toBe(hashes.length);
    expect(existsSync(result.galleryPath)).toBe(true);
    expect(existsSync(join(tmp, '.argo', 'promo', 'my-app', 'take-1', 'frames'))).toBe(false);
  }, 120_000);
});
