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
  });
});
