import fs from 'node:fs';
import { type JobDomain, type OfflinePolicy, OfflinePolicySchema } from '@immich-remote-render/protocol';
import { type PathMapping, parsePathMappings } from './path-map.js';

export type PluginLogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface PluginConfig {
  enabled: boolean;
  urls: string[];
  apiKey?: string;
  policies: Record<JobDomain, OfflinePolicy>;
  waitTimeoutMs: number;
  healthIntervalMs: number;
  healthTimeoutMs: number;
  failureThreshold: number;
  videoTimeoutMs: number;
  requestTimeoutMs: number;
  pathMappings: PathMapping[];
  writeDirect: boolean;
  logLevel: PluginLogLevel;
}

function parseUrls(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((entry) => entry.trim().replace(/\/+$/, ''))
    .filter((entry) => entry.length > 0);
}

function parseCsvTokens(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(',')
    .map((entry) => entry.trim().toLowerCase())
    .filter((entry) => entry.length > 0);
}

function parsePolicy(raw: string | undefined, fallback: OfflinePolicy): OfflinePolicy {
  if (!raw || raw.trim() === '') return fallback;
  return OfflinePolicySchema.parse(raw.trim().toLowerCase());
}

function parseIntWithDefault(
  raw: string | undefined,
  defaultValue: number,
  minValue: number,
  name: string,
): number {
  if (!raw || raw.trim() === '') return defaultValue;
  const parsed = Number.parseInt(raw.trim(), 10);
  if (!Number.isFinite(parsed) || Number.isNaN(parsed) || parsed < minValue) {
    throw new Error(`Invalid ${name}: ${raw}`);
  }
  return parsed;
}

function parseLogLevel(raw: string | undefined): PluginLogLevel {
  const normalized = raw?.trim().toLowerCase();
  if (normalized === 'debug' || normalized === 'info' || normalized === 'warn' || normalized === 'error') {
    return normalized;
  }
  return 'info';
}

function resolveApiKey(env: NodeJS.ProcessEnv): string | undefined {
  const direct = env.IMMICH_REMOTE_RENDER_API_KEY?.trim();
  if (direct) return direct;
  const keyFile = env.IMMICH_REMOTE_RENDER_API_KEY_FILE?.trim();
  if (!keyFile) return undefined;
  const content = fs.readFileSync(keyFile, 'utf8').trim();
  return content.length > 0 ? content : undefined;
}

export function shouldActivatePlugin(
  env: NodeJS.ProcessEnv = process.env,
  argv: string[] = process.argv,
): boolean {
  const enabledRaw = env.IMMICH_REMOTE_RENDER_ENABLED?.trim().toLowerCase();
  if (enabledRaw === 'false' || enabledRaw === '0') {
    return false;
  }

  const urls = parseUrls(env.IMMICH_REMOTE_RENDER_URLS);
  if (urls.length === 0) {
    return false;
  }

  if (argv.some((arg) => arg.includes('immich-admin'))) {
    return false;
  }

  const includedWorkers = parseCsvTokens(env.IMMICH_WORKERS_INCLUDE);
  if (includedWorkers.length > 0 && !includedWorkers.includes('microservices')) {
    return false;
  }

  const excludedWorkers = parseCsvTokens(env.IMMICH_WORKERS_EXCLUDE);
  if (excludedWorkers.includes('microservices')) {
    return false;
  }

  return true;
}

export function loadPluginConfig(
  env: NodeJS.ProcessEnv = process.env,
  argv: string[] = process.argv,
): PluginConfig {
  const urls = parseUrls(env.IMMICH_REMOTE_RENDER_URLS);
  const globalPolicy = parsePolicy(env.IMMICH_REMOTE_RENDER_OFFLINE_POLICY, 'wait');

  return {
    enabled: shouldActivatePlugin(env, argv),
    urls,
    apiKey: resolveApiKey(env),
    policies: {
      video: parsePolicy(env.IMMICH_REMOTE_RENDER_POLICY_VIDEO, globalPolicy),
      thumbnail: parsePolicy(env.IMMICH_REMOTE_RENDER_POLICY_THUMBNAIL, globalPolicy),
      metadata: parsePolicy(env.IMMICH_REMOTE_RENDER_POLICY_METADATA, globalPolicy),
    },
    waitTimeoutMs: parseIntWithDefault(
      env.IMMICH_REMOTE_RENDER_WAIT_TIMEOUT_MS,
      0,
      0,
      'IMMICH_REMOTE_RENDER_WAIT_TIMEOUT_MS',
    ),
    healthIntervalMs: parseIntWithDefault(
      env.IMMICH_REMOTE_RENDER_HEALTH_INTERVAL_MS,
      10_000,
      1,
      'IMMICH_REMOTE_RENDER_HEALTH_INTERVAL_MS',
    ),
    healthTimeoutMs: parseIntWithDefault(
      env.IMMICH_REMOTE_RENDER_HEALTH_TIMEOUT_MS,
      3_000,
      1,
      'IMMICH_REMOTE_RENDER_HEALTH_TIMEOUT_MS',
    ),
    failureThreshold: parseIntWithDefault(
      env.IMMICH_REMOTE_RENDER_FAILURE_THRESHOLD,
      2,
      1,
      'IMMICH_REMOTE_RENDER_FAILURE_THRESHOLD',
    ),
    videoTimeoutMs: parseIntWithDefault(
      env.IMMICH_REMOTE_RENDER_VIDEO_TIMEOUT_MS,
      3_600_000,
      1,
      'IMMICH_REMOTE_RENDER_VIDEO_TIMEOUT_MS',
    ),
    requestTimeoutMs: parseIntWithDefault(
      env.IMMICH_REMOTE_RENDER_REQUEST_TIMEOUT_MS,
      120_000,
      1,
      'IMMICH_REMOTE_RENDER_REQUEST_TIMEOUT_MS',
    ),
    pathMappings: parsePathMappings(env.IMMICH_REMOTE_RENDER_PATH_MAPPINGS ?? ''),
    writeDirect: env.IMMICH_REMOTE_RENDER_WRITE_DIRECT?.trim().toLowerCase() === 'true',
    logLevel: parseLogLevel(env.IMMICH_REMOTE_RENDER_LOG_LEVEL),
  };
}
