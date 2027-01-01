import { BroadcastChannel } from 'node:worker_threads';
import { loadPluginConfig } from './config.js';
import {
  PluginRuntime,
  patchMediaRepository,
  patchMetadataRepository,
  patchStorageCore,
} from './proxies.js';

const RUNTIME_SYMBOL = Symbol.for('immich-remote-render.PluginRuntime');
const SHUTDOWN_CHANNEL_SYMBOL = Symbol.for('immich-remote-render.ShutdownChannel');
const SHUTDOWN_CHANNEL = 'immich-remote-render:shutdown';

type GlobalWithRuntime = typeof globalThis & {
  [RUNTIME_SYMBOL]?: PluginRuntime;
  [SHUTDOWN_CHANNEL_SYMBOL]?: BroadcastChannel;
};

type PatchTarget = {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  new (...args: any[]): any;
  prototype: Record<string, unknown>;
};

function ensureShutdownListener(): void {
  const g = globalThis as GlobalWithRuntime;
  if (g[SHUTDOWN_CHANNEL_SYMBOL]) return;

  const channel = new BroadcastChannel(SHUTDOWN_CHANNEL);
  channel.unref();
  channel.onmessage = (event: { data?: unknown }) => {
    if (event.data === 'shutdown') {
      shutdownPluginRuntime();
    }
  };
  g[SHUTDOWN_CHANNEL_SYMBOL] = channel;
}

export function getOrCreatePluginRuntime(): PluginRuntime {
  ensureShutdownListener();
  const g = globalThis as GlobalWithRuntime;
  if (!g[RUNTIME_SYMBOL]) {
    const config = loadPluginConfig(process.env, process.argv);
    const runtime = new PluginRuntime(config);
    g[RUNTIME_SYMBOL] = runtime;
    void runtime.start().catch(() => {
      // Initial health probe failures are handled by HealthMonitor state.
    });
  }
  return g[RUNTIME_SYMBOL];
}

export function shutdownPluginRuntime(): void {
  const g = globalThis as GlobalWithRuntime;
  const runtime = g[RUNTIME_SYMBOL];
  if (runtime) {
    runtime.stop();
  }
  const channel = g[SHUTDOWN_CHANNEL_SYMBOL];
  if (channel) {
    channel.close();
    delete g[SHUTDOWN_CHANNEL_SYMBOL];
  }
}

export function __irrPatchMediaRepository(target: PatchTarget): boolean {
  return patchMediaRepository(target, getOrCreatePluginRuntime());
}

export function __irrPatchMetadataRepository(target: PatchTarget): boolean {
  return patchMetadataRepository(target, getOrCreatePluginRuntime());
}

export function __irrPatchStorageCore(target: PatchTarget): boolean {
  return patchStorageCore(target, getOrCreatePluginRuntime());
}
