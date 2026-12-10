/**
 * Duration parsing for node `timeout` and `retryDelay` (and similar fields).
 *
 * Accepted:
 * - a finite number >= 0: milliseconds (0 means "no limit" and returns undefined);
 * - a string of digits (optional decimals, optional surrounding spaces): milliseconds;
 * - a number followed by a HOCON duration unit, spaces allowed: ns, us, ms, s, m, h, d
 *   (and their long forms, e.g. "5 seconds", "500 millis", "1 minute").
 * Anything else (unresolved `${...}`, negative numbers, unknown units) returns undefined.
 * A positive duration below 1 ms rounds up to 1 ms.
 */

const UNIT_MS: Record<string, number> = {
  ns: 1e-6, nano: 1e-6, nanos: 1e-6, nanosecond: 1e-6, nanoseconds: 1e-6,
  us: 1e-3, micro: 1e-3, micros: 1e-3, microsecond: 1e-3, microseconds: 1e-3,
  ms: 1, milli: 1, millis: 1, millisecond: 1, milliseconds: 1,
  s: 1000, second: 1000, seconds: 1000,
  m: 60_000, minute: 60_000, minutes: 60_000,
  h: 3_600_000, hour: 3_600_000, hours: 3_600_000,
  d: 86_400_000, day: 86_400_000, days: 86_400_000,
};

const DURATION_RE = /^\s*(\d+(?:\.\d+)?|\.\d+)\s*([a-zA-Z]+)?\s*$/;

function toMs(n: number): number | undefined {
  if (!Number.isFinite(n) || n < 0) return undefined;
  if (n === 0) return undefined;
  return Math.max(1, Math.ceil(n));
}

export function parseDurationMs(value: unknown): number | undefined {
  if (typeof value === 'number') return toMs(value);
  if (typeof value !== 'string') return undefined;
  const m = DURATION_RE.exec(value);
  if (!m) return undefined;
  const n = Number(m[1]);
  const unit = m[2];
  if (unit === undefined) return toMs(n);
  const factor = UNIT_MS[unit] ?? UNIT_MS[unit.toLowerCase()];
  // "m" is minutes; "M" alone is not a HOCON duration unit, but lowercase fallback keeps "MS"/"Seconds" usable.
  if (factor === undefined) return undefined;
  return toMs(n * factor);
}
