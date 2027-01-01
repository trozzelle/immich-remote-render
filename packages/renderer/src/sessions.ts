import crypto from 'node:crypto';
import { RendererBusyError } from '@immich-remote-render/protocol';

export interface SessionRegistryOptions {
  maxSessions: number;
  ttlMs: number;
  sweepIntervalMs?: number;
}

export interface SessionLease<T> {
  bitmap: T;
  release(): void;
}

interface SessionEntry<T> {
  value: T;
  expiresAtMs: number;
  inUse: number;
  pendingDispose: boolean;
  disposed: boolean;
}

export class SessionRegistry<T extends { close(): void }> {
  private readonly sessions = new Map<string, SessionEntry<T>>();
  private readonly maxSessions: number;
  private readonly ttlMs: number;
  private sweepTimer: NodeJS.Timeout | undefined;

  constructor(options: SessionRegistryOptions) {
    this.maxSessions = options.maxSessions;
    this.ttlMs = options.ttlMs;
    const intervalMs = options.sweepIntervalMs ?? Math.max(1000, Math.min(30_000, Math.floor(options.ttlMs / 2)));
    this.sweepTimer = setInterval(() => this.sweepExpired(), intervalMs);
    this.sweepTimer.unref();
  }

  create(bitmap: T): { sessionId: string; expiresAt: string } {
    this.sweepExpired();
    if (this.sessions.size >= this.maxSessions) {
      throw new RendererBusyError(`Maximum active image sessions (${this.maxSessions}) reached`, 1000);
    }

    const sessionId = crypto.randomUUID();
    const expiresAtMs = Date.now() + this.ttlMs;
    this.sessions.set(sessionId, {
      value: bitmap,
      expiresAtMs,
      inUse: 0,
      pendingDispose: false,
      disposed: false,
    });
    return {
      sessionId,
      expiresAt: new Date(expiresAtMs).toISOString(),
    };
  }

  get(sessionId: string): T | undefined {
    const entry = this.sessions.get(sessionId);
    if (!entry || entry.pendingDispose) return undefined;

    const now = Date.now();
    if (entry.expiresAtMs <= now) {
      this.evictEntry(sessionId, entry);
      return undefined;
    }

    entry.expiresAtMs = now + this.ttlMs;
    return entry.value;
  }

  acquire(sessionId: string): SessionLease<T> | undefined {
    const entry = this.sessions.get(sessionId);
    if (!entry || entry.pendingDispose) return undefined;

    const now = Date.now();
    if (entry.expiresAtMs <= now) {
      this.evictEntry(sessionId, entry);
      return undefined;
    }

    entry.expiresAtMs = now + this.ttlMs;
    entry.inUse += 1;

    let released = false;
    return {
      bitmap: entry.value,
      release: () => {
        if (released) return;
        released = true;
        entry.inUse = Math.max(0, entry.inUse - 1);
        if (entry.inUse === 0 && entry.pendingDispose) {
          this.closeEntry(entry);
        }
      },
    };
  }

  delete(sessionId: string): boolean {
    const entry = this.sessions.get(sessionId);
    if (!entry) return false;
    this.evictEntry(sessionId, entry);
    return true;
  }

  disposeAll(): void {
    if (this.sweepTimer) {
      clearInterval(this.sweepTimer);
      this.sweepTimer = undefined;
    }
    for (const [id, entry] of this.sessions.entries()) {
      this.evictEntry(id, entry);
    }
  }

  stats(): { active: number; max: number } {
    return {
      active: this.sessions.size,
      max: this.maxSessions,
    };
  }

  private sweepExpired(): void {
    const now = Date.now();
    for (const [id, entry] of this.sessions.entries()) {
      if (entry.expiresAtMs <= now) {
        this.evictEntry(id, entry);
      }
    }
  }

  private evictEntry(id: string, entry: SessionEntry<T>): void {
    this.sessions.delete(id);
    if (entry.inUse > 0) {
      entry.pendingDispose = true;
      return;
    }
    this.closeEntry(entry);
  }

  private closeEntry(entry: SessionEntry<T>): void {
    if (entry.disposed) return;
    entry.disposed = true;
    try {
      entry.value.close();
    } catch {
      // Ignore disposal errors.
    }
  }
}
