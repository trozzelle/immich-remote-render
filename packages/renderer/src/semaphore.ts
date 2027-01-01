import { RendererBusyError } from '@immich-remote-render/protocol';

interface QueuedWaiter {
  resolve: (release: () => void) => void;
  reject: (err: unknown) => void;
  cleanup: () => void;
}

export class DomainSemaphore {
  private active = 0;
  private readonly queue: QueuedWaiter[] = [];

  constructor(
    private readonly maxConcurrency: number,
    private readonly maxQueued: number,
  ) {
    if (maxConcurrency < 1) {
      throw new Error(`maxConcurrency must be >= 1, got ${maxConcurrency}`);
    }
    if (maxQueued < 0) {
      throw new Error(`maxQueued must be >= 0, got ${maxQueued}`);
    }
  }

  acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) {
      return Promise.reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
    }

    if (this.active < this.maxConcurrency) {
      this.active += 1;
      return Promise.resolve(this.createReleaser());
    }

    if (this.queue.length >= this.maxQueued) {
      return Promise.reject(new RendererBusyError('Renderer domain concurrency queue is full', 1000));
    }

    return new Promise<() => void>((resolve, reject) => {
      const waiter: QueuedWaiter = {
        resolve,
        reject,
        cleanup: () => {},
      };

      if (signal) {
        const onAbort = () => {
          const idx = this.queue.indexOf(waiter);
          if (idx !== -1) {
            this.queue.splice(idx, 1);
          }
          waiter.cleanup();
          reject(signal.reason ?? new DOMException('Aborted', 'AbortError'));
        };
        signal.addEventListener('abort', onAbort, { once: true });
        waiter.cleanup = () => signal.removeEventListener('abort', onAbort);
      }

      this.queue.push(waiter);
    });
  }

  stats(): { active: number; queued: number; max: number } {
    return {
      active: this.active,
      queued: this.queue.length,
      max: this.maxConcurrency,
    };
  }

  private createReleaser(): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.releaseOne();
    };
  }

  private releaseOne(): void {
    this.active = Math.max(0, this.active - 1);
    while (this.queue.length > 0 && this.active < this.maxConcurrency) {
      const next = this.queue.shift()!;
      next.cleanup();
      this.active += 1;
      next.resolve(this.createReleaser());
    }
  }
}
