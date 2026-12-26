import fs from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

// Using the ORM is a requirement: repositories and QueryBuilder by default, hand-written SQL
// only where TypeORM cannot express the statement or a measured guarantee would be lost.
// Every file that still calls `.query(` is listed here with the reason; anything else fails.
const SRC = path.resolve(import.meta.dirname, "../src");

const ALLOWED_RAW_SQL: Record<string, string> = {
  "app.ts": "health check `SELECT 1`: a connectivity probe, there is nothing to map",
  "search/explain.ts": "EXPLAIN/ANALYZE tooling runs arbitrary statements by definition",
  "search/repository.ts":
    "catalog page, total and facets execute the SQL built by search/query.ts (websearch_to_tsquery, pg_trgm, ts_rank_cd, row-value keyset)",
};
// Migrations own the DDL (partial/GIN indexes, generated tsvector, CHECKs): not expressible in ORM.
const ALLOWED_PREFIXES: Record<string, string> = {
  "db/migrations/": "DDL: partial and GIN indexes, generated tsvector column and CHECK constraints",
};

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const full = path.join(dir, e.name);
    return e.isDirectory() ? sourceFiles(full) : e.name.endsWith(".ts") ? [full] : [];
  });
}

/** Source without comments, so prose that mentions `.query(` does not count as a call. */
function code(file: string): string {
  return fs
    .readFileSync(file, "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");
}

const RAW_SQL_CALL = /\.query\s*\(/;

describe("ORM usage", () => {
  const users = sourceFiles(SRC)
    .map((f) => path.relative(SRC, f).split(path.sep).join("/"))
    .filter((rel) => RAW_SQL_CALL.test(code(path.join(SRC, rel))));
  const isAllowed = (rel: string) =>
    rel in ALLOWED_RAW_SQL || Object.keys(ALLOWED_PREFIXES).some((p) => rel.startsWith(p));

  it("only allowlisted files call .query(", () => {
    expect(users.filter((rel) => !isAllowed(rel))).toEqual([]);
  });

  it("the allowlist has no stale entries", () => {
    expect(Object.keys(ALLOWED_RAW_SQL).filter((rel) => !users.includes(rel))).toEqual([]);
  });
});
