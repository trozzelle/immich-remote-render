import { spawn, type ChildProcess } from 'node:child_process';

export const DEFAULT_KILL_GRACE_MS = 3_000;

export interface CancellableChildProcessOptions {
  signal?: AbortSignal;
  killGraceMs?: number;
  onStdoutChunk?: (chunk: string) => void;
  onStderrChunk?: (chunk: string) => void;
}

export interface CancellableChildProcessResult {
  code: number | null;
  signalCode: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
  aborted: boolean;
}

export interface FfmpegCommandLike {
  ffmpegProc?: ChildProcess;
  on(event: string, listener: (...args: unknown[]) => void): this;
  kill(signal: string): this;
  run(): void;
}

function createAbortError(signal?: AbortSignal, fallbackMessage = 'Operation aborted'): Error {
  const reason = signal?.reason;
  if (reason instanceof Error) {
    return reason;
  }
  return Object.assign(new Error(typeof reason === 'string' && reason.length > 0 ? reason : fallbackMessage), {
    name: 'AbortError',
  });
}

function safeKill(proc: ChildProcess | undefined, sig: NodeJS.Signals): void {
  if (!proc || proc.exitCode !== null || proc.signalCode !== null) {
    return;
  }
  try {
    proc.kill(sig);
  } catch {
    // Ignore ESRCH / already exited
  }
}

export function scheduleBoundedKill(
  killFn: (sig: NodeJS.Signals) => void,
  killGraceMs = DEFAULT_KILL_GRACE_MS,
): () => void {
  try {
    killFn('SIGTERM');
  } catch {
    // Ignore kill failure on already-exited process
  }
  const timer = setTimeout(() => {
    try {
      killFn('SIGKILL');
    } catch {
      // Ignore kill failure on already-exited process
    }
  }, Math.max(10, killGraceMs));
  timer.unref();
  return () => clearTimeout(timer);
}

export async function runCancellableChildProcess(
  command: string,
  args: string[],
  options: CancellableChildProcessOptions = {},
): Promise<CancellableChildProcessResult> {
  const { signal, killGraceMs = DEFAULT_KILL_GRACE_MS, onStdoutChunk, onStderrChunk } = options;
  if (signal?.aborted) {
    throw createAbortError(signal, `${command} aborted before launch`);
  }

  const child = spawn(command, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });

  let stdout = '';
  let stderr = '';
  let aborted = false;
  let clearKillTimer: (() => void) | undefined;

  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    if (onStdoutChunk) {
      onStdoutChunk(chunk);
    } else {
      stdout += chunk;
    }
  });

  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => {
    if (onStderrChunk) {
      onStderrChunk(chunk);
    } else {
      stderr += chunk;
    }
  });

  const onAbort = () => {
    aborted = true;
    if (!clearKillTimer) {
      clearKillTimer = scheduleBoundedKill((sig) => safeKill(child, sig), killGraceMs);
    }
  };
  signal?.addEventListener('abort', onAbort, { once: true });

  try {
    return await new Promise<CancellableChildProcessResult>((resolve, reject) => {
      let settled = false;
      child.once('error', (err) => {
        if (settled) return;
        settled = true;
        reject(err);
      });
      child.once('close', (code, signalCode) => {
        if (settled) return;
        settled = true;
        resolve({
          code,
          signalCode,
          stdout,
          stderr,
          aborted: aborted || Boolean(signal?.aborted),
        });
      });
    });
  } finally {
    clearKillTimer?.();
    signal?.removeEventListener('abort', onAbort);
  }
}

export async function runCancellableFfmpegCommand(
  createCmd: () => FfmpegCommandLike,
  signal?: AbortSignal,
  killGraceMs = DEFAULT_KILL_GRACE_MS,
): Promise<void> {
  if (signal?.aborted) {
    throw createAbortError(signal, 'FFmpeg execution aborted before launch');
  }

  const cmd = createCmd();
  let started = false;
  let proc: ChildProcess | undefined;
  let procClosed = false;
  let procClosePromise: Promise<void> | undefined;
  let clearKillTimer: (() => void) | undefined;

  const killNow = () => {
    if (clearKillTimer) return;
    clearKillTimer = scheduleBoundedKill((sig) => {
      try {
        cmd.kill(sig);
      } catch {
        // Ignore if fluent-ffmpeg has not recorded ffmpegProc or already closed
      }
      safeKill(proc ?? cmd.ffmpegProc, sig);
    }, killGraceMs);
  };

  const onAbort = () => {
    if (started) {
      killNow();
    }
  };
  signal?.addEventListener('abort', onAbort, { once: true });

  cmd.on('start', () => {
    started = true;
    proc = cmd.ffmpegProc;
    if (proc) {
      if (proc.exitCode !== null || proc.signalCode !== null) {
        procClosed = true;
      } else {
        procClosePromise = new Promise<void>((resolve) => {
          proc!.once('close', () => {
            procClosed = true;
            clearKillTimer?.();
            resolve();
          });
        });
      }
    }
    if (signal?.aborted) {
      killNow();
    }
  });

  try {
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const finish = (err?: unknown) => {
        if (settled) return;
        settled = true;
        const afterExit = async () => {
          if (proc && !procClosed && procClosePromise) {
            await procClosePromise;
          }
          if (signal?.aborted) {
            reject(createAbortError(signal, 'FFmpeg execution aborted'));
            return;
          }
          if (err !== undefined) {
            reject(err);
            return;
          }
          resolve();
        };
        void afterExit();
      };

      cmd.on('error', (err) => finish(err));
      cmd.on('end', () => finish());
      cmd.run();
    });
  } finally {
    clearKillTimer?.();
    signal?.removeEventListener('abort', onAbort);
  }
}

export interface ParsedFfprobeData {
  streams: Record<string, unknown>[];
  format: Record<string, unknown>;
  chapters: Record<string, unknown>[];
}

function normalizeLegacyKeys(target: Record<string, unknown>): void {
  const legacyTagKeys = Object.keys(target).filter((key) => key.startsWith('TAG:'));
  if (legacyTagKeys.length > 0) {
    const tags = (target.tags as Record<string, unknown> | undefined) ?? {};
    for (const tagKey of legacyTagKeys) {
      tags[tagKey.slice(4)] = target[tagKey];
      delete target[tagKey];
    }
    target.tags = tags;
  }

  const legacyDispositionKeys = Object.keys(target).filter((key) => key.startsWith('DISPOSITION:'));
  if (legacyDispositionKeys.length > 0) {
    const disposition = (target.disposition as Record<string, unknown> | undefined) ?? {};
    for (const dispositionKey of legacyDispositionKeys) {
      disposition[dispositionKey.slice(12)] = target[dispositionKey];
      delete target[dispositionKey];
    }
    target.disposition = disposition;
  }
}

/**
 * Mirrors fluent-ffmpeg's lib/ffprobe.js INI output parser so cancelled ffprobe
 * runs produce identical FfprobeData structures for Immich's MediaRepository.probe().
 */
export function parseFfprobeIniOutput(out: string): ParsedFfprobeData {
  const lines = out.split(/\r\n|\r|\n/).filter((line) => line.length > 0);
  const data: ParsedFfprobeData = {
    streams: [],
    format: {},
    chapters: [],
  };

  const parseBlock = (name: string): Record<string, unknown> => {
    const block: Record<string, unknown> = {};
    let line = lines.shift();
    while (line !== undefined) {
      if (line.toLowerCase() === `[/${name}]`) {
        return block;
      }
      if (line.startsWith('[')) {
        line = lines.shift();
        continue;
      }
      const kv = line.match(/^([^=]+)=(.*)$/);
      if (kv) {
        const key = kv[1]!;
        const value = kv[2]!;
        if (!key.startsWith('TAG:') && /^[0-9]+(\.[0-9]+)?$/.test(value)) {
          block[key] = Number(value);
        } else {
          block[key] = value;
        }
      }
      line = lines.shift();
    }
    return block;
  };

  let line = lines.shift();
  while (line !== undefined) {
    if (/^\[stream/i.test(line)) {
      data.streams.push(parseBlock('stream'));
    } else if (/^\[chapter/i.test(line)) {
      data.chapters.push(parseBlock('chapter'));
    } else if (line.toLowerCase() === '[format]') {
      data.format = parseBlock('format');
    }
    line = lines.shift();
  }

  normalizeLegacyKeys(data.format);
  for (const stream of data.streams) {
    normalizeLegacyKeys(stream);
  }
  return data;
}
