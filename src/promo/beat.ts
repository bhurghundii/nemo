/**
 * Procedural soundtrack. Short-form video lives or dies on cuts landing on the
 * beat, so the music is synthesized from the same beat grid the scenes are laid
 * out on. It is generated from scratch, so there is nothing to license.
 */
import type { MusicStyle, PromoTimeline } from './plan.js';

export const MUSIC_SAMPLE_RATE = 44100;
const SR = MUSIC_SAMPLE_RATE;

/** Small seeded PRNG (mulberry32), so a take always gets the same track. */
export function seededRandom(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface StylePattern {
  /** 16th-note steps within a 4-beat bar. */
  kick: number[];
  snare: number[];
  hat: number[];
  bass: number[];
  /** Chord roots in semitones from the key, one per bar. */
  chords: number[];
  triad: number[];
  bassDecay: number;
  arpEvery: number;
}

const PATTERNS: Record<MusicStyle, StylePattern> = {
  house: {
    kick: [0, 4, 8, 12], snare: [4, 12], hat: [2, 6, 10, 14], bass: [2, 3, 6, 7, 10, 11, 14],
    chords: [0, -4, 3, -2], triad: [0, 3, 7, 10], bassDecay: 0.16, arpEvery: 3,
  },
  trap: {
    kick: [0, 6, 10], snare: [8], hat: [0, 2, 4, 6, 7, 8, 10, 12, 13, 14, 15], bass: [0, 6, 10],
    chords: [0, 0, -4, -5], triad: [0, 3, 7], bassDecay: 0.7, arpEvery: 4,
  },
  synthwave: {
    kick: [0, 8], snare: [4, 12], hat: [0, 2, 4, 6, 8, 10, 12, 14], bass: [0, 2, 4, 6, 8, 10, 12, 14],
    chords: [0, -4, 3, -2], triad: [0, 3, 7, 12], bassDecay: 0.2, arpEvery: 2,
  },
  breakbeat: {
    kick: [0, 2, 10], snare: [4, 7, 12, 15], hat: [0, 2, 4, 6, 8, 10, 12, 14], bass: [0, 3, 6, 10, 13],
    chords: [0, 3, -2, -4], triad: [0, 3, 7, 10], bassDecay: 0.25, arpEvery: 3,
  },
};

const hz = (midi: number) => 440 * 2 ** ((midi - 69) / 12);

export interface StereoTrack {
  left: Float32Array;
  right: Float32Array;
}

export function synthesizeBeat(timeline: PromoTimeline, style: MusicStyle, seed = 1): StereoTrack {
  const length = Math.ceil(timeline.durationSec * SR);
  const rand = seededRandom(seed);
  const noise = () => rand() * 2 - 1;
  // Drums stay out of the tonal bus so the kick can duck everything else.
  const drums = { left: new Float32Array(length), right: new Float32Array(length) };
  const tonal = { left: new Float32Array(length), right: new Float32Array(length) };
  const duck = new Float32Array(length).fill(1);

  const voice = (bus: StereoTrack, atSec: number, durSec: number, pan: number, fn: (t: number) => number) => {
    const start = Math.max(0, Math.round(atSec * SR));
    const end = Math.min(length, start + Math.round(durSec * SR));
    const l = Math.cos(((pan + 1) * Math.PI) / 4) * Math.SQRT2;
    const r = Math.sin(((pan + 1) * Math.PI) / 4) * Math.SQRT2;
    for (let i = start; i < end; i++) {
      const v = fn((i - start) / SR);
      bus.left[i] += v * l;
      bus.right[i] += v * r;
    }
  };

  const kick = (at: number, gain = 0.9) => {
    voice(drums, at, 0.35, 0, (t) =>
      gain * Math.sin(2 * Math.PI * (46 * t + (110 / 32) * (1 - Math.exp(-32 * t)))) * Math.exp(-9 * t) +
      gain * 0.25 * noise() * Math.exp(-400 * t));
    const start = Math.round(at * SR);
    const dip = Math.round(0.22 * SR);
    for (let i = start; i < Math.min(length, start + dip); i++) {
      duck[i] = Math.min(duck[i], 0.3 + 0.7 * ((i - start) / dip));
    }
  };
  const snare = (at: number) => {
    let low = 0;
    voice(drums, at, 0.25, 0, (t) => {
      const n = noise();
      low += 0.25 * (n - low);
      return 0.42 * (n - low) * Math.exp(-18 * t) + 0.3 * Math.sin(2 * Math.PI * 190 * t) * Math.exp(-30 * t);
    });
  };
  const hat = (at: number, gain: number) => {
    let prev = 0;
    voice(drums, at, 0.08, 0.25, (t) => {
      const n = noise();
      const v = n - prev;
      prev = n;
      return gain * v * Math.exp(-60 * t);
    });
  };
  const impact = (at: number, gain: number) => {
    voice(drums, at, 1.4, 0, (t) =>
      gain * Math.sin(2 * Math.PI * (34 * t + 6 * (1 - Math.exp(-7 * t)))) * Math.exp(-3 * t));
    for (const pan of [-0.7, 0.7]) {
      let prev = 0;
      voice(drums, at, 1.4, pan, (t) => {
        const n = noise();
        const v = n - 0.7 * prev;
        prev = n;
        return gain * 0.16 * v * Math.exp(-4 * t);
      });
    }
  };
  const riser = (from: number, to: number) => {
    let low = 0;
    const dur = to - from;
    voice(tonal, from, dur, 0, (t) => {
      const p = t / dur;
      const n = noise();
      low += (0.02 + 0.5 * p * p) * (n - low);
      return 0.3 * p * p * low;
    });
  };
  const saw = (phase: number) => 2 * (phase - Math.floor(phase + 0.5));
  const lowpassedSaw = (at: number, dur: number, freq: number, gain: number, pan: number, cutoff: number, env: (t: number) => number) => {
    const k = 1 - Math.exp((-2 * Math.PI * cutoff) / SR);
    let a = 0;
    let b = 0;
    voice(tonal, at, dur, pan, (t) => {
      a += k * (saw(freq * t) - a);
      b += k * (a - b);
      return gain * b * env(t);
    });
  };

  const p = PATTERNS[style];
  const root = 45 + Math.floor(rand() * 7);
  const step = timeline.beatSec / 4;
  const totalSteps = Math.round(timeline.durationSec / step);
  const last = timeline.scenes.length - 1;

  let sceneIndex = 0;
  for (let i = 0; i < totalSteps; i++) {
    const at = i * step;
    while (sceneIndex < last && at >= timeline.scenes[sceneIndex].endSec - step / 2) sceneIndex++;
    const energy = timeline.scenes[sceneIndex].energy;
    const inBar = i % 16;
    const chord = root + p.chords[Math.floor(i / 16) % p.chords.length];

    if (energy >= 1 && p.kick.includes(inBar)) kick(at);
    if (energy >= 2 && p.snare.includes(inBar)) snare(at);
    if (energy >= 1 && p.hat.includes(inBar)) hat(at, inBar % 4 === 2 ? 0.16 : 0.09);
    if (energy >= 3 && inBar % 2 === 1) hat(at, 0.05);

    if (energy >= 1 && p.bass.includes(inBar)) {
      const f = hz(chord - 12);
      const dur = p.bassDecay * 2.5;
      voice(tonal, at, dur, 0, (t) => 0.4 * Math.sin(2 * Math.PI * f * t) * Math.min(1, t * 200) * Math.exp(-t / p.bassDecay));
      if (energy >= 2) lowpassedSaw(at, dur, f, 0.28, 0, 700, (t) => Math.exp(-t / p.bassDecay));
    }
    if (energy >= 2 && i % p.arpEvery === 0) {
      const note = chord + 12 + p.triad[Math.floor(i / p.arpEvery) % p.triad.length] + (energy >= 3 && i % 8 >= 4 ? 12 : 0);
      lowpassedSaw(at, 0.35, hz(note), 0.2, i % 2 ? 0.5 : -0.5, 3200, (t) => Math.exp(-11 * t));
    }
    if (inBar === 0) {
      const dur = Math.min(16 * step, timeline.durationSec - at);
      p.triad.slice(0, 3).forEach((interval, n) => {
        for (const detune of [-0.07, 0.07]) {
          lowpassedSaw(at, dur, hz(chord + 12 + interval + detune), 0.075, detune * 9 * (n % 2 ? 1 : -1), 500 + energy * 600,
            (t) => Math.min(1, t * 12, (dur - t) * 12));
        }
      });
    }
  }

  timeline.scenes.forEach((s, i) => {
    impact(s.startSec, i === 0 ? 0.7 : 0.25 + 0.15 * s.energy);
    const next = timeline.scenes[i + 1];
    if (next && next.energy > s.energy) riser(Math.max(s.startSec, s.endSec - 4 * timeline.beatSec), s.endSec);
  });

  const fade = Math.min(length, Math.round(0.6 * SR));
  const mix = (d: Float32Array, t: Float32Array) => {
    const out = new Float32Array(length);
    for (let i = 0; i < length; i++) {
      const end = i > length - fade ? (length - i) / fade : 1;
      out[i] = Math.tanh((d[i] + t[i] * duck[i]) * 1.1) * 0.89 * end;
    }
    return out;
  };
  return { left: mix(drums.left, tonal.left), right: mix(drums.right, tonal.right) };
}

/** 16-bit stereo PCM WAV. */
export function encodeStereoWav({ left, right }: StereoTrack): Buffer {
  const dataSize = left.length * 4;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write('WAVEfmt ', 8, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(2, 22);
  buf.writeUInt32LE(SR, 24);
  buf.writeUInt32LE(SR * 4, 28);
  buf.writeUInt16LE(4, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataSize, 40);
  for (let i = 0; i < left.length; i++) {
    buf.writeInt16LE(Math.round(left[i] * 32767), 44 + i * 4);
    buf.writeInt16LE(Math.round(right[i] * 32767), 46 + i * 4);
  }
  return buf;
}
