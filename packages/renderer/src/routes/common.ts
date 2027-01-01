import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { pipeline } from 'node:stream/promises';
import { z, ZodError } from 'zod';
import {
  decodeOptionsHeader,
  PathRequestBodySchema,
  redactText,
  RendererBusyError,
  type VideoInterfaces,
} from '@immich-remote-render/protocol';
import type { RendererConfig } from '../config.js';
import type { BitmapHandle, MediaExecutor } from '../executor.js';
import type { StructuredLogger } from '../logger.js';
import type { PathGuard } from '../path-guard.js';
import type { DomainSemaphore } from '../semaphore.js';
import type { SessionRegistry } from '../sessions.js';
import { PayloadTooLargeError, type TempFileManager } from '../temp-files.js';

export interface MetricsCounters {
  requestsTotal: number;
  requestsByRoute: Record<string, number>;
  errorsByStatus: Record<string, number>;
  bytesIn: number;
  bytesOut: number;
}

export interface RouteContext {
  config: RendererConfig;
  executor: MediaExecutor;
  pathGuard: PathGuard;
  tempFiles: TempFileManager;
  sessions: SessionRegistry<BitmapHandle>;
  semaphores: {
    video: DomainSemaphore;
    thumbnail: DomainSemaphore;
    metadata: DomainSemaphore;
  };
  logger: StructuredLogger;
  metrics: MetricsCounters;
  startedAtMs: number;
  getVideoInterfaces: () => Promise<VideoInterfaces>;
}

export class HttpRouteError extends Error {
  constructor(
    readonly statusCode: number,
    readonly code: string,
    message: string,
    readonly details?: { stderr?: string; retryAfterMs?: number; remotePath?: string },
  ) {
    super(message);
    this.name = 'HttpRouteError';
  }
}

export function getHeaderString(req: IncomingMessage, name: string): string | undefined {
  const val = req.headers[name.toLowerCase()];
  if (Array.isArray(val)) return val[0];
  return val;
}

export function sendJson(res: ServerResponse, statusCode: number, body: unknown): void {
  const payload = JSON.stringify(body);
  const buf = Buffer.from(payload, 'utf8');
  if (!res.headersSent) {
    res.writeHead(statusCode, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': String(buf.length),
    });
  }
  res.end(buf);
}

export function sendBinaryBuffer(res: ServerResponse, ctx: RouteContext, buf: Buffer, statusCode = 200): void {
  ctx.metrics.bytesOut += buf.length;
  if (!res.headersSent) {
    res.writeHead(statusCode, {
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(buf.length),
    });
  }
  res.end(buf);
}

export async function sendFileOrDirectWrite(
  res: ServerResponse,
  ctx: RouteContext,
  outputFilePath: string,
  remoteOutputPath: string | undefined,
  startedAtMs: number,
  okFlag?: boolean,
): Promise<void> {
  if (remoteOutputPath) {
    const bytes = await ctx.tempFiles.atomicDirectWriteFromFile(outputFilePath, remoteOutputPath);
    const durationMs = Math.max(0, Date.now() - startedAtMs);
    sendJson(res, 200, {
      writtenDirect: true,
      bytes,
      durationMs,
      ...(okFlag !== undefined ? { ok: okFlag } : {}),
    });
    return;
  }

  const stat = await fs.stat(outputFilePath);
  ctx.metrics.bytesOut += stat.size;
  res.writeHead(200, {
    'Content-Type': 'application/octet-stream',
    'Content-Length': String(stat.size),
  });
  await pipeline(fsSync.createReadStream(outputFilePath), res);
}

export async function readJsonBody<TSchema extends z.ZodTypeAny>(
  req: IncomingMessage,
  schema: TSchema,
  maxBytes = 1024 * 1024,
): Promise<z.output<TSchema>> {
  const contentLengthHeader = getHeaderString(req, 'content-length');
  if (contentLengthHeader) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      throw new PayloadTooLargeError(maxBytes);
    }
  }

  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      throw new PayloadTooLargeError(maxBytes);
    }
    chunks.push(buf);
  }

  const rawText = Buffer.concat(chunks).toString('utf8');
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    throw new HttpRouteError(400, 'BAD_REQUEST', 'Invalid JSON request body');
  }

  try {
    return schema.parse(parsed) as z.output<TSchema>;
  } catch (err) {
    if (err instanceof ZodError) {
      throw new HttpRouteError(400, 'BAD_REQUEST', `Invalid request body: ${err.issues[0]?.message ?? err.message}`);
    }
    throw err;
  }
}

export interface ResolvedSingleInput<TOpts> {
  inputPath: string;
  options: TOpts;
  remoteOutputPath?: string;
  outputExt?: string;
  cleanup(): Promise<void>;
}

export async function validateOptionalWritePath(
  pathGuard: PathGuard,
  remoteOutputPath: string | undefined,
): Promise<string | undefined> {
  if (!remoteOutputPath) return undefined;
  const resolved = await pathGuard.resolveWritablePath(remoteOutputPath);
  if (!resolved.ok) {
    throw new HttpRouteError(resolved.status, 'FORBIDDEN', resolved.reason, { remotePath: remoteOutputPath });
  }
  return resolved.path;
}

export async function resolveSingleInput<TSchema extends z.ZodTypeAny>(
  req: IncomingMessage,
  ctx: RouteContext,
  optionsSchema: TSchema,
  opts?: { optionalOptions?: boolean },
): Promise<ResolvedSingleInput<z.output<TSchema>>> {
  const contentType = (getHeaderString(req, 'content-type') ?? '').toLowerCase();

  if (contentType.includes('application/json')) {
    const body = await readJsonBody(req, PathRequestBodySchema);
    let parsedOptions: z.output<TSchema>;
    try {
      parsedOptions = optionsSchema.parse(body.options ?? {}) as z.output<TSchema>;
    } catch (err) {
      const msg = err instanceof ZodError ? err.issues[0]?.message ?? err.message : String(err);
      throw new HttpRouteError(400, 'BAD_REQUEST', `Invalid options: ${msg}`);
    }

    const remoteOutputPath = await validateOptionalWritePath(ctx.pathGuard, body.remoteOutputPath);
    const resolvedRead = await ctx.pathGuard.resolveReadablePath(body.remotePath);
    if (!resolvedRead.ok) {
      throw new HttpRouteError(
        resolvedRead.status,
        resolvedRead.status === 409 ? 'PATH_NOT_ACCESSIBLE' : 'FORBIDDEN',
        resolvedRead.reason,
        { remotePath: body.remotePath },
      );
    }

    return {
      inputPath: resolvedRead.path,
      options: parsedOptions,
      remoteOutputPath,
      outputExt: body.outputExt,
      cleanup: async () => {},
    };
  }

  const rawOptionsHeader = getHeaderString(req, 'x-irr-options');
  let parsedOptions: z.output<TSchema>;
  try {
    if (!rawOptionsHeader && opts?.optionalOptions) {
      parsedOptions = optionsSchema.parse({}) as z.output<TSchema>;
    } else {
      const decoded = decodeOptionsHeader(rawOptionsHeader, z.unknown());
      parsedOptions = optionsSchema.parse(decoded) as z.output<TSchema>;
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    throw new HttpRouteError(400, 'BAD_REQUEST', msg);
  }

  const rawRemoteOutput = getHeaderString(req, 'x-irr-remote-output-path');
  const remoteOutputPath = await validateOptionalWritePath(ctx.pathGuard, rawRemoteOutput);

  const contentLengthHeader = getHeaderString(req, 'content-length');
  if (contentLengthHeader) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > ctx.config.maxUploadBytes) {
      throw new PayloadTooLargeError(ctx.config.maxUploadBytes);
    }
  }

  const filename = getHeaderString(req, 'x-irr-filename');
  const outputExt = getHeaderString(req, 'x-irr-output-ext');
  const tempHandle = await ctx.tempFiles.receiveStreamToTemp(req, filename);
  ctx.metrics.bytesIn += tempHandle.bytes;

  return {
    inputPath: tempHandle.path,
    options: parsedOptions,
    remoteOutputPath,
    outputExt,
    cleanup: tempHandle.cleanup,
  };
}

export function createRequestAbortController(
  req: IncomingMessage,
  timeoutMs: number,
): { signal: AbortSignal; cleanup(): void } {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(new HttpRouteError(504, 'TIMEOUT', `Execution timed out after ${timeoutMs}ms`));
  }, timeoutMs);
  timer.unref();

  const onClose = () => {
    if (!req.complete) {
      controller.abort(new HttpRouteError(499, 'CLIENT_CLOSED', 'Client closed connection before request completed'));
    }
  };
  req.on('close', onClose);

  return {
    signal: controller.signal,
    cleanup() {
      clearTimeout(timer);
      req.off('close', onClose);
    },
  };
}

export async function runWithSemaphore<T>(
  semaphore: DomainSemaphore,
  signal: AbortSignal,
  fn: () => Promise<T>,
): Promise<T> {
  const release = await semaphore.acquire(signal);
  try {
    return await fn();
  } finally {
    release();
  }
}

function extractStderr(err: unknown): string | undefined {
  if (err && typeof err === 'object' && 'stderr' in err) {
    const raw = (err as { stderr?: unknown }).stderr;
    if (typeof raw === 'string' && raw.trim().length > 0) {
      return redactText(raw);
    }
  }
  return undefined;
}

export async function runMediaOp<T>(signal: AbortSignal, fn: () => Promise<T>): Promise<T> {
  if (signal.aborted) {
    throw signal.reason ?? new HttpRouteError(504, 'TIMEOUT', 'Operation aborted');
  }

  let abortHandler: (() => void) | undefined;
  const abortPromise = new Promise<never>((_, reject) => {
    abortHandler = () => {
      reject(signal.reason ?? new HttpRouteError(504, 'TIMEOUT', 'Operation timed out'));
    };
    signal.addEventListener('abort', abortHandler, { once: true });
  });

  try {
    return await Promise.race([
      Promise.resolve()
        .then(fn)
        .catch((err) => {
          if (err instanceof HttpRouteError || err instanceof RendererBusyError || err instanceof PayloadTooLargeError) {
            throw err;
          }
          const message = err instanceof Error ? err.message : String(err);
          throw new HttpRouteError(422, 'MEDIA_ERROR', redactText(message), {
            stderr: extractStderr(err),
          });
        }),
      abortPromise,
    ]);
  } finally {
    if (abortHandler) {
      signal.removeEventListener('abort', abortHandler);
    }
  }
}

export function sendRouteError(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: RouteContext,
  err: unknown,
): void {
  let statusCode = 500;
  let code = 'INTERNAL_ERROR';
  let message = 'Internal renderer error';
  let stderr: string | undefined;
  let retryAfterMs: number | undefined;
  let remotePath: string | undefined;

  if (err instanceof HttpRouteError) {
    statusCode = err.statusCode;
    code = err.code;
    message = err.message;
    stderr = err.details?.stderr;
    retryAfterMs = err.details?.retryAfterMs;
    remotePath = err.details?.remotePath;
  } else if (err instanceof RendererBusyError) {
    statusCode = 503;
    code = err.code;
    message = err.message;
    retryAfterMs = err.retryAfterMs;
  } else if (err instanceof PayloadTooLargeError) {
    statusCode = 413;
    code = err.code;
    message = err.message;
  } else if (err instanceof ZodError) {
    statusCode = 400;
    code = 'BAD_REQUEST';
    message = err.issues[0]?.message ?? err.message;
  } else if (err instanceof Error) {
    message = err.message;
  }

  ctx.metrics.errorsByStatus[String(statusCode)] = (ctx.metrics.errorsByStatus[String(statusCode)] ?? 0) + 1;

  if (res.writableEnded || res.destroyed) return;

  if (!res.headersSent) {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json; charset=utf-8',
    };
    if (!req.complete) {
      headers.Connection = 'close';
    }
    if (statusCode === 503 && retryAfterMs !== undefined) {
      headers['Retry-After'] = String(Math.max(1, Math.ceil(retryAfterMs / 1000)));
    }
    const envelope: Record<string, unknown> = {
      code,
      message: redactText(message),
    };
    if (stderr) envelope.stderr = redactText(stderr);
    if (retryAfterMs !== undefined) envelope.retryAfterMs = retryAfterMs;
    if (remotePath) envelope.remotePath = remotePath;

    const buf = Buffer.from(JSON.stringify(envelope), 'utf8');
    headers['Content-Length'] = String(buf.length);
    res.writeHead(statusCode, headers);
    res.end(buf);
    return;
  }

  res.destroy();
}
