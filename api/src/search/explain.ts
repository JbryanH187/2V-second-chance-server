import { fileURLToPath } from "node:url";
import type { DataSource } from "typeorm";
import { createDataSource } from "../db/data-source.ts";
import {
  buildFacetSql,
  buildItemsSql,
  parseSearchQuery,
  type MatchMode,
} from "./query.ts";

// Raw SQL throughout (S1 exception): EXPLAIN/ANALYZE and the synthetic bulk load are
// diagnostics over arbitrary statements, not application data access.
// Prints EXPLAIN (ANALYZE, BUFFERS) for the representative catalog queries (docs/performance.md).
//   npx tsx src/search/explain.ts                      # DATABASE_URL (default: compose relevo)
//   npx tsx src/search/explain.ts --synthetic 50000    # adds N published rows, ANALYZE, measures, deletes them
// --synthetic only runs against a database whose name ends in "_test".

const QUERIES: Array<{ name: string; qs: string; mode: MatchMode; syntheticOnly?: boolean }> = [
  { name: "1. Feed (recent)", qs: "limit=24", mode: "none" },
  { name: "2. Category + price sort", qs: "category=phones&sort=price_asc&limit=24", mode: "none" },
  {
    name: "3. Clothing size + sleeve + occasion",
    qs: "size=M,L&sleeve=long&occasion=sea&sort=price_asc&limit=24",
    mode: "none",
  },
  { name: "4. Full text (q=iphone)", qs: "q=iphone&limit=24", mode: "fulltext" },
  { name: "5. Fuzzy typo (q=samsumg)", qs: "q=samsumg&limit=24", mode: "fuzzy" },
  // Common terms (8 % of the synthetic rows) make the feed index cheaper than the GIN index.
  // These two use a term present in ~0.04 % of the synthetic rows, where the GIN indexes win.
  { name: "4b. Full text, rare term (q=zenbook)", qs: "q=zenbook&limit=24", mode: "fulltext", syntheticOnly: true },
  { name: "5b. Fuzzy typo, rare term (q=zenbok)", qs: "q=zenbok&limit=24", mode: "fuzzy", syntheticOnly: true },
];

const SYNTH_MARK = "SYNTH-PERF";

async function explain(ds: DataSource, sql: string, params: unknown[]): Promise<string> {
  const rows: Array<Record<string, string>> = await ds.query(
    `EXPLAIN (ANALYZE, BUFFERS) ${sql}`,
    params,
  );
  return rows.map((r) => r["QUERY PLAN"]).join("\n");
}

async function insertSynthetic(ds: DataSource, n: number): Promise<void> {
  const [seller] = await ds.query(`SELECT id FROM users ORDER BY username LIMIT 1`);
  if (!seller) throw new Error("No users: run seed:users first");
  await ds.query(
    `INSERT INTO items (seller_id, title, description, category, brand, model, condition,
        price_cents, original_price_cents, city, status, published_at,
        size, fit, color, material, occasion, sleeve, color_family)
     SELECT $1,
            b.brand || ' ' || CASE WHEN g % 2500 = 0 THEN 'Zenbook S14' ELSE m.model END || ' ' || g || ' ${SYNTH_MARK}',
            'Equipo reacondicionado con desgaste honesto, lote ' || g,
            c.cat, b.brand, CASE WHEN g % 2500 = 0 THEN 'Zenbook S14' ELSE m.model END,
            (ARRAY['like_new', 'very_good', 'good'])[1 + g % 3],
            20000 + (g * 7919) % 2500000, 3000000, 'Culiacán', 'published',
            now() - (g || ' seconds')::interval,
            CASE WHEN c.cat = 'clothing' THEN (ARRAY['XS', 'S', 'M', 'L', 'XL', 'XXL'])[1 + g % 6] END,
            CASE WHEN c.cat = 'clothing' THEN (ARRAY['men', 'women', 'unisex'])[1 + g % 3] END,
            CASE WHEN c.cat = 'clothing' THEN 'Azul' END,
            CASE WHEN c.cat = 'clothing' THEN 'Algodón' END,
            CASE WHEN c.cat = 'clothing' THEN (ARRAY['sea', 'trail', 'ranch', 'city'])[1 + g % 4] END,
            CASE WHEN c.cat = 'clothing' THEN (ARRAY['long', 'short'])[1 + g % 2] END,
            CASE WHEN c.cat = 'clothing' THEN (ARRAY['sea', 'desert', 'sunset', 'neutral'])[1 + g % 4] END
       FROM generate_series(1, $2::int) AS g
       CROSS JOIN LATERAL (SELECT (ARRAY['phones', 'laptops', 'tablets', 'consoles', 'audio',
                                         'cameras', 'wearables', 'appliances', 'clothing'])[1 + g % 9] AS cat) AS c
       CROSS JOIN LATERAL (SELECT (ARRAY['Apple', 'Samsung', 'Sony', 'Lenovo', 'Dell', 'Canon', 'Huawei',
                                         'Xiaomi', 'Nintendo', 'Zara', 'Columbia', 'Patagonia'])[1 + (g / 9) % 12] AS brand) AS b
       CROSS JOIN LATERAL (SELECT (ARRAY['Galaxy A54', 'ThinkPad T480', 'iPad Air', 'Switch OLED', 'WH-1000XM4',
                                         'EOS M50', 'Watch 2', 'Redmi Note', 'Oxford', 'Camisa lino',
                                         'iPhone 12', 'MacBook Air'])[1 + (g / 7) % 12] AS model) AS m`,
    [seller.id, n],
  );
  await ds.query(`ANALYZE items`);
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const synthIdx = args.indexOf("--synthetic");
  const synthetic = synthIdx >= 0 ? Number(args[synthIdx + 1]) : 0;
  const url = process.env.DATABASE_URL;
  const ds = createDataSource(url);
  await ds.initialize();
  try {
    if (synthetic > 0) {
      const [{ db }] = await ds.query(`SELECT current_database() AS db`);
      if (!String(db).endsWith("_test")) throw new Error("--synthetic only runs on a *_test database");
      await ds.query(`DELETE FROM items WHERE title LIKE '%${SYNTH_MARK}'`);
      await insertSynthetic(ds, synthetic);
    }
    const [{ n }] = await ds.query(`SELECT count(*)::int AS n FROM items WHERE status = 'published'`);
    console.log(`Published rows: ${n}\n`);
    try {
      for (const { name, qs, mode, syntheticOnly } of QUERIES) {
        if (syntheticOnly && synthetic === 0) continue;
        const parsed = parseSearchQuery(Object.fromEntries(new URLSearchParams(qs)));
        if (!parsed.ok) throw new Error(JSON.stringify(parsed.details));
        const { sql, params } = buildItemsSql(parsed.filters, mode, null);
        console.log(`### ${name}\n\`GET /api/items?${qs}\`\n\n\`\`\`\n${await explain(ds, sql, params)}\n\`\`\`\n`);
      }
      const facet = parseSearchQuery({ category: "phones" });
      if (facet.ok) {
        const { sql, params } = buildFacetSql(facet.filters, "none", "condition");
        console.log(`### Facet count (condition, category=phones)\n\n\`\`\`\n${await explain(ds, sql, params)}\n\`\`\`\n`);
      }
    } finally {
      if (synthetic > 0) {
        await ds.query(`DELETE FROM items WHERE title LIKE '%${SYNTH_MARK}'`);
        await ds.query(`ANALYZE items`);
      }
    }
  } finally {
    await ds.destroy();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  await main();
}
