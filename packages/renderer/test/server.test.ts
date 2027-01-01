import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { encodeOptionsHeader, PROTOCOL_VERSION } from '@immich-remote-render/protocol';
import { loadRendererConfig } from '../src/config.js';
import type { MediaExecutor } from '../src/executor.js';
import { createImmichRuntimeExecutor } from '../src/immich-adapter.js';
import { StructuredLogger } from '../src/logger.js';
import { createRendererServer } from '../src/server.js';
import { runCancellableChildProcess } from '../src/subprocess.js';
import { TempFileManager } from '../src/temp-files.js';

class FakeExifDateTime {
  constructor(
    public year: number,
    public month: number,
    public day: number,
    public hour: number,
    public minute: number,
    public second: number,
  ) {}
}

function makeMockExecutor(overrides: Partial<MediaExecutor> = {}): MediaExecutor {
  return {
    immichVersion: '4.0.1',
    getVideoInterfaces: vi.fn().mockResolvedValue({ dri: ['/dev/dri/renderD128'], mali: false }),
    transcode: vi.fn().mockImplementation(async (_in, out) => {
      await fs.writeFile(out, Buffer.from('encoded-video-bytes'));
    }),
    getVideoFrame: vi.fn().mockResolvedValue(Buffer.from('frame-jpeg')),
    probe: vi.fn().mockResolvedValue({ format: { formatName: 'mp4' }, videoStreams: [], audioStreams: [] }),
    probePackets: vi.fn().mockResolvedValue({ keyframePts: [0] }),
    decodeImage: vi.fn().mockResolvedValue({ close: vi.fn(), [Symbol.dispose]: vi.fn() }),
    generateThumbnail: vi.fn().mockImplementation(async (_bmp, _opts, out) => {
      await fs.writeFile(out, Buffer.from('thumb-webp'));
    }),
    generateThumbhash: vi.fn().mockResolvedValue(Buffer.from([1, 2, 3, 4])),
    getImageMetadata: vi.fn().mockResolvedValue({ width: 1920, height: 1080 }),
    getEmbeddedImages: vi.fn().mockResolvedValue([]),
    writeExif: vi.fn().mockImplementation(async (_tags, out) => {
      const existing = await fs.readFile(out);
      await fs.writeFile(out, Buffer.concat([existing, Buffer.from('-exif')]));
      return true;
    }),
    copyTagGroup: vi.fn().mockImplementation(async (_group, _src, target) => {
      const existing = await fs.readFile(target);
      await fs.writeFile(target, Buffer.concat([existing, Buffer.from('-copied')]));
      return true;
    }),
    readTags: vi.fn().mockResolvedValue({
      Make: 'TestCam',
      DateTimeOriginal: new FakeExifDateTime(2026, 5, 1, 12, 0, 0),
    }),
    extractBinaryTag: vi.fn().mockResolvedValue(Buffer.from('bin-tag')),
    teardown: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

describe('renderer HTTP server', () => {
  const closers: Array<() => Promise<void>> = [];
  afterEach(async () => {
    while (closers.length) await closers.pop()!();
  });

  it('enforces Bearer auth on /v1/* and /metrics, serves /health & /capabilities, and handles image sessions', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'irr-srv-'));
    const executor = makeMockExecutor();
    const cfg = loadRendererConfig({
      RENDERER_HOST: '127.0.0.1',
      RENDERER_PORT: '0',
      RENDERER_API_KEY: 'test-secret',
      RENDERER_TMP_DIR: tmpDir,
    });
    const srv = await createRendererServer({ config: cfg, executor });
    await srv.start();
    closers.push(async () => {
      await srv.stop();
      await fs.rm(tmpDir, { recursive: true, force: true });
    });

    const base = srv.baseUrl();
    const health = await fetch(`${base}/health`);
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ status: 'ok', protocolVersion: PROTOCOL_VERSION });

    const caps = await fetch(`${base}/capabilities`);
    expect(caps.status).toBe(200);
    expect(await caps.json()).toMatchObject({
      immichVersion: '4.0.1',
      videoInterfaces: { dri: ['/dev/dri/renderD128'], mali: false },
    });

    const unauth = await fetch(`${base}/v1/image/metadata`, { method: 'POST', body: Buffer.from('abc') });
    expect(unauth.status).toBe(401);

    const unauthMetrics = await fetch(`${base}/metrics`);
    expect(unauthMetrics.status).toBe(401);

    const open = await fetch(`${base}/v1/image/sessions`, {
      method: 'POST',
      headers: {
        Authorization: 'Bearer test-secret',
        'Content-Type': 'application/octet-stream',
        'X-IRR-Filename': 'photo.jpg',
        'X-IRR-Options': encodeOptionsHeader({}),
      },
      body: Buffer.from('fake-jpeg'),
    });
    expect(open.status).toBe(201);
    const { sessionId } = (await open.json()) as { sessionId: string };

    const thumb = await fetch(`${base}/v1/image/sessions/${sessionId}/thumbnail`, {
      method: 'POST',
      headers: { Authorization: 'Bearer test-secret', 'Content-Type': 'application/json' },
      body: JSON.stringify({ options: { size: 250, format: 'webp' } }),
    });
    expect(thumb.status).toBe(200);
    expect(Buffer.from(await thumb.arrayBuffer()).toString()).toBe('thumb-webp');

    const hash = await fetch(`${base}/v1/image/sessions/${sessionId}/thumbhash`, {
      method: 'POST',
      headers: { Authorization: 'Bearer test-secret', 'Content-Type': 'application/json' },
      body: JSON.stringify({}),
    });
    expect(hash.status).toBe(200);
    expect(Buffer.from(await hash.arrayBuffer())).toEqual(Buffer.from([1, 2, 3, 4]));

    const del = await fetch(`${base}/v1/image/sessions/${sessionId}`, {
      method: 'DELETE',
      headers: { Authorization: 'Bearer test-secret' },
    });
    expect(del.status).toBe(204);

    // DELETE is idempotent; subsequent thumbnail call reports 404
    const delAgain = await fetch(`${base}/v1/image/sessions/${sessionId}`, {
      method: 'DELETE',
      headers: { Authorization: 'Bearer test-secret' },
    });
    expect(delAgain.status).toBe(204);

    const gone = await fetch(`${base}/v1/image/sessions/${sessionId}/thumbnail`, {
      method: 'POST',
      headers: { Authorization: 'Bearer test-secret', 'Content-Type': 'application/json' },
      body: JSON.stringify({ options: { size: 250 } }),
    });
    expect(gone.status).toBe(404);

    const metrics = await fetch(`${base}/metrics`, {
      headers: { Authorization: 'Bearer test-secret' },
    });
    expect(metrics.status).toBe(200);
    expect(await metrics.json()).toMatchObject({ requestsTotal: expect.any(Number) });
  });

  it('supports shared-mount path mode, direct atomic writes, 409 fallback, multipart copy-tag-group, 413, 422, and 503', async () => {
    const rootTmp = await fs.mkdtemp(path.join(os.tmpdir(), 'irr-srv-modes-'));
    const readRoot = path.join(rootTmp, 'read');
    const writeRoot = path.join(rootTmp, 'write');
    const scratchDir = path.join(rootTmp, 'tmp');
    await fs.mkdir(readRoot, { recursive: true });
    await fs.mkdir(writeRoot, { recursive: true });
    await fs.writeFile(path.join(readRoot, 'video.mp4'), 'video-bytes');
    await fs.writeFile(path.join(readRoot, 'photo.jpg'), 'photo-bytes');

    const executor = makeMockExecutor({
      probe: vi.fn().mockRejectedValue(new Error('corrupt stream Bearer secret-leak')),
    });

    const cfg = loadRendererConfig({
      RENDERER_HOST: '127.0.0.1',
      RENDERER_PORT: '0',
      RENDERER_API_KEY: 'test-secret',
      RENDERER_TMP_DIR: scratchDir,
      RENDERER_ALLOWED_ROOTS: readRoot,
      RENDERER_ALLOWED_WRITE_ROOTS: writeRoot,
      RENDERER_MAX_UPLOAD_BYTES: '64',
      RENDERER_MAX_VIDEO_CONCURRENCY: '1',
      RENDERER_MAX_QUEUED_JOBS: '0',
    });

    // Override transcode to wait when signaled so we can test 503 BUSY
    let releaseTranscode: (() => void) | undefined;
    (executor.transcode as ReturnType<typeof vi.fn>).mockImplementationOnce(async (_in, out) => {
      await new Promise<void>((resolve) => {
        releaseTranscode = resolve;
      });
      await fs.writeFile(out, Buffer.from('encoded-video-bytes'));
    });

    const srv = await createRendererServer({ config: cfg, executor });
    await srv.start();
    closers.push(async () => {
      releaseTranscode?.();
      await srv.stop();
      await fs.rm(rootTmp, { recursive: true, force: true });
    });

    const base = srv.baseUrl();
    const authHeaders = { Authorization: 'Bearer test-secret' };

    // 1. 503 BUSY when video semaphore saturated
    const directOut = path.join(writeRoot, 'encoded/out.mp4');
    const pSlow = fetch(`${base}/v1/video/transcode`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        remotePath: path.join(readRoot, 'video.mp4'),
        remoteOutputPath: directOut,
        options: { inputOptions: [], outputOptions: [] },
      }),
    });
    await new Promise((r) => setTimeout(r, 30));
    const busyRes = await fetch(`${base}/v1/video/transcode`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        remotePath: path.join(readRoot, 'video.mp4'),
        options: { inputOptions: [], outputOptions: [] },
      }),
    });
    expect(busyRes.status).toBe(503);
    expect(busyRes.headers.get('retry-after')).toBe('1');
    releaseTranscode?.();

    const slowRes = await pSlow;
    expect(slowRes.status).toBe(200);
    expect(await slowRes.json()).toMatchObject({ writtenDirect: true, bytes: 19 });
    expect(await fs.readFile(directOut, 'utf8')).toBe('encoded-video-bytes');

    // 2. 409 PATH_NOT_ACCESSIBLE on missing file inside allowed root
    const missingRes = await fetch(`${base}/v1/video/probe`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ remotePath: path.join(readRoot, 'missing.mp4'), options: {} }),
    });
    expect(missingRes.status).toBe(409);
    expect(await missingRes.json()).toMatchObject({ code: 'PATH_NOT_ACCESSIBLE' });

    // 3. 422 MEDIA_ERROR with secret redaction
    const mediaErrRes = await fetch(`${base}/v1/video/probe`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ remotePath: path.join(readRoot, 'video.mp4'), options: {} }),
    });
    expect(mediaErrRes.status).toBe(422);
    const errBody = (await mediaErrRes.json()) as { code: string; message: string };
    expect(errBody.code).toBe('MEDIA_ERROR');
    expect(errBody.message).not.toContain('secret-leak');
    expect(errBody.message).toContain('[REDACTED]');

    // 4. 413 PAYLOAD_TOO_LARGE
    const tooLarge = await fetch(`${base}/v1/image/metadata`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/octet-stream' },
      body: Buffer.alloc(128, 1),
    });
    expect(tooLarge.status).toBe(413);

    // 5. Wire-encoded read-tags
    const tagsRes = await fetch(`${base}/v1/metadata/read-tags`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ remotePath: path.join(readRoot, 'photo.jpg'), options: {} }),
    });
    expect(tagsRes.status).toBe(200);
    expect(await tagsRes.json()).toMatchObject({
      Make: 'TestCam',
      DateTimeOriginal: { __irrType: 'ExifDateTime', year: 2026 },
    });

    // 6. Multipart copy-tag-group
    const form = new FormData();
    form.set('options', JSON.stringify({ tagGroup: 'XMP-GPano' }));
    form.set('source', new Blob([Buffer.from('src')]), 'src.jpg');
    form.set('target', new Blob([Buffer.from('tgt')]), 'tgt.jpg');
    const copyRes = await fetch(`${base}/v1/exif/copy-tag-group`, {
      method: 'POST',
      headers: authHeaders,
      body: form,
    });
    expect(copyRes.status).toBe(200);
    expect(Buffer.from(await copyRes.arrayBuffer()).toString()).toBe('tgt-copied');

    // 7. JSON path mode copy-tag-group (never mutates source/target on read-only root)
    await fs.writeFile(path.join(readRoot, 'src.jpg'), 'src-ro');
    await fs.writeFile(path.join(readRoot, 'tgt.jpg'), 'tgt-ro');
    const copyPathRes = await fetch(`${base}/v1/exif/copy-tag-group`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        tagGroup: 'XMP-GPano',
        remoteSourcePath: path.join(readRoot, 'src.jpg'),
        remoteTargetPath: path.join(readRoot, 'tgt.jpg'),
      }),
    });
    expect(copyPathRes.status).toBe(200);
    expect(Buffer.from(await copyPathRes.arrayBuffer()).toString()).toBe('tgt-ro-copied');
    expect(await fs.readFile(path.join(readRoot, 'tgt.jpg'), 'utf8')).toBe('tgt-ro');

    // 8. Remaining endpoints: video/frame, video/probe-packets, image/metadata, metadata/extract-binary-tag, exif/embedded-images, exif/write
    const frameRes = await fetch(`${base}/v1/video/frame`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ remotePath: path.join(readRoot, 'video.mp4'), options: {} }),
    });
    expect(frameRes.status).toBe(200);
    expect(Buffer.from(await frameRes.arrayBuffer()).toString()).toBe('frame-jpeg');

    const packetsRes = await fetch(`${base}/v1/video/probe-packets`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ remotePath: path.join(readRoot, 'video.mp4'), options: { streamIndex: 0 } }),
    });
    expect(packetsRes.status).toBe(200);
    expect(await packetsRes.json()).toEqual({ keyframePts: [0] });

    const metaRes = await fetch(`${base}/v1/image/metadata`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/octet-stream' },
      body: Buffer.from('img'),
    });
    expect(metaRes.status).toBe(200);
    expect(await metaRes.json()).toEqual({ width: 1920, height: 1080 });

    const binTagRes = await fetch(`${base}/v1/metadata/extract-binary-tag`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ remotePath: path.join(readRoot, 'photo.jpg'), options: { tagName: 'MotionPhotoVideo' } }),
    });
    expect(binTagRes.status).toBe(200);
    expect(Buffer.from(await binTagRes.arrayBuffer()).toString()).toBe('bin-tag');

    const embeddedRes = await fetch(`${base}/v1/exif/embedded-images`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ remotePath: path.join(readRoot, 'photo.jpg'), options: { tags: ['PreviewImage'] } }),
    });
    expect(embeddedRes.status).toBe(200);
    expect(await embeddedRes.json()).toEqual([]);

    const exifOut = path.join(writeRoot, 'exif-out.jpg');
    const exifWriteRes = await fetch(`${base}/v1/exif/write`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        remotePath: path.join(readRoot, 'photo.jpg'),
        remoteOutputPath: exifOut,
        options: { tags: { orientation: '1' } },
      }),
    });
    expect(exifWriteRes.status).toBe(200);
    expect(await exifWriteRes.json()).toMatchObject({ writtenDirect: true, ok: true });
    expect(await fs.readFile(exifOut, 'utf8')).toBe('photo-bytes-exif');
    expect(await fs.readFile(path.join(readRoot, 'photo.jpg'), 'utf8')).toBe('photo-bytes');

    // 9. Reject path escape with 403
    const escapeWriteRes = await fetch(`${base}/v1/exif/write`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        remotePath: path.join(readRoot, 'photo.jpg'),
        remoteOutputPath: path.join(readRoot, 'forbidden.jpg'),
        options: { tags: {} },
      }),
    });
    expect(escapeWriteRes.status).toBe(403);
  });

  it('dynamically imports Immich repositories with exact parameter mapping and sweeps stale temp files', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'irr-adapter-'));
    closers.push(async () => {
      await fs.rm(tmp, { recursive: true, force: true });
    });

    const tmpDir = path.join(tmp, 'scratch');
    await fs.mkdir(tmpDir, { recursive: true });
    await fs.writeFile(path.join(tmpDir, 'stale.irr.tmp'), 'stale');
    await fs.writeFile(path.join(tmpDir, 'irr-old.mp4'), 'stale2');
    await fs.writeFile(path.join(tmpDir, 'keep.txt'), 'keep');

    const tfm = new TempFileManager(tmpDir, 1024);
    await tfm.init();
    expect(await fs.readdir(tmpDir)).toEqual(['keep.txt']);

    const distDir = path.join(tmp, 'server/dist');
    await fs.mkdir(path.join(distDir, 'repositories'), { recursive: true });
    await fs.mkdir(path.join(distDir, 'cores'), { recursive: true });
    await fs.writeFile(path.join(tmp, 'server/package.json'), JSON.stringify({ version: '4.0.1' }));
    const fakeFfmpegDir = path.join(tmp, 'server/node_modules/fluent-ffmpeg');
    await fs.mkdir(fakeFfmpegDir, { recursive: true });
    await fs.writeFile(
      path.join(fakeFfmpegDir, 'package.json'),
      JSON.stringify({ name: 'fluent-ffmpeg', main: 'index.js' }),
    );
    await fs.writeFile(
      path.join(fakeFfmpegDir, 'index.js'),
      `function FfmpegCommand(input) { this._currentInput = { source: input, isStream: false }; }
       FfmpegCommand.prototype.ffprobe = function(cb) { cb(new Error('unpatched')); };
       module.exports = FfmpegCommand;`,
    );

    await fs.writeFile(
      path.join(distDir, 'repositories/media.repository.js'),
      `export class MediaRepository {
        constructor(logger) { logger.setContext('MediaRepository'); }
        async transcode(i, o, opts) { return [i, o, opts]; }
        async getVideoFrame(i, opts) { return Buffer.from('f'); }
        async probe(i, opts) { return { i, opts }; }
        async probePackets(i, streamIndex) { return { i, streamIndex }; }
        cfrOutputFrames(pkts) { return pkts.length; }
        async decodeImage(i, opts) { return { close() {} }; }
        async generateThumbnail(b, opts, out) {}
        async generateThumbhash(b, opts) { return Buffer.from('h'); }
        async getImageMetadata(i) { return { width: 10, height: 20 }; }
        async getEmbeddedImages(i, tags) { return tags; }
        async writeExif(tags, output) { return tags.k === 1 && output === '/out.jpg'; }
        async copyTagGroup(tagGroup, source, target) { return tagGroup === 'All' && source === '/s' && target === '/t'; }
      }`,
    );
    await fs.writeFile(
      path.join(distDir, 'repositories/metadata.repository.js'),
      `export class MetadataRepository {
        constructor(logger) { logger.setContext('MetadataRepository'); }
        async readTags(p) { return { path: p }; }
        async extractBinaryTag(p, tagName) { return Buffer.from(p + ':' + tagName); }
        async teardown() {}
      }`,
    );
    await fs.writeFile(
      path.join(distDir, 'cores/storage.core.js'),
      `export class StorageCore {
        static create() { return { async getVideoInterfaces() { return { dri: ['renderD128'], mali: true }; } }; }
      }`,
    );

    const logs: string[] = [];
    const logger = new StructuredLogger('info', (line) => logs.push(line));
    logger.info('Bearer my-secret-token https://user:pass@host/path');
    expect(logs[0]).not.toContain('my-secret-token');
    expect(logs[0]).not.toContain('user:pass');

    const exec = await createImmichRuntimeExecutor(distDir, logger);
    expect(exec.immichVersion).toBe('4.0.1');
    expect(await exec.getVideoInterfaces()).toEqual({ dri: ['renderD128'], mali: true });
    // Fail closed when configureFfmpegCall is absent instead of falling back to unrestricted transcode
    await expect(
      exec.transcode('/v.mp4', '/out.mp4', { inputOptions: [], outputOptions: [], twoPass: false, progress: { frameCount: 0, percentInterval: 10 } }),
    ).rejects.toThrow(/refusing unrestricted transcode/i);
    expect(await exec.getEmbeddedImages('/a.jpg', { tags: ['PreviewImage'] })).toEqual(['PreviewImage']);
    expect(await exec.writeExif({ k: 1 }, '/out.jpg')).toBe(true);
    expect(await exec.copyTagGroup('All', '/s', '/t')).toBe(true);
    expect((await exec.extractBinaryTag('/a.jpg', 'MP')).toString()).toBe('/a.jpg:MP');
    await exec.teardown();

    // Fail closed at startup when fluent-ffmpeg containment hook cannot be installed
    const brokenDistDir = path.join(tmp, 'broken-server/dist');
    await fs.mkdir(path.join(brokenDistDir, 'repositories'), { recursive: true });
    await fs.mkdir(path.join(brokenDistDir, 'cores'), { recursive: true });
    await fs.writeFile(path.join(tmp, 'broken-server/package.json'), JSON.stringify({ version: '4.0.1' }));
    await fs.copyFile(
      path.join(distDir, 'repositories/media.repository.js'),
      path.join(brokenDistDir, 'repositories/media.repository.js'),
    );
    await fs.copyFile(
      path.join(distDir, 'repositories/metadata.repository.js'),
      path.join(brokenDistDir, 'repositories/metadata.repository.js'),
    );
    await expect(createImmichRuntimeExecutor(brokenDistDir, logger)).rejects.toThrow(/FFprobe containment/i);
  });

  it('validates FFmpeg options, enforces multipart aggregate limits, decodes wire EXIF dates/headers, and buckets unmatched metrics', async () => {
    const rootTmp = await fs.mkdtemp(path.join(os.tmpdir(), 'irr-remediate-'));
    const readRoot = path.join(rootTmp, 'read');
    const writeRoot = path.join(rootTmp, 'write');
    const scratchDir = path.join(rootTmp, 'scratch');
    await fs.mkdir(readRoot, { recursive: true });
    await fs.mkdir(writeRoot, { recursive: true });
    await fs.mkdir(scratchDir, { recursive: true });
    await fs.writeFile(path.join(readRoot, 'video.mp4'), 'video-bytes');
    await fs.writeFile(path.join(readRoot, 'photo.jpg'), 'photo-bytes');

    const executor = makeMockExecutor();
    const cfg = loadRendererConfig({
      RENDERER_HOST: '127.0.0.1',
      RENDERER_PORT: '0',
      RENDERER_API_KEY: 'test-secret',
      RENDERER_TMP_DIR: scratchDir,
      RENDERER_ALLOWED_ROOTS: readRoot,
      RENDERER_ALLOWED_WRITE_ROOTS: writeRoot,
      RENDERER_MAX_UPLOAD_BYTES: '64',
      RENDERER_MAX_VIDEO_CONCURRENCY: '1',
      RENDERER_MAX_QUEUED_JOBS: '0',
      RENDERER_REQUEST_TIMEOUT_MS: '80',
      RENDERER_VIDEO_TIMEOUT_MS: '80',
    });

    const srv = await createRendererServer({ config: cfg, executor });
    await srv.start();
    closers.push(async () => {
      await srv.stop();
      await fs.rm(rootTmp, { recursive: true, force: true });
    });

    const base = srv.baseUrl();
    const authHeaders = { Authorization: 'Bearer test-secret' };

    // 1. FFmpeg option injection rejected with 400 on both transcode and frame before executor invocation
    const badTranscode = await fetch(`${base}/v1/video/transcode`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        remotePath: path.join(readRoot, 'video.mp4'),
        options: {
          inputOptions: ['-protocol_whitelist', 'file,http'],
          outputOptions: ['-c:v', 'libx264'],
        },
      }),
    });
    expect(badTranscode.status).toBe(400);
    expect(executor.transcode).not.toHaveBeenCalled();

    const badFrame = await fetch(`${base}/v1/video/frame`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        remotePath: path.join(readRoot, 'video.mp4'),
        options: {
          outputOptions: ['-vf', 'drawtext=text=pwn'],
        },
      }),
    });
    expect(badFrame.status).toBe(400);
    expect(executor.getVideoFrame).not.toHaveBeenCalled();

    // 2. Multipart aggregate byte limit rejection + zero leaked temp files
    const bigForm = new FormData();
    bigForm.set('options', JSON.stringify({ tagGroup: 'All' }));
    bigForm.set('source', new Blob([Buffer.alloc(40, 'a')]), 'src.jpg');
    bigForm.set('target', new Blob([Buffer.alloc(40, 'b')]), 'tgt.jpg');
    const bigCopy = await fetch(`${base}/v1/exif/copy-tag-group`, {
      method: 'POST',
      headers: authHeaders,
      body: bigForm,
    });
    expect(bigCopy.status).toBe(413);
    expect(await fs.readdir(scratchDir)).toEqual([]);

    // 3. X-IRR-Result-Ok: false on binary writeExif + wire Date decoding
    let capturedTags: Record<string, unknown> | undefined;
    const capturedInputExts: string[] = [];
    (executor.writeExif as ReturnType<typeof vi.fn>).mockImplementationOnce(async (tags, out) => {
      capturedTags = tags;
      capturedInputExts.push(path.extname(out));
      const existing = await fs.readFile(out);
      await fs.writeFile(out, Buffer.concat([existing, Buffer.from('-exif-false')]));
      return false;
    });
    const exifBinaryRes = await fetch(`${base}/v1/exif/write`, {
      method: 'POST',
      headers: {
        ...authHeaders,
        'Content-Type': 'application/octet-stream',
        'X-IRR-Filename': encodeURIComponent('café-photo.jpg'),
        'X-IRR-Options': encodeOptionsHeader({
          tags: {
            DateTimeOriginal: { __irrType: 'Date', iso: '2026-05-01T12:00:00.000Z' },
          },
        }),
      },
      body: Buffer.from('img-bytes'),
    });
    expect(exifBinaryRes.status).toBe(200);
    expect(exifBinaryRes.headers.get('content-type')).toBe('application/octet-stream');
    expect(exifBinaryRes.headers.get('x-irr-result-ok')).toBe('false');
    expect(Buffer.from(await exifBinaryRes.arrayBuffer()).toString()).toBe('img-bytes-exif-false');
    expect(capturedTags?.DateTimeOriginal).toBeInstanceOf(Date);
    expect((capturedTags?.DateTimeOriginal as Date).toISOString()).toBe('2026-05-01T12:00:00.000Z');
    expect(capturedInputExts).toEqual(['.jpg']);

    // 4. Unicode X-IRR-Filename & base64url X-IRR-Remote-Output-Path on direct write
    const unicodeOutPath = path.join(writeRoot, 'café/résumé-out.jpg');
    const directUnicodeRes = await fetch(`${base}/v1/exif/write`, {
      method: 'POST',
      headers: {
        ...authHeaders,
        'Content-Type': 'application/octet-stream',
        'X-IRR-Filename': encodeURIComponent('ünïcödé.jpg'),
        'X-IRR-Remote-Output-Path': Buffer.from(unicodeOutPath, 'utf8').toString('base64url'),
        'X-IRR-Options': encodeOptionsHeader({ tags: { Orientation: 1 } }),
      },
      body: Buffer.from('uni-img'),
    });
    expect(directUnicodeRes.status).toBe(200);
    expect(await directUnicodeRes.json()).toMatchObject({ writtenDirect: true, ok: true });
    expect(await fs.readFile(unicodeOutPath, 'utf8')).toBe('uni-img-exif');

    // 5. TOCTOU re-check in sendFileOrDirectWrite rejects symlink swapped mid-op with 403
    const toctouTarget = path.join(writeRoot, 'toctou-out.mp4');
    (executor.transcode as ReturnType<typeof vi.fn>).mockImplementationOnce(async (_in, out) => {
      await fs.writeFile(out, Buffer.from('encoded'));
      await fs.symlink(path.join(readRoot, 'video.mp4'), toctouTarget);
    });
    const toctouRes = await fetch(`${base}/v1/video/transcode`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        remotePath: path.join(readRoot, 'video.mp4'),
        remoteOutputPath: toctouTarget,
        options: { inputOptions: [], outputOptions: [] },
      }),
    });
    expect(toctouRes.status).toBe(403);

    // 6. runMediaOp awaits settlement before releasing semaphore/cleaning temp files on timeout
    let releaseSlowFrame: (() => void) | undefined;
    let sawFileExistAfterTimeout = false;
    (executor.getVideoFrame as ReturnType<typeof vi.fn>).mockImplementationOnce(async (inPath) => {
      await new Promise<void>((resolve) => {
        releaseSlowFrame = resolve;
      });
      await fs.access(inPath);
      sawFileExistAfterTimeout = true;
      return Buffer.from('late-frame');
    });
    const slowFramePromise = fetch(`${base}/v1/video/frame`, {
      method: 'POST',
      headers: {
        ...authHeaders,
        'Content-Type': 'application/octet-stream',
        'X-IRR-Filename': 'clip.mp4',
        'X-IRR-Options': encodeOptionsHeader({}),
      },
      body: Buffer.from('clip-bytes'),
    });
    // Wait past 80ms timeout while getVideoFrame is still pending
    await new Promise((r) => setTimeout(r, 130));
    // Semaphore slot must STILL be held while executor is pending -> 503 BUSY BEFORE staging any upload!
    const scratchBeforeBusy = await fs.readdir(scratchDir);
    const busyWhilePending = await fetch(`${base}/v1/video/frame`, {
      method: 'POST',
      headers: {
        ...authHeaders,
        'Content-Type': 'application/octet-stream',
        'X-IRR-Filename': 'rejected-upload.mp4',
        'X-IRR-Options': encodeOptionsHeader({}),
      },
      body: Buffer.from('must-not-be-staged'),
    });
    expect(busyWhilePending.status).toBe(503);
    expect(await fs.readdir(scratchDir)).toEqual(scratchBeforeBusy);

    releaseSlowFrame?.();
    const slowFrameRes = await slowFramePromise;
    expect(slowFrameRes.status).toBe(504);
    expect(sawFileExistAfterTimeout).toBe(true);
    expect(await fs.readdir(scratchDir)).toEqual([]);

    // 6b. Hung video transcode subprocess is forcibly killed via route signal, freeing the slot for subsequent jobs
    let hungChildPid = 0;
    (executor.transcode as ReturnType<typeof vi.fn>).mockImplementationOnce(
      async (inPath: string, _outPath: string, _opts: unknown, signal?: AbortSignal) => {
        const res = await runCancellableChildProcess(
          process.execPath,
          ['-e', 'process.on("SIGTERM", () => {}); console.log(process.pid); setInterval(() => {}, 1000);'],
          {
            signal,
            killGraceMs: 40,
            onStdoutChunk: (chunk) => {
              const p = Number.parseInt(chunk.trim(), 10);
              if (Number.isFinite(p) && p > 0) hungChildPid = p;
            },
          },
        );
        // Input file must remain accessible until child exit
        await fs.access(inPath);
        if (res.aborted) {
          throw Object.assign(new Error('transcode aborted'), { name: 'AbortError' });
        }
      },
    );

    const hungRes = await fetch(`${base}/v1/video/transcode`, {
      method: 'POST',
      headers: {
        ...authHeaders,
        'Content-Type': 'application/octet-stream',
        'X-IRR-Filename': 'hung.mp4',
        'X-IRR-Options': encodeOptionsHeader({ inputOptions: [], outputOptions: [] }),
      },
      body: Buffer.from('hung-bytes'),
    });
    expect(hungRes.status).toBe(504);
    expect(hungChildPid).toBeGreaterThan(0);
    expect(() => process.kill(hungChildPid, 0)).toThrow();
    expect(await fs.readdir(scratchDir)).toEqual([]);

    // Video concurrency slot is now free and accepts a subsequent transcode cleanly
    const recoveryRes = await fetch(`${base}/v1/video/transcode`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        remotePath: path.join(readRoot, 'video.mp4'),
        options: { inputOptions: [], outputOptions: [] },
      }),
    });
    const waitForVideoIdle = async () => {
      for (let i = 0; i < 40; i++) {
        const h = (await (await fetch(`${base}/health`)).json()) as { slots: { video: { active: number } } };
        if (h.slots.video.active === 0) return;
        await new Promise((r) => setTimeout(r, 5));
      }
    };

    expect(recoveryRes.status).toBe(200);
    await recoveryRes.arrayBuffer();
    await waitForVideoIdle();

    // 6c. Shared-mount read pinning resists post-validation symlink swap outside allowedRoots
    const swapTarget = path.join(readRoot, 'swap-race.mp4');
    const outsideSecret = path.join(rootTmp, 'read-secret.txt');
    await fs.writeFile(swapTarget, Buffer.from('ORIGINAL-SAFE-MEDIA'));
    await fs.writeFile(outsideSecret, Buffer.from('OUTSIDE-SECRET-DATA'));
    let observedInputContent = '';
    (executor.transcode as ReturnType<typeof vi.fn>).mockImplementationOnce(async (inPath: string, outPath: string) => {
      // Simulate concurrent shared-mount attacker swapping the original pathname for a symlink outside allowedRoots
      await fs.unlink(swapTarget);
      await fs.symlink(outsideSecret, swapTarget);
      observedInputContent = (await fs.readFile(inPath)).toString('utf8');
      await fs.writeFile(outPath, Buffer.from('ok'));
    });
    const pinnedReadRes = await fetch(`${base}/v1/video/transcode`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        remotePath: swapTarget,
        options: { inputOptions: [], outputOptions: [] },
      }),
    });
    expect(pinnedReadRes.status).toBe(200);
    await pinnedReadRes.arrayBuffer();
    expect(observedInputContent).toBe('ORIGINAL-SAFE-MEDIA');
    await waitForVideoIdle();

    // 6d. /v1/video/transcode rejects disallowed playlist extensions and cleans up per-job scratch artifacts
    const badExtRes = await fetch(`${base}/v1/video/transcode`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        remotePath: path.join(readRoot, 'video.mp4'),
        outputExt: '.m3u8',
        options: { inputOptions: [], outputOptions: [] },
      }),
    });
    expect(badExtRes.status).toBe(400);
    await badExtRes.text();

    (executor.transcode as ReturnType<typeof vi.fn>).mockImplementationOnce(async (_inPath: string, outPath: string) => {
      await fs.writeFile(outPath, Buffer.from('encoded-main'));
      await fs.writeFile(path.join(path.dirname(outPath), 'side-segment-001.ts'), Buffer.from('side-artifact'));
    });
    const isolatedJobRes = await fetch(`${base}/v1/video/transcode`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        remotePath: path.join(readRoot, 'video.mp4'),
        options: { inputOptions: [], outputOptions: [] },
      }),
    });
    expect(isolatedJobRes.status).toBe(200);
    await isolatedJobRes.arrayBuffer();
    await waitForVideoIdle();
    expect(await fs.readdir(scratchDir)).toEqual([]);

    // 6d2. /v1/video/frame rejects multi-frame or non-image2pipe options and injects -frames:v 1
    //      even when audio frame limits (-frames:a 1) are present.
    for (const badOpts of [
      ['-vframes 5'],
      ['-vframes', '5'],
      ['-frames:v', '2'],
      ['-frames:a', '2'],
      ['-f', 'mp4'],
      ['-f hls'],
    ]) {
      const multiFrameRes = await fetch(`${base}/v1/video/frame`, {
        method: 'POST',
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          remotePath: path.join(readRoot, 'video.mp4'),
          options: { inputOptions: [], outputOptions: badOpts },
        }),
      });
      expect(multiFrameRes.status).toBe(400);
      await multiFrameRes.text();
    }

    for (const audioOnlyOpts of [
      ['-f image2pipe'],
      ['-f image2pipe', '-frames:a 1'],
      ['-f', 'image2pipe', '-frames:a', '1'],
    ]) {
      let capturedFrameOpts: Record<string, unknown> | undefined;
      (executor.getVideoFrame as ReturnType<typeof vi.fn>).mockImplementationOnce(
        async (_inPath: string, opts: Record<string, unknown>) => {
          capturedFrameOpts = opts;
          return Buffer.from('single-frame');
        },
      );
      const defaultFrameRes = await fetch(`${base}/v1/video/frame`, {
        method: 'POST',
        headers: { ...authHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          remotePath: path.join(readRoot, 'video.mp4'),
          options: { inputOptions: [], outputOptions: audioOnlyOpts },
        }),
      });
      expect(defaultFrameRes.status).toBe(200);
      await defaultFrameRes.arrayBuffer();
      expect(capturedFrameOpts?.outputOptions).toEqual([...audioOnlyOpts, '-frames:v 1']);
    }

    // 6e. Slow/stalled client on large buffered frame response holds semaphore until timeout destroys response
    const hugeFrame = Buffer.alloc(16 * 1024 * 1024, 0x5a);
    (executor.getVideoFrame as ReturnType<typeof vi.fn>).mockImplementationOnce(async () => hugeFrame);

    const stalledResult = await new Promise<{ busyStatus: number; receivedBytes: number; slotActiveAfterTimeout: number }>(
      (resolve, reject) => {
        const target = new URL('/v1/video/frame', base);
        const body = JSON.stringify({
          remotePath: path.join(readRoot, 'video.mp4'),
          options: { inputOptions: [], outputOptions: ['-f image2pipe'] },
        });
        const req = http.request(
          target,
          {
            method: 'POST',
            headers: {
              ...authHeaders,
              'Content-Type': 'application/json',
              'Content-Length': String(Buffer.byteLength(body)),
            },
          },
          (res) => {
            // Pause reading so the 16 MiB write backpressures on the server
            res.pause();
            let receivedBytes = 0;
            res.on('data', (chunk: Buffer) => {
              receivedBytes += chunk.length;
            });
            res.on('error', () => {});
            void (async () => {
              try {
                const busyRes = await fetch(`${base}/v1/video/frame`, {
                  method: 'POST',
                  headers: { ...authHeaders, 'Content-Type': 'application/json' },
                  body,
                });
                const busyStatus = busyRes.status;
                await busyRes.text();

                // Wait past the 80ms request timeout for the server to abort & destroy the stalled response
                await new Promise((r) => setTimeout(r, 140));
                const healthAfter = (await (await fetch(`${base}/health`)).json()) as {
                  slots: { video: { active: number } };
                };

                // Resume draining the truncated/closed socket so the client finishes cleanly
                await new Promise<void>((done) => {
                  res.once('close', () => done());
                  res.once('end', () => done());
                  res.resume();
                });

                resolve({
                  busyStatus,
                  receivedBytes,
                  slotActiveAfterTimeout: healthAfter.slots.video.active,
                });
              } catch (err) {
                reject(err);
              }
            })();
          },
        );
        req.on('error', () => {});
        req.end(body);
      },
    );
    expect(stalledResult.busyStatus).toBe(503);
    expect(stalledResult.slotActiveAfterTimeout).toBe(0);
    expect(stalledResult.receivedBytes).toBeLessThan(hugeFrame.length);

    // 7. sendRouteError redacts secrets in remotePath
    const redactedErrRes = await fetch(`${base}/v1/video/probe`, {
      method: 'POST',
      headers: { ...authHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        remotePath: path.join(readRoot, 'Bearer secret-path-token/missing.mp4'),
        options: {},
      }),
    });
    expect(redactedErrRes.status).toBe(409);
    const redactedErrBody = (await redactedErrRes.json()) as { remotePath?: string };
    expect(redactedErrBody.remotePath).toBeDefined();
    expect(redactedErrBody.remotePath).not.toContain('secret-path-token');
    expect(redactedErrBody.remotePath).toContain('[REDACTED]');

    // 8. UNMATCHED metrics bucket prevents unbounded route map growth on probes
    await fetch(`${base}/probe-one`);
    await fetch(`${base}/probe-two/with/segments`);
    await fetch(`${base}/v1/does-not-exist`, { method: 'POST', headers: authHeaders });
    await fetch(`${base}/health`, { method: 'PUT' });

    const metricsRes = await fetch(`${base}/metrics`, { headers: authHeaders });
    expect(metricsRes.status).toBe(200);
    const metricsJson = (await metricsRes.json()) as { requestsByRoute: Record<string, number> };
    expect(metricsJson.requestsByRoute.UNMATCHED).toBe(4);
    expect(metricsJson.requestsByRoute['GET /probe-one']).toBeUndefined();
    expect(metricsJson.requestsByRoute['GET /probe-two/with/segments']).toBeUndefined();
    expect(metricsJson.requestsByRoute['POST /v1/does-not-exist']).toBeUndefined();
    expect(metricsJson.requestsByRoute['PUT /health']).toBeUndefined();
  });
});
