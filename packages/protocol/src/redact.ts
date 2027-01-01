const SENSITIVE_HEADER_NAMES = new Set([
  'authorization',
  'proxy-authorization',
  'x-api-key',
  'cookie',
  'set-cookie',
]);

export function redactText(input: string): string {
  let out = input;
  // Bearer tokens
  out = out.replace(/\b(Bearer\s+)[^\s,;'"`]+/gi, '$1[REDACTED]');
  // URL userinfo: scheme://user:pass@host
  out = out.replace(/([a-z][a-z0-9+.-]*:\/\/)([^/\s@]+)@/gi, '$1[REDACTED]@');
  // Query or key-value secrets
  out = out.replace(/([?&](?:api[_-]?key|token|password|secret)=)[^&\s]+/gi, '$1[REDACTED]');
  return out;
}

export function redactUrl(rawUrl: string): string {
  try {
    const parsed = new URL(rawUrl);
    let result = `${parsed.protocol}//`;
    if (parsed.username || parsed.password) {
      result += '[REDACTED]@';
    }
    result += parsed.host + parsed.pathname;
    if (parsed.search) {
      const params = new URLSearchParams(parsed.search);
      const redactedParams: string[] = [];
      for (const [k, v] of params.entries()) {
        if (/^(api[_-]?key|token|password|secret)$/i.test(k)) {
          redactedParams.push(`${encodeURIComponent(k)}=[REDACTED]`);
        } else {
          redactedParams.push(`${encodeURIComponent(k)}=${encodeURIComponent(v)}`);
        }
      }
      result += `?${redactedParams.join('&')}`;
    }
    if (parsed.hash) {
      result += parsed.hash;
    }
    return result;
  } catch {
    return redactText(rawUrl);
  }
}

export function redactHeaders(
  headers: Record<string, string | string[] | undefined>,
): Record<string, string | string[] | undefined> {
  const out: Record<string, string | string[] | undefined> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (SENSITIVE_HEADER_NAMES.has(key.toLowerCase())) {
      out[key] = value === undefined ? undefined : '[REDACTED]';
    } else {
      out[key] = value;
    }
  }
  return out;
}
