import fs from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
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

interface ImmichMediaRepository {
  transcode(input: string, output: string, options: TranscodeOptions): Promise<void>;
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

  return {
    immichVersion,
    getVideoInterfaces() {
      return getVideoInterfacesFn();
    },
    transcode(inputPath, outputPath, options) {
      return mediaRepo.transcode(inputPath, outputPath, options);
    },
    getVideoFrame(inputPath, options) {
      return mediaRepo.getVideoFrame(inputPath, options);
    },
    probe(inputPath, options) {
      return mediaRepo.probe(inputPath, options);
    },
    probePackets(inputPath, options) {
      return mediaRepo.probePackets(inputPath, options.streamIndex);
    },
    decodeImage(inputPath, options) {
      return mediaRepo.decodeImage(inputPath, options);
    },
    generateThumbnail(bitmap, options, outputPath) {
      return mediaRepo.generateThumbnail(bitmap, options, outputPath);
    },
    generateThumbhash(bitmap, options) {
      return mediaRepo.generateThumbhash(bitmap, options);
    },
    getImageMetadata(inputPath) {
      return mediaRepo.getImageMetadata(inputPath);
    },
    getEmbeddedImages(inputPath, options) {
      return mediaRepo.getEmbeddedImages(inputPath, options.tags);
    },
    writeExif(tags, outputPath) {
      return mediaRepo.writeExif(tags, outputPath);
    },
    copyTagGroup(tagGroup, sourcePath, targetPath) {
      return mediaRepo.copyTagGroup(tagGroup, sourcePath, targetPath);
    },
    readTags(inputPath) {
      return metadataRepo.readTags(inputPath);
    },
    extractBinaryTag(inputPath, tagName) {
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
