export interface FfmpegValidationResult {
  ok: true;
}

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

const ALLOWED_INPUT_FLAGS = new Set([
  '-hwaccel',
  '-hwaccel_output_format',
  '-hwaccel_device',
  '-init_hw_device',
  '-filter_hw_device',
  '-vaapi_device',
  '-qsv_device',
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
  '-f',
  '-fpsprobesize',
  '-extra_hw_frames',
  '-hwaccel_flags',
  '-display_rotation',
  '-apply_cropping',
  '-skip_frame',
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
  '-cq',
  '-q:v',
  '-qscale:v',
  '-q:a',
  '-b:v',
  '-b:a',
  '-minrate',
  '-maxrate',
  '-bufsize',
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
  '-bf',
  '-refs',
  '-movflags',
  '-f',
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
  '-rc-lookahead',
  '-spatial_aq',
  '-temporal_aq',
  '-spatial-aq',
  '-temporal-aq',
  '-aq-strength',
  '-b_ref_mode',
  '-multipass',
  '-global_quality',
  '-compression_level',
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
  '-rc_mode',
  '-qp_init',
  '-qp_min',
  '-qp_max',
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

const URL_SCHEME_RE = /(?:^|[\s=,'"])(?:https?|ftps?|rtsp|rtmp|file|concat|subfile|pipe|tee|tcp|udp|tls|srt|crypto|data|fd|cache|async):/i;
const DANGEROUS_FILTER_RE = /\b(?:movie|amovie|sendcmd|asendcmd|zmq|azmq|lut3d|haldclut|subtitles|ass|drawtext|flite|ladspa|frei0r|vapoursynth|openclsrc)\s*=/i;
const SAFE_DEVICE_RE = /^(?:[a-z0-9_]+(?:=[a-z0-9_]+)?(?::(?:\/dev\/dri\/renderD\d+|\/dev\/dri\/card\d+|[0-9]+))?|\/dev\/dri\/renderD\d+|\/dev\/dri\/card\d+|\d+)$/i;

function tokenizeOptionEntry(entry: string): string[] {
  const trimmed = entry.trim();
  if (!trimmed) return [];
  // Immich passes either separate tokens (['-c:v', 'libx264']) or combined pairs (['-c:v libx264']).
  const spaceIdx = trimmed.indexOf(' ');
  if (trimmed.startsWith('-') && spaceIdx > 0) {
    return [trimmed.slice(0, spaceIdx), trimmed.slice(spaceIdx + 1).trim()];
  }
  return [trimmed];
}

function validateOptionList(rawOptions: string[], allowed: Set<string>, label: string): void {
  const tokens: string[] = [];
  for (const entry of rawOptions) {
    if (entry.includes('\0') || entry.includes('\n') || entry.includes('\r')) {
      throw new Error(`Invalid control character in FFmpeg ${label}`);
    }
    tokens.push(...tokenizeOptionEntry(entry));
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
    if (!allowed.has(token) && !allowed.has(baseFlag)) {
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

    if (DEVICE_VALUE_FLAGS.has(token)) {
      if (!SAFE_DEVICE_RE.test(value)) {
        throw new Error(`Disallowed device path in FFmpeg option ${token}: ${value}`);
      }
      continue;
    }

    if (FILTER_FLAGS.has(token)) {
      if (DANGEROUS_FILTER_RE.test(value) || value.includes('/') || value.includes('\\')) {
        throw new Error(`Disallowed filter expression in FFmpeg option ${token}`);
      }
      continue;
    }

    // Disallow arbitrary filesystem paths in generic option values (e.g. -f /tmp/x or -passlogfile)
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
