import crypto from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import https from 'node:https';
import path from 'node:path';
import type { Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import {
  type CapabilitiesResponse,
  CapabilitiesResponseSchema,
  type CopyTagGroupOptions,
  type DecodeImageOptions,
  DirectWriteResponseSchema,
  type EmbeddedImagesOptions,
  ErrorEnvelopeSchema,
  type ExtractBinaryTagOptions,
  type GenerateThumbhashOptions,
  type GenerateThumbnailOptions,
  type HealthResponse,
  HealthResponseSchema,
  MediaExecutionError,
  PathNotAccessibleError,
  type ProbeOptions,
  type ProbePacketsOptions,
  type ReadTagsOptions,
  RendererAuthError,
  RendererBusyError,
  RendererUnavailableError,
  type SessionOpenResponse,
  SessionOpenResponseSchema,
  type TranscodeOptions,
  type WriteExifOptions,
  encodeOptionsHeader,
  isAvailabilityError,
  isMediaExecutionError,
  isPathNotAccessibleError,
  isRendererAuthError,
  redactText,
} from '@immich-remote-render/protocol';
import { type PathMapping, mapLocalToRemote } from './path-map.js';

export interface RendererHttpClientOptions {
  apiKey?: string;
  videoTimeoutMs: number;
  requestTimeoutMs: number;
  pathMappings: PathMapping[];
  writeDirect: boolean;
}

const MAX_ERROR_BODY_BYTES = 256 * 1024;
const IMMEDIATE_ERROR_CODES = new Set(['ECONNREFUSED', 'EHOSTUNREACH', 'ENOTFOUND']);

function sanitizeFilename(filePath: string): string {
  const base = path.basename(filePath).replace(/["\r\n]/g, '_');
  return base.length > 0 ? base : 'upload.bin';
}

function encodeFilenameHeader(filePath: string): string {
  return encodeURIComponent(sanitizeFilename(filePath));
}

function encodeRemotePathHeader(remotePath: string): string {
  return Buffer.from(remotePath, 'utf8').toString('base64url');
}

function getContentTypeEssence(res: http.IncomingMessage): string {
  const raw = String(res.headers['content-type'] ?? '');
  return raw.split(';')[0]!.trim().toLowerCase();
}

function assertOctetStreamContentType(res: http.IncomingMessage, urlPath: string): void {
  const essence = getContentTypeEssence(res);
  if (essence !== 'application/octet-stream') {
    res.resume();
    throw new RendererUnavailableError(
      `Unexpected Content-Type ${JSON.stringify(essence || 'missing')} on ${urlPath} (expected application/octet-stream)`,
      { immediateBreaker: false },
    );
  }
}

function parseResultOkHeader(res: http.IncomingMessage): boolean {
  const raw = res.headers['x-irr-result-ok'];
  const val = (Array.isArray(raw) ? raw[0] : raw)?.trim().toLowerCase();
  if (val === 'false') {
    return false;
  }
  return true;
}

function combineSignals(timeoutMs: number, signal?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs);
  return signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal;
}

function mapTransportError(err: unknown): Error {
  if (
    isAvailabilityError(err) ||
    isRendererAuthError(err) ||
    isPathNotAccessibleError(err) ||
    isMediaExecutionError(err)
  ) {
    return err;
  }
  const errorObj = err as NodeJS.ErrnoException | undefined;
  if (errorObj?.name === 'AbortError') {
    return new RendererUnavailableError(redactText(errorObj.message || 'Request aborted or timed out'), {
      cause: err,
      immediateBreaker: false,
    });
  }
  const code = errorObj?.code ?? '';
  const msg = redactText(errorObj?.message ?? String(err));
  return new RendererUnavailableError(msg, {
    cause: err,
    immediateBreaker: IMMEDIATE_ERROR_CODES.has(code),
  });
}

async function readBufferCapped(res: http.IncomingMessage, limitBytes: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of res) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array);
    total += buf.length;
    if (total <= limitBytes) {
      chunks.push(buf);
    }
  }
  return Buffer.concat(chunks);
}

async function readFullBuffer(res: http.IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of res) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array));
  }
  return Buffer.concat(chunks);
}

async function parseHttpError(res: http.IncomingMessage, urlPath: string): Promise<Error> {
  const status = res.statusCode ?? 500;
  const rawBuf = await readBufferCapped(res, MAX_ERROR_BODY_BYTES).catch(() => Buffer.alloc(0));
  const rawText = rawBuf.toString('utf8');

  let envelope: {
    code: string;
    message: string;
    stderr?: string;
    retryAfterMs?: number;
    remotePath?: string;
  } | null = null;

  try {
    const parsed = ErrorEnvelopeSchema.safeParse(JSON.parse(rawText));
    if (parsed.success) {
      envelope = parsed.data;
    }
  } catch {
    // Non-JSON error body
  }

  const msg = redactText(envelope?.message ?? (rawText.trim() || `HTTP ${status} on ${urlPath}`));

  if (status === 400) {
    return new MediaExecutionError(msg, { code: envelope?.code ?? 'BAD_REQUEST' });
  }
  if (status === 401 || status === 403) {
    return new RendererAuthError(msg, status);
  }
  if (status === 409) {
    return new PathNotAccessibleError(envelope?.remotePath ?? '', msg);
  }
  if (status === 413) {
    return new MediaExecutionError(msg, { code: envelope?.code ?? 'PAYLOAD_TOO_LARGE' });
  }
  if (status === 422) {
    return new MediaExecutionError(msg, {
      code: envelope?.code ?? 'MEDIA_ERROR',
      stderr: envelope?.stderr ? redactText(envelope.stderr) : undefined,
    });
  }
  if (status === 503) {
    const retryHeader = res.headers['retry-after'];
    const retryStr = Array.isArray(retryHeader) ? retryHeader[0] : retryHeader;
    const headerMs = retryStr ? Number.parseFloat(retryStr) * 1000 : Number.NaN;
    const retryAfterMs =
      envelope?.retryAfterMs ?? (Number.isFinite(headerMs) && headerMs > 0 ? Math.round(headerMs) : 1000);
    return new RendererBusyError(msg, retryAfterMs);
  }
  if (status === 404 || status === 410) {
    return new RendererUnavailableError(msg, { immediateBreaker: false });
  }

  return new RendererUnavailableError(msg, { immediateBreaker: false });
}

const noop = () => {};

function drainResponseSafely(res: http.IncomingMessage): void {
  res.on('error', noop);
  if (res.closed) {
    res.removeListener('error', noop);
  } else {
    res.once('close', () => {
      queueMicrotask(() => res.removeListener('error', noop));
    });
  }
  res.resume();
}

function assertResponseAndSignalReady(res: http.IncomingMessage, signal: AbortSignal): void {
  if (signal.aborted) {
    drainResponseSafely(res);
    throw signal.reason ?? Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
  }
  if (res.errored) {
    throw res.errored;
  }
  if (res.destroyed && !res.complete && !res.readableEnded) {
    throw new RendererUnavailableError('Renderer response closed prematurely', { immediateBreaker: false });
  }
}

async function closeOwnedStream(stream: fsSync.WriteStream): Promise<void> {
  stream.on('error', noop);
  if (stream.closed) {
    stream.removeListener('error', noop);
    return;
  }

  await new Promise<void>((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      stream.removeListener('close', finish);
      queueMicrotask(() => stream.removeListener('error', noop));
      resolve();
    };
    stream.once('close', finish);
    if (!stream.destroyed) {
      stream.destroy();
    }
    if (stream.closed) {
      finish();
    }
  });
}

function wrapLocalOutputError(err: unknown, targetLabel: string): MediaExecutionError {
  if (isMediaExecutionError(err)) {
    return err;
  }
  const errno = err as NodeJS.ErrnoException | undefined;
  const code = typeof errno?.code === 'string' && errno.code.length > 0 ? errno.code : 'WRITE_ERROR';
  const detail = redactText(errno?.message ?? String(err));
  return new MediaExecutionError(
    `Local output write failed (${code}) for ${redactText(targetLabel)}: ${detail}`,
    { code: `LOCAL_OUTPUT_${code}`, cause: err },
  );
}

async function pipeResponseToWritable(
  res: http.IncomingMessage,
  dest: Writable,
  signal: AbortSignal,
  targetLabel: string,
): Promise<void> {
  assertResponseAndSignalReady(res, signal);
  if (dest.errored || dest.destroyed || dest.writableEnded) {
    drainResponseSafely(res);
    throw wrapLocalOutputError(
      dest.errored ?? new Error('Destination stream is closed or not writable'),
      targetLabel,
    );
  }

  let sourceError: unknown = null;
  let sourceEndedEarly = false;
  let destError: unknown = null;
  let destClosedEarly = false;

  const onResError = (err: unknown) => {
    if (!destError && !destClosedEarly && !sourceError) {
      sourceError = err;
    }
  };
  const onResAborted = () => {
    if (!destError && !destClosedEarly) {
      sourceEndedEarly = true;
    }
  };
  const onResClose = () => {
    if (!res.complete && !res.readableEnded && !destError && !destClosedEarly) {
      sourceEndedEarly = true;
    }
  };
  const onDestError = (err: unknown) => {
    if (!sourceError && !sourceEndedEarly && !signal.aborted && !destError) {
      destError = err;
    }
  };
  const onDestClose = () => {
    if (!dest.writableFinished && !sourceError && !sourceEndedEarly && !signal.aborted) {
      destClosedEarly = true;
    }
  };

  res.on('error', onResError);
  res.on('aborted', onResAborted);
  res.on('close', onResClose);
  dest.on('error', onDestError);
  dest.on('close', onDestClose);

  try {
    await pipeline(res, dest, { signal });
  } catch (err) {
    if (signal.aborted) {
      throw err;
    }
    if (destError !== null || destClosedEarly) {
      throw wrapLocalOutputError(destError ?? err, targetLabel);
    }
    throw err;
  } finally {
    res.removeListener('error', onResError);
    res.removeListener('aborted', onResAborted);
    res.removeListener('close', onResClose);
    dest.removeListener('error', onDestError);
    dest.removeListener('close', onDestClose);
  }
}

async function writeResponseAtomically(
  res: http.IncomingMessage,
  outputPath: string,
  signal: AbortSignal,
): Promise<void> {
  assertResponseAndSignalReady(res, signal);

  const dir = path.dirname(outputPath);
  const base = path.basename(outputPath);
  const tmpPath = path.join(dir, `${base}.irr.${crypto.randomBytes(6).toString('hex')}.tmp`);
  try {
    await fs.mkdir(dir, { recursive: true });
  } catch (err) {
    drainResponseSafely(res);
    throw wrapLocalOutputError(err, outputPath);
  }

  // Re-check cancellation and response health after awaiting fs.mkdir()
  // so we never open a temporary output stream for an already-aborted/dropped response.
  assertResponseAndSignalReady(res, signal);

  let ws: fsSync.WriteStream;
  try {
    ws = fsSync.createWriteStream(tmpPath);
  } catch (err) {
    drainResponseSafely(res);
    throw wrapLocalOutputError(err, outputPath);
  }

  // Retain an error handler on the owned WriteStream through destruction and closure
  // so delayed async open/close errors can never crash the worker process.
  ws.on('error', noop);
  try {
    await pipeResponseToWritable(res, ws, signal, outputPath);
  } catch (err) {
    await closeOwnedStream(ws);
    await fs.rm(tmpPath, { force: true }).catch(() => {});
    throw err;
  } finally {
    if (ws.closed) {
      ws.removeListener('error', noop);
    } else {
      ws.once('close', () => {
        queueMicrotask(() => ws.removeListener('error', noop));
      });
    }
  }

  if (signal.aborted) {
    await closeOwnedStream(ws);
    await fs.rm(tmpPath, { force: true }).catch(() => {});
    throw signal.reason ?? Object.assign(new Error('The operation was aborted'), { name: 'AbortError' });
  }
  try {
    await fs.rename(tmpPath, outputPath);
  } catch (err) {
    await fs.rm(tmpPath, { force: true }).catch(() => {});
    throw wrapLocalOutputError(err, outputPath);
  }
}

async function pipeReadableIntoRequest(
  readable: NodeJS.ReadableStream,
  req: http.ClientRequest,
  signal: AbortSignal,
): Promise<void> {
  // Retain a fallback error handler on the owned readable stream until it closes,
  // so delayed async open/read failures during destruction after abort/req-close
  // cannot become unhandled 'error' events.
  readable.on('error', noop);
  const detachNoopOnClose = () => {
    const withState = readable as { closed?: boolean };
    if (withState.closed) {
      readable.removeListener('error', noop);
    } else {
      readable.once('close', () => {
        queueMicrotask(() => readable.removeListener('error', noop));
      });
    }
  };

  await new Promise<void>((resolve, reject) => {
    let settled = false;

    const cleanup = () => {
      signal.removeEventListener('abort', onAbort);
      readable.removeListener('data', onData);
      readable.removeListener('end', onEnd);
      readable.removeListener('error', onReadableError);
      req.removeListener('drain', onDrain);
      req.removeListener('error', onReqError);
      req.removeListener('close', onClose);
    };

    const fail = (err: Error) => {
      if (settled) return;
      settled = true;
      cleanup();
      detachNoopOnClose();
      if ('destroy' in readable && typeof readable.destroy === 'function') {
        readable.destroy();
      }
      reject(err);
    };

    const onAbort = () => {
      const err = new Error('Upload aborted');
      err.name = 'AbortError';
      fail(err);
    };

    const onDrain = () => {
      if ('resume' in readable && typeof readable.resume === 'function') {
        readable.resume();
      }
    };

    const onData = (chunk: Buffer | string) => {
      if (settled) return;
      const canContinue = req.write(chunk);
      if (!canContinue && 'pause' in readable && typeof readable.pause === 'function') {
        readable.pause();
      }
    };

    const onEnd = () => {
      if (settled) return;
      settled = true;
      cleanup();
      detachNoopOnClose();
      resolve();
    };

    const onReadableError = (err: Error) => {
      const code = (err as NodeJS.ErrnoException).code ?? 'READ_ERROR';
      fail(
        new MediaExecutionError(`Local input read failed (${code}): ${redactText(err.message)}`, {
          code: `LOCAL_INPUT_${code}`,
          cause: err,
        }),
      );
    };

    const onReqError = (err: Error) => {
      fail(err);
    };

    const onClose = () => {
      if (!settled) {
        fail(new Error('Request closed before upload finished'));
      }
    };

    if (signal.aborted) {
      onAbort();
      return;
    }

    signal.addEventListener('abort', onAbort, { once: true });
    readable.on('data', onData);
    readable.on('end', onEnd);
    readable.on('error', onReadableError);
    req.on('drain', onDrain);
    req.on('error', onReqError);
    req.on('close', onClose);
  });
}

async function writeChunkToReq(req: http.ClientRequest, data: string | Buffer): Promise<void> {
  if (!req.write(data)) {
    await new Promise<void>((resolve, reject) => {
      const onDrain = () => {
        req.removeListener('error', onErr);
        resolve();
      };
      const onErr = (err: Error) => {
        req.removeListener('drain', onDrain);
        reject(err);
      };
      req.once('drain', onDrain);
      req.once('error', onErr);
    });
  }
}

export class RendererHttpClient {
  private readonly apiKey?: string;
  private readonly videoTimeoutMs: number;
  private readonly requestTimeoutMs: number;
  private readonly pathMappings: PathMapping[];
  private readonly writeDirect: boolean;

  constructor(options: RendererHttpClientOptions) {
    this.apiKey = options.apiKey;
    this.videoTimeoutMs = options.videoTimeoutMs;
    this.requestTimeoutMs = options.requestTimeoutMs;
    this.pathMappings = options.pathMappings;
    this.writeDirect = options.writeDirect;
  }

  private authHeaders(includeAuth: boolean): Record<string, string> {
    if (!includeAuth || !this.apiKey) return {};
    return { Authorization: `Bearer ${this.apiKey}` };
  }

  private async requestWithHandler<T>(options: {
    baseUrl: string;
    method: 'GET' | 'POST' | 'DELETE';
    urlPath: string;
    headers?: Record<string, string>;
    includeAuth?: boolean;
    timeoutMs: number;
    signal?: AbortSignal;
    sendBody?: (req: http.ClientRequest, combinedSignal: AbortSignal) => Promise<void>;
    handleResponse: (res: http.IncomingMessage, combinedSignal: AbortSignal) => Promise<T>;
  }): Promise<T> {
    const targetUrl = new URL(options.urlPath, options.baseUrl.endsWith('/') ? options.baseUrl : `${options.baseUrl}/`);
    const transport = targetUrl.protocol === 'https:' ? https : http;
    const combinedSignal = combineSignals(options.timeoutMs, options.signal);

    return new Promise<T>((resolve, reject) => {
      let settled = false;
      let responseReceived = false;

      const finishResolve = (val: T) => {
        if (settled) return;
        settled = true;
        resolve(val);
      };

      const finishReject = (err: unknown) => {
        if (settled) return;
        settled = true;
        reject(mapTransportError(err));
      };

      const req = transport.request(
        targetUrl,
        {
          method: options.method,
          signal: combinedSignal,
          headers: {
            ...this.authHeaders(options.includeAuth ?? true),
            ...options.headers,
          },
        },
        (res) => {
          responseReceived = true;
          // Retain a fallback error listener on res until close so a socket drop during
          // async preflight (e.g. fs.mkdir) or post-rejection draining never crashes Node.
          res.on('error', noop);
          if (res.closed) {
            res.removeListener('error', noop);
          } else {
            res.once('close', () => {
              queueMicrotask(() => res.removeListener('error', noop));
            });
          }
          void (async () => {
            try {
              if ((res.statusCode ?? 500) >= 300) {
                const httpErr = await parseHttpError(res, options.urlPath);
                finishReject(httpErr);
                return;
              }
              const val = await options.handleResponse(res, combinedSignal);
              finishResolve(val);
            } catch (err) {
              finishReject(err);
            }
          })();
        },
      );

      req.on('error', (err) => {
        // Give any in-flight error HTTP response precedence over EPIPE from early server close.
        if (!responseReceived) {
          finishReject(err);
        }
      });

      if (options.sendBody) {
        void options
          .sendBody(req, combinedSignal)
          .then(() => {
            if (!req.writableEnded) {
              req.end();
            }
          })
          .catch((err) => {
            if (!responseReceived) {
              finishReject(err);
              req.destroy();
            }
          });
      } else {
        req.end();
      }
    });
  }

  private async requestJson<T>(options: {
    baseUrl: string;
    method: 'GET' | 'POST' | 'DELETE';
    urlPath: string;
    body?: unknown;
    includeAuth?: boolean;
    timeoutMs?: number;
    signal?: AbortSignal;
  }): Promise<T> {
    const payload = options.body !== undefined ? Buffer.from(JSON.stringify(options.body), 'utf8') : undefined;
    return this.requestWithHandler<T>({
      baseUrl: options.baseUrl,
      method: options.method,
      urlPath: options.urlPath,
      includeAuth: options.includeAuth,
      timeoutMs: options.timeoutMs ?? this.requestTimeoutMs,
      signal: options.signal,
      headers: payload
        ? {
            'Content-Type': 'application/json',
            'Content-Length': String(payload.length),
          }
        : undefined,
      sendBody: payload
        ? async (req) => {
            req.write(payload);
          }
        : undefined,
      handleResponse: async (res) => {
        if (res.statusCode === 204) {
          res.resume();
          return undefined as T;
        }
        const buf = await readFullBuffer(res);
        return JSON.parse(buf.toString('utf8')) as T;
      },
    });
  }

  private async sendSingleInputRequest<T>(options: {
    baseUrl: string;
    urlPath: string;
    input: string | Buffer;
    requestOptions: unknown;
    outputExt?: string;
    remoteOutputPath?: string;
    timeoutMs?: number;
    signal?: AbortSignal;
    handleResponse: (res: http.IncomingMessage, combinedSignal: AbortSignal) => Promise<T>;
  }): Promise<T> {
    const timeoutMs = options.timeoutMs ?? this.requestTimeoutMs;

    if (typeof options.input === 'string') {
      const remotePath = mapLocalToRemote(options.input, this.pathMappings);
      if (remotePath) {
        try {
          const jsonBody = Buffer.from(
            JSON.stringify({
              remotePath,
              ...(options.remoteOutputPath ? { remoteOutputPath: options.remoteOutputPath } : {}),
              options: options.requestOptions ?? {},
              ...(options.outputExt ? { outputExt: options.outputExt } : {}),
            }),
            'utf8',
          );
          return await this.requestWithHandler<T>({
            baseUrl: options.baseUrl,
            method: 'POST',
            urlPath: options.urlPath,
            timeoutMs,
            signal: options.signal,
            headers: {
              'Content-Type': 'application/json',
              'Content-Length': String(jsonBody.length),
            },
            sendBody: async (req) => {
              req.write(jsonBody);
            },
            handleResponse: options.handleResponse,
          });
        } catch (err) {
          if (!isPathNotAccessibleError(err)) {
            throw err;
          }
          // 409 PATH_NOT_ACCESSIBLE: transparently retry once via HTTP streaming.
        }
      }

      let statSize: number;
      try {
        const st = await fs.stat(options.input);
        statSize = st.size;
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'ENOENT' || code === 'EACCES') {
          throw new MediaExecutionError(`Local input file not readable: ${options.input}`, { cause: err });
        }
        throw err;
      }

      const filePath = options.input;
      const headers: Record<string, string> = {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(statSize),
        'X-IRR-Options': encodeOptionsHeader(options.requestOptions ?? {}),
        'X-IRR-Filename': encodeFilenameHeader(filePath),
      };
      if (options.outputExt) {
        headers['X-IRR-Output-Ext'] = options.outputExt;
      }
      if (options.remoteOutputPath) {
        headers['X-IRR-Remote-Output-Path'] = encodeRemotePathHeader(options.remoteOutputPath);
      }

      return this.requestWithHandler<T>({
        baseUrl: options.baseUrl,
        method: 'POST',
        urlPath: options.urlPath,
        timeoutMs,
        signal: options.signal,
        headers,
        sendBody: async (req, combinedSignal) => {
          if (combinedSignal.aborted) {
            throw Object.assign(new Error('Upload aborted'), { name: 'AbortError' });
          }
          const rs = fsSync.createReadStream(filePath);
          await pipeReadableIntoRequest(rs, req, combinedSignal);
        },
        handleResponse: options.handleResponse,
      });
    }

    const buf = options.input;
    const headers: Record<string, string> = {
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(buf.length),
      'X-IRR-Options': encodeOptionsHeader(options.requestOptions ?? {}),
      'X-IRR-Filename': 'buffer.bin',
    };
    if (options.outputExt) {
      headers['X-IRR-Output-Ext'] = options.outputExt;
    }
    if (options.remoteOutputPath) {
      headers['X-IRR-Remote-Output-Path'] = encodeRemotePathHeader(options.remoteOutputPath);
    }

    return this.requestWithHandler<T>({
      baseUrl: options.baseUrl,
      method: 'POST',
      urlPath: options.urlPath,
      timeoutMs,
      signal: options.signal,
      headers,
      sendBody: async (req) => {
        if (buf.length > 0) {
          await writeChunkToReq(req, buf);
        }
      },
      handleResponse: options.handleResponse,
    });
  }

  private resolveRemoteOutputPath(outputPath: string | undefined): string | undefined {
    if (!this.writeDirect || !outputPath) return undefined;
    return mapLocalToRemote(outputPath, this.pathMappings) ?? undefined;
  }

  private async handleFileOrDirectResponse(
    res: http.IncomingMessage,
    output: string | Writable,
    combinedSignal: AbortSignal,
    urlPath: string,
    allowDirectWrite = false,
  ): Promise<void> {
    const essence = getContentTypeEssence(res);
    if (allowDirectWrite && essence === 'application/json') {
      const buf = await readFullBuffer(res);
      DirectWriteResponseSchema.parse(JSON.parse(buf.toString('utf8')));
      return;
    }
    assertOctetStreamContentType(res, urlPath);
    if (typeof output === 'string') {
      await writeResponseAtomically(res, output, combinedSignal);
      return;
    }
    await pipeResponseToWritable(res, output, combinedSignal, urlPath);
  }

  private async handleExifWriteResponse(
    res: http.IncomingMessage,
    targetPath: string,
    urlPath: string,
    combinedSignal: AbortSignal,
    allowDirectWrite = false,
  ): Promise<boolean> {
    const essence = getContentTypeEssence(res);
    if (allowDirectWrite && essence === 'application/json') {
      const buf = await readFullBuffer(res);
      const parsed = DirectWriteResponseSchema.parse(JSON.parse(buf.toString('utf8')));
      return parsed.ok ?? true;
    }
    assertOctetStreamContentType(res, urlPath);
    const ok = parseResultOkHeader(res);
    await writeResponseAtomically(res, targetPath, combinedSignal);
    return ok;
  }

  async getHealth(baseUrl: string, signal?: AbortSignal): Promise<HealthResponse> {
    const data = await this.requestJson<unknown>({
      baseUrl,
      method: 'GET',
      urlPath: '/health',
      includeAuth: false,
      signal,
    });
    return HealthResponseSchema.parse(data);
  }

  async getCapabilities(baseUrl: string, signal?: AbortSignal): Promise<CapabilitiesResponse> {
    const data = await this.requestJson<unknown>({
      baseUrl,
      method: 'GET',
      urlPath: '/capabilities',
      includeAuth: false,
      signal,
    });
    return CapabilitiesResponseSchema.parse(data);
  }

  async getMetrics(baseUrl: string, signal?: AbortSignal): Promise<Record<string, unknown>> {
    return this.requestJson<Record<string, unknown>>({
      baseUrl,
      method: 'GET',
      urlPath: '/metrics',
      includeAuth: true,
      signal,
    });
  }

  async transcode(
    baseUrl: string,
    inputPath: string,
    output: string | Writable,
    options: TranscodeOptions,
    signal?: AbortSignal,
  ): Promise<void> {
    const isFileOutput = typeof output === 'string';
    const outputExt = isFileOutput ? path.extname(output) || undefined : undefined;
    const remoteOutputPath = isFileOutput ? this.resolveRemoteOutputPath(output) : undefined;

    await this.sendSingleInputRequest<void>({
      baseUrl,
      urlPath: '/v1/video/transcode',
      input: inputPath,
      requestOptions: options,
      outputExt,
      remoteOutputPath,
      timeoutMs: this.videoTimeoutMs,
      signal,
      handleResponse: (res, combinedSignal) =>
        this.handleFileOrDirectResponse(res, output, combinedSignal, '/v1/video/transcode', Boolean(remoteOutputPath)),
    });
  }

  async getVideoFrame(
    baseUrl: string,
    inputPath: string,
    options: Record<string, unknown>,
    signal?: AbortSignal,
  ): Promise<Buffer> {
    return this.sendSingleInputRequest<Buffer>({
      baseUrl,
      urlPath: '/v1/video/frame',
      input: inputPath,
      requestOptions: options,
      timeoutMs: this.videoTimeoutMs,
      signal,
      handleResponse: (res) => {
        assertOctetStreamContentType(res, '/v1/video/frame');
        return readFullBuffer(res);
      },
    });
  }

  async probe(
    baseUrl: string,
    inputPath: string,
    options?: ProbeOptions,
    signal?: AbortSignal,
  ): Promise<unknown> {
    return this.sendSingleInputRequest<unknown>({
      baseUrl,
      urlPath: '/v1/video/probe',
      input: inputPath,
      requestOptions: options ?? {},
      timeoutMs: this.videoTimeoutMs,
      signal,
      handleResponse: async (res) => {
        const buf = await readFullBuffer(res);
        return JSON.parse(buf.toString('utf8')) as unknown;
      },
    });
  }

  async probePackets(
    baseUrl: string,
    inputPath: string,
    options: ProbePacketsOptions,
    signal?: AbortSignal,
  ): Promise<unknown> {
    return this.sendSingleInputRequest<unknown>({
      baseUrl,
      urlPath: '/v1/video/probe-packets',
      input: inputPath,
      requestOptions: options,
      timeoutMs: this.videoTimeoutMs,
      signal,
      handleResponse: async (res) => {
        const buf = await readFullBuffer(res);
        return JSON.parse(buf.toString('utf8')) as unknown;
      },
    });
  }

  async openImageSession(
    baseUrl: string,
    input: string | Buffer,
    options?: DecodeImageOptions,
    signal?: AbortSignal,
  ): Promise<SessionOpenResponse> {
    return this.sendSingleInputRequest<SessionOpenResponse>({
      baseUrl,
      urlPath: '/v1/image/sessions',
      input,
      requestOptions: options ?? {},
      timeoutMs: this.requestTimeoutMs,
      signal,
      handleResponse: async (res) => {
        const buf = await readFullBuffer(res);
        return SessionOpenResponseSchema.parse(JSON.parse(buf.toString('utf8')));
      },
    });
  }

  async generateSessionThumbnail(
    baseUrl: string,
    sessionId: string,
    options: GenerateThumbnailOptions,
    outputPath: string,
    signal?: AbortSignal,
  ): Promise<void> {
    const outputExt = path.extname(outputPath) || undefined;
    const remoteOutputPath = this.resolveRemoteOutputPath(outputPath);

    const runCall = async (withRemoteOutput: boolean) => {
      const payload = Buffer.from(
        JSON.stringify({
          options: options ?? {},
          ...(withRemoteOutput && remoteOutputPath ? { remoteOutputPath } : {}),
          ...(outputExt ? { outputExt } : {}),
        }),
        'utf8',
      );
      await this.requestWithHandler<void>({
        baseUrl,
        method: 'POST',
        urlPath: `/v1/image/sessions/${encodeURIComponent(sessionId)}/thumbnail`,
        timeoutMs: this.requestTimeoutMs,
        signal,
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': String(payload.length),
        },
        sendBody: async (req) => {
          req.write(payload);
        },
        handleResponse: (res, combinedSignal) =>
          this.handleFileOrDirectResponse(
            res,
            outputPath,
            combinedSignal,
            `/v1/image/sessions/${encodeURIComponent(sessionId)}/thumbnail`,
            withRemoteOutput && Boolean(remoteOutputPath),
          ),
      });
    };

    try {
      await runCall(true);
    } catch (err) {
      if (isPathNotAccessibleError(err) && remoteOutputPath) {
        await runCall(false);
        return;
      }
      throw err;
    }
  }

  async generateSessionThumbhash(
    baseUrl: string,
    sessionId: string,
    options?: GenerateThumbhashOptions,
    signal?: AbortSignal,
  ): Promise<Buffer> {
    const urlPath = `/v1/image/sessions/${encodeURIComponent(sessionId)}/thumbhash`;
    const payload = Buffer.from(JSON.stringify(options ?? {}), 'utf8');
    return this.requestWithHandler<Buffer>({
      baseUrl,
      method: 'POST',
      urlPath,
      timeoutMs: this.requestTimeoutMs,
      signal,
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': String(payload.length),
      },
      sendBody: async (req) => {
        req.write(payload);
      },
      handleResponse: (res) => {
        assertOctetStreamContentType(res, urlPath);
        return readFullBuffer(res);
      },
    });
  }

  async closeImageSession(baseUrl: string, sessionId: string, signal?: AbortSignal): Promise<void> {
    try {
      await this.requestJson<void>({
        baseUrl,
        method: 'DELETE',
        urlPath: `/v1/image/sessions/${encodeURIComponent(sessionId)}`,
        timeoutMs: Math.min(5000, this.requestTimeoutMs),
        signal,
      });
    } catch {
      // Session cleanup is best-effort and idempotent.
    }
  }

  async getImageMetadata(
    baseUrl: string,
    input: string | Buffer,
    signal?: AbortSignal,
  ): Promise<unknown> {
    return this.sendSingleInputRequest<unknown>({
      baseUrl,
      urlPath: '/v1/image/metadata',
      input,
      requestOptions: {},
      timeoutMs: this.requestTimeoutMs,
      signal,
      handleResponse: async (res) => {
        const buf = await readFullBuffer(res);
        return JSON.parse(buf.toString('utf8')) as unknown;
      },
    });
  }

  async readTags(
    baseUrl: string,
    inputPath: string,
    options?: ReadTagsOptions,
    signal?: AbortSignal,
  ): Promise<unknown> {
    return this.sendSingleInputRequest<unknown>({
      baseUrl,
      urlPath: '/v1/metadata/read-tags',
      input: inputPath,
      requestOptions: options ?? {},
      timeoutMs: this.videoTimeoutMs,
      signal,
      handleResponse: async (res) => {
        const buf = await readFullBuffer(res);
        return JSON.parse(buf.toString('utf8')) as unknown;
      },
    });
  }

  async extractBinaryTag(
    baseUrl: string,
    inputPath: string,
    options: ExtractBinaryTagOptions,
    signal?: AbortSignal,
  ): Promise<Buffer> {
    return this.sendSingleInputRequest<Buffer>({
      baseUrl,
      urlPath: '/v1/metadata/extract-binary-tag',
      input: inputPath,
      requestOptions: options,
      timeoutMs: this.requestTimeoutMs,
      signal,
      handleResponse: (res) => {
        assertOctetStreamContentType(res, '/v1/metadata/extract-binary-tag');
        return readFullBuffer(res);
      },
    });
  }

  async getEmbeddedImages(
    baseUrl: string,
    inputPath: string,
    options: EmbeddedImagesOptions,
    signal?: AbortSignal,
  ): Promise<unknown> {
    return this.sendSingleInputRequest<unknown>({
      baseUrl,
      urlPath: '/v1/exif/embedded-images',
      input: inputPath,
      requestOptions: options,
      timeoutMs: this.requestTimeoutMs,
      signal,
      handleResponse: async (res) => {
        const buf = await readFullBuffer(res);
        return JSON.parse(buf.toString('utf8')) as unknown;
      },
    });
  }

  async writeExif(
    baseUrl: string,
    targetPath: string,
    options: WriteExifOptions,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const outputExt = path.extname(targetPath) || undefined;
    const remoteOutputPath = this.resolveRemoteOutputPath(targetPath);

    return this.sendSingleInputRequest<boolean>({
      baseUrl,
      urlPath: '/v1/exif/write',
      input: targetPath,
      requestOptions: options,
      outputExt,
      remoteOutputPath,
      timeoutMs: this.requestTimeoutMs,
      signal,
      handleResponse: (res, combinedSignal) =>
        this.handleExifWriteResponse(res, targetPath, '/v1/exif/write', combinedSignal, Boolean(remoteOutputPath)),
    });
  }

  async copyTagGroup(
    baseUrl: string,
    sourcePath: string,
    targetPath: string,
    options: CopyTagGroupOptions,
    signal?: AbortSignal,
  ): Promise<boolean> {
    const remoteSourcePath = mapLocalToRemote(sourcePath, this.pathMappings);
    const remoteTargetPath = mapLocalToRemote(targetPath, this.pathMappings);
    const remoteOutputPath = this.resolveRemoteOutputPath(targetPath);

    const handleCopyResponse = (res: http.IncomingMessage, combinedSignal: AbortSignal) =>
      this.handleExifWriteResponse(
        res,
        targetPath,
        '/v1/exif/copy-tag-group',
        combinedSignal,
        Boolean(remoteOutputPath),
      );

    if (remoteSourcePath && remoteTargetPath) {
      try {
        const payload = Buffer.from(
          JSON.stringify({
            tagGroup: options.tagGroup,
            remoteSourcePath,
            remoteTargetPath,
            ...(remoteOutputPath ? { remoteOutputPath } : {}),
          }),
          'utf8',
        );
        return await this.requestWithHandler<boolean>({
          baseUrl,
          method: 'POST',
          urlPath: '/v1/exif/copy-tag-group',
          timeoutMs: this.requestTimeoutMs,
          signal,
          headers: {
            'Content-Type': 'application/json',
            'Content-Length': String(payload.length),
          },
          sendBody: async (req) => {
            req.write(payload);
          },
          handleResponse: handleCopyResponse,
        });
      } catch (err) {
        if (!isPathNotAccessibleError(err)) {
          throw err;
        }
        // Fall through to multipart streaming retry.
      }
    }

    for (const filePath of [sourcePath, targetPath]) {
      try {
        await fs.stat(filePath);
      } catch (err) {
        const code = (err as NodeJS.ErrnoException).code;
        if (code === 'ENOENT' || code === 'EACCES') {
          throw new MediaExecutionError(`Local input file not readable: ${filePath}`, { cause: err });
        }
        throw err;
      }
    }

    const boundary = `----irrBoundary${crypto.randomBytes(12).toString('hex')}`;
    const optionsPart =
      `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="options"\r\n` +
      `Content-Type: application/json\r\n\r\n` +
      `${JSON.stringify({ tagGroup: options.tagGroup })}\r\n`;
    const sourceHeader =
      `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="source"; filename="${sanitizeFilename(sourcePath)}"\r\n` +
      `Content-Type: application/octet-stream\r\n\r\n`;
    const targetHeader =
      `\r\n--${boundary}\r\n` +
      `Content-Disposition: form-data; name="target"; filename="${sanitizeFilename(targetPath)}"\r\n` +
      `Content-Type: application/octet-stream\r\n\r\n`;
    const closingBoundary = `\r\n--${boundary}--\r\n`;

    return this.requestWithHandler<boolean>({
      baseUrl,
      method: 'POST',
      urlPath: '/v1/exif/copy-tag-group',
      timeoutMs: this.requestTimeoutMs,
      signal,
      headers: {
        'Content-Type': `multipart/form-data; boundary=${boundary}`,
        ...(remoteOutputPath ? { 'X-IRR-Remote-Output-Path': encodeRemotePathHeader(remoteOutputPath) } : {}),
      },
      sendBody: async (req, combinedSignal) => {
        await writeChunkToReq(req, optionsPart);
        await writeChunkToReq(req, sourceHeader);
        if (combinedSignal.aborted) {
          throw Object.assign(new Error('Upload aborted'), { name: 'AbortError' });
        }
        await pipeReadableIntoRequest(fsSync.createReadStream(sourcePath), req, combinedSignal);
        await writeChunkToReq(req, targetHeader);
        if (combinedSignal.aborted) {
          throw Object.assign(new Error('Upload aborted'), { name: 'AbortError' });
        }
        await pipeReadableIntoRequest(fsSync.createReadStream(targetPath), req, combinedSignal);
        await writeChunkToReq(req, closingBoundary);
      },
      handleResponse: handleCopyResponse,
    });
  }
}
