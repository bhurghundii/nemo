/** After a pick: "any changes, or are we good?", until we are good. */
import { cpSync, existsSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright';
import type { NemoConfig } from '../config.js';
import type { Ask } from './action.js';
import { createBrains, type Brain, type LlmConfig } from './brain.js';
import { createMeter, describeUsage, pickTake, type PromoResult, recordVoice, renderGallery, renderTake, type FinishedTake, type Meter, type SavedTake } from './index.js';
import { buildTimeline, normalizeTake, PROMO_FORMATS, type PromoFormat, type PromoPlan, type PromoTake } from './plan.js';
import { applyEdits, revisePrompt, REVISE_SCHEMA, type ReviewResult } from './prompts.js';
import { inspectTake, writeRuntime } from './render.js';

interface Revision extends Pick<ReviewResult, 'edits'> {
  reply: string;
  scenes: Array<{ id: string; voiceover: string; beats: number }>;
}

export interface RefineOptions {
  config: NemoConfig;
  name: string;
  take: number;
  /** The pick was saved without sound; keep later revisions silent too. */
  mute?: boolean;
  ask: Ask;
  /** Model settings, given the ones the take was made with. */
  llm: (saved?: LlmConfig) => LlmConfig | undefined;
  nemoDir?: string;
  /** Test seam: replaces the configured models. */
  brains?: { think: Brain; build: Brain };
}

/** Only answers that are nothing but a yes; "good, but bigger text" is feedback. */
export function isHappy(answer: string): boolean {
  const a = answer.toLowerCase().replace(/[^a-z ]/g, '').replace(/\s+/g, ' ').trim();
  return /^(|no|n|nope|nah|none|no changes|good|all good|were good|we good|we are good|looks good|its good|perfect|its perfect|love it|i love it|great|done|lgtm|ship it|thanks|no thanks)$/.test(a);
}

/**
 * Requests to drop or restore all sound, which need no model. Anything more
 * specific, such as "mute the voice" or "no audio and bigger text", is feedback.
 */
export function audioRequest(answer: string): 'mute' | 'unmute' | undefined {
  const a = answer.toLowerCase().replace(/[^a-z ]/g, '').replace(/\s+/g, ' ').trim()
    .replace(/^(actually|ok|okay|yeah|and|can you|could you|please|just) /g, '').replace(/^(actually|please|just) /, '').replace(/ (please|pls|completely|entirely|x)$/, '');
  if (/^(unmute|unmute it|(bring|put|turn) (back )?(the )?(audio|sound)( back)?( on)?|(audio|sound) (back )?on)$/.test(a)) return 'unmute';
  if (/^(mute|mute it|silent|make it silent|(no|kill|mute|remove|drop|cut|lose|strip) (all )?(the )?(audio|sound)|turn off (the )?(audio|sound)|turn (the )?(audio|sound) off)$/.test(a)) return 'mute';
  return undefined;
}

export function loadTake(workDir: string, number: number): SavedTake {
  const dir = join(workDir, `take-${number}`);
  const file = join(dir, 'take.json');
  if (existsSync(file)) return JSON.parse(readFileSync(file, 'utf8')) as SavedTake;
  // Made before take.json existed: the plan and the runtime file say enough.
  try {
    const plan = JSON.parse(readFileSync(join(workDir, 'plan.json'), 'utf8')) as PromoPlan & { directions: string };
    const width = Number(/"width": (\d+)/.exec(readFileSync(join(dir, 'nemo.js'), 'utf8'))![1]);
    const height = Number(/"height": (\d+)/.exec(readFileSync(join(dir, 'nemo.js'), 'utf8'))![1]);
    const format = (Object.keys(PROMO_FORMATS) as PromoFormat[]).find((f) => PROMO_FORMATS[f].width === width && PROMO_FORMATS[f].height === height)!;
    const take = plan.takes[number - 1];
    if (!take || !format || !existsSync(join(dir, 'index.html'))) throw new Error('incomplete');
    return {
      take, format, purpose: 'marketing', voice: take.scenes.some((s) => s.voiceover), music: existsSync(join(dir, 'music.wav')), seed: number,
      assets: readdirSync(join(dir, 'assets')).map((f) => ({ path: `assets/${f}`, description: 'image or font from the product' })),
      clips: {}, facts: plan.facts, directions: plan.directions,
    };
  } catch {
    throw new Error(`The working files for take ${number} are gone from ${dir}, so it cannot be changed. The video itself is still saved.`);
  }
}

/** Apply spoken-line and length changes. Ids are kept because the composition uses them. */
export function applySceneChanges(take: PromoTake, changes: Revision['scenes'], voice: boolean): PromoTake {
  const byId = new Map(changes.map((c) => [c.id, c]));
  const changed = normalizeTake({
    ...take,
    scenes: take.scenes.map((s) => ({ ...s, voiceover: byId.get(s.id)?.voiceover ?? s.voiceover, beats: byId.get(s.id)?.beats ?? s.beats })),
  }, { voice });
  return { ...changed, scenes: changed.scenes.map((s, i) => ({ ...s, id: take.scenes[i].id })) };
}

/** Build a changed copy of a take as a new take. The original is left alone. */
async function reviseTake(o: RefineOptions, workDir: string, from: number, saved: SavedTake, feedback: string, earlier: string[], brain: Brain, meter: Meter): Promise<{ number: number; reply: string }> {
  const outputDir = join(resolve(o.config.outputDir), 'promo', o.name);
  const used = [...readdirSync(workDir), ...readdirSync(outputDir)].map((f) => Number(/^take-(\d+)(\.mp4)?$/.exec(f)?.[1] ?? 0));
  const number = Math.max(...used) + 1;
  const oldDir = join(workDir, `take-${from}`);
  const dir = join(workDir, `take-${number}`);
  const htmlPath = join(dir, 'index.html');
  cpSync(oldDir, dir, { recursive: true });
  const browser = await chromium.launch();
  try {
    const hasRepo = brain.readsFiles && saved.repo !== undefined && existsSync(saved.repo);
    const cwd = hasRepo ? realpathSync(saved.repo!) : dir;
    let take = saved.take;
    let html = readFileSync(htmlPath, 'utf8');
    let { timeline, voice } = await recordVoice({ config: o.config, take, dir, workDir, number, seed: saved.seed, voice: saved.voice });

    const attempt = async (sheetPath: string | undefined, problems?: string[]) => {
      const sheet = brain.sees && sheetPath && existsSync(sheetPath) ? sheetPath : undefined;
      const answer = await brain.ask<Revision>({
        prompt: revisePrompt({
          feedback, earlier, take, timeline, format: saved.format, purpose: saved.purpose, facts: saved.facts, assets: saved.assets,
          htmlPath, html: brain.readsFiles ? undefined : html, sheetPath: sheet, hasRepo, problems,
        }),
        schema: REVISE_SCHEMA, cwd, addDirs: [dir], images: sheet && !brain.readsFiles ? [sheet] : undefined,
      });
      meter.spend(answer);
      return answer.data;
    };
    const apply = async (r: Revision) => {
      const edited = applyEdits(html, r.edits);
      html = edited.html;
      writeFileSync(htmlPath, html);
      const next = applySceneChanges(take, r.scenes, Boolean(saved.voice));
      const retimed = JSON.stringify(next) !== JSON.stringify(take);
      if (retimed) {
        take = next;
        ({ timeline, voice } = await recordVoice({ config: o.config, take, dir, workDir, number, seed: saved.seed, voice: saved.voice }));
      }
      writeRuntime(dir, timeline, saved.format, saved.clips);
      return { changed: edited.applied > 0 || retimed, skipped: edited.skipped };
    };
    const check = async (): Promise<{ problems: string[]; sheetPath?: string; loads: boolean }> => {
      try {
        return { ...(await inspectTake(browser, dir, timeline, saved.format)), loads: true };
      } catch (err) {
        return { problems: [`The composition does not run: ${(err as Error).message}`], loads: false };
      }
    };

    const first = await attempt(join(dir, 'contact-sheet.jpg'));
    const applied = await apply(first);
    if (!applied.changed && applied.skipped === 0) throw new Error(`Nothing was changed. ${first.reply}`);
    let state = await check();
    if (applied.skipped) state.problems.push(`${applied.skipped} of your edits did not apply, because find did not match exactly once. Make them again.`);

    // A second look, because the first attempt was made without seeing its result.
    const before = { html, take, timeline, voice };
    const second = await attempt(state.sheetPath, state.problems);
    const touched = (await apply(second)).changed;
    if (touched) {
      const after = await check();
      if (state.loads && !after.loads) {
        ({ html, take, timeline, voice } = before);
        writeFileSync(htmlPath, html);
        writeRuntime(dir, timeline, saved.format, saved.clips);
      } else state = after;
    }
    if (!state.loads) throw new Error(state.problems[0]);
    if (!applied.changed && !touched) throw new Error('None of the edits could be applied.');

    writeFileSync(join(dir, 'take.json'), JSON.stringify({ ...saved, take }, null, 2));
    console.log(`Rendering ${timeline.durationSec.toFixed(1)}s of the new you 🎬`);
    await renderTake({ browser, config: o.config, dir, take, timeline, format: saved.format, voice, music: saved.music, seed: saved.seed, videoPath: join(outputDir, `take-${number}.mp4`) });
    updateGallery(o, workDir, outputDir, saved);
    return { number, reply: first.reply };
  } catch (err) {
    rmSync(dir, { recursive: true, force: true });
    rmSync(join(outputDir, `take-${number}.mp4`), { force: true });
    throw err;
  } finally {
    await browser.close();
  }
}

function updateGallery(o: RefineOptions, workDir: string, outputDir: string, saved: SavedTake): void {
  const numbers = readdirSync(outputDir).flatMap((f) => /^take-(\d+)\.mp4$/.exec(f)?.[1] ?? []).map(Number).sort((a, b) => a - b);
  const takes = numbers.flatMap((number): FinishedTake[] => {
    try {
      const { take } = loadTake(workDir, number);
      return [{ number, title: take.title, concept: take.concept, videoPath: join(outputDir, `take-${number}.mp4`), durationSec: buildTimeline(take, {}).durationSec }];
    } catch {
      return [];
    }
  });
  writeFileSync(join(outputDir, 'index.html'), renderGallery(o.name, saved.directions, saved.format, takes));
}

/** Straight after a build: choose a take, then refine it. */
export async function chooseAndRefine(o: Omit<RefineOptions, 'name' | 'take' | 'mute'> & { result: PromoResult }): Promise<void> {
  const { name, takes } = o.result;
  let take = takes.length === 1 ? takes[0].number : undefined;
  while (take === undefined) {
    const answer = (await o.ask(`\nWhich one is the one? Type ${takes.map((t) => t.number).join(', ')}, or press Enter to decide later.\n> `)).trim();
    if (!answer) {
      console.log(`No rush. When you know:\n  nemo pick ${name} <take>`);
      return;
    }
    take = takes.find((t) => String(t.number) === answer)?.number;
  }
  console.log(`Great taste, obviously ❇️  Saved ${pickTake(name, take, o.config.outputDir)}`);
  await refinePick({ ...o, name, take });
}

export async function refinePick(o: RefineOptions): Promise<void> {
  const workDir = join(resolve(o.nemoDir ?? '.nemo'), 'promo', o.name);
  const earlier: string[] = [];
  let current = o.take;
  let mute = o.mute ?? false;
  let session: { brain: Brain; meter: Meter } | undefined;
  while (true) {
    const feedback = (await o.ask('\nAny changes, or are we good? Tell me what to fix, or press Enter if it is perfect.\n> ')).trim();
    if (isHappy(feedback)) break;
    try {
      const audio = audioRequest(feedback);
      if (audio) {
        mute = audio === 'mute';
        const saved = pickTake(o.name, current, o.config.outputDir, mute);
        console.log(mute ? `Shhh 🤫  Audio killed: ${saved}\nSay "unmute" if you miss it.` : `And we're loud again 🔊  ${saved}`);
        continue;
      }
      const saved = loadTake(workDir, current);
      if (typeof saved.music === 'string' && !existsSync(saved.music)) throw new Error(`The music file has moved: ${saved.music}`);
      if (!session) {
        const brains = o.brains ?? await createBrains(o.llm(saved.llm));
        // Only the build model works here, so only it decides whether this was free.
        session = { brain: brains.build, meter: createMeter({ think: brains.build, build: brains.build }) };
      }
      console.log(`\nSay less. Reworking take ${current} with ${session.brain.label} ✂️${session.brain.label.startsWith('claude') ? '  (usually about $1 at API list prices)' : ''}`);
      const { number, reply } = await reviseTake(o, workDir, current, saved, feedback, earlier, session.brain, session.meter);
      earlier.push(feedback);
      console.log(`\n${reply}\nSaved as take ${number} and picked: ${pickTake(o.name, number, o.config.outputDir, mute)}${mute ? ' (still muted)' : ''}`);
      console.log(`Liked it better before? nemo pick ${o.name} ${current}`);
      current = number;
    } catch (err) {
      console.error(`\nThat change did not work: ${(err as Error).message}\nTake ${current} is still your pick.`);
    }
  }
  console.log("\nThen we're good. That's a wrap 🎬");
  if (session) console.log(describeUsage(session.meter.usage));
}
