import { describe, expect, it } from 'vitest';
import { RendererBusyError } from '@immich-remote-render/protocol';
import { DomainSemaphore } from '../src/semaphore.js';

describe('DomainSemaphore', () => {
  it('enforces max concurrency, queues up to maxQueued, and rejects overflow with RendererBusyError', async () => {
    const sem = new DomainSemaphore(1, 1);
    const release1 = await sem.acquire();
    const p2 = sem.acquire();
    await expect(sem.acquire()).rejects.toBeInstanceOf(RendererBusyError);
    expect(sem.stats()).toEqual({ active: 1, queued: 1, max: 1 });
    release1();
    release1(); // idempotent
    const release2 = await p2;
    release2();
    expect(sem.stats()).toEqual({ active: 0, queued: 0, max: 1 });
  });

  it('cancels queued waiters via AbortSignal without leaking capacity', async () => {
    const sem = new DomainSemaphore(1, 2);
    const release1 = await sem.acquire();
    const ac = new AbortController();
    const queuedPromise = sem.acquire(ac.signal);
    expect(sem.stats()).toEqual({ active: 1, queued: 1, max: 1 });
    ac.abort(new Error('cancelled'));
    await expect(queuedPromise).rejects.toThrow('cancelled');
    expect(sem.stats()).toEqual({ active: 1, queued: 0, max: 1 });
    release1();
    expect(sem.stats()).toEqual({ active: 0, queued: 0, max: 1 });
  });
});
