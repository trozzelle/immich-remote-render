import {
  type JobDomain,
  type OfflinePolicy,
  RendererUnavailableError,
  isMediaExecutionError,
  isRendererAuthError,
  isRendererBusyError,
  isRendererUnavailableError,
} from '@immich-remote-render/protocol';
import type { PluginLogger } from './health.js';

export interface HealthMonitorLike {
  getHealthyRenderers(): string[];
  markFailure(url: string, immediate?: boolean): void;
  markSuccess(url: string): void;
  waitForHealthy(signal: AbortSignal, timeoutMs: number): Promise<string>;
}

export interface PolicyGateOptions {
  policies: Record<JobDomain, OfflinePolicy>;
  waitTimeoutMs: number;
  shutdownSignal: AbortSignal;
  health: HealthMonitorLike;
  logger?: PluginLogger;
}

function createAbortError(message = 'Aborted'): Error {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

function sleepWithSignal(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(createAbortError('Aborted during busy backoff'));
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref();

    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError('Aborted during busy backoff'));
    };

    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function isImmediateConnectionError(err: RendererUnavailableError): boolean {
  if (err.immediateBreaker) return true;
  return /\b(ECONNREFUSED|EHOSTUNREACH|ENOTFOUND)\b/.test(err.message);
}

export class PolicyGate {
  private readonly policies: Record<JobDomain, OfflinePolicy>;
  private readonly waitTimeoutMs: number;
  private readonly shutdownSignal: AbortSignal;
  private readonly health: HealthMonitorLike;
  private readonly logger?: PluginLogger;

  constructor(options: PolicyGateOptions) {
    this.policies = options.policies;
    this.waitTimeoutMs = options.waitTimeoutMs;
    this.shutdownSignal = options.shutdownSignal;
    this.health = options.health;
    this.logger = options.logger;
  }

  getPolicy(domain: JobDomain): OfflinePolicy {
    return this.policies[domain];
  }

  async execute<T>(
    domain: JobDomain,
    remoteOp: (url: string, attemptSignal: AbortSignal) => Promise<T>,
    localOp: () => Promise<T>,
    deadlineOverrideMs?: number,
  ): Promise<T> {
    const policy = this.policies[domain];
    if (policy === 'local') {
      return localOp();
    }

    const deadline =
      policy !== 'wait'
        ? Number.POSITIVE_INFINITY
        : deadlineOverrideMs !== undefined
          ? deadlineOverrideMs
          : this.waitTimeoutMs > 0
            ? Date.now() + this.waitTimeoutMs
            : Number.POSITIVE_INFINITY;

    let firstAttempt = true;
    while (true) {
      if (this.shutdownSignal.aborted) {
        throw createAbortError('Plugin shutting down');
      }
      if (!firstAttempt && deadline !== Number.POSITIVE_INFINITY && Date.now() >= deadline) {
        throw new RendererUnavailableError(`Timed out waiting for healthy renderer (${domain})`);
      }
      firstAttempt = false;

      const candidates = this.health.getHealthyRenderers();
      let sawBusy = false;
      let minRetryAfterMs = 1000;

      for (const url of candidates) {
        const remainingForAttempt = deadline === Number.POSITIVE_INFINITY ? undefined : deadline - Date.now();
        if (remainingForAttempt !== undefined && remainingForAttempt <= 0) {
          throw new RendererUnavailableError(`Timed out waiting for healthy renderer (${domain})`);
        }
        const attemptSignal =
          remainingForAttempt !== undefined
            ? AbortSignal.any([this.shutdownSignal, AbortSignal.timeout(remainingForAttempt)])
            : this.shutdownSignal;
        try {
          const result = await remoteOp(url, attemptSignal);
          this.health.markSuccess(url);
          return result;
        } catch (err) {
          if (this.shutdownSignal.aborted) {
            throw err;
          }
          if (isMediaExecutionError(err)) {
            // Deterministic media failures must never trip the breaker.
            throw err;
          }
          if (isRendererBusyError(err)) {
            sawBusy = true;
            minRetryAfterMs = Math.min(minRetryAfterMs, err.retryAfterMs);
            continue;
          }
          if (isRendererAuthError(err)) {
            this.health.markFailure(url, true);
            this.logger?.error(`Renderer auth/containment error (${err.statusCode}): ${err.message}`);
            continue;
          }
          if (isRendererUnavailableError(err)) {
            this.health.markFailure(url, isImmediateConnectionError(err));
            continue;
          }
          throw err;
        }
      }

      if (policy === 'fallback') {
        return localOp();
      }

      // Policy is 'wait'
      const remaining = deadline === Number.POSITIVE_INFINITY ? 0 : deadline - Date.now();
      if (deadline !== Number.POSITIVE_INFINITY && remaining <= 0) {
        throw new RendererUnavailableError(`Timed out waiting for healthy renderer (${domain})`);
      }

      if (sawBusy && this.health.getHealthyRenderers().length > 0) {
        const delayMs = deadline === Number.POSITIVE_INFINITY ? minRetryAfterMs : Math.min(minRetryAfterMs, remaining);
        await sleepWithSignal(Math.max(10, delayMs), this.shutdownSignal);
        if (deadline !== Number.POSITIVE_INFINITY && Date.now() >= deadline) {
          throw new RendererUnavailableError(`Timed out waiting for healthy renderer (${domain})`);
        }
        continue;
      }

      await this.health.waitForHealthy(this.shutdownSignal, remaining);
    }
  }
}
