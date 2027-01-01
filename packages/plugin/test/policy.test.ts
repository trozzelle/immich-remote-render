import { describe, expect, it, vi } from 'vitest';
import {
  MediaExecutionError,
  RendererBusyError,
  RendererUnavailableError,
} from '@immich-remote-render/protocol';
import { PolicyGate } from '../src/policy.js';

describe('PolicyGate', () => {
  it('runs local immediately for local policy', async () => {
    const remote = vi.fn();
    const local = vi.fn().mockResolvedValue('local-ok');
    const gate = new PolicyGate({
      policies: { video: 'wait', thumbnail: 'fallback', metadata: 'local' },
      waitTimeoutMs: 500,
      shutdownSignal: new AbortController().signal,
      health: {
        getHealthyRenderers: () => ['http://r1:3004'],
        markFailure: vi.fn(),
        markSuccess: vi.fn(),
        waitForHealthy: vi.fn(),
      },
    });
    expect(await gate.execute('metadata', remote, local)).toBe('local-ok');
    expect(remote).not.toHaveBeenCalled();
  });

  it('spills over on 503 BUSY and never trips breaker on 422 MEDIA_ERROR', async () => {
    const markFailure = vi.fn();
    const gate = new PolicyGate({
      policies: { video: 'fallback', thumbnail: 'fallback', metadata: 'fallback' },
      waitTimeoutMs: 500,
      shutdownSignal: new AbortController().signal,
      health: {
        getHealthyRenderers: () => ['http://r1:3004', 'http://r2:3004'],
        markFailure,
        markSuccess: vi.fn(),
        waitForHealthy: vi.fn(),
      },
    });

    const out = await gate.execute(
      'video',
      async (url) => {
        if (url === 'http://r1:3004') throw new RendererBusyError('busy', 100);
        return 'from-r2';
      },
      async () => 'local',
    );
    expect(out).toBe('from-r2');
    expect(markFailure).not.toHaveBeenCalled();

    await expect(
      gate.execute(
        'video',
        async () => {
          throw new MediaExecutionError('bad codec');
        },
        async () => 'local',
      ),
    ).rejects.toThrow('bad codec');
    expect(markFailure).not.toHaveBeenCalled();
  });

  it('falls back locally when all renderers fail under fallback policy', async () => {
    const markFailure = vi.fn();
    const gate = new PolicyGate({
      policies: { video: 'fallback', thumbnail: 'fallback', metadata: 'fallback' },
      waitTimeoutMs: 500,
      shutdownSignal: new AbortController().signal,
      health: {
        getHealthyRenderers: () => ['http://r1:3004'],
        markFailure,
        markSuccess: vi.fn(),
        waitForHealthy: vi.fn(),
      },
    });

    const res = await gate.execute(
      'thumbnail',
      async () => {
        throw new RendererUnavailableError('ECONNREFUSED');
      },
      async () => 'local-fallback',
    );
    expect(res).toBe('local-fallback');
    expect(markFailure).toHaveBeenCalledWith('http://r1:3004', true);
  });

  it('recognizes cross-bundle branded errors without relying on instanceof', async () => {
    const markFailure = vi.fn();
    const gate = new PolicyGate({
      policies: { video: 'fallback', thumbnail: 'fallback', metadata: 'fallback' },
      waitTimeoutMs: 500,
      shutdownSignal: new AbortController().signal,
      health: {
        getHealthyRenderers: () => ['http://r1:3004', 'http://r2:3004'],
        markFailure,
        markSuccess: vi.fn(),
        waitForHealthy: vi.fn(),
      },
    });

    const crossBundleMediaErr = Object.assign(new Error('bad frame'), {
      [Symbol.for('immich-remote-render.Error.MediaExecution')]: true,
      code: 'MEDIA_ERROR',
    });
    await expect(
      gate.execute('video', async () => {
        throw crossBundleMediaErr;
      }, async () => 'local'),
    ).rejects.toThrow('bad frame');
    expect(markFailure).not.toHaveBeenCalled();

    const crossBundleBusyErr = Object.assign(new Error('busy'), {
      [Symbol.for('immich-remote-render.Error.RendererBusy')]: true,
      code: 'RENDERER_BUSY',
      retryAfterMs: 50,
    });
    const out = await gate.execute(
      'video',
      async (url) => {
        if (url === 'http://r1:3004') throw crossBundleBusyErr;
        return 'ok-r2';
      },
      async () => 'local',
    );
    expect(out).toBe('ok-r2');
    expect(markFailure).not.toHaveBeenCalled();
  });
});
