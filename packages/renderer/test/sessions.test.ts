import { describe, expect, it, vi } from 'vitest';
import { RendererBusyError } from '@immich-remote-render/protocol';
import { SessionRegistry } from '../src/sessions.js';

describe('SessionRegistry', () => {
  it('evicts expired sessions via TTL, enforces maxSessions, and closes all on disposeAll', async () => {
    const close1 = vi.fn();
    const close2 = vi.fn();
    const reg = new SessionRegistry({ maxSessions: 1, ttlMs: 40, sweepIntervalMs: 15 });
    const s1 = reg.create({ close: close1 });
    expect(() => reg.create({ close: close2 })).toThrow(RendererBusyError);
    await new Promise((r) => setTimeout(r, 90));
    expect(close1).toHaveBeenCalledTimes(1);
    expect(reg.get(s1.sessionId)).toBeUndefined();

    const s2 = reg.create({ close: close2 });
    expect(reg.get(s2.sessionId)).toBeDefined();
    expect(reg.delete(s2.sessionId)).toBe(true);
    expect(reg.delete(s2.sessionId)).toBe(false);
    expect(close2).toHaveBeenCalledTimes(1);

    const close3 = vi.fn();
    reg.create({ close: close3 });
    reg.disposeAll();
    expect(close3).toHaveBeenCalledTimes(1);
    expect(reg.stats()).toEqual({ active: 0, max: 1 });
  });

  it('defers bitmap.close() across concurrent delete and TTL sweep until all acquired leases release', async () => {
    const closeDeleted = vi.fn();
    const closeExpired = vi.fn();
    const reg = new SessionRegistry({ maxSessions: 2, ttlMs: 40, sweepIntervalMs: 15 });

    // 1. Concurrent delete while two leases are held
    const s1 = reg.create({ close: closeDeleted });
    const lease1a = reg.acquire(s1.sessionId);
    const lease1b = reg.acquire(s1.sessionId);
    expect(lease1a).toBeDefined();
    expect(lease1b).toBeDefined();

    expect(reg.delete(s1.sessionId)).toBe(true);
    expect(reg.get(s1.sessionId)).toBeUndefined();
    expect(reg.acquire(s1.sessionId)).toBeUndefined();
    expect(closeDeleted).not.toHaveBeenCalled();

    // Idempotent release on lease1a still leaves lease1b active
    lease1a!.release();
    lease1a!.release();
    expect(closeDeleted).not.toHaveBeenCalled();

    lease1b!.release();
    expect(closeDeleted).toHaveBeenCalledTimes(1);

    // 2. Concurrent TTL expiry while a lease is held
    const s2 = reg.create({ close: closeExpired });
    const lease2 = reg.acquire(s2.sessionId);
    expect(lease2).toBeDefined();

    await new Promise((r) => setTimeout(r, 90));
    expect(reg.get(s2.sessionId)).toBeUndefined();
    expect(reg.acquire(s2.sessionId)).toBeUndefined();
    expect(closeExpired).not.toHaveBeenCalled();

    lease2!.release();
    expect(closeExpired).toHaveBeenCalledTimes(1);

    reg.disposeAll();
  });
});
