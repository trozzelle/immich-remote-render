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

const ALLOWED_TRANSCODE_OUTPUT_EXTS = new Set([
  '.mp4',
  '.webm',
  '.mkv',
  '.mov',
  '.m4v',
  '.ts',
  '.ogg',
  '.avi',
  '.flv',
]);

function resolveSafeTranscodeOutputExt(rawExt: string | undefined): string {
  if (!rawExt) return '.mp4';
  const normalized = rawExt.trim().toLowerCase();
  if (!ALLOWED_TRANSCODE_OUTPUT_EXTS.has(normalized)) {
    throw new HttpRouteError(400, 'BAD_REQUEST', `Disallowed transcode output extension: ${rawExt}`);
  }
  return normalized;
}

const VIDEO_FRAME_COUNT_FLAG_RE = /^(?:-vframes|-frames(?::v(?::\d+)?)?)$/;
const ANY_FRAME_COUNT_FLAG_RE = /^(?:-vframes|-frames(?::[^\s]+)?)$/;

function enforceSingleFrameOptions(outputOptions: string[]): string[] {
  let hasVideoSingleFrame = false;
  let hasImage2PipeFormat = false;
  for (let i = 0; i < outputOptions.length; i++) {
    const raw = outputOptions[i]!.trim();
    if (!raw) continue;
    const spaceIdx = raw.indexOf(' ');
    if (spaceIdx > 0) {
      const flag = raw.slice(0, spaceIdx);
      const val = raw.slice(spaceIdx + 1).trim();
      if (flag === '-f') {
        if (val.toLowerCase() !== 'image2pipe') {
          throw new HttpRouteError(400, 'BAD_REQUEST', `Video frame extraction requires -f image2pipe (got -f ${val})`);
        }
        hasImage2PipeFormat = true;
      } else if (ANY_FRAME_COUNT_FLAG_RE.test(flag)) {
        if (val !== '1') {
          throw new HttpRouteError(400, 'BAD_REQUEST', `Video frame extraction requires single-frame count (got ${flag} ${val})`);
        }
        if (VIDEO_FRAME_COUNT_FLAG_RE.test(flag)) {
          hasVideoSingleFrame = true;
        }
      }
    } else if (raw === '-f') {
      const nextVal = outputOptions[i + 1]?.trim();
      if (nextVal?.toLowerCase() !== 'image2pipe') {
        throw new HttpRouteError(
          400,
          'BAD_REQUEST',
          `Video frame extraction requires -f image2pipe (got -f ${nextVal ?? ''})`,
        );
      }
      hasImage2PipeFormat = true;
      i += 1;
    } else if (ANY_FRAME_COUNT_FLAG_RE.test(raw)) {
      const nextVal = outputOptions[i + 1]?.trim();
      if (nextVal !== '1') {
        throw new HttpRouteError(400, 'BAD_REQUEST', `Video frame extraction requires single-frame count (got ${raw} ${nextVal ?? ''})`);
      }
      if (VIDEO_FRAME_COUNT_FLAG_RE.test(raw)) {
        hasVideoSingleFrame = true;
      }
      i += 1;
    }
  }
  const result = [...outputOptions];
  if (!hasImage2PipeFormat) {
    result.push('-f image2pipe');
  }
  if (!hasVideoSingleFrame) {
    result.push('-frames:v 1');
  }
  return result;
}

export async function handleVideoTranscode(req: IncomingMessage, res: ServerResponse, ctx: RouteContext): Promise<void> {
  const startedAtMs = Date.now();
  const { signal, cleanup: cleanupTimer } = createRequestAbortController(req, res, ctx.config.videoTimeoutMs);

  try {
    await runWithSemaphore(ctx.semaphores.video, signal, async () => {
      let cleanupInput: (() => Promise<void>) | undefined;
      let cleanupOutput: (() => Promise<void>) | undefined;
      try {
        const input = await resolveSingleInput(req, ctx, TranscodeOptionsSchema, { signal });
        cleanupInput = input.cleanup;

        const outExt = resolveSafeTranscodeOutputExt(input.outputExt);
        assertSafeFfmpegOptions(input.options.inputOptions, input.options.outputOptions);

        const outHandle = await ctx.tempFiles.reserveJobOutputFile(outExt, '.out');
        cleanupOutput = outHandle.cleanup;

        await runMediaOp(signal, () => ctx.executor.transcode(input.inputPath, outHandle.path, input.options, signal));

        const doneInput = cleanupInput;
        cleanupInput = undefined;
        await doneInput?.().catch(() => {});

        await sendFileOrDirectWrite(res, ctx, outHandle.path, input.remoteOutputPath, startedAtMs, undefined, signal);
      } finally {
        await cleanupOutput?.().catch(() => {});
        await cleanupInput?.().catch(() => {});
      }
    });
  } finally {
    cleanupTimer();
  }
}

export async function handleVideoFrame(req: IncomingMessage, res: ServerResponse, ctx: RouteContext): Promise<void> {
  const { signal, cleanup: cleanupTimer } = createRequestAbortController(req, res, ctx.config.videoTimeoutMs);

  try {
    await runWithSemaphore(ctx.semaphores.video, signal, async () => {
      let cleanupInput: (() => Promise<void>) | undefined;
      try {
        const input = await resolveSingleInput(req, ctx, VideoFrameOptionsSchema, { optionalOptions: true, signal });
        cleanupInput = input.cleanup;

        const safeOutputOptions = enforceSingleFrameOptions(input.options.outputOptions ?? []);
        assertSafeFfmpegOptions(input.options.inputOptions ?? [], safeOutputOptions);
        const frameOptions = { ...input.options, outputOptions: safeOutputOptions };

        const frameBuffer = await runMediaOp(signal, () =>
          ctx.executor.getVideoFrame(input.inputPath, frameOptions, signal),
        );

        const doneInput = cleanupInput;
        cleanupInput = undefined;
        await doneInput?.().catch(() => {});

        await sendBinaryBuffer(res, ctx, frameBuffer, signal);
      } finally {
        await cleanupInput?.().catch(() => {});
      }
    });
  } finally {
    cleanupTimer();
  }
}

export async function handleVideoProbe(req: IncomingMessage, res: ServerResponse, ctx: RouteContext): Promise<void> {
  const { signal, cleanup: cleanupTimer } = createRequestAbortController(req, res, ctx.config.videoTimeoutMs);

  try {
    await runWithSemaphore(ctx.semaphores.metadata, signal, async () => {
      let cleanupInput: (() => Promise<void>) | undefined;
      try {
        const input = await resolveSingleInput(req, ctx, ProbeOptionsSchema, { optionalOptions: true, signal });
        cleanupInput = input.cleanup;

        const info = await runMediaOp(signal, () => ctx.executor.probe(input.inputPath, input.options, signal));

        const doneInput = cleanupInput;
        cleanupInput = undefined;
        await doneInput?.().catch(() => {});

        await sendJson(res, 200, info, signal);
      } finally {
        await cleanupInput?.().catch(() => {});
      }
    });
  } finally {
    cleanupTimer();
  }
}

export async function handleVideoProbePackets(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: RouteContext,
): Promise<void> {
  const { signal, cleanup: cleanupTimer } = createRequestAbortController(req, res, ctx.config.videoTimeoutMs);

  try {
    await runWithSemaphore(ctx.semaphores.metadata, signal, async () => {
      let cleanupInput: (() => Promise<void>) | undefined;
      try {
        const input = await resolveSingleInput(req, ctx, ProbePacketsOptionsSchema, { signal });
        cleanupInput = input.cleanup;

        const packets = await runMediaOp(signal, () =>
          ctx.executor.probePackets(input.inputPath, input.options, signal),
        );

        const doneInput = cleanupInput;
        cleanupInput = undefined;
        await doneInput?.().catch(() => {});

        await sendJson(res, 200, packets, signal);
      } finally {
        await cleanupInput?.().catch(() => {});
      }
    });
  } finally {
    cleanupTimer();
  }
}
