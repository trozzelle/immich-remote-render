import type { IncomingMessage, ServerResponse } from 'node:http';
import busboy from 'busboy';
import {
  CopyTagGroupOptionsSchema,
  CopyTagGroupPathBodySchema,
  EmbeddedImagesOptionsSchema,
  encodeWireValue,
  WriteExifOptionsSchema,
} from '@immich-remote-render/protocol';
import { PayloadTooLargeError, type TempFileHandle } from '../temp-files.js';
import {
  createRequestAbortController,
  getHeaderString,
  HttpRouteError,
  readJsonBody,
  resolveSingleInput,
  runMediaOp,
  runWithSemaphore,
  sendFileOrDirectWrite,
  sendJson,
  validateOptionalWritePath,
  type RouteContext,
} from './common.js';

export async function handleExifEmbeddedImages(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: RouteContext,
): Promise<void> {
  const { signal, cleanup: cleanupTimer } = createRequestAbortController(req, ctx.config.requestTimeoutMs);
  let cleanupInput: (() => Promise<void>) | undefined;

  try {
    const input = await resolveSingleInput(req, ctx, EmbeddedImagesOptionsSchema);
    cleanupInput = input.cleanup;

    const images = await runWithSemaphore(ctx.semaphores.metadata, signal, () =>
      runMediaOp(signal, () => ctx.executor.getEmbeddedImages(input.inputPath, input.options)),
    );

    sendJson(res, 200, encodeWireValue(images));
  } finally {
    cleanupTimer();
    await cleanupInput?.().catch(() => {});
  }
}

export async function handleExifWrite(req: IncomingMessage, res: ServerResponse, ctx: RouteContext): Promise<void> {
  const startedAtMs = Date.now();
  const { signal, cleanup: cleanupTimer } = createRequestAbortController(req, ctx.config.requestTimeoutMs);
  const contentType = (getHeaderString(req, 'content-type') ?? '').toLowerCase();
  const isJsonPathMode = contentType.includes('application/json');

  let cleanupInput: (() => Promise<void>) | undefined;
  let cleanupWork: (() => Promise<void>) | undefined;

  try {
    const input = await resolveSingleInput(req, ctx, WriteExifOptionsSchema);
    cleanupInput = input.cleanup;

    // Never mutate a shared-mount read file in place; work on a temp copy in JSON path mode.
    let targetPath = input.inputPath;
    if (isJsonPathMode) {
      const workCopy = await ctx.tempFiles.copyToTemp(input.inputPath);
      cleanupWork = workCopy.cleanup;
      targetPath = workCopy.path;
    }

    const ok = await runWithSemaphore(ctx.semaphores.thumbnail, signal, () =>
      runMediaOp(signal, () => ctx.executor.writeExif(input.options.tags, targetPath)),
    );

    await sendFileOrDirectWrite(res, ctx, targetPath, input.remoteOutputPath, startedAtMs, ok);
  } finally {
    cleanupTimer();
    await cleanupWork?.().catch(() => {});
    await cleanupInput?.().catch(() => {});
  }
}

async function parseMultipartCopyTagGroup(
  req: IncomingMessage,
  ctx: RouteContext,
): Promise<{
  tagGroup: string;
  source: TempFileHandle;
  target: TempFileHandle;
}> {
  let sourceHandle: TempFileHandle | undefined;
  let targetHandle: TempFileHandle | undefined;
  let rawOptions: string | undefined;
  let totalBytes = 0;
  const pendingFileWrites: Array<Promise<void>> = [];

  try {
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      const fail = (err: unknown) => {
        if (settled) return;
        settled = true;
        reject(err);
      };

      const bb = busboy({
        headers: req.headers,
        limits: {
          fileSize: ctx.config.maxUploadBytes,
          files: 2,
          fields: 5,
        },
      });

      bb.on('field', (name, val) => {
        if (name === 'options') {
          rawOptions = val;
        }
      });

      bb.on('file', (name, fileStream, info) => {
        if (name !== 'source' && name !== 'target') {
          fileStream.resume();
          return;
        }

        const p = (async () => {
          const remaining = Math.max(0, ctx.config.maxUploadBytes - totalBytes);
          const handle = await ctx.tempFiles.receiveStreamToTemp(fileStream, info.filename, remaining);
          totalBytes += handle.bytes;
          ctx.metrics.bytesIn += handle.bytes;

          if (fileStream.truncated) {
            await handle.cleanup();
            throw new PayloadTooLargeError(ctx.config.maxUploadBytes);
          }

          if (name === 'source') {
            if (sourceHandle) {
              await handle.cleanup();
              throw new HttpRouteError(400, 'BAD_REQUEST', 'Duplicate source field');
            }
            sourceHandle = handle;
          } else {
            if (targetHandle) {
              await handle.cleanup();
              throw new HttpRouteError(400, 'BAD_REQUEST', 'Duplicate target field');
            }
            targetHandle = handle;
          }
        })();

        p.catch(fail);
        pendingFileWrites.push(p);
      });

      bb.on('filesLimit', () => {
        fail(new HttpRouteError(400, 'BAD_REQUEST', 'Too many multipart files'));
      });

      bb.on('error', fail);
      req.on('error', fail);

      bb.on('close', () => {
        Promise.all(pendingFileWrites)
          .then(() => {
            if (!settled) {
              settled = true;
              resolve();
            }
          })
          .catch(fail);
      });

      req.pipe(bb);
    });

    if (!rawOptions) {
      throw new HttpRouteError(400, 'BAD_REQUEST', 'Missing multipart "options" field');
    }

    let parsedOptions: { tagGroup: string };
    try {
      parsedOptions = CopyTagGroupOptionsSchema.parse(JSON.parse(rawOptions));
    } catch {
      throw new HttpRouteError(400, 'BAD_REQUEST', 'Invalid multipart "options" field');
    }

    if (!sourceHandle || !targetHandle) {
      throw new HttpRouteError(400, 'BAD_REQUEST', 'Multipart request requires both "source" and "target" files');
    }

    return {
      tagGroup: parsedOptions.tagGroup,
      source: sourceHandle,
      target: targetHandle,
    };
  } catch (error) {
    await Promise.all([sourceHandle?.cleanup(), targetHandle?.cleanup()]).catch(() => {});
    throw error;
  }
}

export async function handleExifCopyTagGroup(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: RouteContext,
): Promise<void> {
  const startedAtMs = Date.now();
  const { signal, cleanup: cleanupTimer } = createRequestAbortController(req, ctx.config.requestTimeoutMs);
  const contentType = (getHeaderString(req, 'content-type') ?? '').toLowerCase();

  let cleanupSource: (() => Promise<void>) | undefined;
  let cleanupTarget: (() => Promise<void>) | undefined;

  try {
    let tagGroup: string;
    let sourcePath: string;
    let targetPath: string;
    let remoteOutputPath: string | undefined;

    if (contentType.includes('application/json')) {
      const body = await readJsonBody(req, CopyTagGroupPathBodySchema);
      remoteOutputPath = await validateOptionalWritePath(ctx.pathGuard, body.remoteOutputPath);

      const resolvedSource = await ctx.pathGuard.resolveReadablePath(body.remoteSourcePath);
      if (!resolvedSource.ok) {
        throw new HttpRouteError(
          resolvedSource.status,
          resolvedSource.status === 409 ? 'PATH_NOT_ACCESSIBLE' : 'FORBIDDEN',
          resolvedSource.reason,
          { remotePath: body.remoteSourcePath },
        );
      }

      const resolvedTarget = await ctx.pathGuard.resolveReadablePath(body.remoteTargetPath);
      if (!resolvedTarget.ok) {
        throw new HttpRouteError(
          resolvedTarget.status,
          resolvedTarget.status === 409 ? 'PATH_NOT_ACCESSIBLE' : 'FORBIDDEN',
          resolvedTarget.reason,
          { remotePath: body.remoteTargetPath },
        );
      }

      const targetWork = await ctx.tempFiles.copyToTemp(resolvedTarget.path);
      cleanupTarget = targetWork.cleanup;

      tagGroup = body.tagGroup;
      sourcePath = resolvedSource.path;
      targetPath = targetWork.path;
    } else if (contentType.includes('multipart/form-data')) {
      remoteOutputPath = await validateOptionalWritePath(
        ctx.pathGuard,
        getHeaderString(req, 'x-irr-remote-output-path'),
      );
      const parsed = await parseMultipartCopyTagGroup(req, ctx);
      cleanupSource = parsed.source.cleanup;
      cleanupTarget = parsed.target.cleanup;

      tagGroup = parsed.tagGroup;
      sourcePath = parsed.source.path;
      targetPath = parsed.target.path;
    } else {
      throw new HttpRouteError(400, 'BAD_REQUEST', 'Expected application/json or multipart/form-data');
    }

    const ok = await runWithSemaphore(ctx.semaphores.thumbnail, signal, () =>
      runMediaOp(signal, () => ctx.executor.copyTagGroup(tagGroup, sourcePath, targetPath)),
    );

    await sendFileOrDirectWrite(res, ctx, targetPath, remoteOutputPath, startedAtMs, ok);
  } finally {
    cleanupTimer();
    await cleanupSource?.().catch(() => {});
    await cleanupTarget?.().catch(() => {});
  }
}
