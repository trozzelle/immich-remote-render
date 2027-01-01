import { register } from 'node:module';
import { BroadcastChannel, isMainThread } from 'node:worker_threads';
import { shouldActivatePlugin } from './config.js';

const REGISTERED_SYMBOL = Symbol.for('immich-remote-render.Registered');
const SHUTDOWN_CHANNEL = 'immich-remote-render:shutdown';

type GlobalWithRegistered = typeof globalThis & {
  [REGISTERED_SYMBOL]?: boolean;
};

if (shouldActivatePlugin(process.env, process.argv)) {
  const g = globalThis as GlobalWithRegistered;
  if (!g[REGISTERED_SYMBOL]) {
    g[REGISTERED_SYMBOL] = true;

    if (isMainThread) {
      const channel = new BroadcastChannel(SHUTDOWN_CHANNEL);
      channel.unref();

      const broadcastShutdown = () => {
        try {
          channel.postMessage('shutdown');
        } catch {
          // Channel may already be closed during process teardown.
        }
      };

      process.once('beforeExit', broadcastShutdown);

      for (const sig of ['SIGINT', 'SIGTERM'] as const) {
        process.once(sig, () => {
          broadcastShutdown();
          // Preserve default Node/OS signal termination when no other handler is installed.
          if (process.listenerCount(sig) === 0) {
            process.kill(process.pid, sig);
          }
        });
      }
    }

    const loaderUrl = new URL('./loader.mjs', import.meta.url);
    register(loaderUrl.href, import.meta.url);
  }
}
