import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  MediaExecutionError,
  type VideoInterfaces,
} from '@immich-remote-render/protocol';
import {
  PluginRuntime,
  loadPluginConfig,
  patchMediaRepository,
  patchMetadataRepository,
  patchStorageCore,
} from '../../packages/plugin/src/index.js';
import {
  createRendererServer,
  loadRendererConfig,
  type BitmapHandle,
  type MediaExecutor,
  type RendererServer,
} from '../../packages/renderer/src/index.js';

class ExifDateTime {
  constructor(
    public year: number,
    public month: number,
    public day: number,
    public hour: number,
    public minute: number,
    public second: number,
    public millisecond?: number,
    public tzoffsetMinutes?: number,
    public rawValue?: string,
    public zoneName?: string,
    public inferredZone?: boolean,
  ) {}
}

class BinaryField {
  constructor(
    public bytes: number,
    public rawValue: string,
  ) {}
}

function createMockExecutor(overrides?: Partial<MediaExecutor>): MediaExecutor {
  return {
    immichVersion: '4.0.1',
    getVideoInterfaces: vi.fn<() => Promise<VideoInterfaces>>().mockResolvedValue({
      dri: ['/dev/dri/renderD128'],
      mali: false,
    }),
    transcode: vi.fn().mockImplementation(async (inputPath: string, outputPath: string) => {
      const data = await fs.readFile(inputPath);
      await fs.writeFile(outputPath, Buffer.concat([Buffer.from('ENC:'), data]));
    }),
    getVideoFrame: vi.fn().mockImplementation(async (inputPath: string) => {
      const data = await fs.readFile(inputPath);
      return Buffer.concat([Buffer.from('FRAME:'), data]);
    }),
    probe: vi.fn().mockResolvedValue({
      format: { formatName: 'mp4', duration: 12.5 },
      videoStreams: [{ codecName: 'h264', width: 1920, height: 1080 }],
      audioStreams: [],
    }),
    probePackets: vi.fn().mockResolvedValue({ keyframePts: [0, 24, 48] }),
    decodeImage: vi.fn().mockImplementation(async (inputPath: string): Promise<BitmapHandle> => {
      const bytes = await fs.readFile(inputPath);
      const bmp: BitmapHandle & { payload: Buffer } = {
        payload: bytes,
        close: vi.fn(),
        [Symbol.dispose]() {
          this.close();
        },
      };
      return bmp;
    }),
    generateThumbnail: vi.fn().mockImplementation(async (bitmap: BitmapHandle, options: Record<string, unknown>, out: string) => {
      const payload = (bitmap as BitmapHandle & { payload?: Buffer }).payload ?? Buffer.from('img');
      const size = String(options.size ?? 'def');
      await fs.writeFile(out, Buffer.concat([Buffer.from(`THUMB-${size}:`), payload]));
    }),
    generateThumbhash: vi.fn().mockResolvedValue(Buffer.from([0x11, 0x22, 0x33, 0x44])),
    getImageMetadata: vi.fn().mockResolvedValue({ width: 4000, height: 3000 }),
    getEmbeddedImages: vi.fn().mockResolvedValue([
      { tag: 'PreviewImage', buffer: Buffer.from('preview-jpg') },
    ]),
    writeExif: vi.fn().mockImplementation(async (tags: Record<string, unknown>, outputPath: string) => {
      const orig = await fs.readFile(outputPath);
      await fs.writeFile(outputPath, Buffer.concat([orig, Buffer.from(`|EXIF:${JSON.stringify(tags)}`)]));
      return true;
    }),
    copyTagGroup: vi.fn().mockImplementation(async (tagGroup: string, sourcePath: string, targetPath: string) => {
      const src = await fs.readFile(sourcePath);
      const tgt = await fs.readFile(targetPath);
      await fs.writeFile(targetPath, Buffer.concat([tgt, Buffer.from(`|GROUP:${tagGroup}:${src.toString()}`)]));
      return true;
    }),
    readTags: vi.fn().mockResolvedValue({
      Make: 'RemoteCam',
      CreateDate: new ExifDateTime(
        2026,
        12,
        1,
        10,
        20,
        30,
        500,
        -300,
        '2026:12:01 10:20:30.500-05:00',
        'America/New_York',
        false,
      ),
      ThumbnailImage: new BinaryField(2048, '(Binary data 2048 bytes)'),
    }),
    extractBinaryTag: vi.fn().mockResolvedValue(Buffer.from('binary-tag-bytes')),
    teardown: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

function createFakeImmichClasses() {
  const localCalls: string[] = [];

  class FakeMediaRepository {
    async transcode(input: string, output: string | Writable) {
      localCalls.push('transcode');
      if (typeof output === 'string') {
        await fs.writeFile(output, Buffer.from(`LOCAL:${input}`));
      } else {
        output.end(Buffer.from(`LOCAL:${input}`));
      }
    }
    async getVideoFrame() {
      localCalls.push('getVideoFrame');
      return Buffer.from('local-frame');
    }
    async probe() {
      localCalls.push('probe');
      return { format: { formatName: 'local' }, videoStreams: [], audioStreams: [] };
    }
    async probePackets() {
      localCalls.push('probePackets');
      return null;
    }
    async decodeImage(input: string | Buffer) {
      localCalls.push('decodeImage');
      const payload = Buffer.isBuffer(input) ? input : await fs.readFile(input);
      return {
        payload,
        close: vi.fn(),
        [Symbol.dispose]() {
          this.close();
        },
      };
    }
    async generateThumbnail(_bmp: unknown, options: Record<string, unknown>, output: string) {
      localCalls.push('generateThumbnail');
      await fs.writeFile(output, Buffer.from(`LOCAL-THUMB-${String(options.size ?? '0')}`));
    }
    async generateThumbhash() {
      localCalls.push('generateThumbhash');
      return Buffer.from([0xaa, 0xbb]);
    }
    async getImageMetadata() {
      localCalls.push('getImageMetadata');
      return { width: 100, height: 100 };
    }
    async getEmbeddedImages() {
      localCalls.push('getEmbeddedImages');
      return [];
    }
    async writeExif() {
      localCalls.push('writeExif');
      return true;
    }
    async copyTagGroup() {
      localCalls.push('copyTagGroup');
      return true;
    }
  }

  class FakeMetadataRepository {
    async readTags() {
      localCalls.push('readTags');
      return { Make: 'LocalCam' };
    }
    async extractBinaryTag() {
      localCalls.push('extractBinaryTag');
      return Buffer.from('local-bin');
    }
    async writeTags() {
      localCalls.push('writeTags');
    }
  }

  class FakeStorageCore {
    async getVideoInterfaces(): Promise<VideoInterfaces> {
      localCalls.push('getVideoInterfaces');
      return { dri: [], mali: false };
    }
  }

  return { FakeMediaRepository, FakeMetadataRepository, FakeStorageCore, localCalls };
}

describe('end-to-end plugin <-> renderer integration', () => {
  const cleanups: Array<() => Promise<void>> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      await cleanups.pop()!();
    }
  });

  async function startRenderer(
    executor: MediaExecutor,
    envOverrides: Record<string, string> = {},
  ): Promise<{ srv: RendererServer; tmpDir: string }> {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'irr-e2e-srv-'));
    const cfg = loadRendererConfig({
      RENDERER_HOST: '127.0.0.1',
      RENDERER_PORT: '0',
      RENDERER_API_KEY: 'e2e-secret',
      RENDERER_TMP_DIR: tmpDir,
      ...envOverrides,
    });
    const srv = await createRendererServer({ config: cfg, executor });
    await srv.start();
    cleanups.push(async () => {
      await srv.stop();
      await fs.rm(tmpDir, { recursive: true, force: true });
    });
    return { srv, tmpDir };
  }

  it('executes all 14 remote operations over zero-mount HTTP and keeps writeTags local', async () => {
    const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'irr-e2e-work-'));
    cleanups.push(() => fs.rm(workDir, { recursive: true, force: true }));

    const executor = createMockExecutor();
    const { srv } = await startRenderer(executor);

    const runtime = new PluginRuntime({
      config: loadPluginConfig({
        IMMICH_REMOTE_RENDER_URLS: srv.baseUrl(),
        IMMICH_REMOTE_RENDER_API_KEY: 'e2e-secret',
        IMMICH_REMOTE_RENDER_OFFLINE_POLICY: 'fallback',
        IMMICH_REMOTE_RENDER_HEALTH_INTERVAL_MS: '100',
      }),
      exifConstructors: {
        ExifDateTime: ExifDateTime,
        BinaryField: BinaryField,
      },
    });
    cleanups.push(async () => runtime.stop());

    const { FakeMediaRepository, FakeMetadataRepository, FakeStorageCore, localCalls } = createFakeImmichClasses();
    expect(patchMediaRepository(FakeMediaRepository, runtime)).toBe(true);
    expect(patchMetadataRepository(FakeMetadataRepository, runtime)).toBe(true);
    expect(patchStorageCore(FakeStorageCore, runtime)).toBe(true);

    await runtime.health.probeAll();

    const media = new FakeMediaRepository();
    const metadata = new FakeMetadataRepository();
    const storage = new FakeStorageCore();

    // 1. StorageCore.getVideoInterfaces -> remote capabilities
    expect(await storage.getVideoInterfaces()).toEqual({ dri: ['/dev/dri/renderD128'], mali: false });

    // 2. Video transcode (file path + Writable stream), frame, probe, probePackets
    const videoIn = path.join(workDir, 'clip.mp4');
    const videoOut = path.join(workDir, 'out.mp4');
    await fs.writeFile(videoIn, Buffer.from('raw-mp4'));

    await media.transcode(videoIn, videoOut, { inputOptions: [], outputOptions: ['-c:v', 'libx264'], twoPass: false } as never);
    expect((await fs.readFile(videoOut)).toString()).toBe('ENC:raw-mp4');
    const entries = await fs.readdir(workDir);
    expect(entries.some((e) => e.includes('.irr.'))).toBe(false);

    const streamChunks: Buffer[] = [];
    const writable = new Writable({
      write(chunk, _enc, cb) {
        streamChunks.push(Buffer.from(chunk));
        cb();
      },
    });
    await media.transcode(videoIn, writable, { inputOptions: [], outputOptions: [], twoPass: false } as never);
    expect(Buffer.concat(streamChunks).toString()).toBe('ENC:raw-mp4');

    expect((await media.getVideoFrame(videoIn, { inputOptions: [], outputOptions: [] } as never)).toString()).toBe('FRAME:raw-mp4');
    expect(await media.probe(videoIn, {} as never)).toMatchObject({ format: { formatName: 'mp4' } });
    expect(await media.probePackets(videoIn, 0 as never)).toEqual({ keyframePts: [0, 24, 48] });

    // 3. Image session: decode once -> concurrent thumbhash + 3x thumbnail -> dispose
    const photoIn = path.join(workDir, 'photo.jpg');
    await fs.writeFile(photoIn, Buffer.from('jpeg-pixels'));
    const t1 = path.join(workDir, 't250.webp');
    const t2 = path.join(workDir, 't1440.webp');
    const t3 = path.join(workDir, 'tfull.jpg');

    const bmp = await media.decodeImage(photoIn, {} as never);
    const [hash] = await Promise.all([
      media.generateThumbhash(bmp, {} as never),
      media.generateThumbnail(bmp, { size: 250 }, t1),
      media.generateThumbnail(bmp, { size: 1440 }, t2),
      media.generateThumbnail(bmp, { size: 4000 }, t3),
    ]);
    bmp[Symbol.dispose]();

    expect(hash.equals(Buffer.from([0x11, 0x22, 0x33, 0x44]))).toBe(true);
    expect((await fs.readFile(t1)).toString()).toBe('THUMB-250:jpeg-pixels');
    expect((await fs.readFile(t2)).toString()).toBe('THUMB-1440:jpeg-pixels');
    expect((await fs.readFile(t3)).toString()).toBe('THUMB-4000:jpeg-pixels');
    expect(executor.decodeImage).toHaveBeenCalledTimes(1);

    // Wait briefly for fire-and-forget DELETE to settle and verify 0 sessions left
    await new Promise((r) => setTimeout(r, 40));
    const health = await runtime.httpClient.getHealth(srv.baseUrl());
    expect(health.sessions.active).toBe(0);

    // 4. Image metadata, embedded images, writeExif, copyTagGroup
    expect(await media.getImageMetadata(photoIn)).toEqual({ width: 4000, height: 3000 });
    const embedded = (await media.getEmbeddedImages(photoIn, ['PreviewImage'] as never)) as Array<{
      tag: string;
      buffer: Buffer;
    }>;
    expect(embedded).toHaveLength(1);
    expect(Buffer.isBuffer(embedded[0]!.buffer)).toBe(true);
    expect(embedded[0]!.buffer.toString()).toBe('preview-jpg');

    expect(await media.writeExif({ orientation: 6 } as never, t3)).toBe(true);
    expect((await fs.readFile(t3)).toString()).toContain('|EXIF:{"orientation":6}');

    const srcMeta = path.join(workDir, 'pano-src.jpg');
    const tgtMeta = path.join(workDir, 'pano-tgt.webp');
    await fs.writeFile(srcMeta, Buffer.from('GPANO'));
    await fs.writeFile(tgtMeta, Buffer.from('TGT'));
    expect(await media.copyTagGroup('XMP-GPano' as never, srcMeta as never, tgtMeta as never)).toBe(true);
    expect((await fs.readFile(tgtMeta)).toString()).toBe('TGT|GROUP:XMP-GPano:GPANO');

    // 5. Metadata readTags (with real ExifDateTime & BinaryField instances!), extractBinaryTag, local writeTags
    const tags = (await metadata.readTags(photoIn)) as Record<string, unknown>;
    expect(tags.Make).toBe('RemoteCam');
    expect(tags.CreateDate).toBeInstanceOf(ExifDateTime);
    expect((tags.CreateDate as ExifDateTime).zoneName).toBe('America/New_York');
    expect(tags.ThumbnailImage).toBeInstanceOf(BinaryField);
    expect((tags.ThumbnailImage as BinaryField).bytes).toBe(2048);

    expect((await metadata.extractBinaryTag(photoIn, 'ThumbnailImage' as never)).toString()).toBe('binary-tag-bytes');

    await metadata.writeTags(photoIn as never, { Rating: 5 } as never);
    // getVideoInterfaces runs once to capture local fallback values for live getters;
    // no other heavy media or metadata op should execute locally except writeTags.
    expect(localCalls.filter((c) => c !== 'getVideoInterfaces')).toEqual(['writeTags']);
  });

  it('supports shared-mount fast path (ro + writeDirect) and transparent 409 HTTP fallback', async () => {
    const sharedDir = await fs.mkdtemp(path.join(os.tmpdir(), 'irr-e2e-shared-'));
    const localOnlyDir = await fs.mkdtemp(path.join(os.tmpdir(), 'irr-e2e-localonly-'));
    cleanups.push(() => fs.rm(sharedDir, { recursive: true, force: true }));
    cleanups.push(() => fs.rm(localOnlyDir, { recursive: true, force: true }));

    const executor = createMockExecutor();
    const { srv } = await startRenderer(executor, {
      RENDERER_ALLOWED_ROOTS: sharedDir,
      RENDERER_ALLOWED_WRITE_ROOTS: sharedDir,
    });

    const runtime = new PluginRuntime({
      config: loadPluginConfig({
        IMMICH_REMOTE_RENDER_URLS: srv.baseUrl(),
        IMMICH_REMOTE_RENDER_API_KEY: 'e2e-secret',
        IMMICH_REMOTE_RENDER_PATH_MAPPINGS: `${sharedDir}=${sharedDir},${localOnlyDir}=${path.join(sharedDir, 'unmounted')}`,
        IMMICH_REMOTE_RENDER_WRITE_DIRECT: 'true',
      }),
    });
    cleanups.push(async () => runtime.stop());

    const { FakeMediaRepository } = createFakeImmichClasses();
    patchMediaRepository(FakeMediaRepository, runtime);
    await runtime.health.probeAll();

    const media = new FakeMediaRepository();

    // Shared-mount direct read + direct write
    const sharedIn = path.join(sharedDir, 'in.mp4');
    const sharedOut = path.join(sharedDir, 'out.mp4');
    await fs.writeFile(sharedIn, Buffer.from('shared-video'));
    await media.transcode(sharedIn, sharedOut, { inputOptions: [], outputOptions: [], twoPass: false } as never);
    expect((await fs.readFile(sharedOut)).toString()).toBe('ENC:shared-video');
    // Executor received a pinned private input path inside renderer scratch (zero upload bytes)
    expect(executor.transcode).toHaveBeenCalledWith(
      expect.stringContaining('.pin.mp4'),
      expect.any(String),
      expect.anything(),
      expect.any(AbortSignal),
    );
    const metricsAfterShared = await runtime.httpClient.getMetrics(srv.baseUrl());
    expect(metricsAfterShared.bytesIn).toBe(0);

    // Mapped path missing on renderer -> 409 PATH_NOT_ACCESSIBLE -> automatic HTTP streaming retry succeeds!
    const unmountedIn = path.join(localOnlyDir, 'missing-on-mount.mp4');
    const unmountedOut = path.join(localOnlyDir, 'out-http.mp4');
    await fs.writeFile(unmountedIn, Buffer.from('fallback-http-video'));
    // Temporarily turn off writeDirect for unmounted output target by placing output outside mapping or unmapped dir
    const unmappedOut = path.join(os.tmpdir(), `irr-unmapped-out-${Date.now()}.mp4`);
    cleanups.push(() => fs.rm(unmappedOut, { force: true }));
    await media.transcode(unmountedIn, unmappedOut, { inputOptions: [], outputOptions: [], twoPass: false } as never);
    expect((await fs.readFile(unmappedOut)).toString()).toBe('ENC:fallback-http-video');
    expect(unmountedOut).toBeTruthy();
  });

  it('parks under wait policy until renderer starts and aborts cleanly on shutdown', async () => {
    const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'irr-e2e-wait-'));
    cleanups.push(() => fs.rm(workDir, { recursive: true, force: true }));

    // Reserve a free port, close it so renderer starts offline, then bind later.
    const tmpSrv = await createRendererServer({
      config: loadRendererConfig({
        RENDERER_HOST: '127.0.0.1',
        RENDERER_PORT: '0',
        RENDERER_API_KEY: 'wait-key',
        RENDERER_TMP_DIR: path.join(workDir, 'tmp1'),
      }),
      executor: createMockExecutor(),
    });
    await tmpSrv.start();
    const port = new URL(tmpSrv.baseUrl()).port;
    const targetUrl = tmpSrv.baseUrl();
    await tmpSrv.stop();

    const runtime = new PluginRuntime({
      config: loadPluginConfig({
        IMMICH_REMOTE_RENDER_URLS: targetUrl,
        IMMICH_REMOTE_RENDER_API_KEY: 'wait-key',
        IMMICH_REMOTE_RENDER_OFFLINE_POLICY: 'wait',
        IMMICH_REMOTE_RENDER_HEALTH_INTERVAL_MS: '30',
        IMMICH_REMOTE_RENDER_HEALTH_TIMEOUT_MS: '200',
      }),
    });
    cleanups.push(async () => runtime.stop());

    const { FakeMediaRepository, localCalls } = createFakeImmichClasses();
    patchMediaRepository(FakeMediaRepository, runtime);
    runtime.start();

    const videoIn = path.join(workDir, 'wait.mp4');
    const videoOut = path.join(workDir, 'wait-out.mp4');
    await fs.writeFile(videoIn, Buffer.from('wait-bytes'));

    const media = new FakeMediaRepository();
    const jobPromise = media.transcode(videoIn, videoOut, { inputOptions: [], outputOptions: [], twoPass: false } as never);

    // Boot renderer after 90ms while job is parked
    await new Promise((r) => setTimeout(r, 90));
    const liveSrv = await createRendererServer({
      config: loadRendererConfig({
        RENDERER_HOST: '127.0.0.1',
        RENDERER_PORT: port,
        RENDERER_API_KEY: 'wait-key',
        RENDERER_TMP_DIR: path.join(workDir, 'tmp2'),
      }),
      executor: createMockExecutor(),
    });
    await liveSrv.start();
    cleanups.push(() => liveSrv.stop());

    await jobPromise;
    expect((await fs.readFile(videoOut)).toString()).toBe('ENC:wait-bytes');
    expect(localCalls).toEqual([]);

    // Now stop renderer and verify shutdown aborts a parked wait call immediately
    await liveSrv.stop();
    await runtime.health.probeAll();
    const parked = media.transcode(videoIn, videoOut, { inputOptions: [], outputOptions: [], twoPass: false } as never);
    setTimeout(() => runtime.stop(), 40);
    await expect(parked).rejects.toThrow(/abort|shut/i);
  });

  it('recovers from mid-session renderer drop under both fallback and wait policies', async () => {
    const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'irr-e2e-mid-'));
    cleanups.push(() => fs.rm(workDir, { recursive: true, force: true }));
    const photoIn = path.join(workDir, 'mid.jpg');
    await fs.writeFile(photoIn, Buffer.from('mid-photo'));

    // Part A: fallback policy -> lazy local decode once across concurrent Promise.all calls
    {
      const { srv } = await startRenderer(createMockExecutor());
      const runtime = new PluginRuntime({
        config: loadPluginConfig({
          IMMICH_REMOTE_RENDER_URLS: srv.baseUrl(),
          IMMICH_REMOTE_RENDER_API_KEY: 'e2e-secret',
          IMMICH_REMOTE_RENDER_OFFLINE_POLICY: 'fallback',
        }),
      });
      cleanups.push(async () => runtime.stop());

      const { FakeMediaRepository, localCalls } = createFakeImmichClasses();
      patchMediaRepository(FakeMediaRepository, runtime);
      await runtime.health.probeAll();

      const media = new FakeMediaRepository();
      const bmp = await media.decodeImage(photoIn, {} as never);

      // Drop renderer mid-session!
      await srv.stop();

      const out1 = path.join(workDir, 'fb-1.webp');
      const [hash] = await Promise.all([
        media.generateThumbhash(bmp, {} as never),
        media.generateThumbnail(bmp, { size: 250 }, out1),
      ]);
      bmp[Symbol.dispose]();

      expect(hash.equals(Buffer.from([0xaa, 0xbb]))).toBe(true);
      expect((await fs.readFile(out1)).toString()).toBe('LOCAL-THUMB-250');
      expect(localCalls.filter((c) => c === 'decodeImage')).toHaveLength(1);
    }

    // Part B: wait policy -> renderer restarts mid-session -> lazily re-opens remote session once
    {
      const exec1 = createMockExecutor();
      const { srv: srv1 } = await startRenderer(exec1);
      const port = new URL(srv1.baseUrl()).port;
      const url = srv1.baseUrl();

      const runtime = new PluginRuntime({
        config: loadPluginConfig({
          IMMICH_REMOTE_RENDER_URLS: url,
          IMMICH_REMOTE_RENDER_API_KEY: 'e2e-secret',
          IMMICH_REMOTE_RENDER_OFFLINE_POLICY: 'wait',
          IMMICH_REMOTE_RENDER_HEALTH_INTERVAL_MS: '30',
        }),
      });
      cleanups.push(async () => runtime.stop());

      const { FakeMediaRepository, localCalls } = createFakeImmichClasses();
      patchMediaRepository(FakeMediaRepository, runtime);
      await runtime.health.probeAll();
      runtime.start();

      const media = new FakeMediaRepository();
      const bmp = await media.decodeImage(photoIn, {} as never);

      // Restart renderer on same port (old session ID is now gone!)
      await srv1.stop();
      const exec2 = createMockExecutor();
      const srv2 = await createRendererServer({
        config: loadRendererConfig({
          RENDERER_HOST: '127.0.0.1',
          RENDERER_PORT: port,
          RENDERER_API_KEY: 'e2e-secret',
          RENDERER_TMP_DIR: path.join(workDir, 'tmp-reopen'),
        }),
        executor: exec2,
      });
      setTimeout(() => void srv2.start(), 60);
      cleanups.push(() => srv2.stop());

      const out2 = path.join(workDir, 'wait-reopen.webp');
      const [hash] = await Promise.all([
        media.generateThumbhash(bmp, {} as never),
        media.generateThumbnail(bmp, { size: 512 }, out2),
      ]);
      bmp[Symbol.dispose]();

      expect(hash.equals(Buffer.from([0x11, 0x22, 0x33, 0x44]))).toBe(true);
      expect((await fs.readFile(out2)).toString()).toBe('THUMB-512:mid-photo');
      expect(exec2.decodeImage).toHaveBeenCalledTimes(1);
      expect(localCalls).toEqual([]);
    }
  });

  it('spills over on 503 BUSY to secondary renderer and never trips breaker on 422 MEDIA_ERROR', async () => {
    const workDir = await fs.mkdtemp(path.join(os.tmpdir(), 'irr-e2e-multi-'));
    cleanups.push(() => fs.rm(workDir, { recursive: true, force: true }));
    const videoIn = path.join(workDir, 'v.mp4');
    await fs.writeFile(videoIn, Buffer.from('v-data'));

    let releaseSlow!: () => void;
    const slowGate = new Promise<void>((r) => {
      releaseSlow = r;
    });

    const exec1 = createMockExecutor({
      transcode: vi.fn().mockImplementation(async (inPath: string, outPath: string) => {
        if (inPath.endsWith('bad.mp4') || (await fs.readFile(inPath)).toString() === 'bad-codec') {
          throw new Error('ffmpeg: Invalid data found when processing input');
        }
        await slowGate;
        await fs.writeFile(outPath, Buffer.from('FROM-R1'));
      }),
    });
    const exec2 = createMockExecutor({
      transcode: vi.fn().mockImplementation(async (_inPath: string, outPath: string) => {
        await fs.writeFile(outPath, Buffer.from('FROM-R2'));
      }),
    });

    const { srv: srv1 } = await startRenderer(exec1, {
      RENDERER_MAX_VIDEO_CONCURRENCY: '1',
      RENDERER_MAX_QUEUED_JOBS: '0',
    });
    const { srv: srv2 } = await startRenderer(exec2);

    const runtime = new PluginRuntime({
      config: loadPluginConfig({
        IMMICH_REMOTE_RENDER_URLS: `${srv1.baseUrl()},${srv2.baseUrl()}`,
        IMMICH_REMOTE_RENDER_API_KEY: 'e2e-secret',
        IMMICH_REMOTE_RENDER_OFFLINE_POLICY: 'fallback',
        IMMICH_REMOTE_RENDER_FAILURE_THRESHOLD: '1',
      }),
    });
    cleanups.push(async () => runtime.stop());

    const { FakeMediaRepository } = createFakeImmichClasses();
    patchMediaRepository(FakeMediaRepository, runtime);
    await runtime.health.probeAll();

    const media = new FakeMediaRepository();
    const out1 = path.join(workDir, 'out1.mp4');
    const out2 = path.join(workDir, 'out2.mp4');

    // Saturate R1 with slow job 1; job 2 must hit 503 BUSY on R1 and spill over to R2
    const p1 = media.transcode(videoIn, out1, { inputOptions: [], outputOptions: [], twoPass: false } as never);
    await new Promise((r) => setTimeout(r, 40));
    await media.transcode(videoIn, out2, { inputOptions: [], outputOptions: [], twoPass: false } as never);
    expect((await fs.readFile(out2)).toString()).toBe('FROM-R2');

    releaseSlow();
    await p1;
    expect((await fs.readFile(out1)).toString()).toBe('FROM-R1');

    // 422 MEDIA_ERROR on R1 must re-throw MediaExecutionError and NOT mark R1 unhealthy
    const badIn = path.join(workDir, 'bad.mp4');
    await fs.writeFile(badIn, Buffer.from('bad-codec'));
    await expect(
      media.transcode(badIn, path.join(workDir, 'bad-out.mp4'), { inputOptions: [], outputOptions: [], twoPass: false } as never),
    ).rejects.toBeInstanceOf(MediaExecutionError);
    expect(runtime.health.getHealthyRenderers()).toContain(srv1.baseUrl());
  });
});
