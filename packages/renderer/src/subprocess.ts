import type { AsyncLocalStorage } from 'node:async_hooks';
import { spawn, type ChildProcess } from 'node:child_process';
import { Writable } from 'node:stream';
import { PayloadTooLargeError } from './temp-files.js';

export const DEFAULT_KILL_GRACE_MS = 3_000;
// Uncompressed 4K RGB48 PNG (~48 MiB) and 8K RGB48 PNG (~190 MiB) must succeed while
// still capping runaway multi-frame streams well below container OOM thresholds.
export const DEFAULT_MAX_VIDEO_FRAME_BYTES = 256 * 1024 * 1024;
export const DEFAULT_MAX_STDOUT_BYTES = 32 * 1024 * 1024;
export const DEFAULT_MAX_STDERR_BYTES = 1 * 1024 * 1024;
export const DEFAULT_MAX_PROBE_PACKETS = 2_000_000;
export const DEFAULT_MAX_PACKET_LINE_BYTES = 64 * 1024;

/**
 * Server-enforced input containment for FFmpeg and ffprobe.
 * Restricts inputs to local files and self-contained media demuxers, blocking
 * externally-referencing playlist/concat/network formats (e.g. hls, dash, concat, sdp, lavfi).
 */
export const SAFE_FFMPEG_PROTOCOL_WHITELIST = 'file';
export const SAFE_FFMPEG_FORMAT_WHITELIST = [
  'mov',
  'mp4',
  'm4a',
  '3gp',
  '3g2',
  'mj2',
  'matroska',
  'webm',
  'avi',
  'mpegts',
  'mpeg',
  'mpegvideo',
  'asf',
  'flv',
  'ogg',
  'dv',
  'gif',
  'mjpeg',
  'jpeg_pipe',
  'png_pipe',
  'webp_pipe',
  'bmp_pipe',
  'tiff_pipe',
  'hevc',
  'h264',
  'av1',
  'ivf',
  'nut',
  'wtv',
  'rm',
  'mp3',
  'wav',
  'flac',
  'aac',
  'caf',
  'aiff',
  'amr',
  'ac3',
  'eac3',
  'dts',
  'yuv4mpegpipe',
].join(',');

export const SAFE_FFMPEG_INPUT_CONTAINMENT_ARGS: readonly string[] = [
  '-protocol_whitelist',
  SAFE_FFMPEG_PROTOCOL_WHITELIST,
  '-format_whitelist',
  SAFE_FFMPEG_FORMAT_WHITELIST,
];

export const SAFE_FFMPEG_INPUT_CONTAINMENT_OPTIONS: readonly string[] = [
  `-protocol_whitelist ${SAFE_FFMPEG_PROTOCOL_WHITELIST}`,
  `-format_whitelist ${SAFE_FFMPEG_FORMAT_WHITELIST}`,
];

export interface CancellableChildProcessOptions {
  signal?: AbortSignal;
  killGraceMs?: number;
  maxStdoutBytes?: number;
  maxStderrBytes?: number;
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
  const {
    signal,
    killGraceMs = DEFAULT_KILL_GRACE_MS,
    maxStdoutBytes = DEFAULT_MAX_STDOUT_BYTES,
    maxStderrBytes = DEFAULT_MAX_STDERR_BYTES,
    onStdoutChunk,
    onStderrChunk,
  } = options;
  if (signal?.aborted) {
    throw createAbortError(signal, `${command} aborted before launch`);
  }

  const child = spawn(command, args, {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });

  const stdoutChunks: string[] = [];
  const stderrChunks: string[] = [];
  let stdoutBytes = 0;
  let stderrBytes = 0;
  let aborted = false;
  let handlerError: unknown;
  let clearKillTimer: (() => void) | undefined;

  const triggerKill = () => {
    if (!clearKillTimer) {
      clearKillTimer = scheduleBoundedKill((sig) => safeKill(child, sig), killGraceMs);
    }
  };

  child.stdout.on('error', () => {});
  child.stderr.on('error', () => {});
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', (chunk: string) => {
    if (handlerError !== undefined) {
      return;
    }
    try {
      const chunkBytes = Buffer.byteLength(chunk, 'utf8');
      stdoutBytes += chunkBytes;
      if (stdoutBytes > maxStdoutBytes) {
        handlerError = new PayloadTooLargeError(
          maxStdoutBytes,
          `${command} stdout exceeds maximum allowed size of ${maxStdoutBytes} bytes`,
        );
        triggerKill();
        child.stdout.destroy();
        return;
      }
      if (onStdoutChunk) {
        onStdoutChunk(chunk);
        return;
      }
      stdoutChunks.push(chunk);
    } catch (err) {
      handlerError = err;
      triggerKill();
      child.stdout.destroy();
    }
  });

  child.stderr.setEncoding('utf8');
  child.stderr.on('data', (chunk: string) => {
    if (onStderrChunk) {
      try {
        onStderrChunk(chunk);
      } catch (err) {
        if (handlerError === undefined) {
          handlerError = err;
          triggerKill();
        }
      }
      return;
    }
    if (stderrBytes >= maxStderrBytes) {
      return;
    }
    const chunkBytes = Buffer.byteLength(chunk, 'utf8');
    if (stderrBytes + chunkBytes <= maxStderrBytes) {
      stderrChunks.push(chunk);
      stderrBytes += chunkBytes;
    } else {
      const remaining = Math.max(0, maxStderrBytes - stderrBytes);
      if (remaining > 0) {
        stderrChunks.push(Buffer.from(chunk, 'utf8').subarray(0, remaining).toString('utf8'));
      }
      stderrBytes = maxStderrBytes;
    }
  });

  const onAbort = () => {
    aborted = true;
    triggerKill();
  };
  signal?.addEventListener('abort', onAbort, { once: true });

  try {
    const result = await new Promise<CancellableChildProcessResult>((resolve, reject) => {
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
          stdout: stdoutChunks.join(''),
          stderr: stderrChunks.join(''),
          aborted: aborted || Boolean(signal?.aborted),
        });
      });
    });
    if (handlerError !== undefined) {
      throw handlerError;
    }
    return result;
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

export interface ProbeRunContext {
  signal: AbortSignal;
  pendingProbes: Set<Promise<void>>;
  killGraceMs?: number;
  ffprobeCommand?: string;
}

export interface FluentFfmpegLike {
  prototype?: {
    ffprobe?: (
      this: {
        _currentInput?: { source?: unknown; isStream?: boolean };
        _inputs?: Array<{ source?: unknown; isStream?: boolean }>;
      },
      ...args: unknown[]
    ) => void;
  };
}

/**
 * Patches fluent-ffmpeg's FfmpegCommand.prototype.ffprobe (backing both static
 * ffmpeg.ffprobe() and debug-mode instance cmd.ffprobe() progress probes) so
 * every ffprobe child process runs under the active request AbortSignal and is
 * tracked in pendingProbes for awaited teardown.
 */
export function installCancellableFluentFfprobe(
  ffmpegMod: FluentFfmpegLike | undefined,
  probeContextStore: AsyncLocalStorage<ProbeRunContext>,
): boolean {
  const origProtoFfprobe = ffmpegMod?.prototype?.ffprobe;
  if (typeof origProtoFfprobe !== 'function' || !ffmpegMod?.prototype) {
    return false;
  }

  ffmpegMod.prototype.ffprobe = function (...args: unknown[]) {
    const probeCtx = probeContextStore.getStore();
    const cb = args[args.length - 1] as ((err: Error | null, data?: unknown) => void) | undefined;
    if (!probeCtx) {
      const err = new Error('ffprobe invoked outside contained request context');
      if (typeof cb === 'function') {
        cb(err);
        return;
      }
      throw err;
    }

    if (typeof cb !== 'function') {
      throw new Error('ffprobe requires a callback under containment');
    }

    let index: number | null = null;
    let extraOpts: string[] = [];
    if (args.length === 3) {
      index = typeof args[0] === 'number' ? args[0] : null;
      extraOpts = Array.isArray(args[1]) ? (args[1] as string[]) : [];
    } else if (args.length === 2) {
      if (typeof args[0] === 'number') {
        index = args[0];
      } else if (Array.isArray(args[0])) {
        extraOpts = args[0] as string[];
      }
    }

    const input = index === null ? this._currentInput : this._inputs?.[index];
    if (!input || input.isStream || typeof input.source !== 'string') {
      cb(new Error('Unsupported ffprobe input type under containment'));
      return;
    }

    let settled = false;
    const done = (err: Error | null, data?: unknown) => {
      if (settled) return;
      settled = true;
      cb(err, data);
    };

    const ffprobeCmd = probeCtx.ffprobeCommand ?? (process.env.FFPROBE_PATH || 'ffprobe');
    const probePromise = runCancellableChildProcess(
      ffprobeCmd,
      [...SAFE_FFMPEG_INPUT_CONTAINMENT_ARGS, '-show_streams', '-show_format', ...extraOpts, input.source],
      {
        signal: probeCtx.signal,
        killGraceMs: probeCtx.killGraceMs,
      },
    )
      .then((res) => {
        if (res.aborted) {
          done(Object.assign(new Error('ffprobe aborted'), { name: 'AbortError' }));
          return;
        }
        if (res.code !== 0) {
          const errMsg = res.signalCode
            ? `ffprobe was killed with signal ${res.signalCode}`
            : `ffprobe exited with code ${res.code}`;
          done(new Error(res.stderr ? `${errMsg}\n${res.stderr}` : errMsg));
          return;
        }
        done(null, parseFfprobeIniOutput(res.stdout));
      })
      .catch((err) => {
        done(err instanceof Error ? err : new Error(String(err)));
      })
      .finally(() => {
        probeCtx.pendingProbes.delete(probePromise);
      });

    probeCtx.pendingProbes.add(probePromise);
  };

  return true;
}

export async function runManagedFfmpegPass(
  probeContextStore: AsyncLocalStorage<ProbeRunContext>,
  createCmd: () => FfmpegCommandLike,
  signal?: AbortSignal,
  options?: { killGraceMs?: number; ffprobeCommand?: string },
): Promise<void> {
  const passAbort = new AbortController();
  const pendingProbes = new Set<Promise<void>>();
  const onParentAbort = () => passAbort.abort(signal?.reason);
  if (signal) {
    if (signal.aborted) {
      passAbort.abort(signal.reason);
    } else {
      signal.addEventListener('abort', onParentAbort, { once: true });
    }
  }

  try {
    await probeContextStore.run(
      {
        signal: passAbort.signal,
        pendingProbes,
        killGraceMs: options?.killGraceMs,
        ffprobeCommand: options?.ffprobeCommand,
      },
      () => runCancellableFfmpegCommand(createCmd, passAbort.signal, options?.killGraceMs),
    );
  } finally {
    passAbort.abort();
    if (pendingProbes.size > 0) {
      await Promise.allSettled(pendingProbes);
    }
    signal?.removeEventListener('abort', onParentAbort);
  }
}

export async function collectBoundedFfmpegOutput(
  probeContextStore: AsyncLocalStorage<ProbeRunContext>,
  createCmd: (output: Writable) => FfmpegCommandLike,
  signal?: AbortSignal,
  options?: { maxBytes?: number; killGraceMs?: number; ffprobeCommand?: string },
): Promise<Buffer> {
  const maxBytes = options?.maxBytes ?? DEFAULT_MAX_VIDEO_FRAME_BYTES;
  const frameAbort = new AbortController();
  const onParentAbort = () => frameAbort.abort(signal?.reason);
  if (signal) {
    if (signal.aborted) {
      frameAbort.abort(signal.reason);
    } else {
      signal.addEventListener('abort', onParentAbort, { once: true });
    }
  }

  const chunks: Buffer[] = [];
  let totalBytes = 0;
  let overflowError: PayloadTooLargeError | undefined;

  const output = new Writable({
    write(chunk: Buffer | Uint8Array, _encoding, callback) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.length;
      if (totalBytes > maxBytes) {
        overflowError = new PayloadTooLargeError(
          maxBytes,
          `Extracted video frame exceeds maximum allowed size of ${maxBytes} bytes`,
        );
        frameAbort.abort(overflowError);
        callback(overflowError);
        return;
      }
      chunks.push(buf);
      callback();
    },
  });

  try {
    await runManagedFfmpegPass(probeContextStore, () => createCmd(output), frameAbort.signal, {
      killGraceMs: options?.killGraceMs,
      ffprobeCommand: options?.ffprobeCommand,
    });
    if (overflowError) {
      throw overflowError;
    }
    return Buffer.concat(chunks);
  } catch (err) {
    if (overflowError) {
      throw overflowError;
    }
    throw err;
  } finally {
    signal?.removeEventListener('abort', onParentAbort);
  }
}

export interface BoundedProbePacketsResult {
  totalDuration: number;
  postDiscard: { pts: number; duration: number }[];
  keyframePts: number[];
  keyframeAccDuration: number[];
  keyframeOwnDuration: number[];
}

export async function runBoundedProbePackets(
  command: string,
  args: string[],
  options: {
    signal?: AbortSignal;
    killGraceMs?: number;
    maxPackets?: number;
    maxLineBytes?: number;
    maxStdoutBytes?: number;
  } = {},
): Promise<BoundedProbePacketsResult | null> {
  const maxPackets = options.maxPackets ?? DEFAULT_MAX_PROBE_PACKETS;
  const maxLineBytes = options.maxLineBytes ?? DEFAULT_MAX_PACKET_LINE_BYTES;
  const maxStdoutBytes = options.maxStdoutBytes ?? Math.max(DEFAULT_MAX_STDOUT_BYTES, maxPackets * 64);

  let totalDuration = 0;
  let totalParsedPackets = 0;
  const keyframePts: number[] = [];
  const keyframeAccDuration: number[] = [];
  const keyframeOwnDuration: number[] = [];
  const postDiscard: { pts: number; duration: number }[] = [];

  const parseLine = (line: string) => {
    if (!line) return;
    const [ptsStr, durationStr, flags] = line.split(',', 3);
    const pts = Number.parseInt(ptsStr ?? '');
    const duration = Number.parseInt(durationStr ?? '');
    if (Number.isNaN(pts) || Number.isNaN(duration) || !flags) return;

    if (totalParsedPackets >= maxPackets) {
      throw new PayloadTooLargeError(
        maxPackets,
        `Video packet scan exceeds maximum allowed packet count (${maxPackets})`,
      );
    }
    totalParsedPackets += 1;
    totalDuration += duration;

    if (flags[1] !== 'D') {
      postDiscard.push({ pts, duration });
    }
    if (flags[0] !== 'K') return;
    keyframePts.push(pts);
    keyframeAccDuration.push(totalDuration);
    keyframeOwnDuration.push(duration);
  };

  let remainder = '';
  const result = await runCancellableChildProcess(command, args, {
    signal: options.signal,
    killGraceMs: options.killGraceMs,
    maxStdoutBytes,
    onStdoutChunk: (chunk) => {
      const lines = chunk.split('\n');
      lines[0] = remainder + lines[0];
      remainder = lines.pop() ?? '';
      if (remainder.length > maxLineBytes) {
        throw new PayloadTooLargeError(
          maxLineBytes,
          `ffprobe packet line exceeds maximum allowed length (${maxLineBytes} bytes)`,
        );
      }
      for (const line of lines) {
        parseLine(line);
      }
    },
  });

  if (result.aborted) {
    throw Object.assign(new Error('ffprobe packet scan aborted'), { name: 'AbortError' });
  }
  if (result.code !== 0) {
    throw new Error(`ffprobe exited with code ${result.code}: ${result.stderr.trim()}`);
  }
  parseLine(remainder);
  if (postDiscard.length === 0) {
    return null;
  }

  return {
    totalDuration,
    postDiscard,
    keyframePts,
    keyframeAccDuration,
    keyframeOwnDuration,
  };
}
