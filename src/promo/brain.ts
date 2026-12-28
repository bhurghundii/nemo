/**
 * The models behind promo videos. Every provider answers the same question,
 * "fill in this JSON schema", so the rest of Nemo does not care which is used.
 *
 *  - claude: the local Claude Code CLI. No API key, and it explores the repo itself.
 *  - ollama: its native API, because the OpenAI-compatible one cannot set the
 *    context length and silently truncates long prompts.
 *  - everything else: any server speaking the OpenAI chat completions API.
 *
 * The repo being promoted is untrusted input to the model. Claude gets
 * read-only file tools confined to the given directories; other models get no
 * tools at all, only the text Nemo sends.
 */
import { spawn, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';

export interface AskOptions {
  prompt: string;
  schema: object;
  /** Directory a file-reading model may read. */
  cwd: string;
  /** Further readable directories. */
  addDirs?: string[];
  /** Image files to attach, for models that see but cannot open files. */
  images?: string[];
  timeoutMs?: number;
}

export interface AskResult<T> {
  data: T;
  /** List-price equivalent, when the provider reports one. */
  costUsd?: number;
  inputTokens?: number;
  outputTokens?: number;
}

export interface Brain {
  /** For messages, e.g. "ollama:qwen3.5". */
  label: string;
  /** Can open files itself. If false, Nemo puts the source in the prompt. */
  readsFiles: boolean;
  /** Can look at images. */
  sees: boolean;
  /** Runs on this machine: free, and best asked one thing at a time. */
  local: boolean;
  /** Source text, in characters, that fits alongside the instructions and answer. */
  sourceBudget: number;
  ask<T>(opts: AskOptions): Promise<AskResult<T>>;
}

export interface LlmConfig {
  /** `provider` or `provider:model`, e.g. `claude:sonnet`, `ollama:qwen3.5`, `openai:gpt-5`. */
  use?: string;
  /** Optional different model for writing and reviewing the animation. */
  build?: string;
  /** Server URL, for `custom` or a provider on another host. */
  url?: string;
  /** Context window in tokens. Default 32768 for local models, 128000 otherwise. */
  contextTokens?: number;
  /** Whether a `custom` or `lmstudio` model accepts images. Default false. */
  vision?: boolean;
}

interface Preset { url: string; key?: string; local?: boolean; sees?: boolean }

const OPENAI_COMPATIBLE: Record<string, Preset> = {
  openai: { url: 'https://api.openai.com/v1', key: 'OPENAI_API_KEY', sees: true },
  openrouter: { url: 'https://openrouter.ai/api/v1', key: 'OPENROUTER_API_KEY', sees: true },
  gemini: { url: 'https://generativelanguage.googleapis.com/v1beta/openai', key: 'GEMINI_API_KEY', sees: true },
  lmstudio: { url: 'http://localhost:1234/v1', local: true },
  custom: { url: '', key: 'NEMO_LLM_API_KEY' },
};
const PROVIDERS = ['claude', 'ollama', ...Object.keys(OPENAI_COMPATIBLE)];

/** Split at the first colon only: Ollama model names contain colons too. */
export function parseLlmSpec(spec: string): { provider: string; model?: string } {
  const at = spec.indexOf(':');
  const provider = at === -1 ? spec : spec.slice(0, at);
  if (!PROVIDERS.includes(provider)) {
    throw new Error(`Unknown LLM provider "${provider}". Use one of: ${PROVIDERS.join(', ')} (for example ollama:qwen3.5).`);
  }
  return { provider, model: at === -1 ? undefined : spec.slice(at + 1) || undefined };
}

/** Connect to a model, failing early with a fix if it cannot be used. */
export async function createBrain(spec: string, config: LlmConfig = {}): Promise<Brain> {
  const { provider, model } = parseLlmSpec(spec);
  if (provider === 'claude') {
    if (spawnSync('claude', ['--version'], { stdio: 'ignore' }).status !== 0) {
      throw new Error('The Claude Code CLI was not found. Install it from https://claude.com/claude-code and sign in by running: claude\nOr use another model, for example: --llm ollama:<model>');
    }
    return { label: spec, readsFiles: true, sees: true, local: false, sourceBudget: 0, ask: (o) => askClaude(o, model) };
  }
  if (provider === 'ollama') return createOllama(model, config);

  const preset = OPENAI_COMPATIBLE[provider];
  const url = (config.url ?? preset.url).replace(/\/+$/, '');
  if (!url) throw new Error('The custom provider needs a server URL: --llm-url http://host:port/v1');
  if (!model) throw new Error(`Name a model, for example: --llm ${provider}:<model>`);
  const key = preset.key ? process.env[preset.key] : undefined;
  if (preset.key && !key && provider !== 'custom') throw new Error(`${provider} needs an API key in ${preset.key}.`);
  const local = preset.local ?? isLoopback(url);
  const contextTokens = config.contextTokens ?? (local ? 32_768 : 128_000);
  return {
    label: `${provider}:${model}`, readsFiles: false, sees: preset.sees ?? config.vision ?? false, local,
    sourceBudget: sourceBudget(contextTokens),
    ask: (o) => askWithRetry(o, (messages) => chatCompletions(url, key, model, messages, o)),
  };
}

/** Claude for both jobs unless told otherwise. */
export async function createBrains(config: LlmConfig = {}): Promise<{ think: Brain; build: Brain }> {
  const think = await createBrain(config.use ?? 'claude', config);
  if (!config.build || config.build === config.use) return { think, build: think };
  // A server URL belongs to the provider it was given for.
  const sameProvider = parseLlmSpec(config.build).provider === parseLlmSpec(config.use ?? 'claude').provider;
  return { think, build: await createBrain(config.build, sameProvider ? config : { ...config, url: undefined }) };
}

function isLoopback(url: string): boolean {
  try {
    return ['localhost', '127.0.0.1', '[::1]'].includes(new URL(url).hostname);
  } catch {
    throw new Error(`Not a valid LLM server URL: ${url}`);
  }
}

/** Leave over half the window for instructions and a long answer. About 3 characters per token of code. */
function sourceBudget(contextTokens: number): number {
  return Math.min(240_000, Math.floor(contextTokens * 0.4 * 3));
}

// ---- Claude Code CLI ----

export function buildClaudeArgs(opts: AskOptions, model?: string): string[] {
  return [
    '-p',
    '--output-format', 'json',
    '--json-schema', JSON.stringify(opts.schema),
    '--restricted',
    '--strict-mcp-config',
    '--permission-prompts', 'none',
    '--no-session-persistence',
    '--tools', 'Read,Grep,Glob',
    '--settings', JSON.stringify({ permissions: { deny: ['Read(**/.env)', 'Read(**/.env.*)'] } }),
    ...(model ? ['--model', model] : []),
    ...(opts.addDirs?.length ? ['--add-dir', ...opts.addDirs] : []),
  ];
}

export function parseClaudeOutput<T>(stdout: string): AskResult<T> {
  let out: { is_error?: boolean; result?: string; structured_output?: T; total_cost_usd?: number };
  try {
    out = JSON.parse(stdout);
  } catch {
    throw new Error(`claude returned unreadable output: ${stdout.slice(0, 300) || '(empty)'}`);
  }
  if (out.is_error || out.structured_output === undefined) {
    throw new Error(`claude did not return a usable answer: ${out.result?.slice(0, 500) ?? 'no structured output'}`);
  }
  return { data: out.structured_output, costUsd: out.total_cost_usd ?? 0 };
}

function askClaude<T>(opts: AskOptions, model?: string): Promise<AskResult<T>> {
  return new Promise((resolve, reject) => {
    const child = spawn('claude', buildClaudeArgs(opts, model), {
      cwd: opts.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: opts.timeoutMs ?? 20 * 60_000,
    });
    // Ctrl+C must not leave a paid call running in the background.
    const stop = () => child.kill();
    process.once('exit', stop);
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (d) => { stdout += d; });
    child.stderr.setEncoding('utf8').on('data', (d) => { stderr += d; });
    child.on('error', reject);
    // An early exit closes stdin mid-write; the close handler reports the cause.
    child.stdin.on('error', () => {});
    child.on('close', (code, signal) => {
      process.off('exit', stop);
      if (signal) return reject(new Error(`claude was stopped (${signal}), probably by the time limit.`));
      try {
        resolve(parseClaudeOutput<T>(stdout));
      } catch (err) {
        reject(code === 0 ? err : new Error(`claude exited with code ${code}: ${stderr.trim() || (err as Error).message}`));
      }
    });
    child.stdin.end(opts.prompt);
  });
}

// ---- HTTP providers ----

interface Message { role: 'user' | 'assistant'; content: string; images?: string[] }
interface Reply { text: string; inputTokens: number; outputTokens: number }

/** Small models miss the schema now and then: show them the mistake and ask once more. */
async function askWithRetry<T>(o: AskOptions, send: (messages: Message[]) => Promise<Reply>): Promise<AskResult<T>> {
  const messages: Message[] = [{
    role: 'user',
    content: `${o.prompt}\n\nAnswer with one JSON object and nothing else, matching this JSON schema:\n${JSON.stringify(o.schema)}`,
    images: o.images,
  }];
  let inputTokens = 0;
  let outputTokens = 0;
  for (let attempt = 1; ; attempt++) {
    const reply = await send(messages);
    inputTokens += reply.inputTokens;
    outputTokens += reply.outputTokens;
    let problem: string | undefined;
    try {
      const data = extractJson(reply.text);
      problem = schemaProblem(data, o.schema);
      if (!problem) return { data: data as T, inputTokens, outputTokens };
    } catch (err) {
      problem = (err as Error).message;
    }
    if (attempt === 2) {
      throw new Error(`The model did not return a usable answer: ${problem}. A larger model, or a longer context (--llm-context), may help.`);
    }
    messages.push({ role: 'assistant', content: reply.text }, { role: 'user', content: `That answer was not usable: ${problem}. Send the corrected, complete JSON object only.` });
  }
}

/** Accept bare JSON, or JSON wrapped in thinking tags, a code fence or chatter. */
export function extractJson(text: string): unknown {
  const body = text.replace(/^[\s\S]*<\/think>/, '');
  const start = body.indexOf('{');
  const end = body.lastIndexOf('}');
  if (start === -1 || end < start) throw new Error('no JSON object found');
  try {
    return JSON.parse(body.slice(start, end + 1));
  } catch (err) {
    throw new Error(`invalid or cut-off JSON (${(err as Error).message})`);
  }
}

interface Schema { type?: string; properties?: Record<string, Schema>; required?: string[]; items?: Schema; enum?: unknown[] }

/** First mismatch against the subset of JSON Schema that Nemo's schemas use. */
export function schemaProblem(value: unknown, schema: Schema, path = 'answer'): string | undefined {
  if (schema.enum && !schema.enum.includes(value)) return `${path} must be one of ${schema.enum.join(', ')}`;
  if (schema.type === 'array') {
    if (!Array.isArray(value)) return `${path} must be an array`;
    for (const [i, item] of value.entries()) {
      const p = schema.items && schemaProblem(item, schema.items, `${path}[${i}]`);
      if (p) return p;
    }
  } else if (schema.type === 'object') {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) return `${path} must be an object`;
    const record = value as Record<string, unknown>;
    for (const key of schema.required ?? []) if (record[key] === undefined) return `${path}.${key} is missing`;
    for (const [key, sub] of Object.entries(schema.properties ?? {})) {
      const p = record[key] === undefined ? undefined : schemaProblem(record[key], sub, `${path}.${key}`);
      if (p) return p;
    }
  } else if (schema.type && typeof value !== schema.type) return `${path} must be a ${schema.type}`;
  return undefined;
}

const base64 = (file: string) => readFileSync(file).toString('base64');

/**
 * POST and yield response lines as they arrive. Streaming matters even though
 * nothing is shown: Node drops a request with no data for five minutes, and a
 * local model can take longer than that to write a whole composition.
 */
async function* streamLines(url: string, headers: Record<string, string>, body: object, timeoutMs = 60 * 60_000): AsyncGenerator<string> {
  let res: Response;
  try {
    res = await fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    const cause = (err as Error).cause;
    throw new Error(`Could not reach the model at ${new URL(url).origin}: ${cause instanceof Error ? cause.message : (err as Error).message}`);
  }
  if (!res.ok || !res.body) throw new HttpError(res.status, (await res.text()).slice(0, 500));
  const decoder = new TextDecoder();
  let pending = '';
  for await (const chunk of res.body) {
    const lines = (pending + decoder.decode(chunk, { stream: true })).split('\n');
    pending = lines.pop()!;
    yield* lines;
  }
  if (pending) yield pending;
}

class HttpError extends Error {
  constructor(readonly status: number, readonly body: string) {
    super(`The model server answered ${status}: ${body}`);
  }
}

async function chatCompletions(url: string, key: string | undefined, model: string, messages: Message[], o: AskOptions): Promise<Reply> {
  const mime = (file: string) => (file.endsWith('.png') ? 'image/png' : 'image/jpeg');
  const body = {
    model,
    stream: true,
    stream_options: { include_usage: true },
    messages: messages.map((m) => ({
      role: m.role,
      content: m.images?.length
        ? [{ type: 'text', text: m.content }, ...m.images.map((f) => ({ type: 'image_url', image_url: { url: `data:${mime(f)};base64,${base64(f)}` } }))]
        : m.content,
    })),
  };
  const send = async (extra: object): Promise<Reply> => {
    const reply: Reply = { text: '', inputTokens: 0, outputTokens: 0 };
    const headers: Record<string, string> = key ? { authorization: `Bearer ${key}` } : {};
    for await (const line of streamLines(`${url}/chat/completions`, headers, { ...body, ...extra }, o.timeoutMs)) {
      const data = line.replace(/^data:\s*/, '').trim();
      if (!line.startsWith('data:') || !data || data === '[DONE]') continue;
      const event = JSON.parse(data);
      if (event.error) throw new Error(`The model server reported: ${event.error.message ?? JSON.stringify(event.error)}`);
      reply.text += event.choices?.[0]?.delta?.content ?? '';
      if (event.usage) {
        reply.inputTokens = event.usage.prompt_tokens ?? 0;
        reply.outputTokens = event.usage.completion_tokens ?? 0;
      }
    }
    return reply;
  };
  try {
    return await send({ response_format: { type: 'json_schema', json_schema: { name: 'answer', strict: true, schema: o.schema } } });
  } catch (err) {
    // Not every server supports structured output; the schema is in the prompt too.
    if (err instanceof HttpError && err.status === 400 && /response_format|json_schema|schema/i.test(err.body)) return send({});
    throw err;
  }
}

async function createOllama(requested: string | undefined, config: LlmConfig): Promise<Brain> {
  const url = (config.url ?? process.env.OLLAMA_HOST ?? 'http://localhost:11434').replace(/\/+$/, '').replace(/\/v1$/, '');
  const base = /^https?:\/\//.test(url) ? url : `http://${url}`;
  let installed: string[];
  try {
    const tags = await (await fetch(`${base}/api/tags`, { signal: AbortSignal.timeout(5000) })).json() as { models: Array<{ name: string }> };
    installed = tags.models.map((m) => m.name);
  } catch {
    throw new Error(`Ollama is not running at ${base}. Start it with: ollama serve`);
  }
  const available = installed.length ? `Installed: ${installed.join(', ')}` : 'No models are installed yet. Get one with: ollama pull <model>';
  if (!requested) throw new Error(`Name an Ollama model, for example: --llm ollama:<model>. ${available}`);
  const model = installed.find((m) => m === requested || m === `${requested}:latest`);
  if (!model) throw new Error(`Ollama does not have "${requested}". ${available}`);
  const show = await (await fetch(`${base}/api/show`, { method: 'POST', body: JSON.stringify({ model }) })).json() as { capabilities?: string[] };
  const contextTokens = config.contextTokens ?? 32_768;
  const thinks = show.capabilities?.includes('thinking') ?? false;
  return {
    label: `ollama:${requested}`, readsFiles: false, sees: show.capabilities?.includes('vision') ?? false, local: isLoopback(base),
    sourceBudget: sourceBudget(contextTokens),
    ask: (o) => askWithRetry(o, async (messages) => {
      const reply: Reply = { text: '', inputTokens: 0, outputTokens: 0 };
      const body = {
        model, format: o.schema, options: { num_ctx: contextTokens },
        // Reasoning would eat the context the answer needs.
        ...(thinks ? { think: false } : {}),
        messages: messages.map((m) => ({ role: m.role, content: m.content, ...(m.images?.length ? { images: m.images.map(base64) } : {}) })),
      };
      for await (const line of streamLines(`${base}/api/chat`, {}, body, o.timeoutMs)) {
        if (!line.trim()) continue;
        const event = JSON.parse(line);
        if (event.error) throw new Error(`Ollama reported: ${event.error}`);
        reply.text += event.message?.content ?? '';
        if (event.done) {
          reply.inputTokens = event.prompt_eval_count ?? 0;
          reply.outputTokens = event.eval_count ?? 0;
        }
      }
      return reply;
    }),
  };
}
