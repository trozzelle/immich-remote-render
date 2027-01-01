import fs from 'node:fs';
import os from 'node:os';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface RendererConfig {
  host: string;
  port: number;
  apiKey: string | undefined;
  allowInsecureNoAuth: boolean;
  tmpDir: string;
  allowedRoots: string[];
  allowedWriteRoots: string[];
  maxUploadBytes: number;
  maxVideoConcurrency: number;
  maxImageConcurrency: number;
  maxMetadataConcurrency: number;
  maxQueuedJobs: number;
  maxSessions: number;
  sessionTtlMs: number;
  videoTimeoutMs: number;
  requestTimeoutMs: number;
  logLevel: LogLevel;
  immichServerDist: string;
}

const LOOPBACK_HOSTS = new Set(['127.0.0.1', '::1', 'localhost']);
const VALID_LOG_LEVELS = new Set<LogLevel>(['debug', 'info', 'warn', 'error']);

function parseIntEnv(
  env: NodeJS.ProcessEnv,
  name: string,
  defaultValue: number,
  minValue: number,
  maxValue = Number.MAX_SAFE_INTEGER,
): number {
  const raw = env[name];
  if (raw === undefined || raw.trim() === '') return defaultValue;
  const parsed = Number(raw);
  if (!Number.isInteger(parsed) || parsed < minValue || parsed > maxValue) {
    throw new Error(`Invalid ${name}: expected integer in [${minValue}, ${maxValue}], got "${raw}"`);
  }
  return parsed;
}

function parseListEnv(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

function resolveApiKey(env: NodeJS.ProcessEnv): string | undefined {
  const direct = env.RENDERER_API_KEY?.trim();
  if (direct) return direct;

  const keyFile = env.RENDERER_API_KEY_FILE?.trim();
  if (keyFile) {
    const content = fs.readFileSync(keyFile, 'utf8').trim();
    return content.length > 0 ? content : undefined;
  }

  return undefined;
}

export function loadRendererConfig(env: NodeJS.ProcessEnv = process.env): RendererConfig {
  const host = env.RENDERER_HOST?.trim() || '0.0.0.0';
  const port = parseIntEnv(env, 'RENDERER_PORT', 3004, 0, 65535);
  const apiKey = resolveApiKey(env);
  const allowInsecureNoAuth = env.RENDERER_ALLOW_INSECURE_NO_AUTH?.trim().toLowerCase() === 'true';

  if (!LOOPBACK_HOSTS.has(host) && !apiKey && !allowInsecureNoAuth) {
    throw new Error(
      `Refusing to bind non-loopback address "${host}" without RENDERER_API_KEY (or RENDERER_API_KEY_FILE). Set RENDERER_ALLOW_INSECURE_NO_AUTH=true to explicitly allow unauthenticated network access.`,
    );
  }

  const defaultWorkers = Math.max(2, Math.min(8, os.cpus().length || 2));
  const rawLogLevel = (env.RENDERER_LOG_LEVEL?.trim().toLowerCase() || 'info') as LogLevel;
  if (!VALID_LOG_LEVELS.has(rawLogLevel)) {
    throw new Error(`Invalid RENDERER_LOG_LEVEL: "${env.RENDERER_LOG_LEVEL}"`);
  }

  return {
    host,
    port,
    apiKey,
    allowInsecureNoAuth,
    tmpDir: env.RENDERER_TMP_DIR?.trim() || '/tmp/immich-remote-render',
    allowedRoots: parseListEnv(env.RENDERER_ALLOWED_ROOTS),
    allowedWriteRoots: parseListEnv(env.RENDERER_ALLOWED_WRITE_ROOTS),
    maxUploadBytes: parseIntEnv(env, 'RENDERER_MAX_UPLOAD_BYTES', 21_474_836_480, 1),
    maxVideoConcurrency: parseIntEnv(env, 'RENDERER_MAX_VIDEO_CONCURRENCY', 2, 1),
    maxImageConcurrency: parseIntEnv(env, 'RENDERER_MAX_IMAGE_CONCURRENCY', defaultWorkers, 1),
    maxMetadataConcurrency: parseIntEnv(env, 'RENDERER_MAX_METADATA_CONCURRENCY', defaultWorkers, 1),
    maxQueuedJobs: parseIntEnv(env, 'RENDERER_MAX_QUEUED_JOBS', 32, 0),
    maxSessions: parseIntEnv(env, 'RENDERER_MAX_SESSIONS', 64, 1),
    sessionTtlMs: parseIntEnv(env, 'RENDERER_SESSION_TTL_MS', 120_000, 1),
    videoTimeoutMs: parseIntEnv(env, 'RENDERER_VIDEO_TIMEOUT_MS', 3_600_000, 1),
    requestTimeoutMs: parseIntEnv(env, 'RENDERER_REQUEST_TIMEOUT_MS', 120_000, 1),
    logLevel: rawLogLevel,
    immichServerDist: env.IMMICH_SERVER_DIST?.trim() || '/usr/src/app/server/dist',
  };
}
