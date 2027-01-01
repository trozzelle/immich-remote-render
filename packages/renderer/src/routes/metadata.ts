import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  encodeWireValue,
  ExtractBinaryTagOptionsSchema,
  ReadTagsOptionsSchema,
} from '@immich-remote-render/protocol';
import {
  createRequestAbortController,
  resolveSingleInput,
  runMediaOp,
  runWithSemaphore,
  sendBinaryBuffer,
  sendJson,
  type RouteContext,
} from './common.js';

export async function handleMetadataReadTags(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: RouteContext,
): Promise<void> {
  const { signal, cleanup: cleanupTimer } = createRequestAbortController(req, res, ctx.config.videoTimeoutMs);

  try {
    await runWithSemaphore(ctx.semaphores.metadata, signal, async () => {
      let cleanupInput: (() => Promise<void>) | undefined;
      try {
        const input = await resolveSingleInput(req, ctx, ReadTagsOptionsSchema, { optionalOptions: true, signal });
        cleanupInput = input.cleanup;

        const tags = await runMediaOp(signal, () => ctx.executor.readTags(input.inputPath, signal));

        const doneInput = cleanupInput;
        cleanupInput = undefined;
        await doneInput?.().catch(() => {});

        await sendJson(res, 200, encodeWireValue(tags), signal);
      } finally {
        await cleanupInput?.().catch(() => {});
      }
    });
  } finally {
    cleanupTimer();
  }
}

export async function handleMetadataExtractBinaryTag(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: RouteContext,
): Promise<void> {
  const { signal, cleanup: cleanupTimer } = createRequestAbortController(req, res, ctx.config.requestTimeoutMs);

  try {
    await runWithSemaphore(ctx.semaphores.metadata, signal, async () => {
      let cleanupInput: (() => Promise<void>) | undefined;
      try {
        const input = await resolveSingleInput(req, ctx, ExtractBinaryTagOptionsSchema, { signal });
        cleanupInput = input.cleanup;

        const binary = await runMediaOp(signal, () =>
          ctx.executor.extractBinaryTag(input.inputPath, input.options.tagName, signal),
        );

        const doneInput = cleanupInput;
        cleanupInput = undefined;
        await doneInput?.().catch(() => {});

        await sendBinaryBuffer(res, ctx, binary, signal);
      } finally {
        await cleanupInput?.().catch(() => {});
      }
    });
  } finally {
    cleanupTimer();
  }
}
