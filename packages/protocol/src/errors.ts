import { z } from 'zod';

const BRAND_UNAVAILABLE = Symbol.for('immich-remote-render.Error.RendererUnavailable');
const BRAND_BUSY = Symbol.for('immich-remote-render.Error.RendererBusy');
const BRAND_AUTH = Symbol.for('immich-remote-render.Error.RendererAuth');
const BRAND_PATH = Symbol.for('immich-remote-render.Error.PathNotAccessible');
const BRAND_MEDIA = Symbol.for('immich-remote-render.Error.MediaExecution');

function hasBrand(err: unknown, brand: symbol, code: string): boolean {
  if (!err || typeof err !== 'object') return false;
  const rec = err as Record<PropertyKey, unknown>;
  return rec[brand] === true || rec.code === code;
}

export class RendererUnavailableError extends Error {
  readonly [BRAND_UNAVAILABLE] = true;
  readonly code = 'RENDERER_UNAVAILABLE' as const;
  readonly immediateBreaker: boolean;

  constructor(message: string, options?: { cause?: unknown; immediateBreaker?: boolean }) {
    super(message, options?.cause ? { cause: options.cause } : undefined);
    this.name = 'RendererUnavailableError';
    this.immediateBreaker = options?.immediateBreaker ?? false;
  }
}

export class RendererBusyError extends Error {
  readonly [BRAND_BUSY] = true;
  readonly code = 'RENDERER_BUSY' as const;
  readonly retryAfterMs: number;

  constructor(message: string, retryAfterMs = 1000) {
    super(message);
    this.name = 'RendererBusyError';
    this.retryAfterMs = retryAfterMs;
  }
}

export class RendererAuthError extends Error {
  readonly [BRAND_AUTH] = true;
  readonly code = 'RENDERER_AUTH' as const;
  readonly statusCode: number;

  constructor(message: string, statusCode = 401) {
    super(message);
    this.name = 'RendererAuthError';
    this.statusCode = statusCode;
  }
}

export class PathNotAccessibleError extends Error {
  readonly [BRAND_PATH] = true;
  readonly code = 'PATH_NOT_ACCESSIBLE' as const;
  readonly remotePath: string;

  constructor(remotePath: string, message?: string) {
    super(message ?? `Remote path not accessible: ${remotePath}`);
    this.name = 'PathNotAccessibleError';
    this.remotePath = remotePath;
  }
}

export class MediaExecutionError extends Error {
  readonly [BRAND_MEDIA] = true;
  readonly code: string;
  readonly stderr?: string;

  constructor(message: string, details?: { code?: string; stderr?: string; cause?: unknown }) {
    super(message, details?.cause ? { cause: details.cause } : undefined);
    this.name = 'MediaExecutionError';
    this.code = details?.code ?? 'MEDIA_ERROR';
    this.stderr = details?.stderr;
  }
}

export function isRendererUnavailableError(error: unknown): error is RendererUnavailableError {
  return error instanceof RendererUnavailableError || hasBrand(error, BRAND_UNAVAILABLE, 'RENDERER_UNAVAILABLE');
}

export function isRendererBusyError(error: unknown): error is RendererBusyError {
  return error instanceof RendererBusyError || hasBrand(error, BRAND_BUSY, 'RENDERER_BUSY');
}

export function isRendererAuthError(error: unknown): error is RendererAuthError {
  return error instanceof RendererAuthError || hasBrand(error, BRAND_AUTH, 'RENDERER_AUTH');
}

export function isPathNotAccessibleError(error: unknown): error is PathNotAccessibleError {
  return error instanceof PathNotAccessibleError || hasBrand(error, BRAND_PATH, 'PATH_NOT_ACCESSIBLE');
}

export function isMediaExecutionError(error: unknown): error is MediaExecutionError {
  if (error instanceof MediaExecutionError) return true;
  if (!error || typeof error !== 'object') return false;
  return (error as Record<PropertyKey, unknown>)[BRAND_MEDIA] === true;
}

export function isAvailabilityError(error: unknown): error is RendererUnavailableError | RendererBusyError {
  return isRendererUnavailableError(error) || isRendererBusyError(error);
}

export const ErrorEnvelopeSchema = z.object({
  code: z.string(),
  message: z.string(),
  stderr: z.string().optional(),
  retryAfterMs: z.number().int().nonnegative().optional(),
  remotePath: z.string().optional(),
});

export type ErrorEnvelope = z.infer<typeof ErrorEnvelopeSchema>;
