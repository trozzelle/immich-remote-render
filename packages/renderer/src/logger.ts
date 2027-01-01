import { redactHeaders, redactText } from '@immich-remote-render/protocol';
import type { LogLevel } from './config.js';

const LEVEL_WEIGHT: Record<LogLevel, number> = {
  debug: 10,
  info: 20,
  warn: 30,
  error: 40,
};

function sanitizeLogValue(value: unknown): unknown {
  if (typeof value === 'string') {
    return redactText(value);
  }
  if (value instanceof Error) {
    return {
      name: value.name,
      message: redactText(value.message),
      stack: value.stack ? redactText(value.stack) : undefined,
    };
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeLogValue(item));
  }
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      if (k.toLowerCase() === 'headers' && v && typeof v === 'object' && !Array.isArray(v)) {
        out[k] = redactHeaders(v as Record<string, string | string[] | undefined>);
      } else {
        out[k] = sanitizeLogValue(v);
      }
    }
    return out;
  }
  return value;
}

export class StructuredLogger {
  constructor(
    private readonly level: LogLevel = 'info',
    private readonly sink: (line: string, level: LogLevel) => void = (line, lvl) => {
      if (lvl === 'error' || lvl === 'warn') {
        process.stderr.write(`${line}\n`);
      } else {
        process.stdout.write(`${line}\n`);
      }
    },
  ) {}

  debug(message: string, meta?: Record<string, unknown>): void {
    this.emit('debug', message, meta);
  }

  info(message: string, meta?: Record<string, unknown>): void {
    this.emit('info', message, meta);
  }

  warn(message: string, meta?: Record<string, unknown>): void {
    this.emit('warn', message, meta);
  }

  error(message: string, meta?: Record<string, unknown>): void {
    this.emit('error', message, meta);
  }

  isLevelEnabled(level: string): boolean {
    const normalized = level.toLowerCase();
    const mapped: LogLevel =
      normalized === 'verbose' || normalized === 'debug'
        ? 'debug'
        : normalized === 'log' || normalized === 'info'
          ? 'info'
          : normalized === 'warn'
            ? 'warn'
            : 'error';
    return LEVEL_WEIGHT[mapped] >= LEVEL_WEIGHT[this.level];
  }

  getLevel(): LogLevel {
    return this.level;
  }

  private emit(level: LogLevel, message: string, meta?: Record<string, unknown>): void {
    if (LEVEL_WEIGHT[level] < LEVEL_WEIGHT[this.level]) return;
    const entry: Record<string, unknown> = {
      ts: new Date().toISOString(),
      level,
      msg: redactText(message),
    };
    if (meta) {
      entry.meta = sanitizeLogValue(meta);
    }
    this.sink(JSON.stringify(entry), level);
  }
}

export interface ImmichLoggingAdapter {
  setContext(context: string): void;
  isLevelEnabled(level: string): boolean;
  setLogLevel(level: string | false): void;
  getLogLevel(): string;
  log(message: unknown, ...optionalParams: unknown[]): void;
  debug(message: unknown, ...optionalParams: unknown[]): void;
  debugFn(message: () => string, ...optionalParams: unknown[]): void;
  verbose(message: unknown, ...optionalParams: unknown[]): void;
  verboseFn(message: () => string, ...optionalParams: unknown[]): void;
  warn(message: unknown, ...optionalParams: unknown[]): void;
  error(message: unknown, ...optionalParams: unknown[]): void;
  fatal(message: unknown, ...optionalParams: unknown[]): void;
  deprecate(message: string): void;
}

export function createImmichLoggerAdapter(logger: StructuredLogger, initialContext = 'ImmichRuntime'): ImmichLoggingAdapter {
  let context = initialContext;
  const format = (msg: unknown, params: unknown[]) => {
    const text = typeof msg === 'string' ? msg : JSON.stringify(sanitizeLogValue(msg));
    return {
      context,
      params: params.length > 0 ? params : undefined,
      text,
    };
  };

  return {
    setContext(newContext: string) {
      context = newContext;
    },
    isLevelEnabled(level: string) {
      return logger.isLevelEnabled(level);
    },
    setLogLevel() {
      // Controlled by RENDERER_LOG_LEVEL
    },
    getLogLevel() {
      return logger.getLevel();
    },
    log(message: unknown, ...optionalParams: unknown[]) {
      const f = format(message, optionalParams);
      logger.info(f.text, { context: f.context, params: f.params });
    },
    debug(message: unknown, ...optionalParams: unknown[]) {
      const f = format(message, optionalParams);
      logger.debug(f.text, { context: f.context, params: f.params });
    },
    debugFn(message: () => string, ...optionalParams: unknown[]) {
      if (!logger.isLevelEnabled('debug')) return;
      const f = format(message(), optionalParams);
      logger.debug(f.text, { context: f.context, params: f.params });
    },
    verbose(message: unknown, ...optionalParams: unknown[]) {
      const f = format(message, optionalParams);
      logger.debug(f.text, { context: f.context, params: f.params });
    },
    verboseFn(message: () => string, ...optionalParams: unknown[]) {
      if (!logger.isLevelEnabled('verbose')) return;
      const f = format(message(), optionalParams);
      logger.debug(f.text, { context: f.context, params: f.params });
    },
    warn(message: unknown, ...optionalParams: unknown[]) {
      const f = format(message, optionalParams);
      logger.warn(f.text, { context: f.context, params: f.params });
    },
    error(message: unknown, ...optionalParams: unknown[]) {
      const f = format(message, optionalParams);
      logger.error(f.text, { context: f.context, params: f.params });
    },
    fatal(message: unknown, ...optionalParams: unknown[]) {
      const f = format(message, optionalParams);
      logger.error(f.text, { context: f.context, params: f.params, fatal: true });
    },
    deprecate(message: string) {
      logger.warn(message, { context, deprecated: true });
    },
  };
}
