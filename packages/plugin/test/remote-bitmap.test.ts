import { describe, expect, it, vi } from 'vitest';
import { RemoteBitmap } from '../src/remote-bitmap.js';

describe('RemoteBitmap', () => {
  it('deduplicates concurrent lazy local fallback decodes and closes on Symbol.dispose', async () => {
    const closeLocal = vi.fn();
    const decodeLocal = vi.fn().mockResolvedValue({ close: closeLocal, [Symbol.dispose]: closeLocal });
    const closeRemote = vi.fn().mockResolvedValue(undefined);

    const bmp = new RemoteBitmap({
      sessionId: 'sess-1',
      rendererUrl: 'http://r1:3004',
      fallbackInput: '/tmp/a.jpg',
      fallbackOptions: { size: 1440 },
      closeRemote,
    });

    const [a, b] = await Promise.all([bmp.getOrDecodeLocal(decodeLocal), bmp.getOrDecodeLocal(decodeLocal)]);
    expect(a).toBe(b);
    expect(decodeLocal).toHaveBeenCalledTimes(1);

    bmp[Symbol.dispose]();
    expect(closeLocal).toHaveBeenCalledTimes(1);
    expect(closeRemote).toHaveBeenCalledWith('http://r1:3004', 'sess-1');
  });

  it('deduplicates concurrent remote session re-opens on mid-session disconnect', async () => {
    const closeRemote = vi.fn().mockResolvedValue(undefined);
    const reopenFn = vi.fn().mockResolvedValue({
      sessionId: 'sess-2',
      rendererUrl: 'http://r2:3004',
    });

    const bmp = new RemoteBitmap({
      sessionId: 'sess-1',
      rendererUrl: 'http://r1:3004',
      fallbackInput: '/tmp/a.jpg',
      closeRemote,
    });

    const [h1, h2] = await Promise.all([
      bmp.getOrReopenRemote('sess-1', reopenFn),
      bmp.getOrReopenRemote('sess-1', reopenFn),
    ]);
    expect(h1).toEqual({ sessionId: 'sess-2', rendererUrl: 'http://r2:3004' });
    expect(h2).toEqual({ sessionId: 'sess-2', rendererUrl: 'http://r2:3004' });
    expect(reopenFn).toHaveBeenCalledTimes(1);

    // Subsequent caller with stale sessionId reuses already-reopened session without calling reopenFn again.
    const h3 = await bmp.getOrReopenRemote('sess-1', reopenFn);
    expect(h3).toEqual({ sessionId: 'sess-2', rendererUrl: 'http://r2:3004' });
    expect(reopenFn).toHaveBeenCalledTimes(1);
    // Superseded session was closed on the old renderer.
    expect(closeRemote).toHaveBeenCalledWith('http://r1:3004', 'sess-1');
  });

  it('rejects getOrDecodeLocal and getOrReopenRemote after close() and cleans up in-flight reopen', async () => {
    const closeRemote = vi.fn().mockResolvedValue(undefined);
    const bmp = new RemoteBitmap({
      sessionId: 'sess-1',
      rendererUrl: 'http://r1:3004',
      fallbackInput: '/tmp/a.jpg',
      closeRemote,
    });

    bmp.close();
    await expect(bmp.getOrDecodeLocal(async () => ({ close() {} }))).rejects.toThrow('closed');
    await expect(bmp.getOrReopenRemote('sess-1', async () => ({ sessionId: 'sess-2', rendererUrl: 'http://r2:3004' }))).rejects.toThrow('closed');

    // In-flight reopen cancelled by close() must close the newly opened session and reject.
    const closeRemote2 = vi.fn().mockResolvedValue(undefined);
    let resolveReopen!: (handle: { sessionId: string; rendererUrl: string }) => void;
    const bmp2 = new RemoteBitmap({
      sessionId: 'sess-old',
      rendererUrl: 'http://r1:3004',
      fallbackInput: '/tmp/b.jpg',
      closeRemote: closeRemote2,
    });

    const reopenPromise = bmp2.getOrReopenRemote(
      'sess-old',
      () =>
        new Promise((resolve) => {
          resolveReopen = resolve;
        }),
    );

    bmp2.close();
    resolveReopen({ sessionId: 'sess-new', rendererUrl: 'http://r2:3004' });

    await expect(reopenPromise).rejects.toThrow('closed');
    expect(closeRemote2).toHaveBeenCalledWith('http://r1:3004', 'sess-old');
    expect(closeRemote2).toHaveBeenCalledWith('http://r2:3004', 'sess-new');
  });
});
