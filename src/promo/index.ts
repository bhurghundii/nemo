/**
 * `nemo promo`: directions + a codebase in, several finished takes out.
 *
 *   study repo (once) -> plan N takes -> voiceover -> beat grid -> compose -> review -> render
 */
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { chromium, type Browser } from 'playwright';
import type { ArgoConfig } from '../config.js';
import { generateClips } from '../tts/generate.js';
import { escapeHtml } from '../html-escape.js';
import { importOptional, KOKORO_DEP } from '../optional-deps.js';
import { createBrains, type AskResult, type Brain, type LlmConfig } from './brain.js';
import { encodeStereoWav, synthesizeBeat } from './beat.js';
import {
  buildTimeline, normalizeTake, PLAN_SCHEMA, PROMO_FORMATS, resolveAsset, slugify,
  type PromoFormat, type PromoPlan, type PromoTake, type PromoTimeline,
} from './plan.js';
import {
  applyEdits, composePrompt, COMPOSE_SCHEMA, planPrompt, reviewPrompt, REVIEW_SCHEMA,
  type ReviewResult, type TakeContext,
} from './prompts.js';
import { assetPaths, copyIntoTake, previews, stageAssets, type OwnAssets } from './assets.js';
import type { Idea, Purpose } from './ideas.js';
import { grounded, loadContext, type RepoContext } from './context.js';
import { gatherSource } from './source.js';
import type { ClipInfo } from './motion.js';
import { encodeTake, inspectTake, PROMO_FPS, renderFrames, writeRuntime } from './render.js';

export interface PromoOptions {
  directions: string;
  config: ArgoConfig;
  /** Codebase to promote. */
  repo: string;
  takes: number;
  durationSec: number;
  format: PromoFormat;
  /** false disables the voiceover; a string picks a voice. */
  voice: boolean | string;
  /** false disables music; a string is a track to use instead of the synthesized one. */
  music: boolean | string;
  reviewRounds: number;
  name?: string;
  urls?: string[];
  llm?: LlmConfig;
  purpose?: Purpose;
  /** A concept already chosen in `nemo action`; planned as a single take. */
  idea?: Idea;
  /** Files or folders of the user's own to feature. */
  assets?: string[];
  /** Already staged by `nemo action`. */
  ownAssets?: OwnAssets;
  /** Notes and running costs carried over from `nemo action`. */
  context?: RepoContext;
  meter?: Meter;
  /** Study the repo again even if the saved notes still hold. */
  refresh?: boolean;
  argoDir?: string;
  /** Test seam: replaces the configured models. */
  brains?: { think: Brain; build: Brain };
}

export interface FinishedTake {
  number: number;
  title: string;
  concept: string;
  videoPath: string;
  durationSec: number;
}

export interface PromoResult {
  name: string;
  outputDir: string;
  galleryPath: string;
  takes: FinishedTake[];
  failures: Array<{ number: number; title: string; error: string }>;
  usage: Usage;
}

/** Running total across every model call. */
export interface Usage {
  costUsd: number;
  inputTokens: number;
  outputTokens: number;
  /** True when every model used runs on this machine. */
  local: boolean;
}

export interface Meter {
  usage: Usage;
  spend: (r: AskResult<unknown>) => void;
}

export function createMeter({ think, build }: { think: Brain; build: Brain }): Meter {
  const usage: Usage = { costUsd: 0, inputTokens: 0, outputTokens: 0, local: think.local && build.local };
  return {
    usage,
    spend: (r) => {
      usage.costUsd += r.costUsd ?? 0;
      usage.inputTokens += r.inputTokens ?? 0;
      usage.outputTokens += r.outputTokens ?? 0;
    },
  };
}

export function describeUsage(u: Usage): string {
  const tokens = u.inputTokens + u.outputTokens;
  if (u.local) return 'The bill, bestie: nothing. That all ran on your machine.';
  const parts = [
    ...(u.costUsd > 0 ? [`about $${u.costUsd.toFixed(2)} of Claude usage at API list prices`] : []),
    ...(tokens > 0 ? [`${tokens.toLocaleString('en-US')} tokens on your other model(s)`] : []),
  ];
  return `The bill, bestie: ${parts.join(', plus ') || 'not reported by the model'}.`;
}

interface PreparedTake {
  number: number;
  take: PromoTake;
  timeline: PromoTimeline;
  dir: string;
  voice: Array<{ path: string; startSec: number }>;
  assets: TakeContext['assets'];
  music: string | boolean;
}

/** Everything needed to change a take later, kept beside its composition. */
export interface SavedTake {
  take: PromoTake;
  format: PromoFormat;
  purpose: Purpose;
  voice: string | boolean;
  music: string | boolean;
  /** Keeps the generated beat the same across revisions. */
  seed: number;
  assets: TakeContext['assets'];
  clips: Record<string, ClipInfo>;
  repo?: string;
  facts: PromoPlan['facts'];
  directions: string;
  /** Models it was made with, so a free take is not revised by a paid one. */
  llm?: LlmConfig;
}

/** Speak a take's script, then time its scenes around the result. */
export async function recordVoice(o: {
  config: ArgoConfig; take: PromoTake; dir: string; workDir: string; number: number; seed: number; voice: string | boolean;
}): Promise<{ timeline: PromoTimeline; voice: PreparedTake['voice'] }> {
  const clips: Record<string, { path: string; sec: number }> = {};
  if (o.take.scenes.some((s) => s.voiceover)) {
    console.log(`  [take ${o.number}] warming up the vocal cords 🎙️`);
    const manifestPath = join(o.dir, 'voice.scenes.json');
    writeFileSync(manifestPath, JSON.stringify(o.take.scenes.map((s) => ({ scene: s.id, text: s.voiceover })), null, 2));
    const engine = o.config.tts.engine ?? new (await import('../tts/kokoro.js')).KokoroEngine();
    const results = await generateClips({
      // Named by seed, so revisions reuse every line that did not change.
      manifestPath, demoName: `take-${o.seed}`, engine, projectRoot: o.workDir,
      defaults: { voice: typeof o.voice === 'string' ? o.voice : o.config.tts.defaultVoice, speed: o.config.tts.defaultSpeed },
    });
    for (const c of results) clips[c.scene] = { path: c.clipPath, sec: c.durationMs / 1000 };
  }
  const timeline = buildTimeline(o.take, Object.fromEntries(Object.entries(clips).map(([id, c]) => [id, c.sec])));
  return {
    timeline,
    voice: timeline.scenes.flatMap((s) => s.voiceStartSec === undefined ? [] : [{ path: clips[s.id].path, startSec: s.voiceStartSec }]),
  };
}

export async function renderTake(o: {
  browser: Browser; config: ArgoConfig; dir: string; take: PromoTake; timeline: PromoTimeline; format: PromoFormat;
  voice: PreparedTake['voice']; music: string | boolean; seed: number; videoPath: string;
}): Promise<void> {
  let musicPath: string | undefined;
  if (typeof o.music === 'string') musicPath = o.music;
  else if (o.music) {
    musicPath = join(o.dir, 'music.wav');
    writeFileSync(musicPath, encodeStereoWav(synthesizeBeat(o.timeline, o.take.music.style, o.seed)));
  }
  const framesDir = join(o.dir, 'frames');
  await renderFrames(o.browser, o.dir, framesDir, o.timeline, o.format);
  await encodeTake({
    framesDir, outputPath: o.videoPath, durationSec: o.timeline.durationSec, musicPath, voice: o.voice,
    crf: o.config.export.crf, preset: o.config.export.preset,
  });
  rmSync(framesDir, { recursive: true, force: true });
}

/** Fail on missing tools before spending any model time. */
async function preflight(o: PromoOptions): Promise<void> {
  if (spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status !== 0) {
    throw new Error('ffmpeg not found. Run: nemo doctor');
  }
  if (typeof o.music === 'string' && !existsSync(o.music)) throw new Error(`Music file not found: ${o.music}`);
  if (!existsSync(o.repo) || !statSync(o.repo).isDirectory()) throw new Error(`Not a directory: ${o.repo}`);
  if (o.voice && !o.config.tts.engine) await importOptional(() => import('kokoro-js'), KOKORO_DEP);
}

/** First unused name, so a new run never overwrites takes you have not picked from. */
function freeName(base: string, ...parents: string[]): string {
  for (let n = 1; ; n++) {
    const name = n === 1 ? base : `${base}-${n}`;
    if (parents.every((p) => !existsSync(join(p, name)))) return name;
  }
}

async function captureUrls(browser: Browser, urls: string[], dir: string): Promise<string[]> {
  mkdirSync(dir, { recursive: true });
  const files: string[] = [];
  for (const [i, url] of urls.entries()) {
    for (const [label, viewport] of [['desktop', { width: 1440, height: 900 }], ['mobile', { width: 430, height: 932 }]] as const) {
      const page = await browser.newPage({ viewport, deviceScaleFactor: 2 });
      try {
        await page.goto(url, { waitUntil: 'load', timeout: 30_000 });
        await page.waitForTimeout(1500);
        const file = join(dir, `screenshot-${i + 1}-${label}.png`);
        await page.screenshot({ path: file });
        files.push(file);
      } finally {
        await page.close();
      }
    }
  }
  return files;
}

async function composeTake(o: PromoOptions, brain: Brain, browser: Browser, repo: string, plan: PromoPlan, p: PreparedTake, context: RepoContext, source: string | undefined, spend: (r: AskResult<unknown>) => void): Promise<void> {
  const tag = `  [take ${p.number}]`;
  const ctx: TakeContext = { purpose: o.purpose ?? 'marketing', plan, take: p.take, timeline: p.timeline, format: o.format, directions: o.directions, assets: p.assets, context, source };
  const htmlPath = join(p.dir, 'index.html');

  console.log(`${tag} yep yep, generating "${p.take.title}" ❇️`);
  const composed = await brain.ask<{ html: string }>({ prompt: composePrompt(ctx), schema: COMPOSE_SCHEMA, cwd: repo, addDirs: [p.dir] });
  spend(composed);
  let html = composed.data.html;
  writeFileSync(htmlPath, html);

  // A composition that does not load still gets a review: the error is the brief.
  const check = async () => {
    try {
      const seen = await inspectTake(browser, p.dir, p.timeline, o.format);
      const unused = p.assets.filter((a) => a.description.startsWith('CLIENT FILE') && !html.includes(a.path));
      return { ...seen, problems: [...unused.map((a) => `The client's file ${a.path} is never used`), ...seen.problems], loads: true };
    } catch (err) {
      return { problems: [`The composition does not run: ${(err as Error).message}`], sheetPath: undefined, loads: false };
    }
  };

  let current = await check();
  for (let round = 1; round <= o.reviewRounds || (!current.loads && round <= o.reviewRounds + 2); round++) {
    const sheetPath = brain.sees ? current.sheetPath : undefined;
    // Without stills or a reported problem there is nothing to review.
    if (!sheetPath && current.problems.length === 0) break;
    const review = await brain.ask<ReviewResult>({
      // The composition is the source that matters here, so the repo is left out.
      prompt: reviewPrompt({ ...ctx, sheetPath, htmlPath, problems: current.problems, html: brain.readsFiles ? undefined : html }),
      schema: REVIEW_SCHEMA, cwd: repo, addDirs: [p.dir],
      images: sheetPath && !brain.readsFiles ? [sheetPath] : undefined,
    });
    spend(review);
    if (review.data.edits.length === 0) {
      console.log(`${tag} review ${round}: ${current.loads ? 'approved. Gorgeous, no notes 💅' : 'still broken and I could not find a fix'}`);
      break;
    }
    const edited = applyEdits(html, review.data.edits);
    writeFileSync(htmlPath, edited.html);
    const previous = html;
    html = edited.html;
    const next = await check();
    if (current.loads && !next.loads) {
      html = previous;
      writeFileSync(htmlPath, html);
      console.log(`${tag} review ${round}: my edits broke it, so I kept the previous version. We move.`);
      break;
    }
    current = next;
    console.log(`${tag} review ${round}: ${review.data.notes}${edited.skipped ? ` (${edited.skipped} edit(s) did not apply)` : ''}`);
  }
  if (!current.loads) throw new Error(current.problems[0]);
}

export async function runPromo(o: PromoOptions): Promise<PromoResult> {
  await preflight(o);
  // Checked before anything is spent.
  const ownPaths = o.ownAssets ? [] : assetPaths(realpathSync(o.repo), o.assets);
  const { think, build } = o.brains ?? await createBrains(o.llm);
  const repo = realpathSync(o.repo);
  const workRoot = join(resolve(o.argoDir ?? '.argo'), 'promo');
  const outRoot = join(resolve(o.config.outputDir), 'promo');
  const { usage, spend } = o.meter ?? createMeter({ think, build });
  const purpose = o.purpose ?? 'marketing';
  const takeCount = o.idea ? 1 : o.takes;
  // A chosen concept says what to look for in the code better than bare directions.
  const goal = o.idea ? `${o.directions}\n${o.idea.title}: ${o.idea.story}` : o.directions;

  const browser = await chromium.launch();
  try {
    const stageDir = join(workRoot, '.assets', String(Date.now()));
    const own = o.ownAssets ?? await stageAssets(ownPaths, stageDir);
    const ownPreviews = previews(own.files);
    if (own.files.length) console.log(`Putting your files in the spotlight: ${own.files.map((f) => f.name).join(', ')}`);
    let screenshots: string[] = [];
    const shotsDir = join(workRoot, '.screenshots', String(Date.now()));
    if (o.urls?.length) {
      console.log('Ooh, show me the goods. Screenshotting your product 📸');
      screenshots = await captureUrls(browser, o.urls, shotsDir);
    }

    const context = o.context ?? await loadContext({ brain: think, repo, workRoot, refresh: o.refresh, onUsage: spend });
    console.log(o.idea ? `Planning "${o.idea.title}" shot by shot...` : `Dreaming up ${takeCount} take(s)...`);
    const source = think.readsFiles ? undefined : await gatherSource(think, repo, goal, spend);
    const planned = await think.ask<Pick<PromoPlan, 'facts' | 'takes'>>({
      prompt: planPrompt({ context, purpose, idea: o.idea, directions: o.directions || '(none; use your judgement)', takes: takeCount, durationSec: o.durationSec, format: o.format, voice: Boolean(o.voice), screenshots, source, ownAssets: own.files }),
      schema: PLAN_SCHEMA, cwd: repo, addDirs: [...(screenshots.length ? [shotsDir] : []), ...(own.files.length ? [dirname(own.files[0].path)] : [])],
      images: think.sees && !think.readsFiles ? [...screenshots, ...ownPreviews] : undefined,
    });
    spend(planned);
    const plan: PromoPlan = {
      product: context.product,
      summary: context.summary,
      assets: context.assets,
      facts: [...context.facts, ...grounded(repo, planned.data.facts, (f) => f.claim)],
      takes: planned.data.takes.slice(0, takeCount).map((t) => normalizeTake(t, { voice: Boolean(o.voice) })),
    };
    if (plan.takes.length === 0) throw new Error('The plan came back with no takes.');

    const name = freeName(o.name ?? (slugify(plan.product) || 'promo'), workRoot, outRoot);
    const workDir = join(workRoot, name);
    const outputDir = join(outRoot, name);
    mkdirSync(workDir, { recursive: true });
    mkdirSync(outputDir, { recursive: true });
    writeFileSync(join(workDir, 'plan.json'), JSON.stringify({ directions: o.directions, ...plan }, null, 2));
    console.log(`\n${plan.product}: ${plan.summary}`);
    plan.takes.forEach((t, i) => console.log(`  ${i + 1}. ${t.title}: ${t.concept}`));
    console.log('\nTold you I had range. Making them now 💅\n');

    // Voice first: spoken length decides scene length. Sequential, because
    // Kokoro cannot generate concurrently.
    const prepared: PreparedTake[] = [];
    for (const [i, take] of plan.takes.entries()) {
      const number = i + 1;
      const dir = join(workDir, `take-${number}`);
      mkdirSync(join(dir, 'assets'), { recursive: true });

      const { timeline, voice } = await recordVoice({ config: o.config, take, dir, workDir, number, seed: number, voice: o.voice });

      const assets: TakeContext['assets'] = [];
      const addAsset = (file: string, description: string) => {
        const path = `assets/${assets.length + 1}-${basename(file).replace(/[^a-zA-Z0-9._-]/g, '_')}`;
        copyFileSync(file, join(dir, path));
        assets.push({ path, description });
      };
      for (const a of plan.assets) {
        const file = resolveAsset(repo, a.path);
        if (file) addAsset(file, a.description);
        else if (number === 1) console.warn(`  Skipped unusable asset: ${a.path}`);
      }
      for (const s of screenshots) addAsset(s, 'screenshot of the running product');

      const clipInfo: Record<string, ClipInfo> = {};
      for (const a of own.files) {
        const path = copyIntoTake(a, dir);
        assets.push({ path, description: `CLIENT FILE "${a.name}", ${a.description}`, clip: a.kind === 'clip' });
        if (a.kind === 'clip') clipInfo[path] = { frames: readdirSync(join(dir, path)).length, fps: PROMO_FPS };
      }

      writeRuntime(dir, timeline, o.format, clipInfo);
      const music = typeof o.music === 'string' ? resolve(o.music) : o.music && own.musicPath ? own.musicPath : o.music;
      const saved: SavedTake = {
        take, format: o.format, purpose, voice: o.voice, music, seed: number, assets, clips: clipInfo,
        repo, facts: plan.facts, directions: o.directions, llm: o.llm,
      };
      writeFileSync(join(dir, 'take.json'), JSON.stringify(saved, null, 2));
      prepared.push({ number, take, timeline, dir, assets, voice, music });
    }

    const failures: PromoResult['failures'] = [];
    const fail = (p: PreparedTake, err: unknown) => {
      const error = err instanceof Error ? err.message : String(err);
      failures.push({ number: p.number, title: p.take.title, error });
      console.error(`  [take ${p.number}] failed: ${error}`);
    };
    const buildSource = build.readsFiles ? undefined
      : (source ?? await gatherSource(build, repo, goal, spend)).slice(0, build.sourceBudget);
    const compose = (p: PreparedTake) =>
      composeTake(o, build, browser, repo, plan, p, context, buildSource, spend).then(() => true, (err) => { fail(p, err); return false; });
    // One machine cannot run several takes at once any faster than one by one.
    const composedOk: boolean[] = [];
    if (build.local) for (const p of prepared) composedOk.push(await compose(p));
    else composedOk.push(...await Promise.all(prepared.map(compose)));

    // Rendering already uses several pages per take, so takes go one at a time.
    const finished: FinishedTake[] = [];
    for (const p of prepared.filter((_, i) => composedOk[i])) {
      try {
        console.log(`  [take ${p.number}] rendering ${p.timeline.durationSec.toFixed(1)}s of pure main character energy 🎬`);
        const videoPath = join(outputDir, `take-${p.number}.mp4`);
        await renderTake({ ...p, browser, config: o.config, format: o.format, seed: p.number, videoPath });
        finished.push({ number: p.number, title: p.take.title, concept: p.take.concept, videoPath, durationSec: p.timeline.durationSec });
      } catch (err) {
        fail(p, err);
      }
    }

    const galleryPath = join(outputDir, 'index.html');
    if (finished.length > 0) writeFileSync(galleryPath, renderGallery(name, o.directions, o.format, finished));
    return { name, outputDir, galleryPath, takes: finished, failures, usage };
  } finally {
    await browser.close();
  }
}

/** Side-by-side page for choosing a take. */
export function renderGallery(name: string, directions: string, format: PromoFormat, takes: FinishedTake[]): string {
  const { width, height } = PROMO_FORMATS[format];
  const cards = takes.map((t) => `
  <article>
    <video src="${escapeHtml(basename(t.videoPath))}" controls loop playsinline preload="auto"></video>
    <h2>${t.number}. ${escapeHtml(t.title)}</h2>
    <p>${escapeHtml(t.concept)}</p>
    <code>nemo pick ${escapeHtml(name)} ${t.number}</code>
  </article>`).join('');
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width">
<title>${escapeHtml(name)} takes</title>
<style>
  :root { color-scheme: light dark; }
  body { font: 16px/1.5 system-ui, sans-serif; margin: 2rem; }
  header { max-width: 70ch; margin-bottom: 2rem; }
  main { display: grid; gap: 2rem; grid-template-columns: repeat(auto-fill, minmax(min(100%, ${format === 'wide' ? 480 : 300}px), 1fr)); }
  video { width: 100%; aspect-ratio: ${width} / ${height}; background: #000; border-radius: 8px; }
  h1, h2 { line-height: 1.2; } h2 { font-size: 1.15rem; margin: .75rem 0 .25rem; } p { margin: 0 0 .75rem; }
  code { user-select: all; padding: .3rem .5rem; border: 1px solid #8886; border-radius: 4px; }
</style></head>
<body><header><h1>${escapeHtml(name)}</h1><p>${escapeHtml(directions)}</p></header>
<main>${cards}
</main>
<script>
  const videos = [...document.querySelectorAll('video')];
  for (const v of videos) v.addEventListener('play', () => videos.forEach((o) => o !== v && o.pause()));
</script></body></html>
`;
}

/** Copy the chosen take to `<outputDir>/<name>.mp4`, without its sound if `mute`. The take itself keeps it. */
export function pickTake(name: string, take: number, outputDir: string, mute = false): string {
  const source = join(outputDir, 'promo', name, `take-${take}.mp4`);
  if (!existsSync(source)) throw new Error(`No take ${take} for "${name}" (looked for ${source}).`);
  const target = join(outputDir, `${name}.mp4`);
  // Re-picking may replace an earlier pick, but never a video this promo did not make.
  const marker = join(outputDir, 'promo', name, 'picked.txt');
  if (existsSync(target) && !existsSync(marker)) {
    throw new Error(`${target} already exists and is not from this promo. Move it first.`);
  }
  if (mute) {
    const r = spawnSync('ffmpeg', ['-y', '-v', 'error', '-i', source, '-map', '0:v', '-c', 'copy', '-an', '-movflags', '+faststart', target], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`Could not remove the audio: ${r.stderr?.trim() || r.error?.message}`);
  } else copyFileSync(source, target);
  writeFileSync(marker, `take-${take}\n`);
  return target;
}
