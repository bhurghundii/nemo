/**
 * Promo plan: what the director returns after reading the repo, plus the
 * beat-grid timeline each take is cut to.
 */
import { existsSync, realpathSync, statSync } from 'node:fs';
import { extname, isAbsolute, relative, resolve } from 'node:path';

export const PROMO_FORMATS = {
  vertical: { width: 1080, height: 1920 },
  square: { width: 1080, height: 1080 },
  wide: { width: 1920, height: 1080 },
} as const;
export type PromoFormat = keyof typeof PROMO_FORMATS;

export const MUSIC_STYLES = ['house', 'trap', 'synthwave', 'breakbeat'] as const;
export type MusicStyle = (typeof MUSIC_STYLES)[number];

export interface PromoScene {
  id: string;
  /** Requested length in beats. Stretched when the voiceover needs longer. */
  beats: number;
  /** 0 = near silence, 3 = full drop. Drives the synthesized arrangement. */
  energy: number;
  onScreenText: string;
  visual: string;
  /** Spoken line; empty for a music-only scene. */
  voiceover: string;
}

export interface PromoTake {
  title: string;
  concept: string;
  look: string;
  palette: string[];
  music: { style: MusicStyle; bpm: number };
  scenes: PromoScene[];
}

export interface PromoPlan {
  product: string;
  summary: string;
  facts: Array<{ claim: string; source: string }>;
  assets: Array<{ path: string; description: string }>;
  takes: PromoTake[];
}

const str = { type: 'string' } as const;
const object = (properties: Record<string, unknown>) => ({
  type: 'object',
  properties,
  required: Object.keys(properties),
  additionalProperties: false,
});
const array = (items: unknown) => ({ type: 'array', items });

export const PLAN_SCHEMA = object({
  product: str,
  summary: str,
  facts: array(object({ claim: str, source: str })),
  assets: array(object({ path: str, description: str })),
  takes: array(object({
    title: str,
    concept: str,
    look: str,
    palette: array(str),
    music: object({ style: { type: 'string', enum: [...MUSIC_STYLES] }, bpm: { type: 'number' } }),
    scenes: array(object({
      id: str,
      beats: { type: 'number' },
      energy: { type: 'number' },
      onScreenText: str,
      visual: str,
      voiceover: str,
    })),
  })),
});

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));

/** Clamp model-chosen numbers to workable ranges and make scene ids unique. */
export function normalizeTake(take: PromoTake, opts: { voice: boolean }): PromoTake {
  if (!take.scenes?.length) throw new Error(`Take "${take.title}" has no scenes.`);
  return {
    ...take,
    music: {
      style: MUSIC_STYLES.includes(take.music.style) ? take.music.style : 'house',
      bpm: Math.round(clamp(take.music.bpm || 120, 70, 170)),
    },
    scenes: take.scenes.map((s, i) => ({
      ...s,
      id: `s${i + 1}-${slugify(s.id) || 'scene'}`,
      beats: Math.round(clamp(s.beats || 4, 1, 32)),
      energy: Math.round(clamp(s.energy ?? 2, 0, 3)),
      voiceover: opts.voice ? s.voiceover.trim() : '',
    })),
  };
}

export interface TimedScene extends PromoScene {
  startSec: number;
  endSec: number;
  voiceStartSec?: number;
  voiceEndSec?: number;
}

export interface PromoTimeline {
  bpm: number;
  beatSec: number;
  durationSec: number;
  scenes: TimedScene[];
}

/** Breathing room before and after a spoken line, so cuts never clip it. */
export const VOICE_LEAD_SEC = 0.12;
const VOICE_TAIL_SEC = 0.2;

/** Lay scenes out on the beat grid, stretching any the voiceover overruns. */
export function buildTimeline(take: PromoTake, voiceSec: Record<string, number> = {}): PromoTimeline {
  const beatSec = 60 / take.music.bpm;
  let beat = 0;
  const scenes = take.scenes.map((s): TimedScene => {
    const spoken = voiceSec[s.id];
    const needed = spoken ? Math.ceil((spoken + VOICE_LEAD_SEC + VOICE_TAIL_SEC) / beatSec) : 0;
    const beats = Math.max(s.beats, needed);
    const startSec = beat * beatSec;
    beat += beats;
    return {
      ...s,
      beats,
      startSec,
      endSec: beat * beatSec,
      ...(spoken ? { voiceStartSec: startSec + VOICE_LEAD_SEC, voiceEndSec: startSec + VOICE_LEAD_SEC + spoken } : {}),
    };
  });
  return { bpm: take.music.bpm, beatSec, durationSec: beat * beatSec, scenes };
}

export function slugify(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '');
}

/** Resolve a model-supplied path, or undefined if missing or outside the repo. */
export function resolveInRepo(repo: string, path: string): string | undefined {
  const root = realpathSync(repo);
  const candidate = resolve(root, path);
  if (!existsSync(candidate)) return undefined;
  const real = realpathSync(candidate);
  const rel = relative(root, real);
  return rel.startsWith('..') || isAbsolute(rel) ? undefined : real;
}

const ASSET_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.svg', '.woff', '.woff2', '.ttf', '.otf']);
const MAX_ASSET_BYTES = 15 * 1024 * 1024;

/** Only images and fonts that really live in the repo may be copied into a take. */
export function resolveAsset(repo: string, path: string): string | undefined {
  const file = resolveInRepo(repo, path);
  if (!file || !ASSET_EXTENSIONS.has(extname(file).toLowerCase())) return undefined;
  const stat = statSync(file);
  return stat.isFile() && stat.size <= MAX_ASSET_BYTES ? file : undefined;
}
