import http from 'node:http';
import https from 'node:https';
import {
  type CapabilitiesResponse,
  CapabilitiesResponseSchema,
  type HealthResponse,
  HealthResponseSchema,
  PROTOCOL_VERSION,
  redactText,
  redactUrl,
} from '@immich-remote-render/protocol';

export interface ProbeResult {
  health: HealthResponse;
  capabilities: CapabilitiesResponse;
}

export interface PluginLogger {
  debug(msg: string, meta?: Record<string, unknown>): void;
  info(msg: string, meta?: Record<string, unknown>): void;
  warn(msg: string, meta?: Record<string, unknown>): void;
  error(msg: string, meta?: Record<string, unknown>): void;
}

export interface HealthMonitorOptions {
  urls: string[];
  healthIntervalMs: number;
  healthTimeoutMs: number;
  failureThreshold: number;
  probeFn?: (url: string, signal: AbortSignal) => Promise<ProbeResult>;
  logger?: PluginLogger;
}

interface RendererState {
  url: string;
  healthy: boolean;
  everHealthy: boolean;
  consecutiveFailures: number;
  capabilities?: CapabilitiesResponse;
  incompatibleReason?: string;
}

interface HealthWaiter {
  resolve: (url: string) => void;
  reject: (err: Error) => void;
  cleanup: () => void;
}

function createAbortError(message = 'Aborted'): Error {
  const err = new Error(message);
  err.name = 'AbortError';
  return err;
}

async function fetchJson(targetUrl: string, signal: AbortSignal): Promise<unknown> {
  const parsed = new URL(targetUrl);
  const client = parsed.protocol === 'https:' ? https : http;

  return new Promise((resolve, reject) => {
    let settled = false;
    const settleResolve = (value: unknown) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };
    const settleReject = (err: Error) => {
      if (settled) return;
      settled = true;
      reject(err);
    };

    const req = client.request(
      parsed,
      {
        method: 'GET',
        signal,
        headers: {
          Accept: 'application/json',
        },
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => {
          chunks.push(chunk);
        });
        res.on('error', (err) => {
          settleReject(err);
        });
        res.on('aborted', () => {
          settleReject(new Error(`Response aborted from ${redactUrl(targetUrl)}`));
        });
        res.on('close', () => {
          if (!res.complete) {
            settleReject(new Error(`Response closed prematurely from ${redactUrl(targetUrl)}`));
          }
        });
        res.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf8');
          const status = res.statusCode ?? 500;
          if (status >= 300) {
            settleReject(new Error(`HTTP ${status} from ${redactUrl(targetUrl)}`));
            return;
          }
          try {
            settleResolve(JSON.parse(body));
          } catch (err) {
            settleReject(new Error(`Invalid JSON from ${redactUrl(targetUrl)}: ${String(err)}`));
          }
        });
      },
    );

    req.on('error', (err) => {
      settleReject(err);
    });
    req.end();
  });
}

async function defaultProbe(baseUrl: string, signal: AbortSignal): Promise<ProbeResult> {
  const [healthRaw, capRaw] = await Promise.all([
    fetchJson(`${baseUrl}/health`, signal),
    fetchJson(`${baseUrl}/capabilities`, signal),
  ]);
  return {
    health: HealthResponseSchema.parse(healthRaw),
    capabilities: CapabilitiesResponseSchema.parse(capRaw),
  };
}

export class HealthMonitor {
  private readonly states = new Map<string, RendererState>();
  private readonly orderedUrls: string[];
  private readonly healthIntervalMs: number;
  private readonly healthTimeoutMs: number;
  private readonly failureThreshold: number;
  private readonly probeFn: (url: string, signal: AbortSignal) => Promise<ProbeResult>;
  private readonly logger?: PluginLogger;
  private readonly waiters = new Set<HealthWaiter>();
  private timer?: NodeJS.Timeout;
  private activeProbeController?: AbortController;
  private inFlightProbe?: Promise<void>;
  private initialProbePromise?: Promise<void>;

  constructor(options: HealthMonitorOptions) {
    this.orderedUrls = [...options.urls];
    this.healthIntervalMs = options.healthIntervalMs;
    this.healthTimeoutMs = options.healthTimeoutMs;
    this.failureThreshold = options.failureThreshold;
    this.probeFn = options.probeFn ?? defaultProbe;
    this.logger = options.logger;

    for (const url of this.orderedUrls) {
      this.states.set(url, {
        url,
        healthy: false,
        everHealthy: false,
        consecutiveFailures: 0,
      });
    }
  }

  start(): void {
    if (this.timer) return;
    if (!this.initialProbePromise) {
      this.initialProbePromise = this.probeAll();
    }
    this.timer = setInterval(() => {
      void this.probeAll();
    }, this.healthIntervalMs);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = undefined;
    }
    this.activeProbeController?.abort();
    this.activeProbeController = undefined;

    for (const waiter of [...this.waiters]) {
      waiter.cleanup();
      waiter.reject(createAbortError('HealthMonitor stopped'));
    }
    this.waiters.clear();
  }

  async whenInitialProbeReady(): Promise<void> {
    if (!this.initialProbePromise) {
      this.initialProbePromise = this.probeAll();
    }
    await this.initialProbePromise;
  }

  async probeAll(): Promise<void> {
    if (this.inFlightProbe) {
      return this.inFlightProbe;
    }

    const controller = new AbortController();
    this.activeProbeController = controller;

    const run = Promise.all(this.orderedUrls.map((url) => this.probeOne(url, controller.signal))).then(() => undefined);
    this.inFlightProbe = run;
    if (!this.initialProbePromise) {
      this.initialProbePromise = run;
    }

    try {
      await run;
    } finally {
      if (this.inFlightProbe === run) {
        this.inFlightProbe = undefined;
      }
      if (this.activeProbeController === controller) {
        this.activeProbeController = undefined;
      }
    }
  }

  private async probeOne(url: string, parentSignal: AbortSignal): Promise<void> {
    const state = this.states.get(url);
    if (!state) return;

    const timeoutSignal = AbortSignal.timeout(this.healthTimeoutMs);
    const signal = AbortSignal.any([parentSignal, timeoutSignal]);

    try {
      const { health, capabilities } = await this.probeFn(url, signal);

      if (health.protocolVersion !== PROTOCOL_VERSION || capabilities.protocolVersion !== PROTOCOL_VERSION) {
        state.healthy = false;
        state.incompatibleReason = `Protocol version mismatch (expected ${PROTOCOL_VERSION}, got health=${health.protocolVersion}, capabilities=${capabilities.protocolVersion})`;
        this.logger?.error(`Renderer ${redactUrl(url)} incompatible: ${state.incompatibleReason}`);
        return;
      }

      if (health.status !== 'ok') {
        this.recordProbeFailure(state, `Unhealthy status: ${health.status}`);
        return;
      }

      const wasHealthy = state.healthy;
      state.healthy = true;
      state.everHealthy = true;
      state.consecutiveFailures = 0;
      state.incompatibleReason = undefined;
      state.capabilities = capabilities;

      if (!wasHealthy) {
        this.logger?.info(`Renderer ${redactUrl(url)} is healthy (Immich ${capabilities.immichVersion})`);
        this.notifyWaiters(url);
      }
    } catch (err) {
      if (parentSignal.aborted) return;
      const msg = err instanceof Error ? redactText(err.message) : String(err);
      this.recordProbeFailure(state, msg);
    }
  }

  private recordProbeFailure(state: RendererState, reason: string): void {
    state.consecutiveFailures += 1;
    if (!state.everHealthy || state.consecutiveFailures >= this.failureThreshold) {
      if (state.healthy) {
        this.logger?.warn(`Renderer ${redactUrl(state.url)} marked unhealthy: ${reason}`);
      }
      state.healthy = false;
    }
  }

  getHealthyRenderers(): string[] {
    const healthy: string[] = [];
    for (const url of this.orderedUrls) {
      const state = this.states.get(url);
      if (state?.healthy) {
        healthy.push(url);
      }
    }
    return healthy;
  }

  getCapabilities(url?: string): CapabilitiesResponse | undefined {
    if (url) {
      return this.states.get(url)?.capabilities;
    }
    for (const healthyUrl of this.getHealthyRenderers()) {
      const cap = this.states.get(healthyUrl)?.capabilities;
      if (cap) return cap;
    }
    return undefined;
  }

  getLastKnownCapabilities(): CapabilitiesResponse | undefined {
    const active = this.getCapabilities();
    if (active) return active;
    for (const url of this.orderedUrls) {
      const cap = this.states.get(url)?.capabilities;
      if (cap) return cap;
    }
    return undefined;
  }

  markFailure(url: string, immediate = false): void {
    const state = this.states.get(url);
    if (!state) return;

    state.consecutiveFailures += 1;
    if (immediate || state.consecutiveFailures >= this.failureThreshold) {
      if (state.healthy) {
        this.logger?.warn(`Circuit breaker tripped for ${redactUrl(url)} (failures=${state.consecutiveFailures}, immediate=${immediate})`);
      }
      state.healthy = false;
    }
  }

  markSuccess(url: string): void {
    const state = this.states.get(url);
    if (!state) return;
    const wasHealthy = state.healthy;
    state.consecutiveFailures = 0;
    state.healthy = true;
    state.everHealthy = true;
    if (!wasHealthy) {
      this.notifyWaiters(url);
    }
  }

  waitForHealthy(signal: AbortSignal, timeoutMs: number): Promise<string> {
    const existing = this.getHealthyRenderers()[0];
    if (existing) {
      return Promise.resolve(existing);
    }
    if (signal.aborted) {
      return Promise.reject(createAbortError('Aborted while waiting for healthy renderer'));
    }

    return new Promise<string>((resolve, reject) => {
      let timer: NodeJS.Timeout | undefined;

      const onAbort = () => {
        waiter.cleanup();
        reject(createAbortError('Aborted while waiting for healthy renderer'));
      };

      const waiter: HealthWaiter = {
        resolve,
        reject,
        cleanup: () => {
          this.waiters.delete(waiter);
          signal.removeEventListener('abort', onAbort);
          if (timer) {
            clearTimeout(timer);
            timer = undefined;
          }
        },
      };

      this.waiters.add(waiter);
      signal.addEventListener('abort', onAbort, { once: true });

      if (timeoutMs > 0) {
        timer = setTimeout(() => {
          waiter.cleanup();
          reject(new Error(`Timed out after ${timeoutMs}ms waiting for a healthy renderer`));
        }, timeoutMs);
        timer.unref();
      }
    });
  }

  private notifyWaiters(url: string): void {
    for (const waiter of [...this.waiters]) {
      waiter.cleanup();
      waiter.resolve(url);
    }
  }
}
