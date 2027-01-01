import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { loadRendererConfig } from './config.js';
import { createImmichRuntimeExecutor } from './immich-adapter.js';
import { StructuredLogger } from './logger.js';
import { createRendererServer } from './server.js';

export * from './auth.js';
export * from './config.js';
export * from './executor.js';
export * from './immich-adapter.js';
export * from './logger.js';
export * from './path-guard.js';
export * from './semaphore.js';
export * from './server.js';
export * from './sessions.js';
export * from './temp-files.js';

function isDirectCliInvocation(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return fs.realpathSync(entry) === fs.realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}

async function runCli(): Promise<void> {
  const config = loadRendererConfig(process.env);
  const logger = new StructuredLogger(config.logLevel);
  const executor = await createImmichRuntimeExecutor(config.immichServerDist, logger);
  const srv = await createRendererServer({ config, executor, logger });
  await srv.start();

  logger.info('immich-remote-renderer listening', {
    url: srv.baseUrl(),
    immichVersion: executor.immichVersion,
    maxVideoConcurrency: config.maxVideoConcurrency,
    maxImageConcurrency: config.maxImageConcurrency,
    maxMetadataConcurrency: config.maxMetadataConcurrency,
    maxSessions: config.maxSessions,
  });

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info(`Received ${signal}, shutting down`);
    void srv
      .stop()
      .then(() => process.exit(0))
      .catch((err) => {
        logger.error('Shutdown error', { err });
        process.exit(1);
      });
  };

  process.once('SIGINT', () => shutdown('SIGINT'));
  process.once('SIGTERM', () => shutdown('SIGTERM'));
}

if (isDirectCliInvocation()) {
  runCli().catch((err) => {
    const logger = new StructuredLogger('error');
    logger.error('Fatal startup failure', { err });
    process.exit(1);
  });
}
