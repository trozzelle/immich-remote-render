import type { ServerResponse } from 'node:http';
import { PROTOCOL_VERSION } from '@immich-remote-render/protocol';
import { sendJson, type RouteContext } from './common.js';

export function handleHealth(_res: ServerResponse, ctx: RouteContext): void {
  void sendJson(_res, 200, {
    status: 'ok',
    protocolVersion: PROTOCOL_VERSION,
    immichVersion: ctx.executor.immichVersion,
    uptimeSec: Math.max(0, Math.floor((Date.now() - ctx.startedAtMs) / 1000)),
    slots: {
      video: ctx.semaphores.video.stats(),
      thumbnail: ctx.semaphores.thumbnail.stats(),
      metadata: ctx.semaphores.metadata.stats(),
    },
    sessions: ctx.sessions.stats(),
  }).catch(() => {});
}

export async function handleCapabilities(res: ServerResponse, ctx: RouteContext): Promise<void> {
  const videoInterfaces = await ctx.getVideoInterfaces();
  await sendJson(res, 200, {
    immichVersion: ctx.executor.immichVersion,
    protocolVersion: PROTOCOL_VERSION,
    videoInterfaces,
    allowedRoots: [...ctx.pathGuard.allowedRoots],
    allowedWriteRoots: [...ctx.pathGuard.allowedWriteRoots],
    limits: {
      maxVideoConcurrency: ctx.config.maxVideoConcurrency,
      maxImageConcurrency: ctx.config.maxImageConcurrency,
      maxMetadataConcurrency: ctx.config.maxMetadataConcurrency,
      maxSessions: ctx.config.maxSessions,
    },
  }).catch(() => {});
}

export function handleMetrics(res: ServerResponse, ctx: RouteContext): void {
  void sendJson(res, 200, {
    uptimeSec: Math.max(0, Math.floor((Date.now() - ctx.startedAtMs) / 1000)),
    requestsTotal: ctx.metrics.requestsTotal,
    requestsByRoute: ctx.metrics.requestsByRoute,
    errorsByStatus: ctx.metrics.errorsByStatus,
    bytesIn: ctx.metrics.bytesIn,
    bytesOut: ctx.metrics.bytesOut,
    slots: {
      video: ctx.semaphores.video.stats(),
      thumbnail: ctx.semaphores.thumbnail.stats(),
      metadata: ctx.semaphores.metadata.stats(),
    },
    sessions: ctx.sessions.stats(),
  }).catch(() => {});
}
