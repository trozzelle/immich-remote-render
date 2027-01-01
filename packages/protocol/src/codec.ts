export interface ExifConstructors {
  ExifDateTime?: new (
    year: number,
    month: number,
    day: number,
    hour: number,
    minute: number,
    second: number,
    millisecond?: number,
    tzoffsetMinutes?: number,
    rawValue?: string,
    zoneName?: string,
    inferredZone?: boolean,
  ) => unknown;
  ExifDate?: new (year: number, month: number, day: number, rawValue?: string) => unknown;
  ExifTime?: new (
    hour: number,
    minute: number,
    second: number,
    millisecond?: number,
    rawValue?: string,
    zone?: string,
    inferredZone?: boolean,
  ) => unknown;
  BinaryField?: new (bytes: number, rawValue: string) => unknown;
}

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function isExifDateTimeLike(v: Record<string, unknown>, ctorName: string): boolean {
  return (
    (ctorName === 'ExifDateTime' || ctorName === 'FakeExifDateTime') &&
    typeof v.year === 'number' &&
    typeof v.month === 'number' &&
    typeof v.day === 'number' &&
    typeof v.hour === 'number' &&
    typeof v.minute === 'number' &&
    typeof v.second === 'number'
  );
}

function isExifDateLike(v: Record<string, unknown>, ctorName: string): boolean {
  return (
    (ctorName === 'ExifDate' || ctorName === 'FakeExifDate') &&
    typeof v.year === 'number' &&
    typeof v.month === 'number' &&
    typeof v.day === 'number'
  );
}

function isExifTimeLike(v: Record<string, unknown>, ctorName: string): boolean {
  return (
    (ctorName === 'ExifTime' || ctorName === 'FakeExifTime') &&
    typeof v.hour === 'number' &&
    typeof v.minute === 'number' &&
    typeof v.second === 'number'
  );
}

function isBinaryFieldLike(v: Record<string, unknown>, ctorName: string): boolean {
  return (
    (ctorName === 'BinaryField' || ctorName === 'FakeBinaryField') &&
    typeof v.bytes === 'number' &&
    typeof v.rawValue === 'string'
  );
}

export function encodeWireValue(value: unknown): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value !== 'object') return value;

  if (Buffer.isBuffer(value)) {
    return { __irrType: 'Buffer', base64: value.toString('base64') };
  }
  if (value instanceof Uint8Array) {
    return { __irrType: 'Buffer', base64: Buffer.from(value.buffer, value.byteOffset, value.byteLength).toString('base64') };
  }
  if (value instanceof Date) {
    return { __irrType: 'Date', iso: value.toISOString() };
  }
  if (Array.isArray(value)) {
    return value.map((item) => encodeWireValue(item));
  }

  const record = value as Record<string, unknown>;
  const ctorName = value.constructor?.name ?? '';

  if (isExifDateTimeLike(record, ctorName)) {
    return {
      __irrType: 'ExifDateTime',
      year: record.year,
      month: record.month,
      day: record.day,
      hour: record.hour,
      minute: record.minute,
      second: record.second,
      millisecond: record.millisecond,
      tzoffsetMinutes: record.tzoffsetMinutes,
      rawValue: record.rawValue,
      zoneName: record.zoneName,
      inferredZone: record.inferredZone,
    };
  }

  if (isExifDateLike(record, ctorName)) {
    return {
      __irrType: 'ExifDate',
      year: record.year,
      month: record.month,
      day: record.day,
      rawValue: record.rawValue,
    };
  }

  if (isExifTimeLike(record, ctorName)) {
    return {
      __irrType: 'ExifTime',
      hour: record.hour,
      minute: record.minute,
      second: record.second,
      millisecond: record.millisecond,
      rawValue: record.rawValue,
      zone: record.zone,
      inferredZone: record.inferredZone,
    };
  }

  if (isBinaryFieldLike(record, ctorName)) {
    return {
      __irrType: 'BinaryField',
      bytes: record.bytes,
      rawValue: record.rawValue,
    };
  }

  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(record)) {
    if (FORBIDDEN_KEYS.has(k)) continue;
    out[k] = encodeWireValue(v);
  }
  return out;
}

export function decodeWireValue(value: unknown, ctors?: ExifConstructors): unknown {
  if (value === null || value === undefined) return value;
  if (typeof value !== 'object') return value;

  if (Array.isArray(value)) {
    return value.map((item) => decodeWireValue(item, ctors));
  }

  const record = value as Record<string, unknown>;
  const tag = record.__irrType;
  if (typeof tag === 'string') {
    switch (tag) {
      case 'Buffer':
        return Buffer.from(String(record.base64 ?? ''), 'base64');
      case 'Date':
        return new Date(String(record.iso ?? ''));
      case 'ExifDateTime':
        if (ctors?.ExifDateTime) {
          return new ctors.ExifDateTime(
            record.year as number,
            record.month as number,
            record.day as number,
            record.hour as number,
            record.minute as number,
            record.second as number,
            record.millisecond as number | undefined,
            record.tzoffsetMinutes as number | undefined,
            record.rawValue as string | undefined,
            record.zoneName as string | undefined,
            record.inferredZone as boolean | undefined,
          );
        }
        return { ...record };
      case 'ExifDate':
        if (ctors?.ExifDate) {
          return new ctors.ExifDate(
            record.year as number,
            record.month as number,
            record.day as number,
            record.rawValue as string | undefined,
          );
        }
        return { ...record };
      case 'ExifTime':
        if (ctors?.ExifTime) {
          return new ctors.ExifTime(
            record.hour as number,
            record.minute as number,
            record.second as number,
            record.millisecond as number | undefined,
            record.rawValue as string | undefined,
            record.zone as string | undefined,
            record.inferredZone as boolean | undefined,
          );
        }
        return { ...record };
      case 'BinaryField':
        if (ctors?.BinaryField) {
          return new ctors.BinaryField(record.bytes as number, record.rawValue as string);
        }
        return { ...record };
      default:
        break;
    }
  }

  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(record)) {
    if (FORBIDDEN_KEYS.has(k)) continue;
    out[k] = decodeWireValue(v, ctors);
  }
  return out;
}
