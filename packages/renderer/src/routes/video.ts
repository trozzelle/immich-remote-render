import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import {
  ProbeOptionsSchema,
  ProbePacketsOptionsSchema,
  TranscodeOptionsSchema,
} from '@immich-remote-render/protocol';
import {
  createRequestAbortController,
  resolveSingleInput,
  runMediaOp,
  runWithSemaphore,
  sendBinaryBuffer,
  sendFileOrDirectWrite,
  sendJson,
  type RouteContext,
} from './common.js';

const VideoFrameOptionsSchema = z.record(z.unknown());

export async function handleVideoTranscode(req: IncomingMessage, res: ServerResponse, ctx: RouteContext): Promise<void> {
  const startedAtMs = Date.now();
  const { signal, cleanup: cleanupTimer } = createRequestAbortController(req, ctx.config.videoTimeoutMs);
  let cleanupInput: (() => Promise<void>) | undefined;
  let cleanupOutput: (() => Promise<void>) | undefined;

  try {
    const input = await resolveSingleInput(req, ctx, TranscodeOptionsSchema);
    cleanupInput = input.cleanup;

    const outHandle = ctx.tempFiles.reserveTempFile(input.outputExt ?? '.mp4', '.out');
    cleanupOutput = outHandle.cleanup;

    await runWithSemaphore(ctx.semaphores.video, signal, () =>
      runMediaOp(signal, () => ctx.executor.transcode(input.inputPath, outHandle.path, input.options)),
    );

    await sendFileOrDirectWrite(res, ctx, outHandle.path, input.remoteOutputPath, startedAtMs);
  } finally {
    cleanupTimer();
    await cleanupOutput?.().catch(() => {});
    await cleanupInput?.().catch(() => {});
  }
}

export async function handleVideoFrame(req: IncomingMessage, res: ServerResponse, ctx: RouteContext): Promise<void> {
  const { signal, cleanup: cleanupTimer } = createRequestAbortController(req, ctx.config.requestTimeoutMs);
  let cleanupInput: (() => Promise<void>) | undefined;

  try {
    const input = await resolveSingleInput(req, ctx, VideoFrameOptionsSchema, { optionalOptions: true });
    cleanupInput = input.cleanup;

    const frameBuffer = await runWithSemaphore(ctx.semaphores.video, signal, () =>
      runMediaOp(signal, () => ctx.executor.getVideoFrame(input.inputPath, input.options)),
    );

    sendBinaryBuffer(res, ctx, frameBuffer);
  } finally {
    cleanupTimer();
    await cleanupInput?.().catch(() => {});
  }
}

export async function handleVideoProbe(req: IncomingMessage, res: ServerResponse, ctx: RouteContext): Promise<void> {
  const { signal, cleanup: cleanupTimer } = createRequestAbortController(req, ctx.config.requestTimeoutMs);
  let cleanupInput: (() => Promise<void>) | undefined;

  try {
    const input = await resolveSingleInput(req, ctx, ProbeOptionsSchema, { optionalOptions: true });
    cleanupInput = input.cleanup;

    const info = await runWithSemaphore(ctx.semaphores.metadata, signal, () =>
      runMediaOp(signal, () => ctx.executor.probe(input.inputPath, input.options)),
    );

    sendJson(res, 200, info);
  } finally {
    cleanupTimer();
    await cleanupInput?.().catch(() => {});
  }
}

export async function handleVideoProbePackets(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: RouteContext,
): Promise<void> {
  const { signal, cleanup: cleanupTimer } = createRequestAbortController(req, ctx.config.requestTimeoutMs);
  let cleanupInput: (() => Promise<void>) | undefined;

  try {
    const input = await resolveSingleInput(req, ctx, ProbePacketsOptionsSchema);
    cleanupInput = input.cleanup;

    const packets = await runWithSemaphore(ctx.semaphores.metadata, signal, () =>
      runMediaOp(signal, () => ctx.executor.probePackets(input.inputPath, input.options)),
    );

    sendJson(res, 200, packets);
  } finally {
    cleanupTimer();
    await cleanupInput?.().catch(() => {});
  }
}
