import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadPluginConfig, shouldActivatePlugin } from '../src/config.js';

describe('plugin config & activation guard', () => {
  it('stays dormant when URLs are empty, disabled, CLI is immich-admin, or worker excludes microservices', () => {
    expect(shouldActivatePlugin({}, ['node', '/usr/src/app/server/dist/main.js'])).toBe(false);
    expect(
      shouldActivatePlugin(
        { IMMICH_REMOTE_RENDER_URLS: 'http://r1:3004', IMMICH_REMOTE_RENDER_ENABLED: 'false' },
        ['node', '/usr/src/app/server/dist/main.js'],
      ),
    ).toBe(false);
    expect(
      shouldActivatePlugin(
        { IMMICH_REMOTE_RENDER_URLS: 'http://r1:3004' },
        ['node', '/usr/src/app/server/dist/main.js', 'immich-admin'],
      ),
    ).toBe(false);
    expect(
      shouldActivatePlugin(
        { IMMICH_REMOTE_RENDER_URLS: 'http://r1:3004', IMMICH_WORKERS_INCLUDE: 'api' },
        ['node', '/usr/src/app/server/dist/main.js'],
      ),
    ).toBe(false);
    expect(
      shouldActivatePlugin(
        { IMMICH_REMOTE_RENDER_URLS: 'http://r1:3004', IMMICH_WORKERS_EXCLUDE: 'microservices' },
        ['node', '/usr/src/app/server/dist/main.js'],
      ),
    ).toBe(false);
  });

  it('activates for default or microservices workers and resolves per-domain policy overrides', () => {
    const env = {
      IMMICH_REMOTE_RENDER_URLS: 'http://gpu:3004, http://cpu:3004/',
      IMMICH_REMOTE_RENDER_API_KEY: 'secret',
      IMMICH_REMOTE_RENDER_OFFLINE_POLICY: 'wait',
      IMMICH_REMOTE_RENDER_POLICY_METADATA: 'fallback',
      IMMICH_REMOTE_RENDER_POLICY_THUMBNAIL: 'local',
    };
    expect(shouldActivatePlugin(env, ['node', '/usr/src/app/server/dist/main.js'])).toBe(true);
    expect(
      shouldActivatePlugin(
        { ...env, IMMICH_WORKERS_INCLUDE: 'api,microservices' },
        ['node', '/usr/src/app/server/dist/main.js'],
      ),
    ).toBe(true);
    const cfg = loadPluginConfig(env);
    expect(cfg.urls).toEqual(['http://gpu:3004', 'http://cpu:3004']);
    expect(cfg.apiKey).toBe('secret');
    expect(cfg.policies).toEqual({ video: 'wait', thumbnail: 'local', metadata: 'fallback' });
  });

  it('reads API key from IMMICH_REMOTE_RENDER_API_KEY_FILE when env key is absent', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'irr-cfg-'));
    try {
      const keyFile = path.join(tmp, 'api.key');
      await fs.writeFile(keyFile, 'file-secret-key\n');
      const cfg = loadPluginConfig({
        IMMICH_REMOTE_RENDER_URLS: 'http://gpu:3004',
        IMMICH_REMOTE_RENDER_API_KEY_FILE: keyFile,
      });
      expect(cfg.apiKey).toBe('file-secret-key');
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});
