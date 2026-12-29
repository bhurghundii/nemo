import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { defineConfig } from '../../src/config.js';
import { parsePurpose, parseSettings, PURPOSE_DEFAULTS, readBrief, runAction, type ActionOptions } from '../../src/promo/action.js';
import type { AskOptions, Brain } from '../../src/promo/brain.js';
import { planPrompt } from '../../src/promo/prompts.js';
import type { RepoContext } from '../../src/promo/context.js';

let tmp: string;
let log: string[];
beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'nemo-action-')));
  writeFileSync(join(tmp, 'README.md'), 'hi');
  log = [];
  vi.spyOn(console, 'log').mockImplementation((m = '') => { log.push(String(m)); });
});
afterEach(() => { vi.restoreAllMocks(); rmSync(tmp, { recursive: true, force: true }); });

const notes: RepoContext = {
  product: 'Pear', summary: 's', audience: '', facts: [], screens: [], assets: [], look: { colors: [], fonts: [], notes: '' },
  workflows: [{ name: 'Add a client', steps: ['a'], source: 'README.md' }],
};
const idea = (title: string) => ({ title, hook: 'h', story: 's', look: 'l' });

function setup(answers: string[]) {
  const thinking: AskOptions[] = [];
  let round = 0;
  const think: Brain = {
    label: 'think', readsFiles: true, sees: false, local: false, sourceBudget: 0,
    ask: async <T>(o: AskOptions) => {
      thinking.push(o);
      const wants = (o.schema as { properties: object }).properties;
      const data = 'workflows' in wants ? notes : 'ideas' in wants ? { ideas: [idea(`A${++round}`), idea(`B${round}`)] } : idea('Refined');
      return { data: data as T, costUsd: 0.01 };
    },
  };
  const build: Brain = { ...think, label: 'build', ask: async () => { throw new Error('the build model must not be called'); } };
  const started = vi.fn<ActionOptions['build']>(async () => {});
  const questions: string[] = [];
  const run = () => runAction({
    config: defineConfig({}), repo: tmp, nemoDir: join(tmp, '.nemo'), brains: { think, build }, build: started,
    ask: async (q) => {
      questions.push(q);
      if (answers.length === 0) throw new Error(`unexpected question: ${q}`);
      return answers.shift()!;
    },
  });
  return { run, started, thinking, questions, answers };
}

describe('the conversation', () => {
  it('goes from purpose to a refined concept, and builds only after a yes', async () => {
    writeFileSync(join(tmp, 'my logo.svg'), '<svg xmlns="http://www.w3.org/2000/svg"/>');
    const t = setup(['docs', 'adding clients', `nope.png`, `'${join(tmp, 'my logo.svg')}'`, '2', 'make it slower', '', 'square 30 no voice', 'y']);
    await t.run();
    expect(t.answers).toEqual([]);
    expect(log.join('\n')).toContain('Add a client');
    const { brief, context, meter, ownAssets } = t.started.mock.calls[0][0];
    expect(brief).toEqual({
      repo: tmp, purpose: 'instructional', directions: 'adding clients', idea: idea('Refined'), format: 'square', durationSec: 30, voice: false,
      assets: [join(tmp, 'my logo.svg')],
    });
    expect(log.join('\n')).toContain('Asset not found: nope.png');
    expect(ownAssets!.files).toMatchObject([{ name: 'my logo.svg', kind: 'image' }]);
    expect(t.thinking[1].prompt).toContain('my logo.svg');
    expect(context).toEqual(notes);
    expect(meter!.usage.costUsd).toBeCloseTo(0.03);
    expect(t.thinking[2].prompt).toContain('make it slower');
    expect(t.thinking[2].prompt).toContain('"B1"');
  });

  it('pitches again on Enter or new wishes, without repeating itself', async () => {
    const t = setup(['what?', '1', '', '', '', 'more robots', '9', '1', '', 'purple', '', '']);
    await t.run();
    expect(t.thinking[2].prompt).toContain('Already pitched, so go somewhere new: "A1"');
    expect(t.thinking[3].prompt).toContain('more robots');
    expect(log.join('\n')).toContain('A3');
    expect(t.started).not.toHaveBeenCalled();
  });

  it('saves a declined concept as a brief that can be built later', async () => {
    const t = setup(['1', '', '', '1', '', '', 'n']);
    await t.run();
    expect(t.started).not.toHaveBeenCalled();
    const dir = join(tmp, '.nemo', 'promo', 'briefs');
    const file = join(dir, readdirSync(dir)[0]);
    expect(log.join('\n')).toContain(file);
    expect(readBrief(file)).toMatchObject({ purpose: 'marketing', idea: { title: 'A1' }, ...PURPOSE_DEFAULTS.marketing });
    writeFileSync(file, '{"idea":{}}');
    expect(() => readBrief(file)).toThrow('not a brief');
  });
});

describe('reading answers', () => {
  it('understands purposes and settings, and rejects nonsense', () => {
    expect(['1', 'Marketing', '2', 'docs', 'instructional', 'how-to', '', 'x'].map(parsePurpose)).toEqual(
      ['marketing', 'marketing', 'instructional', 'instructional', 'instructional', 'instructional', undefined, undefined]);
    const d = PURPOSE_DEFAULTS.marketing;
    expect(parseSettings('', d)).toEqual(d);
    expect(parseSettings('Wide, 45s, no voiceover', d)).toEqual({ format: 'wide', durationSec: 45, voice: false });
    expect(parseSettings('500', d)).toBeUndefined();
    expect(parseSettings('toString', d)).toBeUndefined();
  });
});

it('plans a how-to differently, and sticks to a chosen concept', () => {
  const base = { context: notes, directions: 'd', takes: 1, durationSec: 50, format: 'wide' as const, voice: true, screenshots: [] };
  const howTo = planPrompt({ ...base, purpose: 'instructional', idea: idea('Chosen') });
  expect(howTo).toContain('One step per scene');
  expect(howTo).toContain('"Chosen"');
  expect(howTo).not.toContain('stops the scroll');
  expect(planPrompt({ ...base, purpose: 'marketing' })).toContain('stops the scroll');
});
