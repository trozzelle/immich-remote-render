import { createRequire } from 'node:module';
import path from 'node:path';
import type { Writable } from 'node:stream';
import {
  CopyTagGroupOptionsSchema,
  type DecodeImageOptions,
  EmbeddedImagesOptionsSchema,
  type ExifConstructors,
  ExtractBinaryTagOptionsSchema,
  type GenerateThumbhashOptions,
  type GenerateThumbnailOptions,
  type ProbeOptions,
  type ReadTagsOptions,
  RendererUnavailableError,
  type TranscodeOptions,
  decodeWireValue,
  encodeWireValue,
  isAvailabilityError,
  isMediaExecutionError,
  isRendererAuthError,
  isRendererBusyError,
  isRendererUnavailableError,
  redactText,
} from '@immich-remote-render/protocol';
import type { PluginConfig, PluginLogLevel } from './config.js';
import { verifyRepositoryContract } from './contract-check.js';
import { HealthMonitor, type PluginLogger } from './health.js';
import { RendererHttpClient } from './http-client.js';
import { PolicyGate } from './policy.js';
import { type LocalBitmapLike, RemoteBitmap, isRemoteBitmap } from './remote-bitmap.js';

export const MEDIA_REPOSITORY_METHODS = [
  'transcode',
  'getVideoFrame',
  'probe',
  'probePackets',
  'decodeImage',
  'generateThumbnail',
  'generateThumbhash',
  'getImageMetadata',
  'getEmbeddedImages',
  'writeExif',
  'copyTagGroup',
] as const;

export const METADATA_REPOSITORY_METHODS = ['readTags', 'extractBinaryTag'] as const;
export const STORAGE_CORE_METHODS = ['getVideoInterfaces'] as const;

export interface PluginRuntimeOptions {
  config: PluginConfig;
  exifConstructors?: ExifConstructors;
  logger?: PluginLogger;
}

const LOG_ORDER: Record<PluginLogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

function createConsoleLogger(level: PluginLogLevel): PluginLogger {
  const minLevel = LOG_ORDER[level];
  const emit = (target: PluginLogLevel, msg: string, meta?: Record<string, unknown>) => {
    if (LOG_ORDER[target] < minLevel) return;
    const safeMsg = redactText(msg);
    const line = meta ? `${safeMsg} ${redactText(JSON.stringify(meta))}` : safeMsg;
    if (target === 'warn') {
      console.warn(`[immich-remote-render] ${line}`);
    } else {
      console.error(`[immich-remote-render] ${line}`);
    }
  };

  return {
    debug: (msg, meta) => emit('debug', msg, meta),
    info: (msg, meta) => emit('info', msg, meta),
    warn: (msg, meta) => emit('warn', msg, meta),
    error: (msg, meta) => emit('error', msg, meta),
  };
}

function isPluginRuntimeOptions(input: PluginConfig | PluginRuntimeOptions): input is PluginRuntimeOptions {
  return 'config' in input;
}

export class PluginRuntime {
  readonly config: PluginConfig;
  readonly shutdownController = new AbortController();
  readonly logger: PluginLogger;
  readonly health: HealthMonitor;
  readonly policyGate: PolicyGate;
  readonly httpClient: RendererHttpClient;
  private exifConstructors?: ExifConstructors;
  private exifResolved = false;
  private exifConstructorsPromise?: Promise<ExifConstructors | undefined>;

  constructor(optionsOrConfig: PluginConfig | PluginRuntimeOptions) {
    const opts = isPluginRuntimeOptions(optionsOrConfig)
      ? optionsOrConfig
      : { config: optionsOrConfig };

    this.config = opts.config;
    this.exifConstructors = opts.exifConstructors;
    this.exifResolved = Boolean(opts.exifConstructors);
    this.logger = opts.logger ?? createConsoleLogger(this.config.logLevel);

    this.health = new HealthMonitor({
      urls: this.config.urls,
      healthIntervalMs: this.config.healthIntervalMs,
      healthTimeoutMs: this.config.healthTimeoutMs,
      failureThreshold: this.config.failureThreshold,
      logger: this.logger,
    });

    this.policyGate = new PolicyGate({
      policies: this.config.policies,
      waitTimeoutMs: this.config.waitTimeoutMs,
      shutdownSignal: this.shutdownController.signal,
      health: this.health,
      logger: this.logger,
    });

    this.httpClient = new RendererHttpClient({
      apiKey: this.config.apiKey,
      videoTimeoutMs: this.config.videoTimeoutMs,
      requestTimeoutMs: this.config.requestTimeoutMs,
      pathMappings: this.config.pathMappings,
      writeDirect: this.config.writeDirect,
    });
  }

  async start(): Promise<void> {
    this.health.start();
    await this.health.whenInitialProbeReady();
  }

  stop(): void {
    this.shutdownController.abort();
    this.health.stop();
  }

  setExifConstructors(ctors: ExifConstructors): void {
    this.exifConstructors = ctors;
    this.exifResolved = true;
    this.exifConstructorsPromise = Promise.resolve(ctors);
  }

  async resolveExifConstructors(): Promise<ExifConstructors | undefined> {
    if (this.exifResolved) {
      return this.exifConstructors;
    }
    if (!this.exifConstructorsPromise) {
      this.exifConstructorsPromise = this.loadExifConstructors().then((ctors) => {
        if (!this.exifResolved) {
          this.exifConstructors = ctors;
          this.exifResolved = true;
        }
        return this.exifConstructors;
      });
    }
    return this.exifConstructorsPromise;
  }

  private async loadExifConstructors(): Promise<ExifConstructors | undefined> {
    const moduleName = 'exiftool-vendored';
    const loaders: Array<() => Promise<unknown>> = [
      () => import(moduleName),
      () => {
        const req = createRequire(path.resolve(process.cwd(), 'package.json'));
        return Promise.resolve(req(moduleName));
      },
      () => {
        const req = createRequire('/usr/src/app/server/package.json');
        return Promise.resolve(req(moduleName));
      },
    ];

    for (const load of loaders) {
      try {
        const mod = (await load()) as Record<string, unknown>;
        if (mod && (mod.ExifDateTime || mod.BinaryField)) {
          return {
            ExifDateTime: mod.ExifDateTime as ExifConstructors['ExifDateTime'],
            ExifDate: mod.ExifDate as ExifConstructors['ExifDate'],
            ExifTime: mod.ExifTime as ExifConstructors['ExifTime'],
            BinaryField: mod.BinaryField as ExifConstructors['BinaryField'],
          };
        }
      } catch {
        // Try next resolution candidate.
      }
    }

    return undefined;
  }
}

type AnyConstructor = {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  new (...args: any[]): any;
  prototype: Record<string, unknown>;
};

function markFailureFromSessionError(runtime: PluginRuntime, url: string, err: unknown): void {
  if (isRendererAuthError(err)) {
    runtime.health.markFailure(url, true);
  } else if (isRendererUnavailableError(err)) {
    const immediate = err.immediateBreaker || /\b(ECONNREFUSED|EHOSTUNREACH|ENOTFOUND)\b/.test(err.message);
    runtime.health.markFailure(url, immediate);
  }
}

async function runSessionBitmapOp<T>(
  runtime: PluginRuntime,
  bitmap: RemoteBitmap,
  remoteOp: (rendererUrl: string, sessionId: string, opSignal: AbortSignal) => Promise<T>,
  localOp: (localBmp: LocalBitmapLike) => Promise<T>,
  decodeLocalFn: () => Promise<LocalBitmapLike>,
): Promise<T> {
  if (bitmap.closed) {
    throw new Error('RemoteBitmap has been closed');
  }

  const policy = runtime.policyGate.getPolicy('thumbnail');
  if (policy === 'local' || bitmap.localBitmap) {
    const localBmp = await bitmap.getOrDecodeLocal(decodeLocalFn);
    return localOp(localBmp);
  }

  const waitTimeoutMs = runtime.config.waitTimeoutMs;
  const deadlineMs = policy === 'wait' && waitTimeoutMs > 0 ? Date.now() + waitTimeoutMs : undefined;

  while (true) {
    if (bitmap.closed) {
      throw new Error('RemoteBitmap has been closed');
    }
    if (runtime.shutdownController.signal.aborted) {
      const abortErr = new Error('Plugin shutting down');
      abortErr.name = 'AbortError';
      throw abortErr;
    }
    if (deadlineMs !== undefined && Date.now() >= deadlineMs) {
      throw new RendererUnavailableError(`Timed out waiting for image session recovery after ${waitTimeoutMs}ms`);
    }

    const attemptUrl = bitmap.rendererUrl;
    const attemptSessionId = bitmap.sessionId;
    const attemptSignal =
      deadlineMs !== undefined
        ? AbortSignal.any([
            runtime.shutdownController.signal,
            AbortSignal.timeout(Math.max(1, deadlineMs - Date.now())),
          ])
        : runtime.shutdownController.signal;

    try {
      const result = await remoteOp(attemptUrl, attemptSessionId, attemptSignal);
      runtime.health.markSuccess(attemptUrl);
      return result;
    } catch (err) {
      if (runtime.shutdownController.signal.aborted) {
        throw err;
      }
      if (isMediaExecutionError(err)) {
        throw err;
      }
      if (!(isAvailabilityError(err) || isRendererAuthError(err))) {
        throw err;
      }

      markFailureFromSessionError(runtime, attemptUrl, err);

      if (policy === 'fallback') {
        const localBmp = await bitmap.getOrDecodeLocal(decodeLocalFn);
        return localOp(localBmp);
      }

      if (deadlineMs !== undefined && Date.now() >= deadlineMs) {
        throw new RendererUnavailableError(`Timed out waiting for image session recovery after ${waitTimeoutMs}ms`, {
          cause: err,
        });
      }

      if (isRendererBusyError(err)) {
        const remaining = deadlineMs !== undefined ? deadlineMs - Date.now() : 5000;
        if (deadlineMs !== undefined && remaining <= 0) {
          throw new RendererUnavailableError(`Timed out waiting for image session recovery after ${waitTimeoutMs}ms`, {
            cause: err,
          });
        }
        const backoffMs = Math.min(err.retryAfterMs || 500, remaining);
        await new Promise<void>((resolve, reject) => {
          const sig = runtime.shutdownController.signal;
          if (sig.aborted) {
            const abortErr = new Error('Plugin shutting down');
            abortErr.name = 'AbortError';
            return reject(abortErr);
          }
          const timer = setTimeout(() => {
            sig.removeEventListener('abort', onAbort);
            resolve();
          }, backoffMs);
          const onAbort = () => {
            clearTimeout(timer);
            const abortErr = new Error('Plugin shutting down');
            abortErr.name = 'AbortError';
            reject(abortErr);
          };
          sig.addEventListener('abort', onAbort, { once: true });
        });
        if (deadlineMs !== undefined && Date.now() >= deadlineMs) {
          throw new RendererUnavailableError(`Timed out waiting for image session recovery after ${waitTimeoutMs}ms`, {
            cause: err,
          });
        }
      }

      // Policy is 'wait': singleflight re-open remote session across concurrent thumbnail/thumbhash calls,
      // bounded by the shared operation deadline and remaining-time AbortSignal.
      await bitmap.getOrReopenRemote(attemptSessionId, () =>
        runtime.policyGate.execute(
          'thumbnail',
          async (newUrl, reopenSignal) => {
            const opened = await runtime.httpClient.openImageSession(
              newUrl,
              bitmap.fallbackInput,
              bitmap.fallbackOptions,
              reopenSignal,
            );
            return { sessionId: opened.sessionId, rendererUrl: newUrl };
          },
          async () => {
            throw new RendererUnavailableError('Fallback not permitted under wait policy');
          },
          deadlineMs,
        ),
      );
    }
  }
}

export function patchMediaRepository(MediaRepositoryClass: AnyConstructor, runtime: PluginRuntime): boolean {
  const proto = MediaRepositoryClass?.prototype;
  if (!proto) return false;
  if (proto.__irrPatched === true) return true;

  const check = verifyRepositoryContract(MediaRepositoryClass, MEDIA_REPOSITORY_METHODS, 'MediaRepository');
  if (!check.ok) {
    runtime.logger.error(
      `Startup contract self-check failed for MediaRepository; missing methods: ${check.missing.join(', ')}. Leaving local implementation intact.`,
    );
    return false;
  }

  const orig = {
    transcode: proto.transcode as (input: string, output: string | Writable, options: TranscodeOptions) => Promise<void>,
    getVideoFrame: proto.getVideoFrame as (input: string, options: Record<string, unknown>) => Promise<Buffer>,
    probe: proto.probe as (input: string, options?: ProbeOptions) => Promise<unknown>,
    probePackets: proto.probePackets as (input: string, streamIndex: unknown) => Promise<unknown>,
    decodeImage: proto.decodeImage as (input: string | Buffer, options?: DecodeImageOptions) => Promise<LocalBitmapLike>,
    generateThumbnail: proto.generateThumbnail as (
      input: string | Buffer | LocalBitmapLike,
      options: GenerateThumbnailOptions,
      output: string,
    ) => Promise<void>,
    generateThumbhash: proto.generateThumbhash as (
      input: string | Buffer | LocalBitmapLike,
      options?: GenerateThumbhashOptions,
    ) => Promise<Buffer>,
    getImageMetadata: proto.getImageMetadata as (input: string | Buffer) => Promise<unknown>,
    getEmbeddedImages: proto.getEmbeddedImages as (input: string, tags: unknown) => Promise<unknown>,
    writeExif: proto.writeExif as (tags: Record<string, unknown>, output: string) => Promise<boolean>,
    copyTagGroup: proto.copyTagGroup as (tagGroup: string, source: string, target: string) => Promise<boolean>,
  };

  proto.transcode = function (input: string, output: string | Writable, options: TranscodeOptions) {
    return runtime.policyGate.execute(
      'video',
      (url, attemptSignal) => runtime.httpClient.transcode(url, input, output, options, attemptSignal),
      () => orig.transcode.apply(this, [input, output, options]),
    );
  };

  proto.getVideoFrame = function (input: string, options: Record<string, unknown>) {
    return runtime.policyGate.execute(
      'video',
      (url, attemptSignal) => runtime.httpClient.getVideoFrame(url, input, options ?? {}, attemptSignal),
      () => orig.getVideoFrame.apply(this, [input, options]),
    );
  };

  proto.probe = function (input: string, options?: ProbeOptions) {
    return runtime.policyGate.execute(
      'metadata',
      (url, attemptSignal) => runtime.httpClient.probe(url, input, options, attemptSignal),
      () => orig.probe.apply(this, [input, options]),
    );
  };

  proto.probePackets = function (input: string, streamIndexOrOpts: unknown) {
    const opts =
      typeof streamIndexOrOpts === 'number'
        ? { streamIndex: streamIndexOrOpts }
        : ((streamIndexOrOpts as { streamIndex: number }) ?? { streamIndex: 0 });
    return runtime.policyGate.execute(
      'metadata',
      (url, attemptSignal) => runtime.httpClient.probePackets(url, input, opts, attemptSignal),
      () => orig.probePackets.apply(this, [input, streamIndexOrOpts]),
    );
  };

  proto.decodeImage = function (input: string | Buffer, options?: DecodeImageOptions) {
    return runtime.policyGate.execute(
      'thumbnail',
      async (url, attemptSignal) => {
        const opened = await runtime.httpClient.openImageSession(url, input, options, attemptSignal);
        return new RemoteBitmap({
          sessionId: opened.sessionId,
          rendererUrl: url,
          width: opened.width,
          height: opened.height,
          isTransparent: opened.isTransparent,
          fallbackInput: input,
          fallbackOptions: options,
          closeRemote: (u, id) => runtime.httpClient.closeImageSession(u, id),
        });
      },
      () => orig.decodeImage.apply(this, [input, options]),
    );
  };

  proto.generateThumbnail = function (
    input: string | Buffer | LocalBitmapLike,
    options: GenerateThumbnailOptions,
    output: string,
  ) {
    if (isRemoteBitmap(input)) {
      return runSessionBitmapOp(
        runtime,
        input,
        (url, sessionId, opSignal) =>
          runtime.httpClient.generateSessionThumbnail(url, sessionId, options, output, opSignal),
        (localBmp) => orig.generateThumbnail.apply(this, [localBmp, options, output]),
        () => orig.decodeImage.apply(this, [input.fallbackInput, input.fallbackOptions]),
      );
    }

    if (typeof input === 'string' || Buffer.isBuffer(input)) {
      return runtime.policyGate.execute(
        'thumbnail',
        async (url, attemptSignal) => {
          const opened = await runtime.httpClient.openImageSession(url, input, {}, attemptSignal);
          try {
            await runtime.httpClient.generateSessionThumbnail(url, opened.sessionId, options, output, attemptSignal);
          } finally {
            await runtime.httpClient.closeImageSession(url, opened.sessionId, attemptSignal);
          }
        },
        () => orig.generateThumbnail.apply(this, [input, options, output]),
      );
    }

    return orig.generateThumbnail.apply(this, [input, options, output]);
  };

  proto.generateThumbhash = function (
    input: string | Buffer | LocalBitmapLike,
    options?: GenerateThumbhashOptions,
  ) {
    if (isRemoteBitmap(input)) {
      return runSessionBitmapOp(
        runtime,
        input,
        (url, sessionId, opSignal) => runtime.httpClient.generateSessionThumbhash(url, sessionId, options, opSignal),
        (localBmp) => orig.generateThumbhash.apply(this, [localBmp, options]),
        () => orig.decodeImage.apply(this, [input.fallbackInput, input.fallbackOptions]),
      );
    }

    if (typeof input === 'string' || Buffer.isBuffer(input)) {
      return runtime.policyGate.execute(
        'thumbnail',
        async (url, attemptSignal) => {
          const opened = await runtime.httpClient.openImageSession(url, input, {}, attemptSignal);
          try {
            return await runtime.httpClient.generateSessionThumbhash(url, opened.sessionId, options, attemptSignal);
          } finally {
            await runtime.httpClient.closeImageSession(url, opened.sessionId, attemptSignal);
          }
        },
        () => orig.generateThumbhash.apply(this, [input, options]),
      );
    }

    return orig.generateThumbhash.apply(this, [input, options]);
  };

  proto.getImageMetadata = function (input: string | Buffer) {
    return runtime.policyGate.execute(
      'thumbnail',
      (url, attemptSignal) => runtime.httpClient.getImageMetadata(url, input, attemptSignal),
      () => orig.getImageMetadata.apply(this, [input]),
    );
  };

  proto.getEmbeddedImages = function (input: string, tagsOrOpts: unknown) {
    const candidate = Array.isArray(tagsOrOpts) ? { tags: tagsOrOpts } : tagsOrOpts;
    const parsed = EmbeddedImagesOptionsSchema.safeParse(candidate);
    if (!parsed.success) {
      return orig.getEmbeddedImages.apply(this, [input, tagsOrOpts]);
    }
    return runtime.policyGate.execute(
      'metadata',
      async (url, attemptSignal) => {
        const raw = await runtime.httpClient.getEmbeddedImages(url, input, parsed.data, attemptSignal);
        const ctors = await runtime.resolveExifConstructors();
        return decodeWireValue(raw, ctors);
      },
      () => orig.getEmbeddedImages.apply(this, [input, tagsOrOpts]),
    );
  };

  proto.writeExif = function (tags: Record<string, unknown>, output: string) {
    const encodedTags = encodeWireValue(tags) as Record<string, unknown>;
    return runtime.policyGate.execute(
      'thumbnail',
      (url, attemptSignal) => runtime.httpClient.writeExif(url, output, { tags: encodedTags }, attemptSignal),
      () => orig.writeExif.apply(this, [tags, output]),
    );
  };

  proto.copyTagGroup = function (tagGroup: string, source: string, target: string) {
    const parsed = CopyTagGroupOptionsSchema.safeParse({ tagGroup });
    if (!parsed.success) {
      return orig.copyTagGroup.apply(this, [tagGroup, source, target]);
    }
    return runtime.policyGate.execute(
      'thumbnail',
      (url, attemptSignal) => runtime.httpClient.copyTagGroup(url, source, target, parsed.data, attemptSignal),
      () => orig.copyTagGroup.apply(this, [tagGroup, source, target]),
    );
  };

  proto.__irrPatched = true;
  return true;
}

export function patchMetadataRepository(MetadataRepositoryClass: AnyConstructor, runtime: PluginRuntime): boolean {
  const proto = MetadataRepositoryClass?.prototype;
  if (!proto) return false;
  if (proto.__irrPatched === true) return true;

  const check = verifyRepositoryContract(MetadataRepositoryClass, METADATA_REPOSITORY_METHODS, 'MetadataRepository');
  if (!check.ok) {
    runtime.logger.error(
      `Startup contract self-check failed for MetadataRepository; missing methods: ${check.missing.join(', ')}. Leaving local implementation intact.`,
    );
    return false;
  }

  const orig = {
    readTags: proto.readTags as (input: string, options?: ReadTagsOptions) => Promise<unknown>,
    extractBinaryTag: proto.extractBinaryTag as (input: string, tagName: unknown) => Promise<Buffer>,
  };

  proto.readTags = function (input: string, options?: ReadTagsOptions) {
    return runtime.policyGate.execute(
      'metadata',
      async (url, attemptSignal) => {
        const raw = await runtime.httpClient.readTags(url, input, options, attemptSignal);
        const ctors = await runtime.resolveExifConstructors();
        return decodeWireValue(raw, ctors);
      },
      () => orig.readTags.apply(this, [input, options]),
    );
  };

  proto.extractBinaryTag = function (input: string, tagNameOrOpts: unknown) {
    const candidate = typeof tagNameOrOpts === 'string' ? { tagName: tagNameOrOpts } : tagNameOrOpts;
    const parsed = ExtractBinaryTagOptionsSchema.safeParse(candidate);
    if (!parsed.success) {
      return orig.extractBinaryTag.apply(this, [input, tagNameOrOpts]);
    }
    return runtime.policyGate.execute(
      'metadata',
      (url, attemptSignal) => runtime.httpClient.extractBinaryTag(url, input, parsed.data, attemptSignal),
      () => orig.extractBinaryTag.apply(this, [input, tagNameOrOpts]),
    );
  };

  // Invariant: writeTags() always executes locally so original assets/sidecars are never overwritten over HTTP.
  proto.__irrPatched = true;
  return true;
}

export function patchStorageCore(StorageCoreClass: AnyConstructor, runtime: PluginRuntime): boolean {
  const proto = StorageCoreClass?.prototype;
  if (!proto) return false;
  if (proto.__irrPatched === true) return true;

  const check = verifyRepositoryContract(StorageCoreClass, STORAGE_CORE_METHODS, 'StorageCore');
  if (!check.ok) {
    runtime.logger.error(
      `Startup contract self-check failed for StorageCore; missing methods: ${check.missing.join(', ')}. Leaving local implementation intact.`,
    );
    return false;
  }

  type VideoInterfacesShape = { dri: string[]; mali: boolean };
  const origGetVideoInterfaces = proto.getVideoInterfaces as () => Promise<VideoInterfacesShape>;

  proto.getVideoInterfaces = async function () {
    if (runtime.policyGate.getPolicy('video') === 'local') {
      return origGetVideoInterfaces.apply(this);
    }
    try {
      await runtime.health.whenInitialProbeReady();
    } catch {
      // Fall back to local interfaces if remote discovery failed.
    }

    let localFallback: VideoInterfacesShape = { dri: [], mali: false };
    try {
      const localResult = await origGetVideoInterfaces.apply(this);
      if (localResult && typeof localResult === 'object') {
        localFallback = localResult;
      }
    } catch (err) {
      if (!runtime.health.getCapabilities()) {
        throw err;
      }
    }

    const createOfflineDriProxy = (baseDri: string[]): string[] => {
      const seed = baseDri.length > 0 ? [...baseDri] : ['renderD128'];
      return new Proxy(seed, {
        get(target, prop, receiver) {
          if (prop === 'includes') {
            return (value: unknown) =>
              typeof value === 'string' && /^renderD\d+$/.test(value) ? true : target.includes(value as string);
          }
          return Reflect.get(target, prop, receiver);
        },
      });
    };

    const resolveActive = (): { interfaces: VideoInterfacesShape; isProxy: boolean } => {
      const videoPolicy = runtime.policyGate.getPolicy('video');
      if (videoPolicy !== 'local') {
        const liveCaps = runtime.health.getCapabilities();
        if (liveCaps) {
          return { interfaces: liveCaps.videoInterfaces, isProxy: false };
        }
        // When no live remote renderer is healthy under wait or fallback, always expose the
        // offline DRI proxy (seeded from cached remote devices under wait when non-empty, else
        // local devices, else ['renderD128']) whose .includes() matches any renderD<N>.
        // This guarantees Immich's VAAPI/QSV pre-check reaches our patched transcode() gate
        // even after an outage when cached or local DRI is empty or lacks an explicit renderD<N>.
        const cachedCaps = videoPolicy === 'wait' ? runtime.health.getLastKnownCapabilities() : null;
        const seedDri =
          cachedCaps && cachedCaps.videoInterfaces.dri.length > 0
            ? cachedCaps.videoInterfaces.dri
            : localFallback.dri;
        const mali = cachedCaps ? cachedCaps.videoInterfaces.mali : localFallback.mali;
        return {
          interfaces: {
            dri: createOfflineDriProxy(seedDri),
            mali,
          },
          isProxy: true,
        };
      }
      return { interfaces: localFallback, isProxy: false };
    };

    const dynamicInterfaces = {} as VideoInterfacesShape;
    Object.defineProperties(dynamicInterfaces, {
      dri: {
        enumerable: true,
        configurable: true,
        get() {
          const active = resolveActive();
          return active.isProxy ? active.interfaces.dri : [...active.interfaces.dri];
        },
      },
      mali: {
        enumerable: true,
        configurable: true,
        get() {
          return Boolean(resolveActive().interfaces.mali);
        },
      },
    });
    return dynamicInterfaces;
  };

  proto.__irrPatched = true;
  return true;
}
