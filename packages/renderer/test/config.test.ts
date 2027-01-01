import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadRendererConfig } from '../src/config.js';

describe('renderer config security and parsing', () => {
  it('refuses non-loopback bind without API key unless explicitly opted out', () => {
    expect(() => loadRendererConfig({ RENDERER_HOST: '0.0.0.0' })).toThrow(/RENDERER_API_KEY/);
    expect(loadRendererConfig({ RENDERER_HOST: '127.0.0.1' }).apiKey).toBeUndefined();
    expect(loadRendererConfig({ RENDERER_HOST: '::1' }).apiKey).toBeUndefined();
    expect(loadRendererConfig({ RENDERER_HOST: 'localhost' }).apiKey).toBeUndefined();
    expect(
      loadRendererConfig({ RENDERER_HOST: '0.0.0.0', RENDERER_ALLOW_INSECURE_NO_AUTH: 'true' }).allowInsecureNoAuth,
    ).toBe(true);
    expect(loadRendererConfig({ RENDERER_HOST: '0.0.0.0', RENDERER_API_KEY: 'k123' }).apiKey).toBe('k123');
  });

  it('loads API key from RENDERER_API_KEY_FILE and parses numeric and list options', async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'irr-cfg-'));
    const keyFile = path.join(tmpDir, 'api.key');
    await fs.writeFile(keyFile, '  file-secret-key \n');

    try {
      const cfg = loadRendererConfig({
        RENDERER_HOST: '0.0.0.0',
        RENDERER_PORT: '4000',
        RENDERER_API_KEY_FILE: keyFile,
        RENDERER_ALLOWED_ROOTS: ' /mnt/media , /mnt/ext ',
        RENDERER_ALLOWED_WRITE_ROOTS: '/mnt/out',
        RENDERER_MAX_QUEUED_JOBS: '0',
        RENDERER_MAX_VIDEO_CONCURRENCY: '4',
        RENDERER_LOG_LEVEL: 'debug',
      });
      expect(cfg.apiKey).toBe('file-secret-key');
      expect(cfg.port).toBe(4000);
      expect(cfg.allowedRoots).toEqual(['/mnt/media', '/mnt/ext']);
      expect(cfg.allowedWriteRoots).toEqual(['/mnt/out']);
      expect(cfg.maxQueuedJobs).toBe(0);
      expect(cfg.maxVideoConcurrency).toBe(4);
      expect(cfg.logLevel).toBe('debug');
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});
