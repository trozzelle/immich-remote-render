import { describe, expect, it } from 'vitest';
import { validateFfmpegOptions } from '../src/ffmpeg-guard.js';

describe('validateFfmpegOptions', () => {
  it('accepts actual Immich v4.0.1 BaseConfig, ThumbnailConfig, NVENC, VAAPI, and RKMPP commands', () => {
    // Stock Immich v4.0.1 BaseConfig CPU output
    expect(
      validateFfmpegOptions(
        [],
        [
          '-c:v',
          'libx264',
          '-c:a',
          'aac',
          '-map',
          '0:0',
          '-map_metadata',
          '-1',
          '-movflags',
          'faststart',
          '-fps_mode',
          'passthrough',
          '-enc_time_base:v',
          '1/1000',
          '-v',
          'verbose',
          '-sc_threshold:v',
          '0',
          '-x264-params',
          'frame-threads=1:pools=none',
          '-crf',
          '23',
        ],
      ),
    ).toEqual({ ok: true });

    // Stock Immich v4.0.1 ThumbnailConfig video frame extraction
    expect(
      validateFfmpegOptions(
        ['-skip_frame', 'nointra', '-sws_flags', 'accurate_rnd+full_chroma_int'],
        [
          '-frames:v',
          '1',
          '-c:v',
          'png',
          '-compression_level',
          '0',
          '-f',
          'image2pipe',
          '-vf',
          'tonemapx=tonemap=none:p=bt2020:t=smpte2084:m=bt2020:r=pc:format=yuv420p10le,scale=flags=accurate_rnd+full_chroma_int:out_range=pc,format=rgb48be',
        ],
      ),
    ).toEqual({ ok: true });

    // Stock NVENC + VAAPI + RKMPP
    expect(
      validateFfmpegOptions(
        ['-hwaccel', 'cuda', '-hwaccel_output_format', 'cuda'],
        ['-c:v', 'h264_nvenc', '-preset', 'p4', '-cq:v', '23', '-temporal-aq', '1', '-vf', 'scale_cuda=-2:720'],
      ),
    ).toEqual({ ok: true });

    expect(
      validateFfmpegOptions(
        ['-hwaccel', 'vaapi', '-hwaccel_output_format', 'vaapi', '-vaapi_device', '/dev/dri/renderD128'],
        ['-c:v', 'hevc_vaapi', '-vf', 'format=nv12|vaapi,hwupload,scale_vaapi=w=1280:h=-2:mode=hq:format=nv12'],
      ),
    ).toEqual({ ok: true });

    expect(
      validateFfmpegOptions(
        ['-hwaccel', 'rkmpp', '-hwaccel_output_format', 'drm_prime', '-afbc', 'rga', '-noautorotate'],
        ['-c:v', 'hevc_rkmpp', '-rc_mode', 'CQP', '-qp_init', '23', '-vf', 'scale_rkrga=w=1280:h=-2:format=nv12:afbc=1:async_depth=4'],
      ),
    ).toEqual({ ok: true });

    // Stock QSV + AV1 mbr + thumbnail input -bsf:<index>
    expect(
      validateFfmpegOptions(
        [
          '-init_hw_device',
          'qsv=hw,child_device=/dev/dri/renderD128',
          '-filter_hw_device',
          'hw',
          '-hwaccel',
          'qsv',
          '-async_depth',
          '4',
          '-bsf:0',
          'h264_metadata=colour_primaries=1',
        ],
        ['-c:v', 'h264_qsv', '-vf', 'scale_qsv=w=1280:h=-2:async_depth=4:mode=hq:format=nv12', '-bsf:v', 'vp9_raw_reorder,vp9_superframe'],
      ),
    ).toEqual({ ok: true });

    expect(
      validateFfmpegOptions([], ['-c:v', 'libsvtav1', '-svtav1-params', 'mbr=5000k:lp=4']),
    ).toEqual({ ok: true });
  });

  it('rejects file-producing filters, stream-qualified encoder bypasses, URL schemes, and forbidden flags', () => {
    expect(() => validateFfmpegOptions(['-i', '/etc/passwd'], [])).toThrow(/Forbidden/i);
    expect(() => validateFfmpegOptions([], ['-filter_complex', 'movie=/etc/passwd'])).toThrow(/Forbidden/i);
    expect(() => validateFfmpegOptions([], ['-vf', 'metadata=mode=print:file=leak.txt'])).toThrow(/Disallowed/i);
    expect(() => validateFfmpegOptions([], ['-vf', 'movie=secret.jpg'])).toThrow(/Disallowed/i);
    expect(() => validateFfmpegOptions([], ['-x265-params', 'csv=out.csv'])).toThrow(/Disallowed encoder param/i);
    expect(() => validateFfmpegOptions([], ['-x265-params:v', 'csv=out.csv'])).toThrow(/Disallowed/i);
    expect(() => validateFfmpegOptions([], ['-x264-params', 'stats=x264.log'])).toThrow(/Disallowed encoder param/i);
    expect(() => validateFfmpegOptions([], ['-c:v libx264 -i /etc/passwd'])).toThrow(/multi-token/i);
    expect(() => validateFfmpegOptions([], [' -c:v', 'libx264'])).toThrow(/whitespace/i);
    expect(() => validateFfmpegOptions([], ['-c:v\tlibx264'])).toThrow(/whitespace/i);
    expect(() => validateFfmpegOptions([], ['-protocol_whitelist', 'file,http,tcp'])).toThrow(/Forbidden/i);
    expect(() => validateFfmpegOptions([], ['-passlogfile', 'evil.log'])).toThrow(/Forbidden/i);
    expect(() => validateFfmpegOptions([], ['/tmp/extra-output.mp4'])).toThrow(/positional/i);
    expect(() => validateFfmpegOptions(['-f hls'], [])).toThrow();
    expect(() => validateFfmpegOptions(['-f', 'concat'], [])).toThrow();
    expect(() => validateFfmpegOptions(['-f', 'lavfi'], [])).toThrow();
    expect(() => validateFfmpegOptions(['-protocol_whitelist', 'file,http'], [])).toThrow();
    expect(() => validateFfmpegOptions(['-format_whitelist', 'hls,mp4'], [])).toThrow();
    expect(() => validateFfmpegOptions(['-allowed_extensions', 'ALL'], [])).toThrow();
    expect(() => validateFfmpegOptions(['-safe', '0'], [])).toThrow();
    expect(() => validateFfmpegOptions(['-hwaccel_device', '/etc/shadow'], [])).toThrow(/Disallowed device/i);
    expect(() => validateFfmpegOptions([], ['-metadata', 'title=http://169.254.169.254/latest'])).toThrow(/URI\/protocol/i);

    // Reject multi-file / playlist output muxers
    expect(() => validateFfmpegOptions([], ['-f', 'hls'])).toThrow(/Disallowed output format/i);
    expect(() => validateFfmpegOptions([], ['-f dash'])).toThrow(/Disallowed output format/i);
    expect(() => validateFfmpegOptions([], ['-f', 'segment'])).toThrow(/Disallowed output format/i);
    expect(() => validateFfmpegOptions([], ['-f', 'tee'])).toThrow(/Disallowed output format/i);
    expect(() => validateFfmpegOptions([], ['-f', 'image2'])).toThrow(/Disallowed output format/i);
  });
});
