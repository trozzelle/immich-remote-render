import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { Writable } from 'node:stream';
import { pathToFileURL } from 'node:url';
import type {
  DecodeImageOptions,
  EmbeddedImagesOptions,
  GenerateThumbhashOptions,
  GenerateThumbnailOptions,
  ProbeOptions,
  ProbePacketsOptions,
  TranscodeOptions,
  VideoInterfaces,
} from '@immich-remote-render/protocol';
import type { BitmapHandle, MediaExecutor } from './executor.js';
import { createImmichLoggerAdapter, type StructuredLogger } from './logger.js';
import {
  type FfmpegCommandLike,
  parseFfprobeIniOutput,
  runCancellableChildProcess,
  runCancellableFfmpegCommand,
} from './subprocess.js';

interface FfmpegChainableCommand extends FfmpegCommandLike {
  addOptions(...options: string[]): this;
}

interface ImmichMediaRepository {
  transcode(input: string, output: string | Writable, options: TranscodeOptions): Promise<void>;
  getVideoFrame(input: string, options: Record<string, unknown>): Promise<Buffer>;
  probe(input: string, options?: ProbeOptions): Promise<unknown>;
  probePackets(input: string, streamIndex: number): Promise<unknown | null>;
  decodeImage(input: string | Buffer, options: DecodeImageOptions): Promise<BitmapHandle>;
  generateThumbnail(bitmap: BitmapHandle, options: GenerateThumbnailOptions, output: string): Promise<void>;
  generateThumbhash(bitmap: BitmapHandle, options: GenerateThumbhashOptions): Promise<Buffer>;
  getImageMetadata(input: string | Buffer): Promise<unknown>;
  getEmbeddedImages(input: string, tags: string[]): Promise<unknown[]>;
  writeExif(tags: Record<string, unknown>, output: string): Promise<boolean>;
  copyTagGroup(tagGroup: string, source: string, target: string): Promise<boolean>;
  configureFfmpegCall?(input: string, output: string | Writable, options: TranscodeOptions): FfmpegChainableCommand;
  cfrOutputFrames?(packets: { pts: number; duration: number }[], avgFps: number): number;
}

interface ImmichMetadataRepository {
  readTags(input: string): Promise<unknown>;
  extractBinaryTag(input: string, tagName: string): Promise<Buffer>;
  teardown?(): Promise<void>;
}

interface ImmichStorageCoreClass {
  create?(...args: unknown[]): { getVideoInterfaces(): Promise<VideoInterfaces> };
}

async function readImmichVersion(immichServerDistDir: string): Promise<string> {
  const candidates = [
    path.join(immichServerDistDir, '../package.json'),
    path.join(immichServerDistDir, 'package.json'),
  ];
  for (const pkgPath of candidates) {
    try {
      const raw = await fs.readFile(pkgPath, 'utf8');
      const parsed = JSON.parse(raw) as { version?: unknown };
      if (typeof parsed.version === 'string' && parsed.version.trim().length > 0) {
        return parsed.version.trim();
      }
    } catch {
      // Try next candidate
    }
  }
  const ref = process.env.IMMICH_SOURCE_REF?.trim();
  if (ref) return ref;
  return 'unknown';
}

async function scanVideoInterfacesFallback(): Promise<VideoInterfaces> {
  let dri: string[] = [];
  try {
    dri = await fs.readdir('/dev/dri');
  } catch {
    dri = [];
  }

  let mali = false;
  try {
    const [maliIcdStat, maliDeviceStat] = await Promise.all([
      fs.stat('/etc/OpenCL/vendors/mali.icd'),
      fs.stat('/dev/mali0'),
    ]);
    mali = maliIcdStat.isFile() && maliDeviceStat.isCharacterDevice();
  } catch {
    mali = false;
  }

  return { dri, mali };
}

async function loadStorageCoreAdapter(
  immichServerDistDir: string,
  immichLogger: ReturnType<typeof createImmichLoggerAdapter>,
  logger: StructuredLogger,
): Promise<() => Promise<VideoInterfaces>> {
  try {
    // Dynamic specifiers ensure esbuild does not bundle Immich's internal compiled tree.
    const storageCoreSpecifier = pathToFileURL(path.join(immichServerDistDir, 'cores/storage.core.js')).href;
    const storageCoreMod = (await import(storageCoreSpecifier)) as { StorageCore?: ImmichStorageCoreClass };
    if (storageCoreMod.StorageCore?.create) {
      let storageRepo: unknown = {
        readdir: (dir: string) => fs.readdir(dir),
        stat: (target: string) => fs.stat(target),
      };
      try {
        const storageRepoSpecifier = pathToFileURL(
          path.join(immichServerDistDir, 'repositories/storage.repository.js'),
        ).href;
        const storageRepoMod = (await import(storageRepoSpecifier)) as {
          StorageRepository?: new () => unknown;
        };
        if (storageRepoMod.StorageRepository) {
          storageRepo = new storageRepoMod.StorageRepository();
        }
      } catch {
        // Fallback to minimal fs-backed storageRepo shim
      }

      const instance = storageCoreMod.StorageCore.create({}, {}, {}, {}, {}, storageRepo, {}, immichLogger);
      if (typeof instance?.getVideoInterfaces === 'function') {
        return () => instance.getVideoInterfaces();
      }
    }
  } catch (error) {
    logger.warn('Falling back to direct device probing for getVideoInterfaces', { error });
  }

  return scanVideoInterfacesFallback;
}

export async function createImmichRuntimeExecutor(
  immichServerDistDir: string,
  logger: StructuredLogger,
): Promise<MediaExecutor> {
  const immichLogger = createImmichLoggerAdapter(logger);
  const immichVersion = await readImmichVersion(immichServerDistDir);

  // Dynamic pathToFileURL variables keep Immich modules external to the esbuild bundle.
  const mediaRepoSpecifier = pathToFileURL(path.join(immichServerDistDir, 'repositories/media.repository.js')).href;
  const metadataRepoSpecifier = pathToFileURL(
    path.join(immichServerDistDir, 'repositories/metadata.repository.js'),
  ).href;

  const [mediaMod, metadataMod] = (await Promise.all([
    import(mediaRepoSpecifier),
    import(metadataRepoSpecifier),
  ])) as [
    { MediaRepository: new (l: typeof immichLogger) => ImmichMediaRepository },
    { MetadataRepository: new (l: typeof immichLogger) => ImmichMetadataRepository },
  ];

  const mediaRepo = new mediaMod.MediaRepository(immichLogger);
  const metadataRepo = new metadataMod.MetadataRepository(immichLogger);
  const getVideoInterfacesFn = await loadStorageCoreAdapter(immichServerDistDir, immichLogger, logger);

  // Scope per-request AbortSignal into fluent-ffmpeg's ffprobe so mediaRepo.probe() keeps
  // 100% of Immich's exact VideoInfo mapping while still terminating hung ffprobe processes.
  const probeSignalStore = new AsyncLocalStorage<AbortSignal>();
  try {
    const req = createRequire(path.join(immichServerDistDir, 'package.json'));
    const ffmpegMod = req('fluent-ffmpeg') as {
      ffprobe?: (...args: unknown[]) => void;
    };
    if (typeof ffmpegMod?.ffprobe === 'function') {
      const origFfprobe = ffmpegMod.ffprobe.bind(ffmpegMod);
      ffmpegMod.ffprobe = (...args: unknown[]) => {
        const signal = probeSignalStore.getStore();
        if (!signal) {
          return origFfprobe(...args);
        }
        const cb = args[args.length - 1] as ((err: Error | null, data?: unknown) => void) | undefined;
        const input = args[0];
        const extraOpts = Array.isArray(args[1]) ? (args[1] as string[]) : [];
        if (typeof input !== 'string' || typeof cb !== 'function') {
          return origFfprobe(...args);
        }
        void runCancellableChildProcess(
          process.env.FFPROBE_PATH || 'ffprobe',
          ['-show_streams', '-show_format', ...extraOpts, input],
          { signal },
        )
          .then((res) => {
            if (res.aborted) {
              cb(Object.assign(new Error('ffprobe aborted'), { name: 'AbortError' }));
              return;
            }
            if (res.code !== 0) {
              const errMsg = res.signalCode
                ? `ffprobe was killed with signal ${res.signalCode}`
                : `ffprobe exited with code ${res.code}`;
              cb(new Error(res.stderr ? `${errMsg}\n${res.stderr}` : errMsg));
              return;
            }
            cb(null, parseFfprobeIniOutput(res.stdout));
          })
          .catch((err) => {
            cb(err instanceof Error ? err : new Error(String(err)));
          });
      };
    }
  } catch {
    // Fallback to stock mediaRepo.probe when fluent-ffmpeg cannot be resolved.
  }

  const assertNotAborted = (signal?: AbortSignal) => {
    if (signal?.aborted) {
      throw signal.reason instanceof Error
        ? signal.reason
        : Object.assign(new Error('Operation aborted'), { name: 'AbortError' });
    }
  };

  const transcodeWithSignal = async (
    inputPath: string,
    output: string | Writable,
    options: TranscodeOptions,
    signal?: AbortSignal,
  ): Promise<void> => {
    assertNotAborted(signal);
    if (typeof mediaRepo.configureFfmpegCall !== 'function') {
      return mediaRepo.transcode(inputPath, output, options);
    }

    const normalized: TranscodeOptions = {
      ...options,
      inputOptions: options.inputOptions ?? [],
      outputOptions: options.outputOptions ?? [],
      twoPass: options.twoPass ?? false,
      progress: options.progress ?? { frameCount: 0, percentInterval: 10 },
    };

    if (!normalized.twoPass) {
      await runCancellableFfmpegCommand(
        () => mediaRepo.configureFfmpegCall!(inputPath, output, normalized),
        signal,
      );
      return;
    }

    if (typeof output !== 'string') {
      throw new TypeError('Two-pass transcoding does not support writing to a stream');
    }

    const cleanupPassLogs = async () => {
      await fs.rm(`${output}-0.log`, { force: true }).catch(() => {});
      await fs.rm(`${output}-0.log.mbtree`, { force: true }).catch(() => {});
    };

    try {
      await runCancellableFfmpegCommand(
        () =>
          mediaRepo
            .configureFfmpegCall!(inputPath, '/dev/null', normalized)
            .addOptions('-pass', '1')
            .addOptions('-passlogfile', output)
            .addOptions('-f null'),
        signal,
      );
      assertNotAborted(signal);
      await runCancellableFfmpegCommand(
        () =>
          mediaRepo
            .configureFfmpegCall!(inputPath, output, normalized)
            .addOptions('-pass', '2')
            .addOptions('-passlogfile', output),
        signal,
      );
    } finally {
      await cleanupPassLogs();
    }
  };

  const probePacketsWithSignal = async (
    inputPath: string,
    streamIndex: number,
    signal?: AbortSignal,
  ): Promise<unknown | null> => {
    assertNotAborted(signal);
    if (typeof mediaRepo.cfrOutputFrames !== 'function') {
      return mediaRepo.probePackets(inputPath, streamIndex);
    }

    let totalDuration = 0;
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
    const result = await runCancellableChildProcess(
      process.env.FFPROBE_PATH || 'ffprobe',
      [
        '-v',
        'error',
        '-select_streams',
        String(streamIndex),
        '-show_entries',
        'packet=pts,duration,flags',
        '-of',
        'csv=p=0',
        inputPath,
      ],
      {
        signal,
        onStdoutChunk: (chunk) => {
          const lines = chunk.split('\n');
          lines[0] = remainder + lines[0];
          remainder = lines.pop() ?? '';
          for (const line of lines) {
            parseLine(line);
          }
        },
      },
    );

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
      packetCount: postDiscard.length,
      outputFrames: mediaRepo.cfrOutputFrames(postDiscard, postDiscard.length / totalDuration),
      keyframePts,
      keyframeAccDuration,
      keyframeOwnDuration,
    };
  };

  return {
    immichVersion,
    getVideoInterfaces() {
      return getVideoInterfacesFn();
    },
    transcode(inputPath, outputPath, options, signal) {
      return transcodeWithSignal(inputPath, outputPath, options, signal);
    },
    async getVideoFrame(inputPath, options, signal) {
      assertNotAborted(signal);
      if (typeof mediaRepo.configureFfmpegCall !== 'function') {
        return mediaRepo.getVideoFrame(inputPath, options);
      }
      const chunks: Buffer[] = [];
      const output = new Writable({
        write(chunk: Buffer, _encoding, callback) {
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
          callback();
        },
      });
      await transcodeWithSignal(
        inputPath,
        output,
        {
          ...(options as Partial<TranscodeOptions>),
          inputOptions: (options.inputOptions as string[] | undefined) ?? [],
          outputOptions: (options.outputOptions as string[] | undefined) ?? [],
          twoPass: false,
          progress: (options.progress as TranscodeOptions['progress'] | undefined) ?? {
            frameCount: 0,
            percentInterval: 10,
          },
        },
        signal,
      );
      return Buffer.concat(chunks);
    },
    probe(inputPath, options, signal) {
      assertNotAborted(signal);
      if (signal) {
        return probeSignalStore.run(signal, () => mediaRepo.probe(inputPath, options));
      }
      return mediaRepo.probe(inputPath, options);
    },
    probePackets(inputPath, options, signal) {
      return probePacketsWithSignal(inputPath, options.streamIndex, signal);
    },
    decodeImage(inputPath, options, signal) {
      assertNotAborted(signal);
      return mediaRepo.decodeImage(inputPath, options);
    },
    generateThumbnail(bitmap, options, outputPath, signal) {
      assertNotAborted(signal);
      return mediaRepo.generateThumbnail(bitmap, options, outputPath);
    },
    generateThumbhash(bitmap, options, signal) {
      assertNotAborted(signal);
      return mediaRepo.generateThumbhash(bitmap, options);
    },
    getImageMetadata(inputPath, signal) {
      assertNotAborted(signal);
      return mediaRepo.getImageMetadata(inputPath);
    },
    getEmbeddedImages(inputPath, options, signal) {
      assertNotAborted(signal);
      return mediaRepo.getEmbeddedImages(inputPath, options.tags);
    },
    writeExif(tags, outputPath, signal) {
      assertNotAborted(signal);
      return mediaRepo.writeExif(tags, outputPath);
    },
    copyTagGroup(tagGroup, sourcePath, targetPath, signal) {
      assertNotAborted(signal);
      return mediaRepo.copyTagGroup(tagGroup, sourcePath, targetPath);
    },
    readTags(inputPath, signal) {
      assertNotAborted(signal);
      return metadataRepo.readTags(inputPath);
    },
    extractBinaryTag(inputPath, tagName, signal) {
      assertNotAborted(signal);
      return metadataRepo.extractBinaryTag(inputPath, tagName);
    },
    async teardown() {
      await metadataRepo.teardown?.();
      try {
        const req = createRequire(path.join(immichServerDistDir, 'package.json'));
        const exifMod = req('exiftool-vendored') as { exiftool?: { end?: () => Promise<void> } };
        await exifMod.exiftool?.end?.();
      } catch {
        // Ignore if exiftool-vendored is not present in test environments.
      }
    },
  };
}
