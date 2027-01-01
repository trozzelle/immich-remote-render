import { describe, expect, it } from 'vitest';
import { decodeWireValue, encodeWireValue } from '../src/codec.js';

class FakeExifDateTime {
  constructor(
    public year: number,
    public month: number,
    public day: number,
    public hour: number,
    public minute: number,
    public second: number,
    public millisecond?: number,
    public tzoffsetMinutes?: number,
    public rawValue?: string,
    public zoneName?: string,
    public inferredZone?: boolean,
  ) {}
}

class FakeExifDate {
  constructor(
    public year: number,
    public month: number,
    public day: number,
    public rawValue?: string,
  ) {}
}

class FakeExifTime {
  constructor(
    public hour: number,
    public minute: number,
    public second: number,
    public millisecond?: number,
    public rawValue?: string,
  ) {}
}

class FakeBinaryField {
  constructor(
    public bytes: number,
    public rawValue: string,
  ) {}
}

describe('wire codec', () => {
  it('round-trips ExifDateTime, ExifDate, ExifTime, BinaryField, Buffer, and Date losslessly', () => {
    const original = {
      CreateDate: new FakeExifDateTime(
        2026,
        11,
        22,
        14,
        30,
        5,
        123,
        -300,
        '2026:11:22 14:30:05.123-05:00',
        'America/New_York',
        false,
      ),
      GPSDateStamp: new FakeExifDate(2026, 11, 22, '2026:11:22'),
      GPSTimeStamp: new FakeExifTime(19, 30, 5, 0, '19:30:05'),
      ThumbnailImage: new FakeBinaryField(4096, '(Binary data 4096 bytes)'),
      rawBuf: Buffer.from([0xde, 0xad, 0xbe, 0xef]),
      created: new Date('2026-11-22T19:30:05.000Z'),
      nested: [{ label: 'ok', buf: Buffer.from('hi') }],
    };

    const json = JSON.parse(JSON.stringify(encodeWireValue(original)));
    const decoded = decodeWireValue(json, {
      ExifDateTime: FakeExifDateTime,
      ExifDate: FakeExifDate,
      ExifTime: FakeExifTime,
      BinaryField: FakeBinaryField,
    }) as typeof original;

    expect(decoded.CreateDate).toBeInstanceOf(FakeExifDateTime);
    expect(decoded.CreateDate.zoneName).toBe('America/New_York');
    expect(decoded.CreateDate.millisecond).toBe(123);
    expect(decoded.CreateDate.tzoffsetMinutes).toBe(-300);
    expect(decoded.GPSDateStamp).toBeInstanceOf(FakeExifDate);
    expect(decoded.GPSTimeStamp).toBeInstanceOf(FakeExifTime);
    expect(decoded.ThumbnailImage).toBeInstanceOf(FakeBinaryField);
    expect(decoded.ThumbnailImage.bytes).toBe(4096);
    expect(Buffer.isBuffer(decoded.rawBuf)).toBe(true);
    expect(decoded.rawBuf.equals(original.rawBuf)).toBe(true);
    expect(decoded.created).toBeInstanceOf(Date);
    expect(decoded.created.toISOString()).toBe('2026-11-22T19:30:05.000Z');
    expect(Buffer.isBuffer(decoded.nested[0]!.buf)).toBe(true);
  });
});
