import { describe, expect, it } from 'vitest';
import {
  MediaExecutionError,
  PathNotAccessibleError,
  RendererAuthError,
  RendererBusyError,
  RendererUnavailableError,
  isAvailabilityError,
} from '../src/errors.js';

describe('error taxonomy', () => {
  it('classifies transport/availability errors separately from deterministic media errors', () => {
    expect(isAvailabilityError(new RendererUnavailableError('down'))).toBe(true);
    expect(isAvailabilityError(new RendererBusyError('busy', 2500))).toBe(true);
    expect(isAvailabilityError(new MediaExecutionError('corrupt stream'))).toBe(false);
    expect(isAvailabilityError(new RendererAuthError('bad key'))).toBe(false);
    expect(isAvailabilityError(new PathNotAccessibleError('/mnt/a.mp4'))).toBe(false);
  });

  it('preserves retryAfterMs on RendererBusyError and stderr/code on MediaExecutionError', () => {
    const busy = new RendererBusyError('saturated', 5000);
    expect(busy.retryAfterMs).toBe(5000);
    const media = new MediaExecutionError('ffmpeg failed', { code: 'FFMPEG_EXIT', stderr: 'Invalid data' });
    expect(media.code).toBe('FFMPEG_EXIT');
    expect(media.stderr).toBe('Invalid data');
  });
});
