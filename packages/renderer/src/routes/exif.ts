import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Readable } from 'node:stream';
import busboy from 'busboy';
import {
  CopyTagGroupOptionsSchema,
  CopyTagGroupPathBodySchema,
  decodeWireValue,
  EmbeddedImagesOptionsSchema,
  encodeWireValue,
  WriteExifOptionsSchema,
} from '@immich-remote-render/protocol';
import { PayloadTooLargeError, type TempFileHandle } from '../temp-files.js';
import {
  createRequestAbortController,
  decodeRemoteOutputPathHeader,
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
  const { signal, cleanup: cleanupTimer } = createRequestAbortController(req, res, ctx.config.requestTimeoutMs);

  try {
    await runWithSemaphore(ctx.semaphores.metadata, signal, async () => {
      let cleanupInput: (() => Promise<void>) | undefined;
      try {
        const input = await resolveSingleInput(req, ctx, EmbeddedImagesOptionsSchema, { signal });
        cleanupInput = input.cleanup;

        const images = await runMediaOp(signal, () =>
          ctx.executor.getEmbeddedImages(input.inputPath, input.options, signal),
        );

        const doneInput = cleanupInput;
        cleanupInput = undefined;
        await doneInput?.().catch(() => {});

        await sendJson(res, 200, encodeWireValue(images), signal);
      } finally {
        await cleanupInput?.().catch(() => {});
      }
    });
  } finally {
    cleanupTimer();
  }
}

export async function handleExifWrite(req: IncomingMessage, res: ServerResponse, ctx: RouteContext): Promise<void> {
  const startedAtMs = Date.now();
  const { signal, cleanup: cleanupTimer } = createRequestAbortController(req, res, ctx.config.requestTimeoutMs);
  const contentType = (getHeaderString(req, 'content-type') ?? '').toLowerCase();
  const isJsonPathMode = contentType.includes('application/json');

  try {
    await runWithSemaphore(ctx.semaphores.thumbnail, signal, async () => {
      let cleanupInput: (() => Promise<void>) | undefined;
      let cleanupWork: (() => Promise<void>) | undefined;
      try {
        const input = await resolveSingleInput(req, ctx, WriteExifOptionsSchema, { signal });
        cleanupInput = input.cleanup;

        // Never mutate a shared-mount read file in place; work on a temp copy in JSON path mode.
        let targetPath = input.inputPath;
        if (isJsonPathMode) {
          const workCopy = await ctx.tempFiles.copyToTemp(input.inputPath);
          cleanupWork = workCopy.cleanup;
          targetPath = workCopy.path;
        }

        const decodedTags = decodeWireValue(input.options.tags) as Record<string, unknown>;
        const ok = await runMediaOp(signal, () => ctx.executor.writeExif(decodedTags, targetPath, signal));

        await sendFileOrDirectWrite(res, ctx, targetPath, input.remoteOutputPath, startedAtMs, ok, signal);
      } finally {
        await cleanupWork?.().catch(() => {});
        await cleanupInput?.().catch(() => {});
      }
    });
  } finally {
    cleanupTimer();
  }
}

async function parseMultipartCopyTagGroup(
  req: IncomingMessage,
  ctx: RouteContext,
  signal: AbortSignal,
): Promise<{
  tagGroup: string;
  source: TempFileHandle;
  target: TempFileHandle;
}> {
  if (signal.aborted) {
    throw signal.reason ?? new HttpRouteError(499, 'CLIENT_CLOSED', 'Request aborted');
  }

  let sourceHandle: TempFileHandle | undefined;
  let targetHandle: TempFileHandle | undefined;
  const createdHandles: TempFileHandle[] = [];
  let rawOptions: string | undefined;
  let totalBytes = 0;
  const pendingFileWrites: Array<Promise<void>> = [];
  const activeStreams = new Set<Readable>();

  let onAbort: (() => void) | undefined;

  try {
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      let bb: ReturnType<typeof busboy> | undefined;

      const abortStreams = (err: unknown) => {
        const destroyErr = err instanceof Error ? err : new Error(String(err));
        for (const stream of activeStreams) {
          stream.destroy(destroyErr);
        }
        activeStreams.clear();
        if (bb) {
          req.unpipe(bb);
          if (!bb.destroyed) {
            bb.destroy(destroyErr);
          }
        }
      };

      const fail = (err: unknown) => {
        if (settled) return;
        settled = true;
        abortStreams(err);
        reject(err);
      };

      onAbort = () => {
        fail(signal.reason ?? new HttpRouteError(499, 'CLIENT_CLOSED', 'Request aborted'));
      };
      signal.addEventListener('abort', onAbort, { once: true });

      bb = busboy({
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
        activeStreams.add(fileStream);
        fileStream.once('close', () => activeStreams.delete(fileStream));
        fileStream.once('end', () => activeStreams.delete(fileStream));
        fileStream.once('error', () => activeStreams.delete(fileStream));

        if (name !== 'source' && name !== 'target') {
          fileStream.on('data', (chunk: Buffer) => {
            totalBytes += chunk.length;
            if (totalBytes > ctx.config.maxUploadBytes) {
              fail(new PayloadTooLargeError(ctx.config.maxUploadBytes));
            }
          });
          fileStream.resume();
          return;
        }

        const p = (async () => {
          const handle = await ctx.tempFiles.receiveStreamToTemp(fileStream, info.filename, {
            maxBytes: ctx.config.maxUploadBytes,
            signal,
            onChunk(chunkBytes) {
              totalBytes += chunkBytes;
              ctx.metrics.bytesIn += chunkBytes;
              if (totalBytes > ctx.config.maxUploadBytes) {
                const err = new PayloadTooLargeError(ctx.config.maxUploadBytes);
                fail(err);
                throw err;
              }
            },
          });
          createdHandles.push(handle);

          if (fileStream.truncated) {
            throw new PayloadTooLargeError(ctx.config.maxUploadBytes);
          }

          if (name === 'source') {
            if (sourceHandle) {
              throw new HttpRouteError(400, 'BAD_REQUEST', 'Duplicate source field');
            }
            sourceHandle = handle;
          } else {
            if (targetHandle) {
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

      bb.on('fieldsLimit', () => {
        fail(new HttpRouteError(400, 'BAD_REQUEST', 'Too many multipart fields'));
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
    await Promise.allSettled(pendingFileWrites);
    await Promise.allSettled([
      sourceHandle?.cleanup(),
      targetHandle?.cleanup(),
      ...createdHandles.map((h) => h.cleanup()),
    ]);
    throw error;
  } finally {
    if (onAbort) {
      signal.removeEventListener('abort', onAbort);
    }
  }
}

export async function handleExifCopyTagGroup(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: RouteContext,
): Promise<void> {
  const startedAtMs = Date.now();
  const { signal, cleanup: cleanupTimer } = createRequestAbortController(req, res, ctx.config.requestTimeoutMs);
  const contentType = (getHeaderString(req, 'content-type') ?? '').toLowerCase();

  try {
    await runWithSemaphore(ctx.semaphores.thumbnail, signal, async () => {
      let cleanupSource: (() => Promise<void>) | undefined;
      let cleanupTarget: (() => Promise<void>) | undefined;
      try {
        let tagGroup: string;
        let sourcePath: string;
        let targetPath: string;
        let remoteOutputPath: string | undefined;

        if (contentType.includes('application/json')) {
          const body = await readJsonBody(req, CopyTagGroupPathBodySchema, signal);
          remoteOutputPath = await validateOptionalWritePath(ctx.pathGuard, body.remoteOutputPath);

          const openedSource = await ctx.pathGuard.openContainedReadableFile(body.remoteSourcePath);
          if (!openedSource.ok) {
            throw new HttpRouteError(
              openedSource.status,
              openedSource.status === 409 ? 'PATH_NOT_ACCESSIBLE' : 'FORBIDDEN',
              openedSource.reason,
              { remotePath: body.remoteSourcePath },
            );
          }
          const pinnedSource = await ctx.tempFiles.exposePinnedReadableFile(openedSource.file, signal);
          cleanupSource = pinnedSource.cleanup;

          const openedTarget = await ctx.pathGuard.openContainedReadableFile(body.remoteTargetPath);
          if (!openedTarget.ok) {
            throw new HttpRouteError(
              openedTarget.status,
              openedTarget.status === 409 ? 'PATH_NOT_ACCESSIBLE' : 'FORBIDDEN',
              openedTarget.reason,
              { remotePath: body.remoteTargetPath },
            );
          }
          const pinnedTarget = await ctx.tempFiles.exposePinnedReadableFile(openedTarget.file, signal);
          try {
            const targetWork = await ctx.tempFiles.copyToTemp(pinnedTarget.path, openedTarget.file.canonicalPath);
            cleanupTarget = targetWork.cleanup;
            targetPath = targetWork.path;
          } finally {
            await pinnedTarget.cleanup().catch(() => {});
          }

          tagGroup = body.tagGroup;
          sourcePath = pinnedSource.path;
        } else if (contentType.includes('multipart/form-data')) {
          const rawRemoteOutput = decodeRemoteOutputPathHeader(getHeaderString(req, 'x-irr-remote-output-path'));
          remoteOutputPath = await validateOptionalWritePath(ctx.pathGuard, rawRemoteOutput);
          const parsed = await parseMultipartCopyTagGroup(req, ctx, signal);
          cleanupSource = parsed.source.cleanup;
          cleanupTarget = parsed.target.cleanup;

          tagGroup = parsed.tagGroup;
          sourcePath = parsed.source.path;
          targetPath = parsed.target.path;
        } else {
          throw new HttpRouteError(400, 'BAD_REQUEST', 'Expected application/json or multipart/form-data');
        }

        const ok = await runMediaOp(signal, () => ctx.executor.copyTagGroup(tagGroup, sourcePath, targetPath, signal));

        await sendFileOrDirectWrite(res, ctx, targetPath, remoteOutputPath, startedAtMs, ok, signal);
      } finally {
        await cleanupSource?.().catch(() => {});
        await cleanupTarget?.().catch(() => {});
      }
    });
  } finally {
    cleanupTimer();
  }
}
