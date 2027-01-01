import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { Readable, Writable } from 'node:stream';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { isMediaExecutionError, isRendererUnavailableError } from '@immich-remote-render/protocol';
import { RendererHttpClient } from '../src/http-client.js';
import { PolicyGate } from '../src/policy.js';

describe('RendererHttpClient hardening', () => {
  const servers: http.Server[] = [];
  const tempDirs: string[] = [];

  afterEach(async () => {
    await Promise.all(servers.map((s) => new Promise<void>((resolve) => s.close(() => resolve()))));
    servers.length = 0;
    await Promise.all(tempDirs.map((d) => fs.rm(d, { recursive: true, force: true })));
    tempDirs.length = 0;
  });

  async function startServer(
    handler: (req: http.IncomingMessage, res: http.ServerResponse) => void,
  ): Promise<string> {
    const server = http.createServer(handler);
    servers.push(server);
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    return `http://127.0.0.1:${port}`;
  }

  async function makeTmpDir(): Promise<string> {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'irr-http-'));
    tempDirs.push(dir);
    return dir;
  }

  it('percent-encodes Unicode X-IRR-Filename and base64url-encodes Unicode X-IRR-Remote-Output-Path', async () => {
    const dir = await makeTmpDir();
    const inputPath = path.join(dir, '写真_résumé🎉.jpg');
    const outputPath = path.join(dir, 'out', 'サムネ_café.webp');
    await fs.writeFile(inputPath, Buffer.from('img-bytes'));

    const seenHeaders: Record<string, string | string[] | undefined>[] = [];
    const baseUrl = await startServer((req, res) => {
      seenHeaders.push(req.headers);
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        res.end(Buffer.from('frame-bytes'));
      });
    });

    const client = new RendererHttpClient({
      videoTimeoutMs: 5000,
      requestTimeoutMs: 5000,
      pathMappings: [{ localPrefix: path.join(dir, 'out'), remotePrefix: '/remote/出 力' }],
      writeDirect: true,
    });

    const frame = await client.getVideoFrame(baseUrl, inputPath, {});
    expect(frame.toString('utf8')).toBe('frame-bytes');
    expect(seenHeaders[0]?.['x-irr-filename']).toBe(encodeURIComponent('写真_résumé🎉.jpg'));

    await client.transcode(baseUrl, inputPath, outputPath, {
      inputOptions: [],
      outputOptions: [],
      twoPass: false,
      progress: { frameCount: 0, percentInterval: 10 },
    });
    expect(seenHeaders[1]?.['x-irr-remote-output-path']).toBe(
      Buffer.from('/remote/出 力/サムネ_café.webp', 'utf8').toString('base64url'),
    );
  });

  it('rejects 3xx redirect responses and non-octet-stream binary responses', async () => {
    const dir = await makeTmpDir();
    const inputPath = path.join(dir, 'video.mp4');
    await fs.writeFile(inputPath, Buffer.from('video-bytes'));

    let mode: 'redirect' | 'html' = 'redirect';
    const baseUrl = await startServer((req, res) => {
      req.resume();
      req.on('end', () => {
        if (mode === 'redirect') {
          res.writeHead(302, { Location: 'http://127.0.0.1/login' });
          res.end('Redirecting');
          return;
        }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<html>proxy error</html>');
      });
    });

    const client = new RendererHttpClient({
      videoTimeoutMs: 5000,
      requestTimeoutMs: 5000,
      pathMappings: [],
      writeDirect: false,
    });

    const redirectErr = await client.getVideoFrame(baseUrl, inputPath, {}).catch((e: unknown) => e);
    expect(isRendererUnavailableError(redirectErr)).toBe(true);

    mode = 'html';
    const htmlErr = await client.getVideoFrame(baseUrl, inputPath, {}).catch((e: unknown) => e);
    expect(isRendererUnavailableError(htmlErr)).toBe(true);

    const thumbhashErr = await client.generateSessionThumbhash(baseUrl, 's1', {}).catch((e: unknown) => e);
    expect(isRendererUnavailableError(thumbhashErr)).toBe(true);

    const tagErr = await client.extractBinaryTag(baseUrl, inputPath, { tagName: 'ThumbnailImage' }).catch((e: unknown) => e);
    expect(isRendererUnavailableError(tagErr)).toBe(true);

    const outFile = path.join(dir, 'out.webp');
    const thumbErr = await client.generateSessionThumbnail(baseUrl, 's1', {}, outFile).catch((e: unknown) => e);
    expect(isRendererUnavailableError(thumbErr)).toBe(true);
  });

  it('preserves X-IRR-Result-Ok: false on binary responses for writeExif and copyTagGroup', async () => {
    const dir = await makeTmpDir();
    const sourcePath = path.join(dir, 'src.jpg');
    const targetPath = path.join(dir, 'dst.jpg');
    await fs.writeFile(sourcePath, Buffer.from('src-bytes'));
    await fs.writeFile(targetPath, Buffer.from('dst-bytes'));

    let resultHeader = 'false';
    const baseUrl = await startServer((req, res) => {
      req.resume();
      req.on('end', () => {
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'X-IRR-Result-Ok': resultHeader,
        });
        res.end(Buffer.from('updated-bytes'));
      });
    });

    const client = new RendererHttpClient({
      videoTimeoutMs: 5000,
      requestTimeoutMs: 5000,
      pathMappings: [],
      writeDirect: false,
    });

    expect(await client.writeExif(baseUrl, targetPath, { tags: { Make: 'Test' } })).toBe(false);
    expect(await client.copyTagGroup(baseUrl, sourcePath, targetPath, { tagGroup: 'exif' })).toBe(false);

    resultHeader = 'true';
    expect(await client.writeExif(baseUrl, targetPath, { tags: { Make: 'Test' } })).toBe(true);
    expect(await client.copyTagGroup(baseUrl, sourcePath, targetPath, { tagGroup: 'exif' })).toBe(true);
  });

  it('classifies file and writable-stream output failures (e.g. EFBIG) as MediaExecutionError without tripping breaker or retrying under wait', async () => {
    const dir = await makeTmpDir();
    const inputPath = path.join(dir, 'in.mp4');
    await fs.writeFile(inputPath, Buffer.from('input-video'));

    let requestCount = 0;
    const baseUrl = await startServer((req, res) => {
      requestCount += 1;
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        res.end(Buffer.alloc(64 * 1024, 0x42));
      });
    });

    const client = new RendererHttpClient({
      videoTimeoutMs: 5000,
      requestTimeoutMs: 5000,
      pathMappings: [],
      writeDirect: false,
    });

    const markFailure = vi.fn();
    const markSuccess = vi.fn();
    const gate = new PolicyGate({
      policies: { video: 'wait', thumbnail: 'fallback', metadata: 'fallback' },
      waitTimeoutMs: 5000,
      shutdownSignal: new AbortController().signal,
      health: {
        getHealthyRenderers: () => [baseUrl],
        markFailure,
        markSuccess,
        waitForHealthy: vi.fn(),
      },
    });

    // 1. File write stream failing with EFBIG (not in any hardcoded allowlist)
    const createWriteStreamSpy = vi.spyOn(fsSync, 'createWriteStream').mockImplementation(() => {
      const fakeFsStream = new Writable({
        write(_chunk, _enc, cb) {
          cb(Object.assign(new Error('file too large'), { code: 'EFBIG' }));
        },
      });
      return fakeFsStream as unknown as fsSync.WriteStream;
    });

    try {
      const fileOut = path.join(dir, 'out.mp4');
      const fileErr = await gate
        .execute(
          'video',
          (url, signal) =>
            client.transcode(
              url,
              inputPath,
              fileOut,
              { inputOptions: [], outputOptions: [], twoPass: false, progress: { frameCount: 0, percentInterval: 10 } },
              signal,
            ),
          async () => {
            throw new Error('local should not run');
          },
        )
        .catch((e: unknown) => e);

      expect(isMediaExecutionError(fileErr)).toBe(true);
      expect(isRendererUnavailableError(fileErr)).toBe(false);
      expect(requestCount).toBe(1);
      expect(markFailure).not.toHaveBeenCalled();
    } finally {
      createWriteStreamSpy.mockRestore();
    }

    // 2. Caller-provided Writable stream emitting EFBIG
    const failingWritable = new Writable({
      write(_chunk, _enc, cb) {
        cb(Object.assign(new Error('file too large'), { code: 'EFBIG' }));
      },
    });
    const streamErr = await gate
      .execute(
        'video',
        (url, signal) =>
          client.transcode(
            url,
            inputPath,
            failingWritable,
            { inputOptions: [], outputOptions: [], twoPass: false, progress: { frameCount: 0, percentInterval: 10 } },
            signal,
          ),
        async () => {
          throw new Error('local should not run');
        },
      )
      .catch((e: unknown) => e);

    expect(isMediaExecutionError(streamErr)).toBe(true);
    expect(isRendererUnavailableError(streamErr)).toBe(false);
    expect(requestCount).toBe(2);
    expect(markFailure).not.toHaveBeenCalled();

    // 3. Caller-provided Writable stream destroyed early without emitting an explicit error
    const earlyCloseWritable = new Writable({
      write(_chunk, _enc, cb) {
        this.destroy();
        cb();
      },
    });
    const earlyCloseErr = await gate
      .execute(
        'video',
        (url, signal) =>
          client.transcode(
            url,
            inputPath,
            earlyCloseWritable,
            { inputOptions: [], outputOptions: [], twoPass: false, progress: { frameCount: 0, percentInterval: 10 } },
            signal,
          ),
        async () => {
          throw new Error('local should not run');
        },
      )
      .catch((e: unknown) => e);

    expect(isMediaExecutionError(earlyCloseErr)).toBe(true);
    expect(isRendererUnavailableError(earlyCloseErr)).toBe(false);
    expect(requestCount).toBe(3);
    expect(markFailure).not.toHaveBeenCalled();

    // 4. Real fs.rename failure (target path is an existing directory)
    const dirCollisionTarget = path.join(dir, 'existing-dir');
    await fs.mkdir(dirCollisionTarget);
    await fs.writeFile(path.join(dirCollisionTarget, 'keep'), 'x');
    const renameErr = await client
      .transcode(baseUrl, inputPath, dirCollisionTarget, {
        inputOptions: [],
        outputOptions: [],
        twoPass: false,
        progress: { frameCount: 0, percentInterval: 10 },
      })
      .catch((e: unknown) => e);
    expect(isMediaExecutionError(renameErr)).toBe(true);
    expect(isRendererUnavailableError(renameErr)).toBe(false);
  });

  it('preserves RendererUnavailableError on truncated/dropped transport responses for both file and stream outputs', async () => {
    const dir = await makeTmpDir();
    const inputPath = path.join(dir, 'in.mp4');
    await fs.writeFile(inputPath, Buffer.from('input-video'));

    const baseUrl = await startServer((req, res) => {
      req.resume();
      req.on('end', () => {
        res.writeHead(200, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': '65536',
        });
        res.write(Buffer.from('partial-payload'));
        setTimeout(() => {
          res.socket?.destroy();
        }, 15);
      });
    });

    const client = new RendererHttpClient({
      videoTimeoutMs: 5000,
      requestTimeoutMs: 5000,
      pathMappings: [],
      writeDirect: false,
    });

    const fileOut = path.join(dir, 'truncated.mp4');
    const fileTransportErr = await client
      .transcode(baseUrl, inputPath, fileOut, {
        inputOptions: [],
        outputOptions: [],
        twoPass: false,
        progress: { frameCount: 0, percentInterval: 10 },
      })
      .catch((e: unknown) => e);

    expect(isRendererUnavailableError(fileTransportErr)).toBe(true);
    expect(isMediaExecutionError(fileTransportErr)).toBe(false);

    const chunks: Buffer[] = [];
    const writableOut = new Writable({
      write(chunk, _enc, cb) {
        chunks.push(Buffer.from(chunk as Uint8Array));
        cb();
      },
    });
    const streamTransportErr = await client
      .transcode(baseUrl, inputPath, writableOut, {
        inputOptions: [],
        outputOptions: [],
        twoPass: false,
        progress: { frameCount: 0, percentInterval: 10 },
      })
      .catch((e: unknown) => e);

    expect(isRendererUnavailableError(streamTransportErr)).toBe(true);
    expect(isMediaExecutionError(streamTransportErr)).toBe(false);
  });

  it('safely tears down owned download and upload streams when cancellation races delayed open/read errors', async () => {
    const dir = await makeTmpDir();
    const inputPath = path.join(dir, 'in.mp4');
    await fs.writeFile(inputPath, Buffer.from('input-video'));

    const baseUrl = await startServer((req, res) => {
      req.resume();
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/octet-stream' });
        res.end(Buffer.from('output-payload'));
      });
    });

    const client = new RendererHttpClient({
      videoTimeoutMs: 5000,
      requestTimeoutMs: 5000,
      pathMappings: [],
      writeDirect: false,
    });

    // 1. Download aborted while fs.mkdir is pending: createWriteStream must not even be opened.
    const ac1 = new AbortController();
    const realMkdir = fs.mkdir.bind(fs);
    const mkdirSpy = vi.spyOn(fs, 'mkdir').mockImplementation(async (...args) => {
      await new Promise((r) => setTimeout(r, 25));
      return realMkdir(...args);
    });
    const cwsSpy1 = vi.spyOn(fsSync, 'createWriteStream');
    try {
      setTimeout(() => ac1.abort(), 5);
      const err1 = await client
        .transcode(
          baseUrl,
          inputPath,
          path.join(dir, 'aborted-mkdir', 'out.mp4'),
          { inputOptions: [], outputOptions: [], twoPass: false, progress: { frameCount: 0, percentInterval: 10 } },
          ac1.signal,
        )
        .catch((e: unknown) => e);
      expect(isRendererUnavailableError(err1)).toBe(true);
      expect(isMediaExecutionError(err1)).toBe(false);
      expect(cwsSpy1).not.toHaveBeenCalled();
    } finally {
      mkdirSpy.mockRestore();
      cwsSpy1.mockRestore();
    }

    // 2. Download aborted right as createWriteStream is constructed (preflight rejection):
    //    delayed open error on destroy must not become an unhandled 'error', and rm must wait for close.
    const ac2 = new AbortController();
    const events: string[] = [];
    const realRm = fs.rm.bind(fs);
    const rmSpy = vi.spyOn(fs, 'rm').mockImplementation(async (...args) => {
      events.push('rm');
      return realRm(...args);
    });
    const cwsSpy2 = vi.spyOn(fsSync, 'createWriteStream').mockImplementation(() => {
      ac2.abort();
      const fakeWs = new Writable({
        write(_chunk, _enc, cb) {
          cb();
        },
        destroy(_err, cb) {
          events.push('destroy-start');
          setTimeout(() => {
            events.push('destroy-cb');
            cb(Object.assign(new Error('delayed open ENOENT'), { code: 'ENOENT' }));
          }, 15);
        },
      });
      fakeWs.once('close', () => events.push('close'));
      return fakeWs as unknown as fsSync.WriteStream;
    });
    try {
      const err2 = await client
        .transcode(
          baseUrl,
          inputPath,
          path.join(dir, 'preflight-abort.mp4'),
          { inputOptions: [], outputOptions: [], twoPass: false, progress: { frameCount: 0, percentInterval: 10 } },
          ac2.signal,
        )
        .catch((e: unknown) => e);
      expect(isRendererUnavailableError(err2)).toBe(true);
      expect(isMediaExecutionError(err2)).toBe(false);
      await new Promise((r) => setTimeout(r, 30));
      expect(events.indexOf('close')).toBeGreaterThan(-1);
      expect(events.indexOf('rm')).toBeGreaterThan(events.indexOf('close'));
    } finally {
      cwsSpy2.mockRestore();
      rmSpy.mockRestore();
    }

    // 3. Upload aborted while input ReadStream is in-flight, followed by delayed async EIO on destroy:
    //    must not emit an unhandled 'error' event and must preserve abort/transport error classification.
    const ac3 = new AbortController();
    let readDestroySettled = false;
    const crsSpy = vi.spyOn(fsSync, 'createReadStream').mockImplementation(() => {
      return new Readable({
        read() {
          // Stall to let abort race the active upload
        },
        destroy(_err, cb) {
          setTimeout(() => {
            readDestroySettled = true;
            cb(Object.assign(new Error('delayed read EIO'), { code: 'EIO' }));
          }, 15);
        },
      }) as unknown as fsSync.ReadStream;
    });
    try {
      setTimeout(() => ac3.abort(), 10);
      const err3 = await client.getVideoFrame(baseUrl, inputPath, {}, ac3.signal).catch((e: unknown) => e);
      expect(isRendererUnavailableError(err3)).toBe(true);
      expect(isMediaExecutionError(err3)).toBe(false);
      await new Promise((r) => setTimeout(r, 40));
      expect(readDestroySettled).toBe(true);
    } finally {
      crsSpy.mockRestore();
    }
  });
});
