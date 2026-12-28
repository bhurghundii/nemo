/**
 * Browser side of a promo take: loads the generated composition with network
 * access limited to Google Fonts, checks it, takes review stills, and captures
 * the final frames by seeking its GSAP timeline.
 */
import { execFile } from 'node:child_process';
import { copyFileSync, mkdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, sep } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import type { Browser, Page } from 'playwright';
import { escapeHtml } from '../html-escape.js';
import { createMotionKit, type ClipInfo } from './motion.js';
import { PROMO_FORMATS, type PromoFormat, type PromoTimeline } from './plan.js';

const run = promisify(execFile);
const require = createRequire(import.meta.url);

export const PROMO_FPS = 30;
const GSAP_FILES = ['gsap', 'SplitText', 'CustomEase', 'DrawSVGPlugin', 'MorphSVGPlugin', 'MotionPathPlugin', 'ScrambleTextPlugin'];

/** Write the runtime files every composition loads: GSAP plus its timing data. */
export function writeRuntime(takeDir: string, timeline: PromoTimeline, format: PromoFormat, clips: Record<string, ClipInfo> = {}): void {
  const gsapDir = dirname(require.resolve('gsap/dist/gsap.min.js'));
  for (const name of GSAP_FILES) copyFileSync(join(gsapDir, `${name}.min.js`), join(takeDir, `${name}.min.js`));
  const nemo = {
    ...PROMO_FORMATS[format],
    bpm: timeline.bpm,
    beat: timeline.beatSec,
    duration: timeline.durationSec,
    clips,
    scenes: Object.fromEntries(timeline.scenes.map((s) => [
      s.id, { start: s.startSec, end: s.endSec, voiceStart: s.voiceStartSec, voiceEnd: s.voiceEndSec },
    ])),
  };
  writeFileSync(join(takeDir, 'nemo.js'), [
    `window.NEMO = ${JSON.stringify(nemo, null, 2)};`,
    // Some TypeScript runners wrap functions in a __name() helper that would
    // not exist in the page.
    `{ const __name = (f) => f; Object.assign(window.NEMO, (${createMotionKit.toString()})(window.NEMO)); }`,
    '',
  ].join('\n'));
}

/** Generated pages may load their own files and Google Fonts, nothing else. */
export function isAllowedRequest(url: string, takeDir: string): boolean {
  let u: URL;
  try {
    u = new URL(url);
  } catch {
    return false;
  }
  if (u.protocol === 'data:' || u.protocol === 'blob:') return true;
  if (u.protocol === 'https:') return u.hostname === 'fonts.googleapis.com' || u.hostname === 'fonts.gstatic.com';
  if (u.protocol !== 'file:') return false;
  try {
    return realpathSync(fileURLToPath(u)).startsWith(realpathSync(takeDir) + sep);
  } catch {
    return false;
  }
}

type TimelineWindow = {
  __timelines?: Record<string, { pause(): void; duration(): number; seek(t: number, suppress: boolean): void }>;
};

async function seek(page: Page, sec: number): Promise<void> {
  await page.evaluate(async (t) => {
    Object.values((window as unknown as TimelineWindow).__timelines!)[0].seek(t, false);
    // Clips swap image files as time moves; wait, or the previous frame is captured.
    const loading = Array.from(document.images).filter((img) => img.src && !img.complete);
    if (loading.length) await Promise.all(loading.map((img) => img.decode().catch(() => {})));
  }, sec);
}

/** Open a composition. Problems found while loading are appended to `problems`. */
async function openTake(browser: Browser, takeDir: string, timeline: PromoTimeline, format: PromoFormat, problems: string[]): Promise<Page> {
  const context = await browser.newContext({ viewport: PROMO_FORMATS[format], serviceWorkers: 'block' });
  const report = (p: string) => { if (!problems.includes(p) && problems.length < 40) problems.push(p); };
  try {
    await context.route('**/*', (route) => {
      const url = route.request().url();
      if (isAllowedRequest(url, takeDir)) return route.continue();
      report(`Blocked or missing file: ${url.slice(0, 200)}`);
      return route.abort();
    });
    await context.addInitScript(() => {
      let a = 1;
      Math.random = () => {
        a = (a * 48271) % 2147483647;
        return a / 2147483647;
      };
    });
    const page = await context.newPage();
    page.on('pageerror', (e) => report(`Script error: ${e.message}`));
    page.on('console', (m) => { if (m.type() === 'error') report(`Console error: ${m.text().slice(0, 300)}`); });
    await page.goto(pathToFileURL(join(takeDir, 'index.html')).href, { waitUntil: 'load' });
    const duration = await page.evaluate(() => {
      const tl = Object.values((window as unknown as TimelineWindow).__timelines ?? {})[0];
      tl?.pause();
      return tl ? tl.duration() : null;
    });
    if (duration === null) {
      throw new Error(`The composition never registered window.__timelines. ${problems.join('; ')}`);
    }
    if (duration < timeline.durationSec - 0.25) {
      report(`Timeline is ${duration.toFixed(2)}s but the video is ${timeline.durationSec.toFixed(2)}s; the end will freeze.`);
    }
    // Webfonts download only once something visible uses them, so visit each scene.
    for (const s of timeline.scenes) {
      await seek(page, (s.startSec + s.endSec) / 2);
      await page.evaluate(() => Promise.race([
        document.fonts.ready.then(() => {}),
        new Promise<void>((r) => setTimeout(r, 8000)),
      ]));
    }
    return page;
  } catch (err) {
    await context.close();
    throw err;
  }
}

/** Visible text that crosses the frame edge at the current time. */
function findClippedText(page: Page): Promise<string[]> {
  return page.evaluate(() => {
    const found: string[] = [];
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    while (walker.nextNode() && found.length < 5) {
      const text = walker.currentNode.textContent?.trim();
      const el = walker.currentNode.parentElement;
      if (!text || text.length < 2 || !el || !el.checkVisibility({ opacityProperty: true, visibilityProperty: true })) continue;
      const range = document.createRange();
      range.selectNodeContents(walker.currentNode);
      const r = range.getBoundingClientRect();
      const onScreen = r.right > 0 && r.bottom > 0 && r.left < innerWidth && r.top < innerHeight;
      if (onScreen && r.width > 0 && (r.left < -4 || r.top < -4 || r.right > innerWidth + 4 || r.bottom > innerHeight + 4)) {
        found.push(text.slice(0, 60));
      }
    }
    return found;
  });
}

export interface Inspection {
  problems: string[];
  sheetPath: string;
}

/** Check a composition and lay its stills out on one labelled contact sheet. */
export async function inspectTake(browser: Browser, takeDir: string, timeline: PromoTimeline, format: PromoFormat): Promise<Inspection> {
  const problems: string[] = [];
  const page = await openTake(browser, takeDir, timeline, format, problems);
  const cells: string[] = [];
  try {
    for (const s of timeline.scenes) {
      for (const at of [0.12, 0.5, 0.9]) {
        const t = s.startSec + (s.endSec - s.startSec) * at;
        await seek(page, t);
        for (const text of await findClippedText(page)) problems.push(`${s.id} at ${t.toFixed(2)}s: text crosses the frame edge: "${text}"`);
        const jpg = await page.screenshot({ type: 'jpeg', quality: 80 });
        cells.push(`<figure><img src="data:image/jpeg;base64,${jpg.toString('base64')}"><figcaption>${escapeHtml(s.id)} ${t.toFixed(2)}s</figcaption></figure>`);
      }
    }
  } finally {
    await page.context().close();
  }

  const { width, height } = PROMO_FORMATS[format];
  const columns = format === 'wide' ? 3 : 9;
  const cellWidth = format === 'wide' ? 560 : 230;
  const sheet = await browser.newPage({ viewport: { width: columns * (cellWidth + 8), height: 400 } });
  try {
    await sheet.setContent(`<style>body{margin:0;background:#444;display:grid;grid-template-columns:repeat(${columns},${cellWidth}px);gap:8px;font:14px sans-serif;color:#fff}
      figure{margin:0}img{display:block;width:${cellWidth}px;height:${Math.round((cellWidth * height) / width)}px}</style>${cells.join('')}`);
    const sheetPath = join(takeDir, 'contact-sheet.jpg');
    await sheet.screenshot({ path: sheetPath, type: 'jpeg', quality: 85, fullPage: true });
    return { problems, sheetPath };
  } finally {
    await sheet.close();
  }
}

/** Capture every frame, split across parallel pages. Returns the frame count. */
export async function renderFrames(
  browser: Browser, takeDir: string, framesDir: string, timeline: PromoTimeline, format: PromoFormat, workers = 4,
): Promise<number> {
  rmSync(framesDir, { recursive: true, force: true });
  mkdirSync(framesDir, { recursive: true });
  const total = Math.round(timeline.durationSec * PROMO_FPS);
  const chunk = Math.ceil(total / workers);
  await Promise.all(Array.from({ length: workers }, async (_, w) => {
    const from = w * chunk;
    const to = Math.min(total, from + chunk);
    if (from >= to) return;
    const page = await openTake(browser, takeDir, timeline, format, []);
    try {
      for (let i = from; i < to; i++) {
        await seek(page, i / PROMO_FPS);
        await page.screenshot({ path: join(framesDir, `${String(i).padStart(5, '0')}.jpg`), type: 'jpeg', quality: 95 });
      }
    } finally {
      await page.context().close();
    }
  }));
  return total;
}

export interface EncodeOptions {
  framesDir: string;
  outputPath: string;
  durationSec: number;
  musicPath?: string;
  voice: Array<{ path: string; startSec: number }>;
  crf: number;
  preset: string;
}

/** ffmpeg arguments: frames plus music that ducks under the voiceover. */
export function buildEncodeArgs(o: EncodeOptions): string[] {
  const args = ['-y', '-v', 'error', '-framerate', String(PROMO_FPS), '-i', join(o.framesDir, '%05d.jpg')];
  const filters = ['[0:v]scale=in_range=pc:out_range=tv:in_color_matrix=bt601:out_color_matrix=bt709,format=yuv420p[v]'];
  let input = 1;
  if (o.musicPath) {
    args.push('-stream_loop', '-1', '-i', o.musicPath);
    filters.push(`[${input++}:a]aformat=sample_rates=48000:channel_layouts=stereo,atrim=duration=${o.durationSec.toFixed(3)},volume=${o.voice.length ? 0.5 : 0.9}[music]`);
  }
  if (o.voice.length) {
    const labels = o.voice.map((v, i) => {
      args.push('-i', v.path);
      filters.push(`[${input++}:a]aformat=sample_rates=48000:channel_layouts=stereo,adelay=${Math.round(v.startSec * 1000)}:all=1[v${i}]`);
      return `[v${i}]`;
    });
    filters.push(`${labels.join('')}amix=inputs=${labels.length}:normalize=0,apad=whole_dur=${o.durationSec.toFixed(3)}[voice]`);
  }
  let audio: string | undefined;
  if (o.musicPath && o.voice.length) {
    filters.push('[voice]asplit[say][key]', '[music][key]sidechaincompress=threshold=0.03:ratio=6:attack=15:release=250[bed]', '[bed][say]amix=inputs=2:normalize=0[mix]');
    audio = '[mix]';
  } else if (o.musicPath) audio = '[music]';
  else if (o.voice.length) audio = '[voice]';
  if (audio) filters.push(`${audio}loudnorm=I=-14:TP=-1.5:LRA=11,aresample=48000[a]`);

  args.push('-filter_complex', filters.join(';'), '-map', '[v]');
  if (audio) args.push('-map', '[a]', '-c:a', 'aac', '-b:a', '192k');
  args.push(
    '-c:v', 'libx264', '-preset', o.preset, '-crf', String(o.crf),
    '-x264-params', 'aq-mode=3:aq-strength=0.8:deblock=1,1:colorprim=bt709:transfer=bt709:colormatrix=bt709',
    '-colorspace', 'bt709', '-color_primaries', 'bt709', '-color_trc', 'bt709', '-color_range', 'tv',
    '-video_track_timescale', '90000', '-movflags', '+faststart', '-t', o.durationSec.toFixed(3), o.outputPath,
  );
  return args;
}

export async function encodeTake(o: EncodeOptions): Promise<void> {
  mkdirSync(dirname(o.outputPath), { recursive: true });
  await run('ffmpeg', buildEncodeArgs(o), { maxBuffer: 16 * 1024 * 1024 });
}
