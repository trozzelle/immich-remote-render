import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { describe, expect, it } from 'vitest';

const execFileAsync = promisify(execFile);

describe('ESM preload hook contract', () => {
  it('intercepts MediaRepository, MetadataRepository, and StorageCore and stays dormant for immich-admin', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'irr-hook-'));
    try {
      await fs.mkdir(path.join(tmp, 'repositories'), { recursive: true });
      await fs.mkdir(path.join(tmp, 'cores'), { recursive: true });
      await fs.writeFile(
        path.join(tmp, 'repositories/media.repository.js'),
        `export class MediaRepository {
          async transcode() { return 'local-transcode'; }
          async getVideoFrame() { return Buffer.from('local'); }
          async probe() { return { format: {}, videoStreams: [], audioStreams: [] }; }
          async probePackets() { return null; }
          async decodeImage() { return { close() {}, [Symbol.dispose]() {} }; }
          async generateThumbnail() {}
          async generateThumbhash() { return Buffer.from('th'); }
          async getImageMetadata() { return { width: 1, height: 1 }; }
          async getEmbeddedImages() { return []; }
          async writeExif() { return true; }
          async copyTagGroup() { return true; }
        }`,
      );
      await fs.writeFile(
        path.join(tmp, 'repositories/metadata.repository.js'),
        `export class MetadataRepository {
          async readTags() { return { Make: 'LocalCam' }; }
          async extractBinaryTag() { return Buffer.from('bin'); }
          async writeTags() {}
        }`,
      );
      await fs.writeFile(
        path.join(tmp, 'cores/storage.core.js'),
        `export class StorageCore {
          async getVideoInterfaces() { return { dri: [], mali: false }; }
        }`,
      );
      await fs.writeFile(
        path.join(tmp, 'main.mjs'),
        `import { MediaRepository } from './repositories/media.repository.js';
         import { MetadataRepository } from './repositories/metadata.repository.js';
         import { StorageCore } from './cores/storage.core.js';
         console.log(JSON.stringify({
           mediaPatched: Boolean(MediaRepository.prototype.__irrPatched),
           metadataPatched: Boolean(MetadataRepository.prototype.__irrPatched),
           storagePatched: Boolean(StorageCore.prototype.__irrPatched),
         }));`,
      );

      const registerBundle = path.resolve('dist/plugin/register.mjs');
      const active = await execFileAsync(process.execPath, [path.join(tmp, 'main.mjs')], {
        env: {
          ...process.env,
          NODE_OPTIONS: `--import ${registerBundle}`,
          IMMICH_REMOTE_RENDER_URLS: 'http://127.0.0.1:1',
          IMMICH_REMOTE_RENDER_OFFLINE_POLICY: 'fallback',
        },
      });
      expect(JSON.parse(active.stdout.trim())).toEqual({
        mediaPatched: true,
        metadataPatched: true,
        storagePatched: true,
      });

      const dormant = await execFileAsync(process.execPath, [path.join(tmp, 'main.mjs'), 'immich-admin'], {
        env: {
          ...process.env,
          NODE_OPTIONS: `--import ${registerBundle}`,
          IMMICH_REMOTE_RENDER_URLS: 'http://127.0.0.1:1',
        },
      });
      expect(JSON.parse(dormant.stdout.trim())).toEqual({
        mediaPatched: false,
        metadataPatched: false,
        storagePatched: false,
      });
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it('recovers RemoteBitmap mid-session via local fallback through dist/plugin/register.mjs', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'irr-hook-bitmap-'));
    const server = http.createServer((req, res) => {
      req.resume();
      req.on('end', () => {
        if (req.url === '/health') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              status: 'ok',
              protocolVersion: 1,
              immichVersion: '4.0.1',
              uptimeSec: 1,
              slots: {
                video: { active: 0, queued: 0, max: 2 },
                thumbnail: { active: 0, queued: 0, max: 4 },
                metadata: { active: 0, queued: 0, max: 4 },
              },
              sessions: { active: 0, max: 64 },
            }),
          );
          return;
        }
        if (req.url === '/capabilities') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              immichVersion: '4.0.1',
              protocolVersion: 1,
              videoInterfaces: { dri: ['/dev/dri/renderD128'], mali: false },
              allowedRoots: [],
              allowedWriteRoots: [],
              limits: {
                maxVideoConcurrency: 2,
                maxImageConcurrency: 4,
                maxMetadataConcurrency: 4,
                maxSessions: 64,
              },
            }),
          );
          return;
        }
        if (req.url === '/v1/image/sessions' && req.method === 'POST') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(
            JSON.stringify({
              sessionId: 'sess-contract-1',
              expiresAt: '2099-01-01T00:00:00.000Z',
              width: 100,
              height: 100,
              isTransparent: false,
            }),
          );
          return;
        }
        if (req.url === '/v1/image/sessions/sess-contract-1/thumbhash') {
          res.writeHead(503, { 'Content-Type': 'application/json', 'Retry-After': '1' });
          res.end(JSON.stringify({ code: 'RENDERER_BUSY', message: 'overloaded', retryAfterMs: 50 }));
          return;
        }
        if (req.url === '/v1/image/sessions/sess-contract-1' && req.method === 'DELETE') {
          res.writeHead(204);
          res.end();
          return;
        }
        res.writeHead(404);
        res.end();
      });
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;

    try {
      await fs.mkdir(path.join(tmp, 'repositories'), { recursive: true });
      await fs.mkdir(path.join(tmp, 'cores'), { recursive: true });
      const sampleImage = path.join(tmp, 'sample.jpg');
      await fs.writeFile(sampleImage, Buffer.from('jpeg-bytes'));

      await fs.writeFile(
        path.join(tmp, 'repositories/media.repository.js'),
        `export let localDecodeCalls = 0;
         export let localThumbhashCalls = 0;
         export class MediaRepository {
           async transcode() { return 'local-transcode'; }
           async getVideoFrame() { return Buffer.from('local'); }
           async probe() { return { format: {}, videoStreams: [], audioStreams: [] }; }
           async probePackets() { return null; }
           async decodeImage() {
             localDecodeCalls++;
             return { close() {}, [Symbol.dispose]() {} };
           }
           async generateThumbnail() {}
           async generateThumbhash() {
             localThumbhashCalls++;
             return Buffer.from('local-thumbhash');
           }
           async getImageMetadata() { return { width: 1, height: 1 }; }
           async getEmbeddedImages() { return []; }
           async writeExif() { return true; }
           async copyTagGroup() { return true; }
         }`,
      );
      await fs.writeFile(
        path.join(tmp, 'cores/storage.core.js'),
        `export class StorageCore {
           async getVideoInterfaces() { return { dri: [], mali: false }; }
         }`,
      );
      await fs.writeFile(
        path.join(tmp, 'main.mjs'),
        `import { MediaRepository, localDecodeCalls, localThumbhashCalls } from './repositories/media.repository.js';
         import { StorageCore } from './cores/storage.core.js';
         const storage = new StorageCore();
         const videoInterfaces = await storage.getVideoInterfaces();
         const media = new MediaRepository();
         const bmp = await media.decodeImage(${JSON.stringify(sampleImage)});
         const thumbhash = await media.generateThumbhash(bmp);
         bmp[Symbol.dispose]();
         console.log(JSON.stringify({
           dri: videoInterfaces.dri,
           mali: videoInterfaces.mali,
           sessionId: bmp.sessionId,
           thumbhash: thumbhash.toString('utf8'),
           localDecodeCalls,
           localThumbhashCalls,
         }));`,
      );

      const registerBundle = path.resolve('dist/plugin/register.mjs');
      const result = await execFileAsync(process.execPath, [path.join(tmp, 'main.mjs')], {
        env: {
          ...process.env,
          NODE_OPTIONS: `--import ${registerBundle}`,
          IMMICH_REMOTE_RENDER_URLS: `http://127.0.0.1:${port}`,
          IMMICH_REMOTE_RENDER_OFFLINE_POLICY: 'fallback',
        },
      });

      expect(JSON.parse(result.stdout.trim())).toEqual({
        dri: ['/dev/dri/renderD128'],
        mali: false,
        sessionId: 'sess-contract-1',
        thumbhash: 'local-thumbhash',
        localDecodeCalls: 1,
        localThumbhashCalls: 1,
      });
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});
