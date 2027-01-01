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
  collectBoundedFfmpegOutput,
  type FfmpegCommandLike,
  type FluentFfmpegLike,
  installCancellableFluentFfprobe,
  type ProbeRunContext,
  runBoundedProbePackets,
  runManagedFfmpegPass,
  SAFE_FFMPEG_INPUT_CONTAINMENT_ARGS,
  SAFE_FFMPEG_INPUT_CONTAINMENT_OPTIONS,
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

  // Scope per-request AbortSignal + auxiliary probe tracking into fluent-ffmpeg's
  // prototype.ffprobe (backing BOTH static ffmpeg.ffprobe() AND debug-mode
  // instance cmd.ffprobe() progress probes). Fail closed if containment cannot be installed.
  const probeContextStore = new AsyncLocalStorage<ProbeRunContext>();
  let ffprobeContainmentInstalled = false;
  try {
    const req = createRequire(path.join(immichServerDistDir, 'package.json'));
    const ffmpegMod = req('fluent-ffmpeg') as FluentFfmpegLike;
    ffprobeContainmentInstalled = installCancellableFluentFfprobe(ffmpegMod, probeContextStore);
  } catch (err) {
    throw new Error(
      `Failed to initialize FFprobe containment hook: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  if (!ffprobeContainmentInstalled) {
    throw new Error('Failed to install FFprobe containment hook on fluent-ffmpeg prototype');
  }

  const assertNotAborted = (signal?: AbortSignal) => {
    if (signal?.aborted) {
      throw signal.reason instanceof Error
        ? signal.reason
        : Object.assign(new Error('Operation aborted'), { name: 'AbortError' });
    }
  };

  const runFfmpegPass = (createCmd: () => FfmpegChainableCommand, signal?: AbortSignal): Promise<void> =>
    runManagedFfmpegPass(probeContextStore, createCmd, signal);

  const withInputContainment = (inputOptions?: string[]): string[] => [
    ...SAFE_FFMPEG_INPUT_CONTAINMENT_OPTIONS,
    ...(inputOptions ?? []),
  ];

  const transcodeWithSignal = async (
    inputPath: string,
    output: string | Writable,
    options: TranscodeOptions,
    signal?: AbortSignal,
  ): Promise<void> => {
    assertNotAborted(signal);
    const normalized: TranscodeOptions = {
      ...options,
      inputOptions: withInputContainment(options.inputOptions),
      outputOptions: options.outputOptions ?? [],
      twoPass: options.twoPass ?? false,
      progress: options.progress ?? { frameCount: 0, percentInterval: 10 },
    };

    if (typeof mediaRepo.configureFfmpegCall !== 'function') {
      throw new Error('Immich MediaRepository.configureFfmpegCall is unavailable; refusing unrestricted transcode');
    }

    if (!normalized.twoPass) {
      await runFfmpegPass(() => mediaRepo.configureFfmpegCall!(inputPath, output, normalized), signal);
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
      await runFfmpegPass(
        () =>
          mediaRepo
            .configureFfmpegCall!(inputPath, '/dev/null', normalized)
            .addOptions('-pass', '1')
            .addOptions('-passlogfile', output)
            .addOptions('-f null'),
        signal,
      );
      assertNotAborted(signal);
      await runFfmpegPass(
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
      throw new Error('Immich MediaRepository.cfrOutputFrames is unavailable; refusing unrestricted probePackets');
    }

    const scanned = await runBoundedProbePackets(
      process.env.FFPROBE_PATH || 'ffprobe',
      [
        ...SAFE_FFMPEG_INPUT_CONTAINMENT_ARGS,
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
      { signal },
    );
    if (!scanned) {
      return null;
    }

    return {
      totalDuration: scanned.totalDuration,
      packetCount: scanned.postDiscard.length,
      outputFrames: mediaRepo.cfrOutputFrames(
        scanned.postDiscard,
        scanned.postDiscard.length / scanned.totalDuration,
      ),
      keyframePts: scanned.keyframePts,
      keyframeAccDuration: scanned.keyframeAccDuration,
      keyframeOwnDuration: scanned.keyframeOwnDuration,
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
      const normalized: TranscodeOptions = {
        ...(options as Partial<TranscodeOptions>),
        inputOptions: withInputContainment(options.inputOptions as string[] | undefined),
        outputOptions: (options.outputOptions as string[] | undefined) ?? [],
        twoPass: false,
        progress: (options.progress as TranscodeOptions['progress'] | undefined) ?? {
          frameCount: 0,
          percentInterval: 10,
        },
      };
      if (typeof mediaRepo.configureFfmpegCall !== 'function') {
        throw new Error('Immich MediaRepository.configureFfmpegCall is unavailable; refusing unrestricted getVideoFrame');
      }
      return collectBoundedFfmpegOutput(
        probeContextStore,
        (output) => mediaRepo.configureFfmpegCall!(inputPath, output, normalized),
        signal,
      );
    },
    async probe(inputPath, options, signal) {
      assertNotAborted(signal);
      const effectiveSignal = signal ?? new AbortController().signal;
      const pendingProbes = new Set<Promise<void>>();
      try {
        return await probeContextStore.run({ signal: effectiveSignal, pendingProbes }, () =>
          mediaRepo.probe(inputPath, options),
        );
      } finally {
        if (pendingProbes.size > 0) {
          await Promise.allSettled(pendingProbes);
        }
      }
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
