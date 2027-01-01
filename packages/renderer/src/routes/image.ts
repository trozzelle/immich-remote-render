import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  DecodeImageOptionsSchema,
  GenerateThumbhashOptionsSchema,
  SessionThumbnailBodySchema,
} from '@immich-remote-render/protocol';
import { z } from 'zod';
import type { BitmapHandle } from '../executor.js';
import type { SessionLease } from '../sessions.js';
import {
  createRequestAbortController,
  HttpRouteError,
  readJsonBody,
  resolveSingleInput,
  runMediaOp,
  runWithSemaphore,
  sendBinaryBuffer,
  sendFileOrDirectWrite,
  sendJson,
  validateOptionalWritePath,
  type RouteContext,
} from './common.js';

const EmptyOptionsSchema = z.record(z.unknown());

export async function handleImageSessionCreate(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: RouteContext,
): Promise<void> {
  const { signal, cleanup: cleanupTimer } = createRequestAbortController(req, res, ctx.config.requestTimeoutMs);

  try {
    await runWithSemaphore(ctx.semaphores.thumbnail, signal, async () => {
      let cleanupInput: (() => Promise<void>) | undefined;
      try {
        const input = await resolveSingleInput(req, ctx, DecodeImageOptionsSchema, { optionalOptions: true, signal });
        cleanupInput = input.cleanup;

        const bitmap = await runMediaOp(
          signal,
          () => ctx.executor.decodeImage(input.inputPath, input.options, signal),
          (lateBmp) => lateBmp.close(),
        );

        const doneInput = cleanupInput;
        cleanupInput = undefined;
        await doneInput?.().catch(() => {});

        let createdSessionId: string | undefined;
        try {
          const session = ctx.sessions.create(bitmap);
          createdSessionId = session.sessionId;
          await sendJson(
            res,
            201,
            {
              ...session,
              ...(typeof bitmap.width === 'number' ? { width: bitmap.width } : {}),
              ...(typeof bitmap.height === 'number' ? { height: bitmap.height } : {}),
              ...(typeof bitmap.isTransparent === 'boolean' ? { isTransparent: bitmap.isTransparent } : {}),
            },
            signal,
          );
        } catch (error) {
          if (createdSessionId) {
            ctx.sessions.delete(createdSessionId);
          } else {
            try {
              bitmap.close();
            } catch {
              // Ignore disposal error on session registration failure.
            }
          }
          throw error;
        }
      } finally {
        await cleanupInput?.().catch(() => {});
      }
    });
  } finally {
    cleanupTimer();
  }
}

export async function handleImageSessionThumbnail(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: RouteContext,
  sessionId: string,
): Promise<void> {
  const startedAtMs = Date.now();
  const { signal, cleanup: cleanupTimer } = createRequestAbortController(req, res, ctx.config.requestTimeoutMs);

  try {
    await runWithSemaphore(ctx.semaphores.thumbnail, signal, async () => {
      let cleanupOutput: (() => Promise<void>) | undefined;
      let lease: SessionLease<BitmapHandle> | undefined;
      try {
        const body = await readJsonBody(req, SessionThumbnailBodySchema, signal);
        const remoteOutputPath = await validateOptionalWritePath(ctx.pathGuard, body.remoteOutputPath);

        lease = ctx.sessions.acquire(sessionId);
        if (!lease) {
          throw new HttpRouteError(404, 'SESSION_NOT_FOUND', `Image session not found or expired: ${sessionId}`);
        }
        const bitmap = lease.bitmap;

        const formatExt = typeof body.options.format === 'string' ? `.${body.options.format}` : '.webp';
        const outHandle = await ctx.tempFiles.reserveJobOutputFile(body.outputExt ?? formatExt, '.out');
        cleanupOutput = outHandle.cleanup;

        await runMediaOp(signal, () => ctx.executor.generateThumbnail(bitmap, body.options, outHandle.path, signal));

        await sendFileOrDirectWrite(res, ctx, outHandle.path, remoteOutputPath, startedAtMs, undefined, signal);
      } finally {
        lease?.release();
        await cleanupOutput?.().catch(() => {});
      }
    });
  } finally {
    cleanupTimer();
  }
}

export async function handleImageSessionThumbhash(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: RouteContext,
  sessionId: string,
): Promise<void> {
  const { signal, cleanup: cleanupTimer } = createRequestAbortController(req, res, ctx.config.requestTimeoutMs);

  try {
    await runWithSemaphore(ctx.semaphores.thumbnail, signal, async () => {
      let lease: SessionLease<BitmapHandle> | undefined;
      try {
        const options = await readJsonBody(req, GenerateThumbhashOptionsSchema, signal);
        lease = ctx.sessions.acquire(sessionId);
        if (!lease) {
          throw new HttpRouteError(404, 'SESSION_NOT_FOUND', `Image session not found or expired: ${sessionId}`);
        }
        const bitmap = lease.bitmap;

        const hashBuffer = await runMediaOp(signal, () => ctx.executor.generateThumbhash(bitmap, options, signal));

        await sendBinaryBuffer(res, ctx, hashBuffer, signal);
      } finally {
        lease?.release();
      }
    });
  } finally {
    cleanupTimer();
  }
}

export function handleImageSessionDelete(res: ServerResponse, ctx: RouteContext, sessionId: string): void {
  ctx.sessions.delete(sessionId);
  res.writeHead(204);
  res.end();
}

export async function handleImageMetadata(req: IncomingMessage, res: ServerResponse, ctx: RouteContext): Promise<void> {
  const { signal, cleanup: cleanupTimer } = createRequestAbortController(req, res, ctx.config.requestTimeoutMs);

  try {
    await runWithSemaphore(ctx.semaphores.thumbnail, signal, async () => {
      let cleanupInput: (() => Promise<void>) | undefined;
      try {
        const input = await resolveSingleInput(req, ctx, EmptyOptionsSchema, { optionalOptions: true, signal });
        cleanupInput = input.cleanup;

        const dims = await runMediaOp(signal, () => ctx.executor.getImageMetadata(input.inputPath, signal));

        const doneInput = cleanupInput;
        cleanupInput = undefined;
        await doneInput?.().catch(() => {});

        await sendJson(res, 200, dims, signal);
      } finally {
        await cleanupInput?.().catch(() => {});
      }
    });
  } finally {
    cleanupTimer();
  }
}
