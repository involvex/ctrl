import { spawn, type ChildProcess } from 'node:child_process';

export type LocalOpenAiSidecarStatus =
  | { state: 'stopped' }
  | { state: 'starting' }
  | { state: 'running'; baseUrl: string; pid: number }
  | { state: 'failed'; error: string };

export type LocalOpenAiSidecarConfig = {
  /** Display name for logs (llama-server, litert-lm, …). */
  name: string;
  /** Path to the binary. */
  bin: string;
  /** Extra CLI args (model path, etc.). */
  args?: string[];
  host?: string;
  port?: number;
  /**
   * How to pass host/port.
   * - `llama`: `--host` / `--port` (llama.cpp)
   * - `plain`: same flags (legacy alias)
   * - `none`: do not inject host/port (caller supplies via args / defaults)
   */
  portArgs?: 'llama' | 'plain' | 'none';
};

export type AgentdStatusLine =
  | { state: 'running'; pid: number; healthUrl: string }
  | { state: 'failed'; error: string };

const HEALTH_TIMEOUT_MS = 30_000;
const HEALTH_POLL_MS = 250;

/**
 * Optional Rust `agentd` supervisor path. Empty / unset keeps Bun direct spawn
 * (production default).
 */
export function resolveAgentdBin(
  env: Record<string, string | undefined> = process.env
): string | null {
  const v = env['CTRL_AGENTD_BIN']?.trim();
  return v ? v : null;
}

/** Model argv the same way direct spawn builds it (host/port injection). */
export function buildModelSidecarArgs(
  config: LocalOpenAiSidecarConfig,
  host: string,
  port: number
): string[] {
  const style = config.portArgs ?? 'llama';
  const baseArgs = [...(config.args ?? [])];
  return style === 'none'
    ? baseArgs
    : [...baseArgs, '--host', host, '--port', String(port)];
}

/** `agentd run …` argv (no binary path). */
export function buildAgentdRunArgs(opts: {
  modelBin: string;
  modelArgs: string[];
  healthUrl: string;
  healthTimeoutMs?: number;
}): string[] {
  const args = ['run', '--bin', opts.modelBin];
  for (const a of opts.modelArgs) {
    args.push('--arg', a);
  }
  args.push('--health-url', opts.healthUrl);
  const timeout = opts.healthTimeoutMs ?? HEALTH_TIMEOUT_MS;
  args.push('--health-timeout-ms', String(timeout));
  return args;
}

/** Parse one stdout status line from `agentd run`. */
export function parseAgentdStatusLine(line: string): AgentdStatusLine {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line) as unknown;
  } catch {
    throw new Error(`agentd status line is not JSON: ${line}`);
  }
  if (!parsed || typeof parsed !== 'object') {
    throw new Error(`agentd status line is not an object: ${line}`);
  }
  const row = parsed as Record<string, unknown>;
  if (row['state'] === 'running') {
    const pid = row['pid'];
    const healthUrl = row['healthUrl'];
    if (typeof pid !== 'number' || !Number.isFinite(pid)) {
      throw new Error(`agentd running status missing pid: ${line}`);
    }
    if (typeof healthUrl !== 'string' || healthUrl.length === 0) {
      throw new Error(`agentd running status missing healthUrl: ${line}`);
    }
    return { state: 'running', pid, healthUrl };
  }
  if (row['state'] === 'failed') {
    const error =
      typeof row['error'] === 'string' && row['error'].length > 0
        ? row['error']
        : 'failed';
    return { state: 'failed', error };
  }
  throw new Error(`agentd status line unknown state: ${line}`);
}

/**
 * Manages a local OpenAI-compatible HTTP server process
 * (llama-server, litert-lm, …).
 */
export class LocalOpenAiSidecar {
  private child: ChildProcess | null = null;
  private status: LocalOpenAiSidecarStatus = { state: 'stopped' };
  private readonly host: string;
  private readonly port: number;
  private readonly name: string;

  constructor(private readonly config: LocalOpenAiSidecarConfig) {
    this.name = config.name;
    this.host = config.host ?? '127.0.0.1';
    this.port = config.port ?? 8080;
  }

  getStatus(): LocalOpenAiSidecarStatus {
    return this.status;
  }

  getBaseUrl(): string {
    return `http://${this.host}:${this.port}/v1`;
  }

  getPort(): number {
    return this.port;
  }

  getName(): string {
    return this.name;
  }

  async start(): Promise<{ baseUrl: string }> {
    if (this.status.state === 'running') {
      return { baseUrl: this.getBaseUrl() };
    }
    this.status = { state: 'starting' };

    const modelArgs = buildModelSidecarArgs(
      this.config,
      this.host,
      this.port
    );
    const agentdBin = resolveAgentdBin();
    const baseUrl = this.getBaseUrl();
    const healthUrl = `${baseUrl.replace(/\/$/, '')}/models`;

    if (agentdBin) {
      return this.startViaAgentd(agentdBin, modelArgs, baseUrl, healthUrl);
    }
    return this.startDirect(modelArgs, baseUrl);
  }

  private async startDirect(
    modelArgs: string[],
    baseUrl: string
  ): Promise<{ baseUrl: string }> {
    const child = spawn(this.config.bin, modelArgs, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.child = child;
    this.attachLogPipes(child);

    const exitAbort = new AbortController();
    this.attachLifecycle(child, exitAbort);

    try {
      await waitForOpenAi(baseUrl, this.name, exitAbort.signal);
    } catch (err) {
      if (this.child === child) {
        child.kill('SIGTERM');
        this.child = null;
      }
      const message = err instanceof Error ? err.message : String(err);
      this.status = { state: 'failed', error: message };
      throw err instanceof Error ? err : new Error(message);
    }

    if (!child.pid) {
      this.status = { state: 'failed', error: 'no pid' };
      throw new Error(`${this.name} has no pid`);
    }

    this.status = { state: 'running', baseUrl, pid: child.pid };
    return { baseUrl };
  }

  private async startViaAgentd(
    agentdBin: string,
    modelArgs: string[],
    baseUrl: string,
    healthUrl: string
  ): Promise<{ baseUrl: string }> {
    const runArgs = buildAgentdRunArgs({
      modelBin: this.config.bin,
      modelArgs,
      healthUrl,
      healthTimeoutMs: HEALTH_TIMEOUT_MS,
    });

    const child = spawn(agentdBin, runArgs, {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    this.child = child;

    child.stderr?.on('data', (buf: Buffer) => {
      process.stderr.write(`[${this.name}/agentd] ${buf.toString()}`);
    });

    const exitAbort = new AbortController();
    this.attachLifecycle(child, exitAbort);

    let statusLine: string;
    try {
      statusLine = await readFirstStdoutLine(child, exitAbort.signal);
    } catch (err) {
      if (this.child === child) {
        child.kill('SIGTERM');
        this.child = null;
      }
      const message = err instanceof Error ? err.message : String(err);
      this.status = { state: 'failed', error: message };
      throw err instanceof Error ? err : new Error(message);
    }

    // Drain remaining stdout as logs (post-status).
    child.stdout?.on('data', (buf: Buffer) => {
      process.stderr.write(`[${this.name}/agentd] ${buf.toString()}`);
    });

    let parsed: AgentdStatusLine;
    try {
      parsed = parseAgentdStatusLine(statusLine);
    } catch (err) {
      if (this.child === child) {
        child.kill('SIGTERM');
        this.child = null;
      }
      const message = err instanceof Error ? err.message : String(err);
      this.status = { state: 'failed', error: message };
      throw err instanceof Error ? err : new Error(message);
    }

    if (parsed.state === 'failed') {
      this.child = null;
      this.status = { state: 'failed', error: parsed.error };
      throw new Error(`${this.name} via agentd: ${parsed.error}`);
    }

    this.status = {
      state: 'running',
      baseUrl,
      pid: parsed.pid,
    };
    return { baseUrl };
  }

  private attachLogPipes(child: ChildProcess): void {
    child.stderr?.on('data', (buf: Buffer) => {
      process.stderr.write(`[${this.name}] ${buf.toString()}`);
    });
    child.stdout?.on('data', (buf: Buffer) => {
      process.stderr.write(`[${this.name}] ${buf.toString()}`);
    });
  }

  private attachLifecycle(
    child: ChildProcess,
    exitAbort: AbortController
  ): void {
    child.on('error', (err) => {
      process.stderr.write(`[${this.name}] spawn error: ${err.message}\n`);
      if (this.child === child) {
        this.child = null;
        this.status = { state: 'failed', error: err.message };
      }
      exitAbort.abort();
    });

    child.on('exit', (code, signal) => {
      if (this.child !== child) {
        return;
      }
      this.child = null;
      this.status = {
        state: 'failed',
        error: `exited code=${String(code)} signal=${String(signal)}`,
      };
      exitAbort.abort();
    });
  }

  async stop(): Promise<void> {
    const child = this.child;
    this.child = null;
    if (!child || child.killed) {
      this.status = { state: 'stopped' };
      return;
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        child.kill('SIGKILL');
        resolve();
      }, 5_000);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
      child.kill('SIGTERM');
    });
    this.status = { state: 'stopped' };
  }
}

function readFirstStdoutLine(
  child: ChildProcess,
  signal: AbortSignal
): Promise<string> {
  return new Promise((resolve, reject) => {
    const stdout = child.stdout;
    if (!stdout) {
      reject(new Error('agentd has no stdout'));
      return;
    }

    let buf = '';
    const cleanup = () => {
      stdout.off('data', onData);
      stdout.off('error', onError);
      signal.removeEventListener('abort', onAbort);
    };

    const onAbort = () => {
      cleanup();
      reject(new Error('agentd exited before status line'));
    };

    const onError = (err: Error) => {
      cleanup();
      reject(err);
    };

    const onData = (chunk: Buffer) => {
      buf += chunk.toString();
      const nl = buf.indexOf('\n');
      if (nl < 0) {
        return;
      }
      cleanup();
      const line = buf.slice(0, nl).trim();
      const rest = buf.slice(nl + 1);
      if (rest.length > 0) {
        process.stderr.write(`[agentd] ${rest}`);
      }
      if (!line) {
        reject(new Error('agentd status line empty'));
        return;
      }
      resolve(line);
    };

    if (signal.aborted) {
      onAbort();
      return;
    }
    signal.addEventListener('abort', onAbort, { once: true });
    stdout.on('data', onData);
    stdout.on('error', onError);
  });
}

export async function waitForOpenAi(
  baseUrl: string,
  name = 'openai-sidecar',
  signal?: AbortSignal
): Promise<void> {
  const deadline = Date.now() + HEALTH_TIMEOUT_MS;
  const modelsUrl = `${baseUrl.replace(/\/$/, '')}/models`;
  while (Date.now() < deadline) {
    if (signal?.aborted) {
      throw new Error(`${name} exited before becoming healthy`);
    }
    try {
      const res = await fetch(modelsUrl, { signal });
      if (res.ok) {
        return;
      }
    } catch (err) {
      if (signal?.aborted) {
        throw new Error(`${name} exited before becoming healthy`, {
          cause: err,
        });
      }
      if (err instanceof Error && err.name === 'AbortError') {
        throw new Error(`${name} exited before becoming healthy`, {
          cause: err,
        });
      }
      // retry
    }
    await Bun.sleep(HEALTH_POLL_MS);
  }
  throw new Error(`${name} health timed out: ${modelsUrl}`);
}

/** Probe an already-running OpenAI-compatible /models endpoint. */
export async function probeOpenAiModels(
  baseUrl: string,
  timeoutMs = 2_000
): Promise<{ ok: true; models: string[] } | { ok: false; error: string }> {
  const modelsUrl = `${baseUrl.replace(/\/$/, '')}/models`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(modelsUrl, { signal: ctrl.signal });
    if (!res.ok) {
      return { ok: false, error: `HTTP ${res.status}` };
    }
    const body = (await res.json()) as {
      data?: Array<{ id?: string }>;
    };
    const models = (body.data ?? [])
      .map((row) => row.id)
      .filter((id): id is string => typeof id === 'string' && id.length > 0);
    return { ok: true, models };
  } catch (err) {
    return {
      ok: false,
      error: err instanceof Error ? err.message : String(err),
    };
  } finally {
    clearTimeout(timer);
  }
}
