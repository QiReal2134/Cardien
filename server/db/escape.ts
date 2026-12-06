/* ==========================================================================
   LIKE / ILIKE Escaping — Single Source of Truth (Fixes CODE-REVIEW P1-1 & P1-3)
   Always pair `escapeLike(input, esc)` with PostgreSQL `ILIKE $1 ESCAPE $2`.
   ========================================================================== */

import { sql, type AnyColumn, type SQL } from 'drizzle-orm';

export const LIKE_ESCAPE_CHAR = '!';

function normalizeEscapeChar(esc: string): string {
  if (
    typeof esc !== 'string' ||
    esc.length !== 1 ||
    esc === "'" ||
    esc === '\\' ||
    esc === '%' ||
    esc === '_'
  ) {
    throw new RangeError(
      'LIKE escape character must be a single non-quote, non-backslash, non-wildcard character'
    );
  }
  return esc;
}

/**
 * Escapes wildcard characters (`%`, `_`) and the escape character itself (`esc`, default `'!'`).
 */
export function escapeLike(input: string | null | undefined, esc: string = LIKE_ESCAPE_CHAR): string {
  const safeEsc = normalizeEscapeChar(esc);
  const raw = String(input ?? '');
  let out = '';
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (ch === safeEsc || ch === '%' || ch === '_') {
      out += safeEsc + ch;
    } else {
      out += ch;
    }
  }
  return out;
}

/**
 * Wraps user search term into a safe `%escaped%` substring pattern.
 */
export function toLikeContainsPattern(input: string | null | undefined, esc: string = LIKE_ESCAPE_CHAR): string {
  return `%${escapeLike(input, esc)}%`;
}

/**
 * Wraps user search term into a safe `escaped%` prefix pattern.
 */
export function toLikePrefixPattern(input: string | null | undefined, esc: string = LIKE_ESCAPE_CHAR): string {
  return `${escapeLike(input, esc)}%`;
}

/**
 * Builds a parameterized PostgreSQL `col ILIKE $1 ESCAPE $2` SQL expression.
 * Uses the exact same `esc` passed to `escapeLike`, preventing escape mismatch bugs.
 */
export function ilikeEscaped(
  column: AnyColumn | SQL,
  rawQuery: string,
  options: { mode?: 'contains' | 'prefix' | 'exact'; esc?: string } = {},
): SQL {
  const esc = normalizeEscapeChar(options.esc ?? LIKE_ESCAPE_CHAR);
  const escaped = escapeLike(rawQuery, esc);
  const mode = options.mode ?? 'contains';
  const pattern = mode === 'exact' ? escaped : mode === 'prefix' ? `${escaped}%` : `%${escaped}%`;
  return sql`${column} ILIKE ${pattern} ESCAPE ${esc}`;
}
