import { AsyncLocalStorage } from 'node:async_hooks';
import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  collectBoundedFfmpegOutput,
  type FfmpegCommandLike,
  installCancellableFluentFfprobe,
  parseFfprobeIniOutput,
  type ProbeRunContext,
  runBoundedProbePackets,
  runCancellableChildProcess,
  runCancellableFfmpegCommand,
  runManagedFfmpegPass,
  SAFE_FFMPEG_FORMAT_WHITELIST,
  SAFE_FFMPEG_PROTOCOL_WHITELIST,
} from '../src/subprocess.js';
import { PayloadTooLargeError } from '../src/temp-files.js';

function isPidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

describe('renderer subprocess cancellation', () => {
  it('escalates SIGTERM to SIGKILL on a hung child process and waits for exit before settling', async () => {
    const ac = new AbortController();
    let childPid = 0;

    // Spawn a real Node process that prints its PID and traps/ignores SIGTERM.
    const promise = runCancellableChildProcess(
      process.execPath,
      ['-e', 'process.on("SIGTERM", () => {}); console.log(process.pid); setInterval(() => {}, 1000);'],
      {
        signal: ac.signal,
        killGraceMs: 50,
        onStdoutChunk: (chunk) => {
          const parsed = Number.parseInt(chunk.trim(), 10);
          if (Number.isFinite(parsed) && parsed > 0 && childPid === 0) {
            childPid = parsed;
            ac.abort();
          }
        },
      },
    );

    const result = await promise;
    expect(result.aborted).toBe(true);
    expect(result.signalCode).toBe('SIGKILL');
    expect(childPid).toBeGreaterThan(0);
    expect(isPidAlive(childPid)).toBe(false);
  });

  it('kills an FfmpegCommand-like process on abort (including abort-before-start) and waits for close', async () => {
    // 1. Abort while running a SIGTERM-ignoring process
    const ac1 = new AbortController();
    let pid1 = 0;

    class FakeFfmpegCmd extends EventEmitter implements FfmpegCommandLike {
      ffmpegProc?: ChildProcess;
      private readonly delayStartMs: number;

      constructor(delayStartMs = 0) {
        super();
        this.delayStartMs = delayStartMs;
      }

      kill(sig: string): this {
        this.ffmpegProc?.kill(sig as NodeJS.Signals);
        return this;
      }

      run(): void {
        const launch = () => {
          const proc = spawn(
            process.execPath,
            ['-e', 'process.on("SIGTERM", () => {}); console.log(process.pid); setInterval(() => {}, 1000);'],
            { stdio: ['ignore', 'pipe', 'pipe'] },
          );
          this.ffmpegProc = proc;
          this.emit('start', 'ffmpeg fake');
          proc.stdout.setEncoding('utf8');
          proc.stdout.once('data', (chunk: string) => {
            const parsed = Number.parseInt(chunk.trim(), 10);
            if (Number.isFinite(parsed)) {
              pid1 = parsed;
            }
            if (!ac1.signal.aborted) {
              ac1.abort();
            }
          });
          proc.once('close', (code, sig) => {
            if (code === 0 && !sig) {
              this.emit('end');
            } else {
              this.emit('error', new Error(`killed ${sig ?? code}`));
            }
          });
        };
        if (this.delayStartMs > 0) {
          setTimeout(launch, this.delayStartMs);
        } else {
          launch();
        }
      }
    }

    await expect(runCancellableFfmpegCommand(() => new FakeFfmpegCmd(0), ac1.signal, 50)).rejects.toThrow();
    expect(pid1).toBeGreaterThan(0);
    expect(isPidAlive(pid1)).toBe(false);

    // 2. Abort fires AFTER run() is invoked but BEFORE 'start' fires
    const ac2 = new AbortController();
    let pid2 = 0;
    const cmd2 = new FakeFfmpegCmd(30);
    cmd2.on('start', () => {
      pid2 = cmd2.ffmpegProc?.pid ?? 0;
    });
    setTimeout(() => ac2.abort(), 5);
    await expect(runCancellableFfmpegCommand(() => cmd2, ac2.signal, 50)).rejects.toThrow();
    expect(pid2).toBeGreaterThan(0);
    expect(isPidAlive(pid2)).toBe(false);
  });

  it('parses ffprobe INI output matching fluent-ffmpeg tags and disposition normalization', () => {
    const sample = [
      '[STREAM]',
      'index=0',
      'codec_type=video',
      'codec_name=h264',
      'width=1920',
      'height=1080',
      'DISPOSITION:attached_pic=0',
      'TAG:rotate=90',
      '[/STREAM]',
      '[FORMAT]',
      'format_name=mov,mp4,m4a,3gp,3g2,mj2',
      'duration=12.5',
      'bit_rate=4000000',
      'TAG:major_brand=isom',
      '[/FORMAT]',
    ].join('\n');

    const parsed = parseFfprobeIniOutput(sample);
    expect(parsed.streams).toHaveLength(1);
    expect(parsed.streams[0]).toMatchObject({
      index: 0,
      codec_type: 'video',
      codec_name: 'h264',
      width: 1920,
      height: 1080,
      disposition: { attached_pic: 0 },
      tags: { rotate: '90' },
    });
    expect(parsed.format).toMatchObject({
      format_name: 'mov,mp4,m4a,3gp,3g2,mj2',
      duration: 12.5,
      bit_rate: 4000000,
      tags: { major_brand: 'isom' },
    });
  });

  it('kills and awaits auxiliary debug-mode cmd.ffprobe() processes on both abort and early ffmpeg exit', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'irr-aux-probe-'));
    const pidFile = path.join(tmpDir, 'probe.pid');
    const fakeFfprobePath = path.join(tmpDir, 'fake-ffprobe.sh');
    await fs.writeFile(
      fakeFfprobePath,
      [
        '#!/bin/sh',
        `exec "${process.execPath}" -e 'const fs=require("node:fs"); process.on("SIGTERM",()=>{}); fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); setInterval(()=>{}, 1000);'`,
      ].join('\n'),
      { mode: 0o755 },
    );

    const store = new AsyncLocalStorage<ProbeRunContext>();
    class FakeFluentFfmpeg extends EventEmitter implements FfmpegCommandLike {
      ffmpegProc?: ChildProcess;
      _currentInput = { source: '/tmp/sample.mp4', isStream: false };
      ffprobe(_cb: (err: Error | null, data?: unknown) => void): void {
        throw new Error('unpatched ffprobe should not be called');
      }
      kill(sig: string): this {
        this.ffmpegProc?.kill(sig as NodeJS.Signals);
        return this;
      }
      run(): void {
        // Simulate fluent-ffmpeg launching a parallel instance-level cmd.ffprobe() when progress listeners exist
        this.ffprobe(() => {});
        const proc = spawn(
          process.execPath,
          [
            '-e',
            `const fs=require("node:fs"); const t=setInterval(()=>{ if (fs.existsSync(${JSON.stringify(pidFile)})) { clearInterval(t); process.exit(0); } }, 10);`,
          ],
          { stdio: ['ignore', 'pipe', 'pipe'] },
        );
        this.ffmpegProc = proc;
        this.emit('start', 'ffmpeg fake');
        proc.once('close', (code) => {
          if (code === 0) this.emit('end');
          else this.emit('error', new Error(`exit ${code}`));
        });
      }
    }

    try {
      expect(installCancellableFluentFfprobe(FakeFluentFfmpeg as unknown as { prototype: Record<string, unknown> }, store)).toBe(true);

      // 1. Even when ffmpeg finishes cleanly before the hung auxiliary probe,
      //    runManagedFfmpegPass must kill and await the auxiliary probe before resolving.
      const ac1 = new AbortController();
      await runManagedFfmpegPass(store, () => new FakeFluentFfmpeg(), ac1.signal, {
        killGraceMs: 50,
        ffprobeCommand: fakeFfprobePath,
      });

      const recordedPid1 = Number.parseInt((await fs.readFile(pidFile, 'utf8')).trim(), 10);
      expect(recordedPid1).toBeGreaterThan(0);
      expect(isPidAlive(recordedPid1)).toBe(false);

      // 2. Explicit parent cancellation must kill and await BOTH a hung ffmpegProc AND
      //    its hung auxiliary cmd.ffprobe() before rejecting.
      await fs.rm(pidFile, { force: true });
      let hungFfmpegPid = 0;
      class HungFluentFfmpeg extends FakeFluentFfmpeg {
        override run(): void {
          this.ffprobe(() => {});
          const proc = spawn(
            process.execPath,
            ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => {}, 1000);'],
            { stdio: ['ignore', 'pipe', 'pipe'] },
          );
          hungFfmpegPid = proc.pid ?? 0;
          this.ffmpegProc = proc;
          this.emit('start', 'ffmpeg hung');
          proc.once('close', (code, sig) => {
            if (code === 0 && !sig) this.emit('end');
            else this.emit('error', new Error(`killed ${sig ?? code}`));
          });
        }
      }

      const ac2 = new AbortController();
      const abortWatcher = setInterval(() => {
        void fs
          .access(pidFile)
          .then(() => {
            clearInterval(abortWatcher);
            ac2.abort();
          })
          .catch(() => {});
      }, 10);
      try {
        await expect(
          runManagedFfmpegPass(store, () => new HungFluentFfmpeg(), ac2.signal, {
            killGraceMs: 50,
            ffprobeCommand: fakeFfprobePath,
          }),
        ).rejects.toThrow();
      } finally {
        clearInterval(abortWatcher);
      }

      expect(hungFfmpegPid).toBeGreaterThan(0);
      expect(isPidAlive(hungFfmpegPid)).toBe(false);
      const recordedPid2 = Number.parseInt((await fs.readFile(pidFile, 'utf8')).trim(), 10);
      expect(recordedPid2).toBeGreaterThan(0);
      expect(isPidAlive(recordedPid2)).toBe(false);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('aborts and reaps FFmpeg with PayloadTooLargeError when extracted video frame exceeds maxBytes', async () => {
    const store = new AsyncLocalStorage<ProbeRunContext>();
    let floodPid = 0;

    class FloodingFfmpegCmd extends EventEmitter implements FfmpegCommandLike {
      ffmpegProc?: ChildProcess;
      constructor(private readonly out: NodeJS.WritableStream) {
        super();
      }
      kill(sig: string): this {
        this.ffmpegProc?.kill(sig as NodeJS.Signals);
        return this;
      }
      run(): void {
        const proc = spawn(
          process.execPath,
          ['-e', 'process.on("SIGTERM", () => {}); const b = Buffer.alloc(4096, 0x61); setInterval(() => process.stdout.write(b), 5);'],
          { stdio: ['ignore', 'pipe', 'pipe'] },
        );
        floodPid = proc.pid ?? 0;
        this.ffmpegProc = proc;
        this.emit('start', 'ffmpeg flood');
        proc.stdout.pipe(this.out);
        this.out.on('error', () => {
          proc.stdout.unpipe(this.out);
        });
        proc.once('close', (code, sig) => {
          if (code === 0 && !sig) this.emit('end');
          else this.emit('error', new Error(`killed ${sig ?? code}`));
        });
      }
    }

    const err = await collectBoundedFfmpegOutput(
      store,
      (out) => new FloodingFfmpegCmd(out),
      undefined,
      { maxBytes: 1024, killGraceMs: 50 },
    ).catch((e: unknown) => e);

    expect(err).toBeInstanceOf(PayloadTooLargeError);
    expect((err as PayloadTooLargeError).statusCode).toBe(413);
    expect(floodPid).toBeGreaterThan(0);
    expect(isPidAlive(floodPid)).toBe(false);
  });

  it('bounds subprocess stdout/stderr and terminates child cleanly on stdout or callback overflow', async () => {
    // 1. Runaway stdout on a SIGTERM-ignoring child is killed and rejects with PayloadTooLargeError
    let stdoutFloodPid = 0;
    const stdoutErr = await runCancellableChildProcess(
      process.execPath,
      [
        '-e',
        'process.on("SIGTERM", () => {}); process.stderr.write(String(process.pid) + "\\n"); const s = "x".repeat(4096); setInterval(() => process.stdout.write(s), 5);',
      ],
      {
        maxStdoutBytes: 2048,
        maxStderrBytes: 128,
        killGraceMs: 40,
        onStderrChunk: (chunk) => {
          const p = Number.parseInt(chunk.trim(), 10);
          if (Number.isFinite(p) && p > 0) stdoutFloodPid = p;
        },
      },
    ).catch((e: unknown) => e);

    expect(stdoutErr).toBeInstanceOf(PayloadTooLargeError);
    expect((stdoutErr as PayloadTooLargeError).statusCode).toBe(413);
    expect(stdoutFloodPid).toBeGreaterThan(0);
    expect(isPidAlive(stdoutFloodPid)).toBe(false);

    // 2. Noisy stderr is capped at maxStderrBytes without crashing
    const noisyRes = await runCancellableChildProcess(
      process.execPath,
      ['-e', 'process.stderr.write("e".repeat(4096)); process.stdout.write("ok");'],
      { maxStderrBytes: 64 },
    );
    expect(noisyRes.code).toBe(0);
    expect(noisyRes.stdout).toBe('ok');
    expect(Buffer.byteLength(noisyRes.stderr, 'utf8')).toBeLessThanOrEqual(64);

    // 3. Error thrown inside onStdoutChunk (e.g. packet-count cap) kills child cleanly and rejects promise
    const callbackErr = await runCancellableChildProcess(
      process.execPath,
      ['-e', 'process.on("SIGTERM", () => {}); setInterval(() => process.stdout.write("1,1,K\\n"), 5);'],
      {
        killGraceMs: 40,
        onStdoutChunk: () => {
          throw new PayloadTooLargeError(10, 'packet limit exceeded');
        },
      },
    ).catch((e: unknown) => e);
    expect(callbackErr).toBeInstanceOf(PayloadTooLargeError);
    expect((callbackErr as PayloadTooLargeError).message).toContain('packet limit exceeded');

    // 4. Discarded keyframes (KD) count toward total parsed-packet limit and kill/reap the child on overflow
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'irr-kd-pkt-'));
    const pidFile = path.join(tmpDir, 'kd.pid');
    try {
      const kdErr = await runBoundedProbePackets(
        process.execPath,
        [
          '-e',
          `const fs=require("node:fs"); process.on("SIGTERM",()=>{}); fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid)); const chunk = "10,5,KD\\n".repeat(50); setInterval(()=>process.stdout.write(chunk), 5);`,
        ],
        { maxPackets: 20, killGraceMs: 40 },
      ).catch((e: unknown) => e);

      expect(kdErr).toBeInstanceOf(PayloadTooLargeError);
      expect((kdErr as PayloadTooLargeError).statusCode).toBe(413);
      const kdPid = Number.parseInt((await fs.readFile(pidFile, 'utf8')).trim(), 10);
      expect(kdPid).toBeGreaterThan(0);
      expect(isPidAlive(kdPid)).toBe(false);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  it('passes server-controlled protocol and format whitelists excluding playlist demuxers to ffprobe', async () => {
    const allowedFormats = new Set(SAFE_FFMPEG_FORMAT_WHITELIST.split(','));
    expect(SAFE_FFMPEG_PROTOCOL_WHITELIST).toBe('file');
    expect(allowedFormats.has('mp4')).toBe(true);
    expect(allowedFormats.has('matroska')).toBe(true);
    expect(allowedFormats.has('mpegts')).toBe(true);
    for (const forbidden of ['hls', 'dash', 'concat', 'concatf', 'sdp', 'rtsp', 'lavfi', 'image2']) {
      expect(allowedFormats.has(forbidden)).toBe(false);
    }

    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'irr-wl-probe-'));
    const argsFile = path.join(tmpDir, 'args.json');
    const fakeFfprobePath = path.join(tmpDir, 'capture-ffprobe.sh');
    await fs.writeFile(
      fakeFfprobePath,
      [
        '#!/bin/sh',
        `exec "${process.execPath}" -e 'require("node:fs").writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify(process.argv.slice(1))); process.stdout.write("[FORMAT]\\nformat_name=mp4\\n[/FORMAT]\\n");' -- "$@"`,
      ].join('\n'),
      { mode: 0o755 },
    );

    const store = new AsyncLocalStorage<ProbeRunContext>();
    class FakeProbeCmd {
      _currentInput = { source: '/tmp/sample.mp4', isStream: false };
      ffprobe(_cb: (err: Error | null, data?: unknown) => void): void {
        throw new Error('unpatched');
      }
    }

    try {
      expect(installCancellableFluentFfprobe(FakeProbeCmd as unknown as { prototype: Record<string, unknown> }, store)).toBe(true);
      const pendingProbes = new Set<Promise<void>>();
      const data = await store.run(
        { signal: new AbortController().signal, pendingProbes, ffprobeCommand: fakeFfprobePath },
        () =>
          new Promise<unknown>((resolve, reject) => {
            new FakeProbeCmd().ffprobe((err, res) => (err ? reject(err) : resolve(res)));
          }),
      );
      await Promise.allSettled(pendingProbes);
      expect(data).toMatchObject({ format: { format_name: 'mp4' } });

      const capturedArgs = JSON.parse(await fs.readFile(argsFile, 'utf8')) as string[];
      expect(capturedArgs.slice(0, 4)).toEqual([
        '-protocol_whitelist',
        'file',
        '-format_whitelist',
        SAFE_FFMPEG_FORMAT_WHITELIST,
      ]);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
