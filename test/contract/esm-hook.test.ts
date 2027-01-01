import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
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
});
