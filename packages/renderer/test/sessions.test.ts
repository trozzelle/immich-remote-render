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
});
