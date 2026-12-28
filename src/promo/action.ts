/**
 * `nemo action`: a short conversation that ends in a video concept you like.
 * Everything before the final yes is cheap text; only that yes starts a build.
 */
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline/promises';
import type { ArgoConfig } from '../config.js';
import { ASSETS_FOLDER, assetPaths, splitPaths, stageAssets } from './assets.js';
import { createBrains, type Brain, type LlmConfig } from './brain.js';
import { loadContext } from './context.js';
import { brainstorm, PURPOSES, refineIdea, type Idea, type Purpose } from './ideas.js';
import { createMeter, describeUsage, type PromoOptions } from './index.js';
import { PROMO_FORMATS, slugify, type PromoFormat } from './plan.js';

/** A chosen concept. Saved so it can be built later with `nemo promo --brief`. */
export interface Brief {
  repo: string;
  purpose: Purpose;
  directions: string;
  idea: Idea;
  format: PromoFormat;
  durationSec: number;
  voice: boolean;
  /** Original paths of the user's own files. */
  assets: string[];
}

export type Ask = (question: string) => Promise<string>;

export interface ActionOptions {
  config: ArgoConfig;
  repo: string;
  llm?: LlmConfig;
  refresh?: boolean;
  argoDir?: string;
  ask: Ask;
  /** Starts the expensive part. */
  build: (options: Partial<PromoOptions> & { brief: Brief }) => Promise<void>;
  /** Test seam: replaces the configured models. */
  brains?: { think: Brain; build: Brain };
}

export const PURPOSE_DEFAULTS: Record<Purpose, Pick<Brief, 'format' | 'durationSec' | 'voice'>> = {
  marketing: { format: 'vertical', durationSec: 20, voice: true },
  // Long enough to follow along; how-tos are mostly watched beside the product.
  instructional: { format: 'wide', durationSec: 50, voice: true },
};

const IDEA_COUNT = 4;

export function parsePurpose(answer: string): Purpose | undefined {
  const a = answer.trim().toLowerCase();
  if (/^(1|m|market|ad\b|promo)/.test(a)) return 'marketing';
  if (/^(2|d|i|how|tutorial)/.test(a)) return 'instructional';
  return undefined;
}

type Settings = Pick<Brief, 'format' | 'durationSec' | 'voice'>;

/** Read answers like "wide 45 no voice". Undefined if any of it makes no sense. */
export function parseSettings(answer: string, defaults: Settings): Settings | undefined {
  const settings = { ...defaults };
  const text = answer.toLowerCase().replace(/\b(no|without)[\s-]+(voiceover|voice)\b/g, 'novoice').replace(/(\d)\s*(seconds?|secs?|s)\b/g, '$1');
  for (const word of text.split(/[\s,]+/).filter(Boolean)) {
    if (word in PROMO_FORMATS) settings.format = word as PromoFormat;
    else if (word === 'novoice') settings.voice = false;
    else if (word === 'voice' || word === 'voiceover') settings.voice = true;
    else if (/^\d+$/.test(word) && Number(word) >= 5 && Number(word) <= 90) settings.durationSec = Number(word);
    else return undefined;
  }
  return settings;
}

const describeSettings = (s: Settings) => `${s.format}, ${s.durationSec} seconds, ${s.voice ? 'with voiceover' : 'no voiceover'}`;
const show = (idea: Idea) => `   Opens on: ${idea.hook}\n   Story: ${idea.story}\n   Look: ${idea.look}`;

export function readBrief(file: string): Brief {
  let brief: Brief;
  try {
    brief = JSON.parse(readFileSync(file, 'utf8')) as Brief;
  } catch (err) {
    throw new Error(`Could not read the brief ${file}: ${(err as Error).message}`);
  }
  if (!brief.idea?.title || !PURPOSES.includes(brief.purpose) || !(brief.format in PROMO_FORMATS)) {
    throw new Error(`${file} is not a brief made by nemo action.`);
  }
  return brief;
}

export async function runAction(o: ActionOptions): Promise<void> {
  const repo = realpathSync(o.repo);
  const workRoot = join(resolve(o.argoDir ?? '.argo'), 'promo');
  const brains = o.brains ?? await createBrains(o.llm);
  const meter = createMeter(brains);
  const { think } = brains;

  console.log(`\nnemo, ACTION 🎬  (thinking with ${think.label}${brains.build === think ? '' : `, building with ${brains.build.label}`})\n`);
  let purpose: Purpose | undefined;
  while (!purpose) {
    purpose = parsePurpose(await o.ask('What are we making?\n  1. Marketing: ads, launches, short-form\n  2. Docs or instructional: show people how to do something\n> '));
    if (!purpose) console.log('Just a 1 or a 2, babe.\n');
  }

  console.log('');
  const context = await loadContext({ brain: think, repo, workRoot, refresh: o.refresh, onUsage: meter.spend });
  console.log(`\n${context.product}: ${context.summary}\n`);
  if (purpose === 'instructional' && context.workflows.length > 0) {
    console.log(`Things I could teach:\n${context.workflows.map((w) => `  - ${w.name}`).join('\n')}\n`);
  }
  let directions = (await o.ask('Anything specific you want? Press Enter and I will surprise you.\n> ')).trim();

  let assets: string[] | undefined;
  while (!assets) {
    const answer = await o.ask(`\nGot files for me to use? Logos, screenshots, fonts, clips, a music track.\nDrag them in or type paths, or press Enter to skip. Anything in ${ASSETS_FOLDER}/ is included already.\n> `);
    try {
      assets = assetPaths(repo, splitPaths(answer));
    } catch (err) {
      console.log((err as Error).message);
    }
  }
  const own = await stageAssets(assets, join(workRoot, '.assets', String(Date.now())));
  if (assets.length) console.log(`Ooh, goodies: ${assets.map((f) => basename(f)).join(', ')} 😍`);

  const seen: Idea[] = [];
  let idea: Idea | undefined;
  while (!idea) {
    console.log('\nCooking up ideas...\n');
    const ideas = await brainstorm({ brain: think, repo, context, purpose, directions, ownAssets: own.files, count: IDEA_COUNT, seen, onUsage: meter.spend });
    seen.push(...ideas);
    ideas.forEach((i, n) => console.log(`${n + 1}. ${i.title}\n${show(i)}\n`));
    while (true) {
      const answer = (await o.ask(`Pick one (1-${ideas.length}), press Enter for fresh ideas, or tell me what you want instead.\n> `)).trim();
      if (/^\d+$/.test(answer)) {
        idea = ideas[Number(answer) - 1];
        if (idea) break;
        console.log(`There are only ${ideas.length}, but I admire the ambition.\n`);
        continue;
      }
      if (answer) directions = [directions, answer].filter(Boolean).join('\n');
      break;
    }
  }

  console.log(`\nOoh, "${idea.title}". Great taste.\n`);
  while (true) {
    const feedback = (await o.ask('What should change? Press Enter if you love it.\n> ')).trim();
    if (!feedback) break;
    console.log('\nOn it...\n');
    idea = await refineIdea({ brain: think, repo, context, purpose, directions, ownAssets: own.files, idea, feedback, onUsage: meter.spend });
    console.log(`${idea.title}\n${show(idea)}\n`);
  }

  let settings: Settings | undefined;
  while (!settings) {
    const defaults = PURPOSE_DEFAULTS[purpose];
    settings = parseSettings(await o.ask(`\nFormat: ${describeSettings(defaults)}. Press Enter to keep it, or type changes like "square 30 no voice".\n> `), defaults);
    if (!settings) console.log(`I know vertical, square, wide, 5 to 90 seconds, and "no voice".`);
  }

  const brief: Brief = { repo, purpose, directions, idea, ...settings, assets };
  const briefPath = join(workRoot, 'briefs', `${slugify(`${context.product} ${idea.title}`) || 'brief'}.json`);
  mkdirSync(dirname(briefPath), { recursive: true });
  writeFileSync(briefPath, JSON.stringify(brief, null, 2));

  const cost = brains.build.local
    ? 'It runs on your machine, so it is free but can be slow.'
    : `This is the pricey part: ${brains.build.label} writes and reviews the whole animation.`;
  const yes = /^y/i.test((await o.ask(`\nReady to build "${idea.title}": ${describeSettings(settings)}.\n${cost}\nBuild it now? (y/N) `)).trim());
  if (!yes) {
    console.log(`\nSaved for later, no hard feelings. Build it any time with:\n  nemo promo --brief ${JSON.stringify(briefPath)}`);
    console.log(describeUsage(meter.usage));
    return;
  }
  await o.build({ brief, brains, meter, context, ownAssets: own });
}

/** Terminal prompt. Ctrl+C or a closed input ends the conversation. */
export function terminalAsk(): { ask: Ask; close: () => void } {
  if (!process.stdin.isTTY) throw new Error('nemo action is a conversation, so it needs an interactive terminal. In scripts, use: nemo promo "<directions>"');
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  rl.on('SIGINT', () => { console.log('\nCut! Nothing was built.'); process.exit(130); });
  return { ask: (q) => rl.question(q), close: () => rl.close() };
}
