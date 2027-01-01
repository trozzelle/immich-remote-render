import { z } from 'zod';

export class RendererUnavailableError extends Error {
  readonly code = 'RENDERER_UNAVAILABLE' as const;
  readonly immediateBreaker: boolean;

  constructor(message: string, options?: { cause?: unknown; immediateBreaker?: boolean }) {
    super(message, options?.cause ? { cause: options.cause } : undefined);
    this.name = 'RendererUnavailableError';
    this.immediateBreaker = options?.immediateBreaker ?? false;
  }
}

export class RendererBusyError extends Error {
  readonly code = 'RENDERER_BUSY' as const;
  readonly retryAfterMs: number;

  constructor(message: string, retryAfterMs = 1000) {
    super(message);
    this.name = 'RendererBusyError';
    this.retryAfterMs = retryAfterMs;
  }
}

export class RendererAuthError extends Error {
  readonly code = 'RENDERER_AUTH' as const;
  readonly statusCode: number;

  constructor(message: string, statusCode = 401) {
    super(message);
    this.name = 'RendererAuthError';
    this.statusCode = statusCode;
  }
}

export class PathNotAccessibleError extends Error {
  readonly code = 'PATH_NOT_ACCESSIBLE' as const;
  readonly remotePath: string;

  constructor(remotePath: string, message?: string) {
    super(message ?? `Remote path not accessible: ${remotePath}`);
    this.name = 'PathNotAccessibleError';
    this.remotePath = remotePath;
  }
}

export class MediaExecutionError extends Error {
  readonly code: string;
  readonly stderr?: string;

  constructor(message: string, details?: { code?: string; stderr?: string; cause?: unknown }) {
    super(message, details?.cause ? { cause: details.cause } : undefined);
    this.name = 'MediaExecutionError';
    this.code = details?.code ?? 'MEDIA_ERROR';
    this.stderr = details?.stderr;
  }
}

export function isAvailabilityError(error: unknown): error is RendererUnavailableError | RendererBusyError {
  return error instanceof RendererUnavailableError || error instanceof RendererBusyError;
}

export const ErrorEnvelopeSchema = z.object({
  code: z.string(),
  message: z.string(),
  stderr: z.string().optional(),
  retryAfterMs: z.number().int().nonnegative().optional(),
  remotePath: z.string().optional(),
});

export type ErrorEnvelope = z.infer<typeof ErrorEnvelopeSchema>;
