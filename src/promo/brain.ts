/**
 * Runs the local `claude` CLI headlessly. Using the CLI rather than an SDK
 * means no extra dependency or API key: it uses whatever login Claude Code has.
 *
 * The repo being promoted is untrusted input to the model, so the session gets
 * read-only file tools confined to the given directories: no shell, no
 * network, no MCP servers, and no reading of .env files.
 */
import { spawn, spawnSync } from 'node:child_process';

export interface AskOptions {
  prompt: string;
  schema: object;
  /** Directory the model may read. */
  cwd: string;
  /** Further readable directories. */
  addDirs?: string[];
  model?: string;
  timeoutMs?: number;
}

export interface AskResult<T> {
  data: T;
  /** List-price equivalent reported by the CLI; subscriptions are not billed per call. */
  costUsd: number;
}

export type Ask = <T>(opts: AskOptions) => Promise<AskResult<T>>;

export function claudeAvailable(): boolean {
  return spawnSync('claude', ['--version'], { stdio: 'ignore' }).status === 0;
}

export function buildClaudeArgs(opts: AskOptions): string[] {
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
    ...(opts.model ? ['--model', opts.model] : []),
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

export const askClaude: Ask = <T>(opts: AskOptions) =>
  new Promise<AskResult<T>>((resolve, reject) => {
    const child = spawn('claude', buildClaudeArgs(opts), {
      cwd: opts.cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      timeout: opts.timeoutMs ?? 20 * 60_000,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (d) => { stdout += d; });
    child.stderr.setEncoding('utf8').on('data', (d) => { stderr += d; });
    child.on('error', reject);
    // An early exit closes stdin mid-write; the close handler reports the cause.
    child.stdin.on('error', () => {});
    child.on('close', (code, signal) => {
      if (signal) return reject(new Error(`claude was stopped (${signal}), probably by the time limit.`));
      try {
        resolve(parseClaudeOutput<T>(stdout));
      } catch (err) {
        reject(code === 0 ? err : new Error(`claude exited with code ${code}: ${stderr.trim() || (err as Error).message}`));
      }
    });
    child.stdin.end(opts.prompt);
  });
