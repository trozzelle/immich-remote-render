import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { isRendererUnavailableError } from '@immich-remote-render/protocol';
import { RendererHttpClient } from '../src/http-client.js';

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
});
