export interface FfmpegValidationResult {
  ok: true;
}

const ALLOWED_OUTPUT_MUXERS = new Set([
  'mp4',
  'matroska',
  'webm',
  'mov',
  'm4v',
  'ogg',
  'mpegts',
  'avi',
  'flv',
  'image2pipe',
  'mjpeg',
  'rawvideo',
  'null',
]);

const FORBIDDEN_FLAGS = new Set([
  '-i',
  '-y',
  '-n',
  '-filter_complex',
  '-lavfi',
  '-filter_script',
  '-filter_script:v',
  '-filter_script:a',
  '-filter_complex_script',
  '-passlogfile',
  '-protocol_whitelist',
  '-protocol_blacklist',
  '-headers',
  '-cookies',
  '-user_agent',
  '-http_proxy',
  '-progress',
  '-vstats_file',
  '-dump_attachment',
  '-sdp_file',
  '-f_script',
  '-metadata_from_file',
  '-attach',
  '-dump',
  '-report',
  '-loglevel_file',
]);

// Verified against Immich v4.0.1 server/src/utils/media.ts (BaseConfig, ThumbnailConfig, NVENC, VAAPI, QSV, RKMPP)
const ALLOWED_INPUT_FLAGS = new Set([
  '-hwaccel',
  '-hwaccel_output_format',
  '-hwaccel_device',
  '-init_hw_device',
  '-filter_hw_device',
  '-vaapi_device',
  '-qsv_device',
  '-afbc',
  '-ss',
  '-t',
  '-to',
  '-itsoffset',
  '-r',
  '-re',
  '-threads',
  '-analyzeduration',
  '-probesize',
  '-fflags',
  '-err_detect',
  '-ignore_editlist',
  '-noautorotate',
  '-c:v',
  '-vcodec',
  '-c:a',
  '-acodec',
  '-fpsprobesize',
  '-extra_hw_frames',
  '-hwaccel_flags',
  '-async_depth',
  '-display_rotation',
  '-apply_cropping',
  '-skip_frame',
  '-sws_flags',
  '-discard',
]);

const ALLOWED_OUTPUT_FLAGS = new Set([
  '-c:v',
  '-c:a',
  '-c:s',
  '-c',
  '-vcodec',
  '-acodec',
  '-scodec',
  '-codec:v',
  '-codec:a',
  '-vf',
  '-af',
  '-filter:v',
  '-filter:a',
  '-pix_fmt',
  '-crf',
  '-qp',
  '-qp:v',
  '-qp_init',
  '-qp_min',
  '-qp_max',
  '-cq',
  '-cq:v',
  '-q:v',
  '-qscale:v',
  '-q:a',
  '-qmin',
  '-b:v',
  '-b:a',
  '-minrate',
  '-maxrate',
  '-bufsize',
  '-b_qfactor',
  '-i_qfactor',
  '-preset',
  '-tune',
  '-profile:v',
  '-profile:a',
  '-level',
  '-level:v',
  '-tier',
  '-g',
  '-keyint_min',
  '-sc_threshold',
  '-sc_threshold:v',
  '-bf',
  '-refs',
  '-movflags',
  '-f',
  '-v',
  '-vframes',
  '-frames:v',
  '-aframes',
  '-frames:a',
  '-ss',
  '-t',
  '-to',
  '-r',
  '-fps_mode',
  '-vsync',
  '-async',
  '-enc_time_base:v',
  '-map',
  '-map_metadata',
  '-map_chapters',
  '-sn',
  '-dn',
  '-an',
  '-vn',
  '-threads',
  '-ar',
  '-ac',
  '-channel_layout',
  '-color_primaries',
  '-color_trc',
  '-colorspace',
  '-color_range',
  '-chroma_sample_location',
  '-tag:v',
  '-tag:a',
  '-vtag',
  '-atag',
  '-metadata',
  '-metadata:s:v:0',
  '-metadata:s:a:0',
  '-rc',
  '-rc_mode',
  '-rc-lookahead',
  '-spatial_aq',
  '-temporal_aq',
  '-spatial-aq',
  '-temporal-aq',
  '-aq-strength',
  '-b_ref_mode',
  '-multipass',
  '-forced-idr',
  '-idr_interval',
  '-global_quality',
  '-global_quality:v',
  '-compression_level',
  '-cpu-used',
  '-row-mt',
  '-look_ahead',
  '-look_ahead_depth',
  '-extbrc',
  '-low_power',
  '-async_depth',
  '-svtav1-params',
  '-x264-params',
  '-x265-params',
  '-update',
  '-sws_flags',
  '-bitexact',
  '-strict',
  '-max_muxing_queue_size',
  '-avoid_negative_ts',
  '-start_at_zero',
  '-copyts',
  '-shortest',
  '-fpsmax',
  '-init_hw_device',
  '-filter_hw_device',
  '-bsf:v',
  '-bsf:a',
  '-pass',
]);

const BOOLEAN_FLAGS = new Set([
  '-sn',
  '-dn',
  '-an',
  '-vn',
  '-re',
  '-noautorotate',
  '-bitexact',
  '-start_at_zero',
  '-copyts',
  '-shortest',
]);

const DEVICE_VALUE_FLAGS = new Set(['-hwaccel_device', '-vaapi_device', '-qsv_device', '-init_hw_device']);
const FILTER_FLAGS = new Set(['-vf', '-af', '-filter:v', '-filter:a']);
const ENCODER_PARAMS_FLAGS = new Set(['-x264-params', '-x265-params', '-svtav1-params']);

// Strict allowlist of safe video/audio filters used by Immich v4.0.1 (no file-reading or file-writing filters).
const ALLOWED_VIDEO_FILTERS = new Set([
  'scale',
  'scale_cuda',
  'scale_vaapi',
  'scale_qsv',
  'scale_rkrga',
  'scale_vt',
  'scale_npp',
  'tonemap',
  'tonemapx',
  'tonemap_cuda',
  'tonemap_opencl',
  'tonemap_vaapi',
  'vpp_qsv',
  'zscale',
  'format',
  'hwupload',
  'hwupload_cuda',
  'hwdownload',
  'hwmap',
  'setparams',
  'setsar',
  'setdar',
  'fps',
  'transpose',
  'vflip',
  'hflip',
  'crop',
  'pad',
  'colorspace',
  'yadif',
  'bwdif',
  'deinterlace_vaapi',
  'deinterlace_qsv',
  'select',
  'thumbnail',
]);

const ALLOWED_AUDIO_FILTERS = new Set(['aresample', 'aformat', 'volume', 'pan', 'channelmap']);

const ALLOWED_ENCODER_PARAM_KEYS = new Set([
  'frame-threads',
  'pools',
  'log-level',
  'no-info',
  'aq-mode',
  'aq-strength',
  'rc-lookahead',
  'bframes',
  'ref',
  'keyint',
  'min-keyint',
  'scenecut',
  'open-gop',
  'no-open-gop',
  'repeat-headers',
  'vbv-maxrate',
  'vbv-bufsize',
  'crf',
  'qp',
  'tune',
  'fast-decode',
  'film-grain',
  'enable-overlays',
  'lp',
  'pin',
  'lookahead',
  'scm',
  'colorprim',
  'transfer',
  'colormatrix',
  'range',
  'hdr10',
  'hdr10-opt',
  'master-display',
  'max-cll',
  'mbr',
]);

const DYNAMIC_OUTPUT_BSF_RE = /^-bsf:(?:v|a|\d+)$/;
const URL_SCHEME_RE = /(?:^|[\s=,'"])(?:https?|ftps?|rtsp|rtmp|file|concat|subfile|pipe|tee|tcp|udp|tls|srt|crypto|data|fd|cache|async):/i;
const SAFE_DEVICE_RE =
  /^(?:(?:[a-z0-9_]+(?:=[a-z0-9_]+)?(?:(?:[:,](?:child_device=)?(?:\/dev\/dri\/renderD\d+|\/dev\/dri\/card\d+|[0-9]+))|@[a-z0-9_]+)?)|\/dev\/dri\/renderD\d+|\/dev\/dri\/card\d+|\d+)$/i;
const SAFE_FILTER_ARG_RE = /^[A-Za-z0-9_.:=+|()\-*]+$/;
const SAFE_ENCODER_VAL_RE = /^[A-Za-z0-9._+\-,()]+$/;
const FORBIDDEN_FILTER_KEY_RE = /\b(?:file|filename|stats|log|csv|script|url|uri)\s*=/i;

function tokenizeOptionEntry(entry: string, label: string): string[] {
  // Match fluent-ffmpeg's exact splitting (lib/options/custom.js splits only on a single literal space
  // when splitting a combined "-flag value" entry). Reject leading/trailing whitespace, tabs, or >2 parts.
  if (entry.length === 0) {
    throw new Error(`Empty FFmpeg option in ${label}`);
  }
  if (/[\t\v\f\r\n]/.test(entry) || entry !== entry.trim()) {
    throw new Error(`Disallowed whitespace in FFmpeg option in ${label}`);
  }
  if (!entry.includes(' ')) {
    return [entry];
  }
  const parts = entry.split(' ');
  if (parts.length === 2 && parts[0]!.length > 0 && parts[1]!.length > 0 && parts[0]!.startsWith('-')) {
    return parts;
  }
  throw new Error(`Disallowed multi-token FFmpeg option in ${label}: ${entry}`);
}

function validateFilterGraph(flag: string, expr: string): void {
  if (!expr || expr.includes(';') || expr.includes('/') || expr.includes('\\') || expr.includes('..')) {
    throw new Error(`Disallowed filter graph syntax in FFmpeg option ${flag}`);
  }
  if (FORBIDDEN_FILTER_KEY_RE.test(expr)) {
    throw new Error(`Disallowed file parameter in FFmpeg filter ${flag}`);
  }
  const allowedFilters = flag === '-af' || flag === '-filter:a' ? ALLOWED_AUDIO_FILTERS : ALLOWED_VIDEO_FILTERS;
  const segments = expr.split(',');
  for (const rawSeg of segments) {
    const seg = rawSeg.trim();
    if (!seg) {
      throw new Error(`Empty filter segment in FFmpeg option ${flag}`);
    }
    const eqIdx = seg.indexOf('=');
    const filterName = (eqIdx >= 0 ? seg.slice(0, eqIdx) : seg).trim();
    if (!allowedFilters.has(filterName)) {
      throw new Error(`Disallowed FFmpeg filter '${filterName}' in ${flag}`);
    }
    if (eqIdx >= 0) {
      const args = seg.slice(eqIdx + 1);
      if (!SAFE_FILTER_ARG_RE.test(args)) {
        throw new Error(`Disallowed characters in FFmpeg filter '${filterName}' arguments`);
      }
    }
  }
}

function validateEncoderParams(flag: string, value: string): void {
  if (!value || value.includes('/') || value.includes('\\') || value.includes('..')) {
    throw new Error(`Disallowed encoder params in FFmpeg option ${flag}`);
  }
  for (const rawPart of value.split(':')) {
    const part = rawPart.trim();
    if (!part) continue;
    const eqIdx = part.indexOf('=');
    const key = (eqIdx >= 0 ? part.slice(0, eqIdx) : part).toLowerCase();
    if (!ALLOWED_ENCODER_PARAM_KEYS.has(key)) {
      throw new Error(`Disallowed encoder param '${key}' in ${flag}`);
    }
    if (eqIdx >= 0) {
      const val = part.slice(eqIdx + 1);
      if (!SAFE_ENCODER_VAL_RE.test(val)) {
        throw new Error(`Disallowed encoder param value for '${key}' in ${flag}`);
      }
    }
  }
}

function validateOptionList(rawOptions: string[], allowed: Set<string>, label: string): void {
  const tokens: string[] = [];
  for (const entry of rawOptions) {
    if (entry.includes('\0') || entry.includes('\n') || entry.includes('\r')) {
      throw new Error(`Invalid control character in FFmpeg ${label}`);
    }
    tokens.push(...tokenizeOptionEntry(entry, label));
  }

  let i = 0;
  while (i < tokens.length) {
    const token = tokens[i]!;
    if (!token.startsWith('-')) {
      throw new Error(`Unexpected positional FFmpeg argument in ${label}: ${token}`);
    }
    const baseFlag = token.split(':')[0]!;
    if (FORBIDDEN_FLAGS.has(token) || FORBIDDEN_FLAGS.has(baseFlag)) {
      throw new Error(`Forbidden FFmpeg option in ${label}: ${token}`);
    }
    const isAllowedDynamicBsf = DYNAMIC_OUTPUT_BSF_RE.test(token);
    if (!allowed.has(token) && !isAllowedDynamicBsf) {
      throw new Error(`Disallowed FFmpeg option in ${label}: ${token}`);
    }

    i += 1;
    if (BOOLEAN_FLAGS.has(token)) {
      continue;
    }

    if (i >= tokens.length) {
      throw new Error(`Missing value for FFmpeg option ${token} in ${label}`);
    }
    const value = tokens[i]!;
    i += 1;

    if (URL_SCHEME_RE.test(value)) {
      throw new Error(`Disallowed URI/protocol in FFmpeg option ${token}`);
    }

    if (DEVICE_VALUE_FLAGS.has(token) || DEVICE_VALUE_FLAGS.has(baseFlag)) {
      if (!SAFE_DEVICE_RE.test(value)) {
        throw new Error(`Disallowed device path in FFmpeg option ${token}: ${value}`);
      }
      continue;
    }

    if (FILTER_FLAGS.has(token) || FILTER_FLAGS.has(baseFlag)) {
      validateFilterGraph(token, value);
      continue;
    }

    if (ENCODER_PARAMS_FLAGS.has(token) || ENCODER_PARAMS_FLAGS.has(baseFlag)) {
      validateEncoderParams(token, value);
      continue;
    }

    if (token === '-f') {
      if (!ALLOWED_OUTPUT_MUXERS.has(value.toLowerCase())) {
        throw new Error(`Disallowed output format in FFmpeg option -f: ${value}`);
      }
      continue;
    }

    if (value.startsWith('/') || value.startsWith('./') || value.startsWith('../') || value.includes('..')) {
      throw new Error(`Disallowed path value in FFmpeg option ${token}`);
    }
  }
}

export function validateFfmpegOptions(inputOptions: string[], outputOptions: string[]): FfmpegValidationResult {
  validateOptionList(inputOptions, ALLOWED_INPUT_FLAGS, 'inputOptions');
  validateOptionList(outputOptions, ALLOWED_OUTPUT_FLAGS, 'outputOptions');
  return { ok: true };
}
