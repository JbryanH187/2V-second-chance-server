import type { ValidationDetail } from "../http/errors.ts";
import {
  hasNul,
  INT4_MAX,
  isInt4String,
  isRealString,
  isRealTimestamp,
  NUL_MESSAGE,
} from "../http/validation.ts";
import {
  CATEGORIES,
  COLOR_FAMILIES,
  CONDITIONS,
  FITS,
  OCCASIONS,
  SIZES,
  SLEEVES,
  TECH_FEATURES,
} from "../items/schemas.ts";
import type { Correction, Reading } from "./understanding.ts";

// Public catalog search (S2, S3): query-string parsing and parameterized SQL construction.
// Every user-supplied value travels as a bind parameter ($n); the only text interpolated into
// the SQL are constants chosen in this file.
//
// Raw SQL on purpose (S1 exception). The page, the total and the facets are built from ONE
// conditions() so they cannot diverge, and they need what the QueryBuilder cannot express or
// would not keep stable: websearch_to_tsquery over f_unaccent, pg_trgm `<%` word similarity,
// ts_rank_cd, a MATERIALIZED fence, row-value keyset comparison, and the measured `=` versus
// `= ANY` choice per list (see inList) that decides whether the partial indexes are used.

export const SORTS = ["recent", "price_asc", "price_desc", "relevance"] as const;
export type Sort = (typeof SORTS)[number];
export type MatchMode = "fulltext" | "fuzzy" | "none";

export const MAX_QUERY_LENGTH = 100;
export const DEFAULT_LIMIT = 24;
export const MAX_LIMIT = 48;
// price_cents is an int4: 21_474_836 pesos is the largest whole-peso amount that fits.
const MAX_PRICE_PESOS = Math.floor(INT4_MAX / 100);

export interface SearchFilters {
  q: string | null;
  category: string[];
  condition: string[];
  brand: string[];
  city: string | null;
  minPriceCents: number | null;
  maxPriceCents: number | null;
  size: string[];
  fit: string[];
  sleeve: string[];
  occasion: string[];
  colorFamily: string[];
  techFeatures: string[];
  sort: Sort;
  limit: number;
  cursor: string | null;
}

export type ParsedSearch =
  | { ok: true; filters: SearchFilters }
  | { ok: false; details: ValidationDetail[] };

type RawQuery = Record<string, unknown>;

/** Reads a parameter as a list of strings: `a,b`, `a&a=b` and mixes of both are accepted. */
function readList(raw: RawQuery, name: string): string[] {
  const value = raw[name];
  const parts = Array.isArray(value) ? value : value === undefined ? [] : [value];
  const out: string[] = [];
  for (const part of parts) {
    if (typeof part !== "string") continue;
    for (const piece of part.split(",")) {
      const v = piece.trim();
      if (v !== "" && !out.includes(v)) out.push(v);
    }
  }
  return out;
}

function readSingle(raw: RawQuery, name: string, issues: ValidationDetail[]): string | undefined {
  const value = raw[name];
  if (value === undefined) return undefined;
  if (typeof value !== "string") {
    issues.push({ path: name, message: "Must be given once" });
    return undefined;
  }
  if (hasNul(value)) {
    issues.push({ path: name, message: NUL_MESSAGE });
    return undefined;
  }
  return value;
}

/** A list parameter whose values go to a text bind parameter: NUL is a validation error. */
function readTextList(raw: RawQuery, name: string, issues: ValidationDetail[]): string[] {
  const values = readList(raw, name);
  if (values.some(hasNul)) {
    issues.push({ path: name, message: NUL_MESSAGE });
    return [];
  }
  return values;
}

function readEnum(
  raw: RawQuery,
  name: string,
  allowed: readonly string[],
  issues: ValidationDetail[],
): string[] {
  const values = readList(raw, name);
  const bad = values.filter((v) => !allowed.includes(v));
  if (bad.length > 0) {
    issues.push({ path: name, message: `Must be one of: ${allowed.join(", ")}` });
    return [];
  }
  return values;
}

function readInteger(
  raw: RawQuery,
  name: string,
  min: number,
  max: number,
  issues: ValidationDetail[],
): number | undefined {
  const value = readSingle(raw, name, issues);
  if (value === undefined) return undefined;
  const v = value.trim();
  if (!/^\d{1,10}$/.test(v) || Number(v) < min || Number(v) > max) {
    issues.push({ path: name, message: `Must be an integer between ${min} and ${max}` });
    return undefined;
  }
  return Number(v);
}

export function parseSearchQuery(raw: RawQuery): ParsedSearch {
  const issues: ValidationDetail[] = [];

  let q: string | null = null;
  const qRaw = readSingle(raw, "q", issues);
  if (qRaw !== undefined) {
    const trimmed = qRaw.trim();
    if (trimmed.length > MAX_QUERY_LENGTH) {
      issues.push({ path: "q", message: `Must be at most ${MAX_QUERY_LENGTH} characters` });
    } else if (trimmed !== "") {
      q = trimmed;
    }
  }

  const category = readEnum(raw, "category", CATEGORIES, issues);
  const condition = readEnum(raw, "condition", CONDITIONS, issues);
  const size = readEnum(raw, "size", SIZES, issues);
  const fit = readEnum(raw, "fit", FITS, issues);
  const sleeve = readEnum(raw, "sleeve", SLEEVES, issues);
  const occasion = readEnum(raw, "occasion", OCCASIONS, issues);
  const colorFamily = readEnum(raw, "colorFamily", COLOR_FAMILIES, issues);
  const techFeatures = readEnum(raw, "techFeatures", TECH_FEATURES, issues);
  const brand = readTextList(raw, "brand", issues).filter((b) => b.length <= 80);

  const cityRaw = readSingle(raw, "city", issues)?.trim();
  const city = cityRaw ? cityRaw.slice(0, 80) : null;

  const minPrice = readInteger(raw, "minPrice", 0, MAX_PRICE_PESOS, issues);
  const maxPrice = readInteger(raw, "maxPrice", 0, MAX_PRICE_PESOS, issues);
  if (minPrice !== undefined && maxPrice !== undefined && minPrice > maxPrice) {
    issues.push({ path: "minPrice", message: "Must be less than or equal to maxPrice" });
  }

  let sort: Sort = "recent";
  const sortRaw = readSingle(raw, "sort", issues);
  if (sortRaw !== undefined) {
    if (!(SORTS as readonly string[]).includes(sortRaw)) {
      issues.push({ path: "sort", message: `Must be one of: ${SORTS.join(", ")}` });
    } else {
      sort = sortRaw as Sort;
    }
  }
  if (sort === "relevance" && q === null) {
    issues.push({ path: "sort", message: "relevance requires a text query (q)" });
  }

  const limit = readInteger(raw, "limit", 1, MAX_LIMIT, issues) ?? DEFAULT_LIMIT;
  const cursor = readSingle(raw, "cursor", issues) ?? null;

  if (issues.length > 0) return { ok: false, details: issues };
  return {
    ok: true,
    filters: {
      q,
      category,
      condition,
      brand,
      city,
      minPriceCents: minPrice === undefined ? null : minPrice * 100,
      maxPriceCents: maxPrice === undefined ? null : maxPrice * 100,
      size,
      fit,
      sleeve,
      occasion,
      colorFamily,
      techFeatures,
      sort,
      limit,
      cursor: cursor === "" ? null : cursor,
    },
  };
}

// ---------------------------------------------------------------------------------------
// Cursor

/** Sort keys of the last row of a page, tied to the sort, the text query and the match mode. */
export interface SearchCursor {
  sort: Sort;
  q: string | null;
  mode: MatchMode;
  /** recent: [published_at, id]; price_*: [price_cents, id]; relevance: [rank, published_at, id]. */
  keys: string[];
  /** How `q` was understood on page 1, so later pages walk the same result set. */
  reading?: CursorReading;
}

export interface CursorReading extends Reading {
  correction: Correction | null;
}

export function encodeSearchCursor(c: SearchCursor): string {
  return Buffer.from(JSON.stringify({
      s: c.sort,
      q: c.q,
      m: c.mode,
      k: c.keys,
      ...(c.reading
        ? { e: { t: c.reading.text, c: c.reading.category, d: c.reading.correction } }
        : {}),
    }),
  ).toString(
    "base64url",
  );
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REAL_RE = /^\d+(\.\d+)?(e[+-]?\d+)?$/i;

// Each key must be a value Postgres accepts for its cast: a date that exists, an int4, a real
// in range. A shape check alone would let 2026-99-99 or 1e999 through as a driver error (500).
const isUuidKey = (v: string) => UUID_RE.test(v);
const isRealKey = (v: string) => REAL_RE.test(v) && isRealString(v);
const KEY_SHAPE: Record<Sort, Array<(v: string) => boolean>> = {
  recent: [isRealTimestamp, isUuidKey],
  price_asc: [isInt4String, isUuidKey],
  price_desc: [isInt4String, isUuidKey],
  relevance: [isRealKey, isRealTimestamp, isUuidKey],
};

// Nicknames at most double the typed text; anything longer was not issued by us.
const MAX_READING_LENGTH = MAX_QUERY_LENGTH * 4;
const isText = (v: unknown): v is string =>
  typeof v === "string" && v !== "" && v.length <= MAX_READING_LENGTH && !hasNul(v);

function decodeReading(e: unknown): CursorReading | null {
  if (e === null || typeof e !== "object") return null;
  const { t, c, d } = e as Record<string, unknown>;
  if (t !== null && !isText(t)) return null;
  if (c !== null && !(CATEGORIES as readonly unknown[]).includes(c)) return null;
  if (t === null && c === null) return null;
  let correction: Correction | null = null;
  if (d !== null) {
    const { query, similarity } = (d ?? {}) as Record<string, unknown>;
    if (!isText(query) || typeof similarity !== "number" || similarity < 0 || similarity > 1) return null;
    correction = { query, similarity };
  }
  return { text: t, category: c as Reading["category"], correction };
}

/** Decodes and validates a cursor; returns an error message when it is unusable. */
export function decodeSearchCursor(
  raw: string,
  expected: { sort: Sort; q: string | null },
): { ok: true; cursor: SearchCursor } | { ok: false; message: string } {
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
  } catch {
    return { ok: false, message: "Invalid cursor" };
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { ok: false, message: "Invalid cursor" };
  }
  const { s, q, m, k, e } = parsed as Record<string, unknown>;
  if (typeof s !== "string" || !(SORTS as readonly string[]).includes(s)) {
    return { ok: false, message: "Invalid cursor" };
  }
  const sort = s as Sort;
  if (q !== null && typeof q !== "string") return { ok: false, message: "Invalid cursor" };
  if (m !== "none" && m !== "fulltext" && m !== "fuzzy") {
    return { ok: false, message: "Invalid cursor" };
  }
  const reading = e === undefined ? undefined : decodeReading(e);
  if (reading === null || (reading && q === null)) return { ok: false, message: "Invalid cursor" };
  const noText = reading ? reading.text === null : q === null;
  if (noText !== (m === "none")) return { ok: false, message: "Invalid cursor" };
  const shape = KEY_SHAPE[sort];
  if (
    !Array.isArray(k) ||
    k.length !== shape.length ||
    !k.every((v, i) => typeof v === "string" && shape[i]!(v))
  ) {
    return { ok: false, message: "Invalid cursor" };
  }
  // Relevance needs text; when only a category was understood, the walk is by recency.
  const expectedSort = noText && expected.sort === "relevance" ? "recent" : expected.sort;
  if (sort !== expectedSort || q !== expected.q) {
    return { ok: false, message: "Cursor does not match the current sort or query" };
  }
  return { ok: true, cursor: { sort, q, mode: m, keys: k as string[], ...(reading ? { reading } : {}) } };
}

// ---------------------------------------------------------------------------------------
// SQL

export type FacetName = "category" | "condition" | "size" | "colorFamily";
export const FACET_COLUMNS: Record<FacetName, string> = {
  category: "category",
  condition: "condition",
  size: "size",
  colorFamily: "color_family",
};

export interface BuiltSql {
  sql: string;
  params: unknown[];
}

class Params {
  readonly values: unknown[] = [];
  add(value: unknown): string {
    this.values.push(value);
    return `$${this.values.length}`;
  }
}

/**
 * `column = $n` for a single value, `column = ANY($n)` otherwise. A one-element ANY is not an
 * equality to the planner, so only the plain form lets a (category, price_cents, id) index
 * return rows already ordered and stop after LIMIT.
 */
function inList(p: Params, column: string, values: string[]): string {
  return values.length === 1
    ? `${column} = ${p.add(values[0])}::text`
    : `${column} = ANY(${p.add(values)}::text[])`;
}

// These expressions must match the index definitions in the InitialSchema migration.
const TRGM_DOC = `f_unaccent(lower(title || ' ' || brand || ' ' || model))`;

function tsQuery(p: Params, q: string): string {
  return `websearch_to_tsquery('spanish', f_unaccent(${p.add(q)}::text))`;
}

function fuzzyNeedle(p: Params, q: string): string {
  return `f_unaccent(lower(${p.add(q)}::text))`;
}

/**
 * WHERE conditions for the current filters. `exclude` drops one facet's own filter, which is
 * what disjunctive faceting needs (the counts for a facet ignore its own selection).
 */
function conditions(
  f: SearchFilters,
  mode: MatchMode,
  p: Params,
  exclude: FacetName | null = null,
): string[] {
  const out = [`status = 'published'`];

  if (f.q !== null && mode === "fulltext") {
    out.push(`search_vector @@ ${tsQuery(p, f.q)}`);
  } else if (f.q !== null && mode === "fuzzy") {
    // `<%` (word similarity) is what items_trgm_gin can serve.
    out.push(`${fuzzyNeedle(p, f.q)} <% ${TRGM_DOC}`);
  }

  if (exclude !== "category" && f.category.length > 0) {
    out.push(inList(p, "category", f.category));
  }
  if (exclude !== "condition" && f.condition.length > 0) {
    out.push(inList(p, "condition", f.condition));
  }
  if (f.brand.length > 0) {
    out.push(`lower(brand) = ANY(ARRAY(SELECT lower(b) FROM unnest(${p.add(f.brand)}::text[]) AS b))`);
  }
  if (f.city !== null) out.push(`lower(city) = lower(${p.add(f.city)}::text)`);
  if (f.minPriceCents !== null) out.push(`price_cents >= ${p.add(f.minPriceCents)}::int`);
  if (f.maxPriceCents !== null) out.push(`price_cents <= ${p.add(f.maxPriceCents)}::int`);

  const clothing: Array<[string, string, string[], boolean]> = [
    ["size", "size", f.size, exclude === "size"],
    ["fit", "fit", f.fit, false],
    ["sleeve", "sleeve", f.sleeve, false],
    ["occasion", "occasion", f.occasion, false],
    ["colorFamily", "color_family", f.colorFamily, exclude === "colorFamily"],
  ];
  let clothingFacet = false;
  for (const [, column, values, excluded] of clothing) {
    if (excluded || values.length === 0) continue;
    clothingFacet = true;
    out.push(inList(p, column, values));
  }
  // Every selected technical feature must be present: array containment, not overlap.
  if (f.techFeatures.length > 0) {
    clothingFacet = true;
    out.push(`tech_features @> ${p.add(f.techFeatures)}::text[]`);
  }
  // Any clothing facet implies the clothing category. The literal lets the planner prove the
  // partial predicate of the clothing indexes.
  if (clothingFacet) out.push(`category = 'clothing'`);

  return out;
}

const CARD_COLUMNS = `id, title, price_cents, original_price_cents, condition, category, brand,
  model, city, image_path, description, published_at, size, fit, sleeve, occasion, color, color_family,
  tech_features`;

function relevanceExpr(p: Params, f: SearchFilters, mode: MatchMode): string {
  if (f.q === null) throw new Error("relevance requires q");
  return mode === "fuzzy"
    ? `word_similarity(${fuzzyNeedle(p, f.q)}, ${TRGM_DOC})`
    : `ts_rank_cd(search_vector, ${tsQuery(p, f.q)})`;
}

const TS_OUT = `to_char(published_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`;

/**
 * One page of items: `limit + 1` rows so the caller can tell whether another page exists.
 *
 * Without a text query the keyset condition and the ORDER BY run in a single scan over the
 * sort index (feed, category/price, clothing), so LIMIT stops it after one page.
 *
 * With a text query the matching rows are fenced in a MATERIALIZED CTE and only then sorted.
 * Left to itself the planner overestimates how many rows match a rare term and walks the feed
 * index newest-first hoping to hit LIMIT early, which reads the whole table for a rare word
 * (measured: 100k buffers for 20 matches in 50k rows). Fencing makes it start from the GIN
 * index, so the cost is bounded by the number of matches, not by the table size.
 */
export function buildItemsSql(
  f: SearchFilters,
  mode: MatchMode,
  cursor: SearchCursor | null,
): BuiltSql {
  const p = new Params();
  const where = conditions(f, mode, p);
  const fenced = mode !== "none";
  const keyset: string[] = [];
  const extraCols: string[] = [];
  let order: string;

  if (f.sort === "recent") {
    order = `published_at DESC, id DESC`;
    if (cursor) {
      keyset.push(`(published_at, id) < (${p.add(cursor.keys[0])}::timestamptz, ${p.add(cursor.keys[1])}::uuid)`);
    }
  } else if (f.sort === "price_asc") {
    order = `price_cents ASC, id ASC`;
    if (cursor) {
      keyset.push(`(price_cents, id) > (${p.add(cursor.keys[0])}::int, ${p.add(cursor.keys[1])}::uuid)`);
    }
  } else if (f.sort === "price_desc") {
    order = `price_cents DESC, id DESC`;
    if (cursor) {
      keyset.push(`(price_cents, id) < (${p.add(cursor.keys[0])}::int, ${p.add(cursor.keys[1])}::uuid)`);
    }
  } else {
    // Relevance is not indexable: matching rows are ranked inside the fence and top-N sorted.
    extraCols.push(`${relevanceExpr(p, f, mode)} AS rel`);
    order = `rel DESC, published_at DESC, id DESC`;
    if (cursor) {
      keyset.push(
        `(rel, published_at, id) < (${p.add(cursor.keys[0])}::real, ${p.add(cursor.keys[1])}::timestamptz, ${p.add(cursor.keys[2])}::uuid)`,
      );
    }
  }

  const cols = [CARD_COLUMNS, `${TS_OUT} AS k_ts`, ...extraCols].join(", ");
  const limit = p.add(f.limit + 1);
  const outerCols = f.sort === "relevance" ? "*, rel::text AS k_rel" : "*";

  if (!fenced) {
    where.push(...keyset);
    return {
      sql: `SELECT ${cols}
            FROM items
           WHERE ${where.join("\n             AND ")}
           ORDER BY ${order}
           LIMIT ${limit}::int`,
      params: p.values,
    };
  }
  return {
    sql: `WITH matched AS MATERIALIZED (
            SELECT ${cols}
              FROM items
             WHERE ${where.join("\n               AND ")}
          )
          SELECT ${outerCols} FROM matched
           ${keyset.length > 0 ? `WHERE ${keyset.join(" AND ")}` : ""}
           ORDER BY ${order}
           LIMIT ${limit}::int`,
    params: p.values,
  };
}

/** Exact number of rows matching the current filters. */
export function buildCountSql(f: SearchFilters, mode: MatchMode): BuiltSql {
  const p = new Params();
  const where = conditions(f, mode, p);
  return {
    sql: `SELECT count(*)::int AS n FROM items WHERE ${where.join(" AND ")}`,
    params: p.values,
  };
}

/** Counts per value of one facet, ignoring that facet's own filter (disjunctive faceting). */
export function buildFacetSql(f: SearchFilters, mode: MatchMode, facet: FacetName): BuiltSql {
  const p = new Params();
  const column = FACET_COLUMNS[facet];
  const where = conditions(f, mode, p, facet);
  where.push(`${column} IS NOT NULL`);
  if (facet === "size" || facet === "colorFamily") where.push(`category = 'clothing'`);
  return {
    sql: `SELECT ${column} AS value, count(*)::int AS n
            FROM items
           WHERE ${where.join(" AND ")}
           GROUP BY ${column}`,
    params: p.values,
  };
}
