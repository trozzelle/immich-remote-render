import { loadPluginConfig } from './config.js';
import {
  PluginRuntime,
  patchMediaRepository,
  patchMetadataRepository,
  patchStorageCore,
} from './proxies.js';

const RUNTIME_SYMBOL = Symbol.for('immich-remote-render.PluginRuntime');

type GlobalWithRuntime = typeof globalThis & {
  [RUNTIME_SYMBOL]?: PluginRuntime;
};

type PatchTarget = {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  new (...args: any[]): any;
  prototype: Record<string, unknown>;
};

export function getOrCreatePluginRuntime(): PluginRuntime {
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
