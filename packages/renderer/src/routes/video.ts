import type { IncomingMessage, ServerResponse } from 'node:http';
import { z } from 'zod';
import {
  ProbeOptionsSchema,
  ProbePacketsOptionsSchema,
  TranscodeOptionsSchema,
  validateFfmpegOptions,
} from '@immich-remote-render/protocol';
import {
  createRequestAbortController,
  HttpRouteError,
  resolveSingleInput,
  runMediaOp,
  runWithSemaphore,
  sendBinaryBuffer,
  sendFileOrDirectWrite,
  sendJson,
  type RouteContext,
} from './common.js';

const VideoFrameOptionsSchema = z
  .object({
    inputOptions: z.array(z.string()).optional(),
    outputOptions: z.array(z.string()).optional(),
  })
  .passthrough();

function assertSafeFfmpegOptions(inputOptions: string[], outputOptions: string[]): void {
  try {
    validateFfmpegOptions(inputOptions, outputOptions);
  } catch (err) {
    throw new HttpRouteError(400, 'BAD_REQUEST', err instanceof Error ? err.message : String(err));
  }
}

const FRAME_COUNT_FLAG_RE = /^(?:-vframes|-frames(?::[^\s]+)?)$/;

function enforceSingleFrameOptions(outputOptions: string[]): string[] {
  let hasSingleFrame = false;
  for (let i = 0; i < outputOptions.length; i++) {
    const raw = outputOptions[i]!.trim();
    if (!raw) continue;
    const spaceIdx = raw.indexOf(' ');
    if (spaceIdx > 0) {
      const flag = raw.slice(0, spaceIdx);
      const val = raw.slice(spaceIdx + 1).trim();
      if (FRAME_COUNT_FLAG_RE.test(flag)) {
        if (val !== '1') {
          throw new HttpRouteError(400, 'BAD_REQUEST', `Video frame extraction requires single-frame count (got ${flag} ${val})`);
        }
        hasSingleFrame = true;
      }
    } else if (FRAME_COUNT_FLAG_RE.test(raw)) {
      const nextVal = outputOptions[i + 1]?.trim();
      if (nextVal !== '1') {
        throw new HttpRouteError(400, 'BAD_REQUEST', `Video frame extraction requires single-frame count (got ${raw} ${nextVal ?? ''})`);
      }
      hasSingleFrame = true;
      i += 1;
    }
  }
  return hasSingleFrame ? [...outputOptions] : [...outputOptions, '-frames:v 1'];
}

export async function handleVideoTranscode(req: IncomingMessage, res: ServerResponse, ctx: RouteContext): Promise<void> {
  const startedAtMs = Date.now();
  const { signal, cleanup: cleanupTimer } = createRequestAbortController(req, res, ctx.config.videoTimeoutMs);
  let cleanupInput: (() => Promise<void>) | undefined;
  let cleanupOutput: (() => Promise<void>) | undefined;

  try {
    const input = await resolveSingleInput(req, ctx, TranscodeOptionsSchema, { signal });
    cleanupInput = input.cleanup;

    assertSafeFfmpegOptions(input.options.inputOptions, input.options.outputOptions);

    const outHandle = ctx.tempFiles.reserveTempFile(input.outputExt ?? '.mp4', '.out');
    cleanupOutput = outHandle.cleanup;

    await runWithSemaphore(ctx.semaphores.video, signal, () =>
      runMediaOp(signal, () => ctx.executor.transcode(input.inputPath, outHandle.path, input.options, signal)),
    );

    await sendFileOrDirectWrite(res, ctx, outHandle.path, input.remoteOutputPath, startedAtMs, undefined, signal);
  } finally {
    cleanupTimer();
    await cleanupOutput?.().catch(() => {});
    await cleanupInput?.().catch(() => {});
  }
}

export async function handleVideoFrame(req: IncomingMessage, res: ServerResponse, ctx: RouteContext): Promise<void> {
  const { signal, cleanup: cleanupTimer } = createRequestAbortController(req, res, ctx.config.videoTimeoutMs);
  let cleanupInput: (() => Promise<void>) | undefined;

  try {
    const input = await resolveSingleInput(req, ctx, VideoFrameOptionsSchema, { optionalOptions: true, signal });
    cleanupInput = input.cleanup;

    const safeOutputOptions = enforceSingleFrameOptions(input.options.outputOptions ?? []);
    assertSafeFfmpegOptions(input.options.inputOptions ?? [], safeOutputOptions);
    const frameOptions = { ...input.options, outputOptions: safeOutputOptions };

    const frameBuffer = await runWithSemaphore(ctx.semaphores.video, signal, () =>
      runMediaOp(signal, () => ctx.executor.getVideoFrame(input.inputPath, frameOptions, signal)),
    );

    sendBinaryBuffer(res, ctx, frameBuffer);
  } finally {
    cleanupTimer();
    await cleanupInput?.().catch(() => {});
  }
}

export async function handleVideoProbe(req: IncomingMessage, res: ServerResponse, ctx: RouteContext): Promise<void> {
  const { signal, cleanup: cleanupTimer } = createRequestAbortController(req, res, ctx.config.videoTimeoutMs);
  let cleanupInput: (() => Promise<void>) | undefined;

  try {
    const input = await resolveSingleInput(req, ctx, ProbeOptionsSchema, { optionalOptions: true, signal });
    cleanupInput = input.cleanup;

    const info = await runWithSemaphore(ctx.semaphores.metadata, signal, () =>
      runMediaOp(signal, () => ctx.executor.probe(input.inputPath, input.options, signal)),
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
  const { signal, cleanup: cleanupTimer } = createRequestAbortController(req, res, ctx.config.videoTimeoutMs);
  let cleanupInput: (() => Promise<void>) | undefined;

  try {
    const input = await resolveSingleInput(req, ctx, ProbePacketsOptionsSchema, { signal });
    cleanupInput = input.cleanup;

    const packets = await runWithSemaphore(ctx.semaphores.metadata, signal, () =>
      runMediaOp(signal, () => ctx.executor.probePackets(input.inputPath, input.options, signal)),
    );

    sendJson(res, 200, packets);
  } finally {
    cleanupTimer();
    await cleanupInput?.().catch(() => {});
  }
}
