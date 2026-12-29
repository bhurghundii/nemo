import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defineConfig } from '../../src/config.js';
import type { AskOptions, Brain } from '../../src/promo/brain.js';
import { estimateCost, resumePromo, runPromo, type PromoResult } from '../../src/promo/index.js';
import { chooseAndRefine } from '../../src/promo/revise.js';

let tmp: string;
let log: string[];
beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'nemo-resume-')));
  log = [];
  for (const m of ['log', 'error', 'warn'] as const) vi.spyOn(console, m).mockImplementation((s = '') => { log.push(String(s)); });
});
afterEach(() => { vi.restoreAllMocks(); rmSync(tmp, { recursive: true, force: true }); });

const html = `<body style="margin:0;background:#103050"><h1 id="t">HI</h1><script src="gsap.min.js"></script><script src="nemo.js"></script>
<script>const tl = gsap.timeline({ paused: true }); tl.to('#t', { x: 50, duration: NEMO.duration }); window.__timelines = { main: tl };</script>`;
const take = (title: string) => ({
  title, concept: 'c', look: 'l', palette: ['#000000'], music: { style: 'house', bpm: 120 },
  scenes: [{ id: 'a', beats: 2, energy: 1, onScreenText: 'HI', visual: 'v', voiceover: '' }],
});

it('continues after a usage limit without paying again for finished work', async () => {
  const repo = join(tmp, 'repo');
  mkdirSync(repo);
  writeFileSync(join(repo, 'README.md'), 'hi');
  execFileSync('git', ['init', '-q'], { cwd: tmp });
  let limited = true;
  const calls: string[] = [];
  const brain: Brain = {
    label: 'fake', readsFiles: true, sees: false, local: false, sourceBudget: 0,
    ask: async <T>(o: AskOptions) => {
      const wants = (o.schema as { properties: object }).properties;
      const kind = 'workflows' in wants ? 'study' : 'takes' in wants ? 'plan' : o.prompt.includes('"title": "one"') ? 'one' : 'two';
      calls.push(kind);
      if (kind === 'two' && limited) throw new Error('usage limit reached');
      const data = kind === 'study' ? { product: 'App', summary: '', audience: '', facts: [], workflows: [], screens: [], look: { colors: [], fonts: [], notes: '' }, assets: [] }
        : kind === 'plan' ? { facts: [], takes: [take('one'), take('two')] } : { html };
      return { data: data as T, costUsd: 1 };
    },
  };
  const brains = { think: brain, build: brain };
  const config = defineConfig({ outputDir: join(tmp, 'videos'), export: { preset: 'ultrafast' } });
  const nemoDir = join(tmp, '.nemo');
  const first = await runPromo({
    config, nemoDir, brains, repo, directions: 'd', takes: 2, durationSec: 5, format: 'square', voice: false, music: true, reviewRounds: 0,
  });
  expect(first.takes.map((t) => t.number)).toEqual([1]);
  expect(calls).toEqual(['study', 'plan', 'one', 'two']);
  const video = join(tmp, 'videos', 'promo', 'app', 'take-1.mp4');
  const before = statSync(video).mtimeMs;
  // Working files stay out of the user's commits, with no edit to their own .gitignore.
  expect(execFileSync('git', ['status', '--short', '-uall'], { cwd: tmp, encoding: 'utf8' }).trim()).toBe('?? repo/README.md');

  limited = false;
  calls.length = 0;
  const resume = () => resumePromo({ config, nemoDir, brains, name: 'app', llm: (saved) => saved });
  const second = await resume();
  expect(calls).toEqual(['two']);
  expect(second.takes.map((t) => t.number)).toEqual([1, 2]);
  expect(second.failures).toEqual([]);
  expect(statSync(video).mtimeMs).toBe(before);

  // Stopped while rendering: only the render is repeated.
  calls.length = 0;
  rmSync(video);
  expect((await resume()).usage.costUsd).toBe(0);
  expect(calls).toEqual([]);
  expect(existsSync(video)).toBe(true);
  expect(readdirSync(join(tmp, 'videos', 'promo', 'app')).filter((f) => f.includes('.part.'))).toEqual([]);
  await expect(resumePromo({ config, nemoDir, brains, name: 'nope', llm: (s) => s })).rejects.toThrow('Nothing to resume');
}, 90_000);

it('goes from finished takes to a pick, then asks for changes', async () => {
  const out = join(tmp, 'videos', 'promo', 'app');
  mkdirSync(out, { recursive: true });
  for (const n of [1, 2]) writeFileSync(join(out, `take-${n}.mp4`), String(n));
  const takes = [1, 2].map((number) => ({ number, title: '', concept: '', videoPath: '', durationSec: 1 }));
  const go = async (answers: string[], some = takes) => {
    await chooseAndRefine({ config: defineConfig({ outputDir: join(tmp, 'videos') }), result: { name: 'app', takes: some } as unknown as PromoResult, llm: () => undefined, ask: async () => answers.shift()! });
    expect(answers).toEqual([]);
  };
  await go(['']);
  expect(existsSync(join(tmp, 'videos', 'app.mp4'))).toBe(false);
  await go(['7', '2', 'we good']);
  expect(log.join('\n')).toContain('app.mp4');
  await go(['we good'], [takes[0]]); // one take needs no choosing
});

it('says what it will cost up front', () => {
  const brain = (label: string, local = false) => ({ label, local }) as Brain;
  const both = (b: Brain) => ({ think: b, build: b });
  expect(estimateCost(both(brain('claude')), 1)).toContain('$3-4');
  expect(estimateCost(both(brain('claude')), 3)).toContain('$8-10');
  expect(estimateCost(both(brain('ollama:x', true)), 1)).toContain('free');
  expect(estimateCost({ think: brain('ollama:x', true), build: brain('openai:y') }, 1)).toContain('openai:y');
});
