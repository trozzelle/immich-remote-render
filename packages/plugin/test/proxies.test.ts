import { BroadcastChannel } from 'node:worker_threads';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PROTOCOL_VERSION, type ExifConstructors } from '@immich-remote-render/protocol';
import { loadPluginConfig } from '../src/config.js';
import { PluginRuntime, patchStorageCore } from '../src/proxies.js';
import { getOrCreatePluginRuntime, shutdownPluginRuntime } from '../src/runtime-hook.js';

const silentLogger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

describe('PluginRuntime and StorageCore proxies', () => {
  afterEach(() => {
    shutdownPluginRuntime();
    const g = globalThis as Record<symbol, unknown>;
    delete g[Symbol.for('immich-remote-render.PluginRuntime')];
    delete g[Symbol.for('immich-remote-render.ShutdownChannel')];
  });

  it('returns live dynamic dri/mali getters on StorageCore.getVideoInterfaces() across offline/online transitions', async () => {
    const config = loadPluginConfig({
      IMMICH_REMOTE_RENDER_URLS: 'http://r1:3004',
      IMMICH_REMOTE_RENDER_OFFLINE_POLICY: 'fallback',
      IMMICH_REMOTE_RENDER_HEALTH_TIMEOUT_MS: '200',
    });
    const runtime = new PluginRuntime({ config, logger: silentLogger });

    vi.spyOn(runtime.health, 'whenInitialProbeReady').mockResolvedValue(undefined);

    class FakeStorageCore {
      async getVideoInterfaces() {
        return { dri: ['/dev/dri/local'], mali: false };
      }
    }

    expect(patchStorageCore(FakeStorageCore, runtime)).toBe(true);
    const core = new FakeStorageCore();
    const interfaces = await core.getVideoInterfaces();

    // Initially offline -> falls back to local.
    expect(interfaces.dri).toEqual(['/dev/dri/local']);
    expect(interfaces.mali).toBe(false);
    expect(Object.keys(interfaces).sort()).toEqual(['dri', 'mali']);

    // Simulate renderer coming online with capabilities.
    const stateMap = (runtime.health as unknown as {
      states: Map<string, { healthy: boolean; everHealthy: boolean; consecutiveFailures: number; capabilities?: unknown }>;
    }).states;
    const state = stateMap.get('http://r1:3004')!;
    state.healthy = true;
    state.everHealthy = true;
    state.consecutiveFailures = 0;
    state.capabilities = {
      immichVersion: '4.0.1',
      protocolVersion: PROTOCOL_VERSION,
      videoInterfaces: { dri: ['/dev/dri/renderD128'], mali: true },
      allowedRoots: [],
      allowedWriteRoots: [],
      limits: {
        maxVideoConcurrency: 2,
        maxImageConcurrency: 4,
        maxMetadataConcurrency: 4,
        maxSessions: 64,
      },
    };

    // Existing object held by MediaService immediately reflects recovered renderer hardware!
    expect(interfaces.dri).toEqual(['/dev/dri/renderD128']);
    expect(interfaces.mali).toBe(true);

    // Renderer trips unhealthy -> reverts to local fallback.
    runtime.health.markFailure('http://r1:3004', true);
    expect(interfaces.dri).toEqual(['/dev/dri/local']);
    expect(interfaces.mali).toBe(false);
  });

  it('deduplicates concurrent resolveExifConstructors() calls onto one in-flight promise', async () => {
    const config = loadPluginConfig({
      IMMICH_REMOTE_RENDER_URLS: 'http://r1:3004',
    });
    const runtime = new PluginRuntime(config);

    let resolveLoader!: (ctors: ExifConstructors | undefined) => void;
    const loaderSpy = vi
      .spyOn(
        runtime as unknown as { loadExifConstructors: () => Promise<ExifConstructors | undefined> },
        'loadExifConstructors',
      )
      .mockImplementation(
        () =>
          new Promise<ExifConstructors | undefined>((resolve) => {
            resolveLoader = resolve;
          }),
      );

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

    const p1 = runtime.resolveExifConstructors();
    const p2 = runtime.resolveExifConstructors();

    expect(loaderSpy).toHaveBeenCalledTimes(1);

    const expected: ExifConstructors = {
      ExifDateTime: FakeExifDateTime as ExifConstructors['ExifDateTime'],
    };
    resolveLoader(expected);

    const [r1, r2] = await Promise.all([p1, p2]);
    expect(r1).toBe(expected);
    expect(r2).toBe(expected);
  });

  it('shuts down runtime-hook when shutdown is broadcast over BroadcastChannel', async () => {
    const prevUrls = process.env.IMMICH_REMOTE_RENDER_URLS;
    process.env.IMMICH_REMOTE_RENDER_URLS = 'http://127.0.0.1:1';
    try {
      const runtime = getOrCreatePluginRuntime();
      expect(runtime.shutdownController.signal.aborted).toBe(false);

      const sender = new BroadcastChannel('immich-remote-render:shutdown');
      sender.unref();
      sender.postMessage('shutdown');

      await new Promise((resolve) => setTimeout(resolve, 25));
      sender.close();
      expect(runtime.shutdownController.signal.aborted).toBe(true);
    } finally {
      if (prevUrls === undefined) {
        delete process.env.IMMICH_REMOTE_RENDER_URLS;
      } else {
        process.env.IMMICH_REMOTE_RENDER_URLS = prevUrls;
      }
    }
  });
});
