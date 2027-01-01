import { describe, expect, it } from 'vitest';
import { validateFfmpegOptions } from '../src/ffmpeg-guard.js';

describe('validateFfmpegOptions', () => {
  it('accepts standard Immich CPU, NVENC, and VAAPI transcode options', () => {
    expect(
      validateFfmpegOptions(
        ['-hwaccel', 'cuda', '-hwaccel_output_format', 'cuda'],
        ['-c:v', 'h264_nvenc', '-preset', 'p4', '-cq', '23', '-movflags', '+faststart', '-vf', 'scale_cuda=-2:720'],
      ),
    ).toEqual({ ok: true });

    expect(
      validateFfmpegOptions(
        ['-hwaccel', 'vaapi', '-hwaccel_output_format', 'vaapi', '-vaapi_device', '/dev/dri/renderD128'],
        ['-c:v', 'hevc_vaapi', '-vf', 'format=nv12|vaapi,hwupload,scale_vaapi=w=1280:h=-2', '-c:a', 'aac', '-b:a', '128k'],
      ),
    ).toEqual({ ok: true });

    expect(
      validateFfmpegOptions([], ['-vframes 1', '-f image2pipe', '-vcodec mjpeg']),
    ).toEqual({ ok: true });
  });

  it('rejects file-bearing flags, URL schemes, positional args, and file-reading filters', () => {
    expect(() => validateFfmpegOptions(['-i', '/etc/passwd'], [])).toThrow(/Forbidden/i);
    expect(() => validateFfmpegOptions([], ['-filter_complex', 'movie=/etc/passwd'])).toThrow(/Forbidden/i);
    expect(() => validateFfmpegOptions([], ['-vf', 'movie=/etc/passwd'])).toThrow(/Disallowed filter/i);
    expect(() => validateFfmpegOptions([], ['-protocol_whitelist', 'file,http,tcp'])).toThrow(/Forbidden/i);
    expect(() => validateFfmpegOptions([], ['-passlogfile', '/tmp/evil'])).toThrow(/Forbidden/i);
    expect(() => validateFfmpegOptions([], ['/tmp/extra-output.mp4'])).toThrow(/positional/i);
    expect(() => validateFfmpegOptions(['-hwaccel_device', '/etc/shadow'], [])).toThrow(/Disallowed device/i);
    expect(() => validateFfmpegOptions([], ['-metadata', 'title=http://169.254.169.254/latest'])).toThrow(/URI\/protocol/i);
  });
});
