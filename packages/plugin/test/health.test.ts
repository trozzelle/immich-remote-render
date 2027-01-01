import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { PROTOCOL_VERSION } from '@immich-remote-render/protocol';
import { HealthMonitor } from '../src/health.js';

function okProbeResult(protocolVersion: number = PROTOCOL_VERSION) {
  return {
    health: {
      status: 'ok' as const,
      protocolVersion,
      immichVersion: '4.0.1',
      uptimeSec: 1,
      slots: {
        video: { active: 0, queued: 0, max: 2 },
        thumbnail: { active: 0, queued: 0, max: 4 },
        metadata: { active: 0, queued: 0, max: 4 },
      },
      sessions: { active: 0, max: 64 },
    },
    capabilities: {
      immichVersion: '4.0.1',
      protocolVersion,
      videoInterfaces: { dri: ['/dev/dri/renderD128'], mali: false },
      allowedRoots: [],
      allowedWriteRoots: [],
      limits: {
        maxVideoConcurrency: 2,
        maxImageConcurrency: 4,
        maxMetadataConcurrency: 4,
        maxSessions: 64,
      },
    },
  };
}

describe('HealthMonitor', () => {
  it('trips circuit breaker after threshold failures and wakes waiters on recovery', async () => {
    let online = false;
    const monitor = new HealthMonitor({
      urls: ['http://r1:3004'],
      healthIntervalMs: 25,
      healthTimeoutMs: 500,
      failureThreshold: 2,
      probeFn: async () => {
        if (!online) throw new Error('ECONNREFUSED');
        return okProbeResult();
      },
    });

    await monitor.probeAll();
    expect(monitor.getHealthyRenderers()).toEqual([]);

    const ac = new AbortController();
    monitor.start();
    const waitPromise = monitor.waitForHealthy(ac.signal, 2000);
    setTimeout(() => {
      online = true;
    }, 60);

    const recovered = await waitPromise;
    expect(recovered).toBe('http://r1:3004');
    expect(monitor.getCapabilities('http://r1:3004')?.videoInterfaces.dri).toEqual(['/dev/dri/renderD128']);

    // Failure threshold requires 2 non-immediate failures before tripping.
    monitor.markFailure('http://r1:3004', false);
    expect(monitor.getHealthyRenderers()).toEqual(['http://r1:3004']);
    monitor.markFailure('http://r1:3004', false);
    expect(monitor.getHealthyRenderers()).toEqual([]);

    monitor.stop();
  });

  it('rejects renderers with mismatched protocolVersion', async () => {
    const monitor = new HealthMonitor({
      urls: ['http://r1:3004'],
      healthIntervalMs: 1000,
      healthTimeoutMs: 500,
      failureThreshold: 2,
      probeFn: async () => okProbeResult(PROTOCOL_VERSION + 99),
    });

    await monitor.probeAll();
    expect(monitor.getHealthyRenderers()).toEqual([]);
  });

  it('settles probeAll promptly when a server drops the HTTP response mid-stream or returns 3xx', async () => {
    let mode: 'drop' | 'redirect' = 'drop';
    const server = http.createServer((_req, res) => {
      if (mode === 'redirect') {
        res.writeHead(302, { Location: 'http://127.0.0.1/other', Connection: 'close' });
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.write('{"status":');
      res.socket?.destroy();
    });

    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;

    try {
      const monitor = new HealthMonitor({
        urls: [`http://127.0.0.1:${port}`],
        healthIntervalMs: 1000,
        healthTimeoutMs: 5000,
        failureThreshold: 1,
      });

      // If close/aborted without res.end() hung, probeAll would wait 5000ms instead of settling immediately.
      const startDrop = Date.now();
      await monitor.probeAll();
      expect(Date.now() - startDrop).toBeLessThan(1500);
      expect(monitor.getHealthyRenderers()).toEqual([]);

      mode = 'redirect';
      await monitor.probeAll();
      expect(monitor.getHealthyRenderers()).toEqual([]);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
