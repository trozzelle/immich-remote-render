import http from 'node:http';
import type { VideoInterfaces } from '@immich-remote-render/protocol';
import { verifyBearerAuth } from './auth.js';
import type { RendererConfig } from './config.js';
import type { BitmapHandle, MediaExecutor } from './executor.js';
import { StructuredLogger } from './logger.js';
import { PathGuard } from './path-guard.js';
import {
  HttpRouteError,
  sendRouteError,
  type MetricsCounters,
  type RouteContext,
} from './routes/common.js';
import { handleExifCopyTagGroup, handleExifEmbeddedImages, handleExifWrite } from './routes/exif.js';
import {
  handleImageMetadata,
  handleImageSessionCreate,
  handleImageSessionDelete,
  handleImageSessionThumbhash,
  handleImageSessionThumbnail,
} from './routes/image.js';
import { handleMetadataExtractBinaryTag, handleMetadataReadTags } from './routes/metadata.js';
import { handleCapabilities, handleHealth, handleMetrics } from './routes/system.js';
import { handleVideoFrame, handleVideoProbe, handleVideoProbePackets, handleVideoTranscode } from './routes/video.js';
import { DomainSemaphore } from './semaphore.js';
import { SessionRegistry } from './sessions.js';
import { TempFileManager } from './temp-files.js';

export interface RendererServerDeps {
  config: RendererConfig;
  executor: MediaExecutor;
  logger?: StructuredLogger;
}

export interface RendererServer {
  readonly server: http.Server;
  start(): Promise<void>;
  stop(): Promise<void>;
  baseUrl(): string;
}

const SESSION_THUMBNAIL_RE = /^\/v1\/image\/sessions\/([^/]+)\/thumbnail$/;
const SESSION_THUMBHASH_RE = /^\/v1\/image\/sessions\/([^/]+)\/thumbhash$/;
const SESSION_ITEM_RE = /^\/v1\/image\/sessions\/([^/]+)$/;

const KNOWN_STATIC_ROUTES = new Set([
  'GET /health',
  'GET /capabilities',
  'GET /metrics',
  'POST /v1/video/transcode',
  'POST /v1/video/frame',
  'POST /v1/video/probe',
  'POST /v1/video/probe-packets',
  'POST /v1/image/sessions',
  'POST /v1/image/metadata',
  'POST /v1/metadata/read-tags',
  'POST /v1/metadata/extract-binary-tag',
  'POST /v1/exif/embedded-images',
  'POST /v1/exif/write',
  'POST /v1/exif/copy-tag-group',
]);

function resolveMetricsRouteKey(method: string, pathname: string): string {
  const candidate = `${method} ${pathname}`;
  if (KNOWN_STATIC_ROUTES.has(candidate)) {
    return candidate;
  }
  if (method === 'POST' && SESSION_THUMBNAIL_RE.test(pathname)) {
    return 'POST /v1/image/sessions/:id/thumbnail';
  }
  if (method === 'POST' && SESSION_THUMBHASH_RE.test(pathname)) {
    return 'POST /v1/image/sessions/:id/thumbhash';
  }
  if (method === 'DELETE' && SESSION_ITEM_RE.test(pathname)) {
    return 'DELETE /v1/image/sessions/:id';
  }
  return 'UNMATCHED';
}

export async function createRendererServer(deps: RendererServerDeps): Promise<RendererServer> {
  const { config, executor } = deps;
  const logger = deps.logger ?? new StructuredLogger(config.logLevel);
  const pathGuard = await PathGuard.create(config.allowedRoots, config.allowedWriteRoots);
  const tempFiles = new TempFileManager(config.tmpDir, config.maxUploadBytes);
  const sessions = new SessionRegistry<BitmapHandle>({
    maxSessions: config.maxSessions,
    ttlMs: config.sessionTtlMs,
  });

  const semaphores = {
    video: new DomainSemaphore(config.maxVideoConcurrency, config.maxQueuedJobs),
    thumbnail: new DomainSemaphore(config.maxImageConcurrency, config.maxQueuedJobs),
    metadata: new DomainSemaphore(config.maxMetadataConcurrency, config.maxQueuedJobs),
  };

  const metrics: MetricsCounters = {
    requestsTotal: 0,
    requestsByRoute: {},
    errorsByStatus: {},
    bytesIn: 0,
    bytesOut: 0,
  };

  let cachedVideoInterfaces: VideoInterfaces | undefined;
  const getVideoInterfaces = async (): Promise<VideoInterfaces> => {
    if (cachedVideoInterfaces) return cachedVideoInterfaces;
    try {
      cachedVideoInterfaces = await executor.getVideoInterfaces();
    } catch {
      cachedVideoInterfaces = { dri: [], mali: false };
    }
    return cachedVideoInterfaces;
  };

  const ctx: RouteContext = {
    config,
    executor,
    pathGuard,
    tempFiles,
    sessions,
    semaphores,
    logger,
    metrics,
    startedAtMs: Date.now(),
    getVideoInterfaces,
  };

  const dispatch = async (req: http.IncomingMessage, res: http.ServerResponse): Promise<void> => {
    const method = (req.method ?? 'GET').toUpperCase();
    const parsedUrl = new URL(req.url ?? '/', 'http://localhost');
    const pathname = parsedUrl.pathname;

    metrics.requestsTotal += 1;
    const routeKey = resolveMetricsRouteKey(method, pathname);
    metrics.requestsByRoute[routeKey] = (metrics.requestsByRoute[routeKey] ?? 0) + 1;

    // Public endpoints
    if (method === 'GET' && pathname === '/health') {
      handleHealth(res, ctx);
      return;
    }
    if (method === 'GET' && pathname === '/capabilities') {
      await handleCapabilities(res, ctx);
      return;
    }

    // Auth guard for /v1/* and /metrics
    if (pathname === '/metrics' || pathname.startsWith('/v1/')) {
      if (!verifyBearerAuth(req.headers.authorization, config.apiKey)) {
        throw new HttpRouteError(401, 'RENDERER_AUTH', 'Unauthorized');
      }
    }

    if (method === 'GET' && pathname === '/metrics') {
      handleMetrics(res, ctx);
      return;
    }

    if (method === 'POST' && pathname === '/v1/video/transcode') {
      await handleVideoTranscode(req, res, ctx);
      return;
    }
    if (method === 'POST' && pathname === '/v1/video/frame') {
      await handleVideoFrame(req, res, ctx);
      return;
    }
    if (method === 'POST' && pathname === '/v1/video/probe') {
      await handleVideoProbe(req, res, ctx);
      return;
    }
    if (method === 'POST' && pathname === '/v1/video/probe-packets') {
      await handleVideoProbePackets(req, res, ctx);
      return;
    }

    if (method === 'POST' && pathname === '/v1/image/sessions') {
      await handleImageSessionCreate(req, res, ctx);
      return;
    }

    const thumbMatch = method === 'POST' ? SESSION_THUMBNAIL_RE.exec(pathname) : null;
    if (thumbMatch?.[1]) {
      await handleImageSessionThumbnail(req, res, ctx, decodeURIComponent(thumbMatch[1]));
      return;
    }

    const hashMatch = method === 'POST' ? SESSION_THUMBHASH_RE.exec(pathname) : null;
    if (hashMatch?.[1]) {
      await handleImageSessionThumbhash(req, res, ctx, decodeURIComponent(hashMatch[1]));
      return;
    }

    const sessionItemMatch = method === 'DELETE' ? SESSION_ITEM_RE.exec(pathname) : null;
    if (sessionItemMatch?.[1]) {
      handleImageSessionDelete(res, ctx, decodeURIComponent(sessionItemMatch[1]));
      return;
    }

    if (method === 'POST' && pathname === '/v1/image/metadata') {
      await handleImageMetadata(req, res, ctx);
      return;
    }
    if (method === 'POST' && pathname === '/v1/metadata/read-tags') {
      await handleMetadataReadTags(req, res, ctx);
      return;
    }
    if (method === 'POST' && pathname === '/v1/metadata/extract-binary-tag') {
      await handleMetadataExtractBinaryTag(req, res, ctx);
      return;
    }
    if (method === 'POST' && pathname === '/v1/exif/embedded-images') {
      await handleExifEmbeddedImages(req, res, ctx);
      return;
    }
    if (method === 'POST' && pathname === '/v1/exif/write') {
      await handleExifWrite(req, res, ctx);
      return;
    }
    if (method === 'POST' && pathname === '/v1/exif/copy-tag-group') {
      await handleExifCopyTagGroup(req, res, ctx);
      return;
    }

    throw new HttpRouteError(404, 'NOT_FOUND', `Route not found: ${method} ${pathname}`);
  };

  const server = http.createServer((req, res) => {
    void dispatch(req, res).catch((err) => {
      const isExpectedClientOrCapacityError =
        (err instanceof HttpRouteError && err.statusCode < 500) ||
        err?.name === 'RendererBusyError' ||
        err?.name === 'PayloadTooLargeError' ||
        err?.name === 'ZodError';
      if (isExpectedClientOrCapacityError) {
        logger.debug('Request rejected', { method: req.method, url: req.url, reason: err instanceof Error ? err.message : String(err) });
      } else {
        logger.error('Request handling error', { method: req.method, url: req.url, err });
      }
      sendRouteError(req, res, ctx, err);
    });
  });

  // Disable Node's default 5-minute requestTimeout so long video transcodes rely on per-route AbortController timers.
  server.requestTimeout = 0;

  let stopPromise: Promise<void> | undefined;

  return {
    server,
    async start() {
      await tempFiles.init();
      await getVideoInterfaces();
      await new Promise<void>((resolve, reject) => {
        const onError = (err: Error) => {
          server.off('listening', onListening);
          reject(err);
        };
        const onListening = () => {
          server.off('error', onError);
          resolve();
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(config.port, config.host);
      });
    },
    stop() {
      if (stopPromise) return stopPromise;
      stopPromise = (async () => {
        sessions.disposeAll();
        if (server.listening) {
          await new Promise<void>((resolve) => {
            server.close(() => resolve());
            server.closeIdleConnections?.();
          });
        }
        await executor.teardown();
      })();
      return stopPromise;
    },
    baseUrl() {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        return `http://${config.host}:${config.port}`;
      }
      const rawHost = addr.address === '0.0.0.0' || addr.address === '::' ? '127.0.0.1' : addr.address;
      const formattedHost = rawHost.includes(':') ? `[${rawHost}]` : rawHost;
      return `http://${formattedHost}:${addr.port}`;
    },
  };
}
