import { AsyncLocalStorage } from 'node:async_hooks';
import { spawn, type ChildProcess } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  type FfmpegCommandLike,
  installCancellableFluentFfprobe,
  parseFfprobeIniOutput,
  type ProbeRunContext,
  runCancellableChildProcess,
  runCancellableFfmpegCommand,
  runManagedFfmpegPass,
} from '../src/subprocess.js';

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
        const proc = spawn(process.execPath, ['-e', 'setTimeout(() => process.exit(0), 60);'], {
          stdio: ['ignore', 'pipe', 'pipe'],
        });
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

      // Even when ffmpeg finishes cleanly before the hung auxiliary probe,
      // runManagedFfmpegPass must kill and await the auxiliary probe before resolving!
      const ac = new AbortController();
      await runManagedFfmpegPass(store, () => new FakeFluentFfmpeg(), ac.signal, {
        killGraceMs: 50,
        ffprobeCommand: fakeFfprobePath,
      });

      const recordedPid = Number.parseInt((await fs.readFile(pidFile, 'utf8')).trim(), 10);
      expect(recordedPid).toBeGreaterThan(0);
      expect(isPidAlive(recordedPid)).toBe(false);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
