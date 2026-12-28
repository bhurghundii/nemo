import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Brain } from '../../src/promo/brain.js';
import { contextPath, loadContext, type RepoContext } from '../../src/promo/context.js';

let tmp: string;
let repo: string;
let studies: number;
beforeEach(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), 'nemo-context-')));
  repo = join(tmp, 'repo');
  mkdirSync(repo);
  writeFileSync(join(repo, 'a.ts'), 'one');
  writeFileSync(join(repo, 'b.ts'), 'one');
  studies = 0;
  vi.spyOn(console, 'log').mockImplementation(() => {});
  vi.spyOn(console, 'warn').mockImplementation(() => {});
});
afterEach(() => { vi.restoreAllMocks(); rmSync(tmp, { recursive: true, force: true }); });

const notes: RepoContext = {
  product: 'P', summary: '', audience: '', assets: [], look: { colors: [], fonts: [], notes: '' },
  facts: [{ claim: 'true', source: 'a.ts:3-9' }, { claim: 'invented', source: 'ghost.ts' }, { claim: 'a folder', source: '.' }],
  workflows: [], screens: [],
};
const brain: Brain = {
  label: 'fake', readsFiles: true, sees: false, local: true, sourceBudget: 0,
  ask: async <T>() => { studies++; return { data: notes as T }; },
};
const load = (refresh = false) => loadContext({ brain, repo, workRoot: join(tmp, 'work'), refresh, onUsage: () => {} });

it('studies once, then reuses the notes until a cited file changes', async () => {
  expect((await load()).facts.map((f) => f.claim)).toEqual(['true']);
  await load();
  expect(studies).toBe(1);
  writeFileSync(join(repo, 'b.ts'), 'uncited change');
  await load();
  expect(studies).toBe(1);
  writeFileSync(join(repo, 'a.ts'), 'two');
  await load();
  expect(studies).toBe(2);
  rmSync(join(repo, 'a.ts'));
  await load();
  expect(studies).toBe(3);
});

it('studies again on request or when the saved notes are damaged', async () => {
  await load();
  await load(true);
  expect(studies).toBe(2);
  writeFileSync(contextPath(join(tmp, 'work'), repo), '{oops');
  await load();
  expect(studies).toBe(3);
});
