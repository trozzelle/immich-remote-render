import { register } from 'node:module';
import { shouldActivatePlugin } from './config.js';
import { getOrCreatePluginRuntime, shutdownPluginRuntime } from './runtime-hook.js';

const REGISTERED_SYMBOL = Symbol.for('immich-remote-render.Registered');

type GlobalWithRegistered = typeof globalThis & {
  [REGISTERED_SYMBOL]?: boolean;
};

if (shouldActivatePlugin(process.env, process.argv)) {
  const g = globalThis as GlobalWithRegistered;
  if (!g[REGISTERED_SYMBOL]) {
    g[REGISTERED_SYMBOL] = true;
    getOrCreatePluginRuntime();

    const onSignal = () => {
      shutdownPluginRuntime();
    };
    process.once('SIGINT', onSignal);
    process.once('SIGTERM', onSignal);

    const loaderUrl = new URL('./loader.mjs', import.meta.url);
    register(loaderUrl.href, import.meta.url);
  }
}
