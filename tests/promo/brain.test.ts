import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createBrain, createBrains, extractJson, parseLlmSpec, schemaProblem, type AskResult, type Brain } from '../../src/promo/brain.js';
import { gatherSource, isShareable, listSource, readSource } from '../../src/promo/source.js';
import { describeUsage } from '../../src/promo/index.js';

const schema = { type: 'object', properties: { n: { type: 'number' } }, required: ['n'], additionalProperties: false };
const question = { prompt: 'Q', schema, cwd: '.' };

let tmp: string;
let server: Server | undefined;
beforeEach(() => { tmp = mkdtempSync(join(tmpdir(), 'nemo-brain-')); });
afterEach(() => { server?.close(); server = undefined; vi.unstubAllEnvs(); rmSync(tmp, { recursive: true, force: true }); });

type Handler = (path: string, body: any, headers: Record<string, unknown>) => { status?: number; lines: string[] };
async function serve(handler: Handler): Promise<string> {
  server = createServer((req, res) => {
    let raw = '';
    req.on('data', (d) => { raw += d; }).on('end', () => {
      const out = handler(req.url!, raw ? JSON.parse(raw) : undefined, req.headers);
      res.writeHead(out.status ?? 200);
      res.end(out.lines.join('\n'));
    });
  });
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}
const sse = (...text: string[]) => [
  ...text.map((content) => `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n`),
  `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 5 } })}\n`, 'data: [DONE]\n',
];

describe('choosing a model', () => {
  it('keeps colons in Ollama model names', () => {
    expect(parseLlmSpec('ollama:qwen3.5:4b')).toEqual({ provider: 'ollama', model: 'qwen3.5:4b' });
    expect(parseLlmSpec('claude')).toEqual({ provider: 'claude', model: undefined });
    expect(() => parseLlmSpec('chatgpt')).toThrow('Unknown LLM provider');
  });

  it('explains what is missing before any work starts', async () => {
    vi.stubEnv('OPENAI_API_KEY', '');
    await expect(createBrain('openai:gpt')).rejects.toThrow('OPENAI_API_KEY');
    await expect(createBrain('custom:m')).rejects.toThrow('--llm-url');
    await expect(createBrain('lmstudio')).rejects.toThrow('Name a model');
    await expect(createBrain('ollama:x', { url: 'http://127.0.0.1:1' })).rejects.toThrow('not running');
  });

  it('can think with one model and build with another', async () => {
    vi.stubEnv('OPENAI_API_KEY', 'k');
    const { think, build } = await createBrains({ use: 'custom:small', build: 'openai:big', url: 'http://localhost:9/v1' });
    expect(think).toMatchObject({ label: 'custom:small', local: true });
    expect(build).toMatchObject({ label: 'openai:big', local: false, sees: true });
  });
});

describe('OpenAI-compatible servers', () => {
  it('streams an answer, sends images and the key, and counts tokens', async () => {
    vi.stubEnv('NEMO_LLM_API_KEY', 'sekrit');
    writeFileSync(join(tmp, 'a.png'), 'img');
    let seen: any;
    const url = await serve((path, body, headers) => { seen = { path, body, headers }; return { lines: sse('{"n"', ':4}') }; });
    const brain = await createBrain('custom:m', { url: `${url}/v1/` });
    expect(await brain.ask({ ...question, images: [join(tmp, 'a.png')] })).toEqual({ data: { n: 4 }, inputTokens: 10, outputTokens: 5 });
    expect(seen.path).toBe('/v1/chat/completions');
    expect(seen.headers.authorization).toBe('Bearer sekrit');
    expect(seen.body.messages[0].content[1].image_url.url).toBe(`data:image/png;base64,${Buffer.from('img').toString('base64')}`);
  });

  it('falls back when the server rejects structured output', async () => {
    const url = await serve((_p, body) => body.response_format
      ? { status: 400, lines: ['response_format is not supported'] }
      : { lines: sse('Sure! ```json\n{"n":1}\n```') });
    expect((await (await createBrain('custom:m', { url })).ask(question)).data).toEqual({ n: 1 });
  });

  it('shows the model its mistake once, then gives up clearly', async () => {
    const prompts: any[] = [];
    const url = await serve((_p, body) => { prompts.push(body.messages); return { lines: sse('{"n":"four"}') }; });
    await expect((await createBrain('custom:m', { url })).ask(question)).rejects.toThrow('answer.n must be a number');
    expect(prompts).toHaveLength(2);
    expect(prompts[1][2].content).toContain('answer.n must be a number');
  });
});

describe('Ollama', () => {
  it('sets the context length, turns reasoning off and lists models when the name is wrong', async () => {
    let chat: any;
    const url = await serve((path, body) => {
      if (path === '/api/tags') return { lines: [JSON.stringify({ models: [{ name: 'q:latest' }] })] };
      if (path === '/api/show') return { lines: [JSON.stringify({ capabilities: ['vision', 'thinking'] })] };
      chat = body;
      return { lines: [JSON.stringify({ message: { content: '{"n":' } }), JSON.stringify({ message: { content: '2}' }, done: true, prompt_eval_count: 3, eval_count: 2 })] };
    });
    await expect(createBrain('ollama:nope', { url })).rejects.toThrow('Installed: q:latest');
    const brain = await createBrain('ollama:q', { url, contextTokens: 9000 });
    expect(brain).toMatchObject({ sees: true, local: true, readsFiles: false });
    expect(await brain.ask(question)).toEqual({ data: { n: 2 }, inputTokens: 3, outputTokens: 2 });
    expect(chat).toMatchObject({ model: 'q:latest', think: false, options: { num_ctx: 9000 }, format: schema });
  });
});

describe('answers', () => {
  it('finds JSON after reasoning and reports cut-off output', () => {
    expect(extractJson('<think>{maybe}</think> {"a":1} done')).toEqual({ a: 1 });
    expect(() => extractJson('{"a": {"b":1}')).toThrow('cut-off');
    expect(() => extractJson('no')).toThrow('no JSON');
  });

  it('names the first schema mismatch', () => {
    const s = { type: 'object', required: ['l'], properties: { l: { type: 'array', items: { type: 'string', enum: ['x'] } } } };
    expect(schemaProblem({ l: ['x'] }, s)).toBeUndefined();
    expect(schemaProblem({ l: ['y'] }, s)).toContain('answer.l[0]');
    expect(schemaProblem({}, s)).toBe('answer.l is missing');
  });

  it('describes the bill for each kind of model', () => {
    const u = { calls: 1, costUsd: 0, inputTokens: 0, outputTokens: 0, local: false };
    expect(describeUsage({ ...u, local: true, inputTokens: 9 })).toContain('nothing');
    expect(describeUsage({ ...u, costUsd: 1.234, inputTokens: 1000 })).toMatch(/\$1\.23.*1,000 tokens/);
  });
});

describe('source sent to models without file access', () => {
  it('leaves out ignored files, secrets and anything outside the repo', () => {
    const repo = join(tmp, 'repo');
    mkdirSync(join(repo, 'src'), { recursive: true });
    for (const [f, text] of Object.entries({
      'README.md': 'hello', 'src/a.ts': 'code', '.env': 'KEY', 'src/client-secret.json': 'KEY', 'package-lock.json': '{}', 'local.txt': 'private', '.gitignore': 'local.txt',
    })) writeFileSync(join(repo, f), text);
    writeFileSync(join(tmp, 'outside.md'), 'KEY');
    execFileSync('git', ['init', '-q'], { cwd: repo });
    expect(listSource(repo)).toEqual(['README.md', 'src/a.ts']);
    expect(isShareable('functions/.env.production')).toBe(false);
    const text = readSource(repo, ['README.md', '../outside.md', '.env', 'src/a.ts', 'missing.ts'], 10_000);
    expect(text).toContain('hello');
    expect(text).toContain('code');
    expect(text).not.toContain('KEY');
  });

  it('reads what the model picks, within the budget', async () => {
    writeFileSync(join(tmp, 'README.md'), 'readme'.repeat(2000));
    writeFileSync(join(tmp, 'big.ts'), 'x'.repeat(5000));
    const used: AskResult<unknown>[] = [];
    const brain: Brain = {
      label: 'f', readsFiles: false, sees: false, local: true, sourceBudget: 2000,
      ask: async <T>(o: { prompt: string }) => { expect(o.prompt).toContain('big.ts'); return { data: { files: ['big.ts'] } as T, inputTokens: 1 }; },
    };
    const text = await gatherSource(brain, tmp, 'goal', (r) => used.push(r));
    expect(text).toContain('readme');
    expect(text).toContain('(cut short)');
    // A README longer than the whole budget still leaves room for the picks.
    expect(text.split('x').length).toBeGreaterThan(1000);
    expect(text.length).toBeLessThan(2300);
    expect(used).toHaveLength(1);
  });
});
