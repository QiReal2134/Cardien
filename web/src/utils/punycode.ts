/* ==========================================================================
   RFC 3492 Punycode -> Unicode Domain Helper
   Dependency-free decoder for browser environments where `URL` normalizes
   IDN hostnames to ASCII `xn--...` Punycode labels.
   ========================================================================== */

const BASE = 36;
const TMIN = 1;
const TMAX = 26;
const SKEW = 38;
const DAMP = 700;
const INITIAL_BIAS = 72;
const INITIAL_N = 128;
const MAX_INT = 0x7fffffff;

function decodeDigit(codePoint: number): number {
  if (codePoint >= 48 && codePoint <= 57) return codePoint - 22; // '0'-'9' -> 26-35
  if (codePoint >= 65 && codePoint <= 90) return codePoint - 65; // 'A'-'Z' -> 0-25
  if (codePoint >= 97 && codePoint <= 122) return codePoint - 97; // 'a'-'z' -> 0-25
  return BASE;
}

function adapt(delta: number, numPoints: number, firstTime: boolean): number {
  let d = firstTime ? Math.floor(delta / DAMP) : delta >> 1;
  d += Math.floor(d / numPoints);
  let k = 0;
  const threshold = ((BASE - TMIN) * TMAX) >> 1;
  while (d > threshold) {
    d = Math.floor(d / (BASE - TMIN));
    k += BASE;
  }
  return k + Math.floor(((BASE - TMIN + 1) * d) / (d + SKEW));
}

export function decodePunycodeLabel(encoded: string): string | null {
  const output: number[] = [];
  const basicEnd = encoded.lastIndexOf('-');
  let index = 0;

  if (basicEnd > 0) {
    for (let j = 0; j < basicEnd; j += 1) {
      const cp = encoded.charCodeAt(j);
      if (cp >= 0x80) return null;
      output.push(cp);
    }
    index = basicEnd + 1;
  }

  let n = INITIAL_N;
  let i = 0;
  let bias = INITIAL_BIAS;

  while (index < encoded.length) {
    const oldi = i;
    let w = 1;
    for (let k = BASE; ; k += BASE) {
      if (index >= encoded.length) return null;
      const digit = decodeDigit(encoded.charCodeAt(index));
      index += 1;
      if (digit >= BASE) return null;
      if (digit > Math.floor((MAX_INT - i) / w)) return null;
      i += digit * w;

      const t = k <= bias ? TMIN : k >= bias + TMAX ? TMAX : k - bias;
      if (digit < t) break;
      if (w > Math.floor(MAX_INT / (BASE - t))) return null;
      w *= BASE - t;
    }

    const outLen = output.length + 1;
    bias = adapt(i - oldi, outLen, oldi === 0);
    const deltaN = Math.floor(i / outLen);
    if (deltaN > MAX_INT - n) return null;
    n += deltaN;
    if (n > 0x10ffff || (n >= 0xd800 && n <= 0xdfff)) return null;
    i %= outLen;
    output.splice(i, 0, n);
    i += 1;
  }

  try {
    return String.fromCodePoint(...output);
  } catch {
    return null;
  }
}

export function punycodeToUnicodeDomain(hostname: string): string {
  const raw = String(hostname || '').trim();
  if (!raw) return '';
  return raw
    .split('.')
    .map((label) => {
      if (!/^xn--/i.test(label)) return label;
      const decoded = decodePunycodeLabel(label.slice(4));
      return decoded ?? label;
    })
    .join('.');
}

/**
 * Formats an origin or full URL with its Punycode hostname decoded to Unicode
 * (e.g. `https://xn--ehq42h.cn:8443/path` -> `https://三初.cn:8443/path`).
 */
export function formatUnicodeUrl(rawUrl: string): string {
  const input = String(rawUrl || '').trim();
  if (!input) return '';
  try {
    const parsed = new URL(input);
    const unicodeHost = punycodeToUnicodeDomain(parsed.hostname);
    const hostPort = parsed.port ? `${unicodeHost}:${parsed.port}` : unicodeHost;
    const path = parsed.pathname === '/' && !input.endsWith('/') && !parsed.search && !parsed.hash ? '' : parsed.pathname;
    return `${parsed.protocol}//${hostPort}${path}${parsed.search}${parsed.hash}`;
  } catch {
    return input;
  }
}
