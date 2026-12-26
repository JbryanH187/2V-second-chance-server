// Input checks shared by the request validators. Postgres rejects these values with a driver
// error (a 500 if it reaches the client), so they are refused up front as validation errors.

import type { z } from "zod";

export const NUL_MESSAGE = "Must not contain NUL characters";

/** Postgres text cannot hold U+0000. */
export const hasNul = (value: string): boolean => value.includes("\u0000");

/** Rejects U+0000, which Postgres text cannot store (it would surface as a 500). */
export const noNul = <T extends z.ZodString>(schema: T) =>
  schema.refine((v) => !hasNul(v), { message: NUL_MESSAGE });

export const INT4_MAX = 2_147_483_647;
// Largest finite float4. Values past it (or underflowing to zero) are errors for `::real`.
const REAL_MAX = 3.4028234663852886e38;

/** A non-negative integer string that fits int4. */
export function isInt4String(value: string): boolean {
  return /^\d{1,10}$/.test(value) && Number(value) <= INT4_MAX;
}

/** A decimal/exponent string that Postgres accepts as `real`. */
export function isRealString(value: string): boolean {
  const n = Number(value);
  if (!Number.isFinite(n) || n > REAL_MAX) return false;
  return n === 0 || Math.fround(n) !== 0;
}

const TS_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})\.\d{6}Z$/;

/** `YYYY-MM-DDTHH:MM:SS.uuuuuuZ` naming a date that exists (no 2026-02-30, no hour 24 or 99). */
export function isRealTimestamp(value: string): boolean {
  const m = TS_RE.exec(value);
  if (!m) return false;
  const [y, mo, d, h, mi, s] = m.slice(1).map(Number) as [number, number, number, number, number, number];
  if (y < 1) return false;
  const date = new Date(0);
  date.setUTCFullYear(y, mo - 1, d);
  date.setUTCHours(h, mi, s);
  return (
    date.getUTCFullYear() === y &&
    date.getUTCMonth() === mo - 1 &&
    date.getUTCDate() === d &&
    date.getUTCHours() === h &&
    date.getUTCMinutes() === mi &&
    date.getUTCSeconds() === s
  );
}
