import { randomUUID } from "node:crypto";
import { DataSource, type QueryRunner } from "typeorm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { config } from "../src/config.ts";
import { createDataSource } from "../src/db/data-source.ts";

let dataSource: DataSource;
let sellerId: string;
let buyerId: string;

async function insertUser(username: string): Promise<string> {
  const rows = await dataSource.query(
    `INSERT INTO users (username, display_name, password_hash, role, city)
     VALUES ($1, $1, 'hash', 'user', 'Ciudad de México') RETURNING id`,
    [username],
  );
  return rows[0].id as string;
}

type ItemOverrides = Partial<{
  title: string;
  description: string;
  category: string;
  brand: string;
  model: string;
  condition: string;
  price_cents: number;
  original_price_cents: number | null;
  status: string;
  reserved_by: string | null;
  published_at: "now" | null;
  reserved_at: "now" | null;
  version: number;
  size: string | null;
  fit: string | null;
  color: string | null;
  material: string | null;
  occasion: string | null;
  sleeve: string | null;
  color_family: string | null;
}>;

async function insertItem(o: ItemOverrides = {}): Promise<string> {
  const v = {
    title: "Cámara Sony Alpha",
    description: "Cámara en muy buen estado",
    category: "cameras",
    brand: "Sony",
    model: "A6000",
    condition: "very_good",
    price_cents: 500000,
    original_price_cents: 800000,
    status: "published",
    reserved_by: null,
    published_at: "now",
    reserved_at: undefined,
    version: 1,
    size: null,
    fit: null,
    color: null,
    material: null,
    occasion: null,
    sleeve: null,
    color_family: null,
    ...o,
  } as Record<string, unknown>;
  // reserved_at follows reserved_by unless a test overrides it explicitly.
  if (v.reserved_at === undefined) v.reserved_at = v.reserved_by ? "now" : null;
  const rows = await dataSource.query(
    `INSERT INTO items (seller_id, title, description, category, brand, model, condition,
       price_cents, original_price_cents, city, status, reserved_by, reserved_at, published_at,
       version, size, fit, color, material, occasion, sleeve, color_family)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'Guadalajara',$10,$11,
       CASE WHEN $12 = 'now' THEN now() END, CASE WHEN $13 = 'now' THEN now() END,
       $14,$15,$16,$17,$18,$19,$20,$21)
     RETURNING id`,
    [
      sellerId, v.title, v.description, v.category, v.brand, v.model, v.condition,
      v.price_cents, v.original_price_cents, v.status, v.reserved_by,
      v.reserved_at, v.published_at, v.version, v.size, v.fit, v.color, v.material,
      v.occasion, v.sleeve, v.color_family,
    ],
  );
  return rows[0].id as string;
}

const CLOTHING: ItemOverrides = {
  title: "Camisa Oxford azul",
  description: "Camisa de lino en buen estado",
  category: "clothing",
  brand: "Zara",
  model: "Camisa Oxford manga larga",
  size: "M",
  fit: "men",
  color: "azul",
  material: "lino",
  occasion: "city",
  sleeve: "long",
  color_family: "sea",
};

async function explain(sql: string, params: unknown[] = []): Promise<string> {
  const qr: QueryRunner = dataSource.createQueryRunner();
  await qr.connect();
  try {
    await qr.startTransaction();
    await qr.query("SET LOCAL enable_seqscan = off");
    const rows: Array<Record<string, string>> = await qr.query(`EXPLAIN ${sql}`, params);
    await qr.rollbackTransaction();
    return rows.map((r) => r["QUERY PLAN"]).join("\n");
  } finally {
    await qr.release();
  }
}

beforeAll(async () => {
  dataSource = createDataSource(config.testDatabaseUrl);
  await dataSource.initialize();
});

afterAll(async () => {
  await dataSource.query("TRUNCATE outbox_events, idempotency_keys, items, users CASCADE");
  await dataSource.destroy();
});

beforeEach(async () => {
  await dataSource.query("TRUNCATE outbox_events, idempotency_keys, items, users CASCADE");
  sellerId = await insertUser("seller");
  buyerId = await insertUser("buyer");
});

describe("migrations", () => {
  it("applied on a clean database: tables, extensions and f_unaccent exist", async () => {
    const tables = await dataSource.query(
      `SELECT table_name FROM information_schema.tables WHERE table_schema = 'public'`,
    );
    const names = tables.map((t: { table_name: string }) => t.table_name);
    expect(names).toEqual(
      expect.arrayContaining(["users", "items", "outbox_events", "idempotency_keys"]),
    );
    const ext = await dataSource.query(`SELECT extname FROM pg_extension`);
    const extNames = ext.map((e: { extname: string }) => e.extname);
    expect(extNames).toEqual(expect.arrayContaining(["pg_trgm", "unaccent"]));
    const fn = await dataSource.query(`SELECT provolatile FROM pg_proc WHERE proname = 'f_unaccent'`);
    expect(fn[0].provolatile).toBe("i");
  });

  it("down then up leaves a clean, working schema", async () => {
    const ds = createDataSource(config.testDatabaseUrl);
    await ds.initialize();
    try {
      const migrations = ds.migrations.length;
      for (let i = 0; i < migrations; i++) await ds.undoLastMigration();
      const after = await ds.query(
        `SELECT table_name FROM information_schema.tables
         WHERE table_schema = 'public' AND table_name IN ('users','items','outbox_events','idempotency_keys')`,
      );
      expect(after).toEqual([]);
      const fn = await ds.query(`SELECT 1 FROM pg_proc WHERE proname = 'f_unaccent'`);
      expect(fn).toEqual([]);
      // Extensions may be used by other objects, so down leaves them installed.
      const ext = await ds.query(
        `SELECT extname FROM pg_extension WHERE extname IN ('pg_trgm', 'unaccent') ORDER BY extname`,
      );
      expect(ext.map((e: { extname: string }) => e.extname)).toEqual(["pg_trgm", "unaccent"]);
      await ds.runMigrations();
      const again = await ds.query(
        `SELECT table_name FROM information_schema.tables
         WHERE table_schema = 'public' AND table_name IN ('users','items','outbox_events','idempotency_keys')`,
      );
      expect(again).toHaveLength(4);
    } finally {
      // Always restore the schema so a failure here cannot cascade into other tests.
      await ds.runMigrations();
      await ds.destroy();
    }
  });
});

describe("users constraints", () => {
  it("rejects an unknown role", async () => {
    await expect(
      dataSource.query(
        `INSERT INTO users (username, display_name, password_hash, role, city)
         VALUES ('x','x','h','superuser','CDMX')`,
      ),
    ).rejects.toMatchObject({ code: "23514" });
  });

  it("enforces case-insensitive unique usernames", async () => {
    await expect(insertUser("SELLER")).rejects.toMatchObject({ code: "23505" });
  });
});

describe("items constraints", () => {
  it("accepts a valid item", async () => {
    await expect(insertItem()).resolves.toMatch(/^[0-9a-f-]{36}$/);
  });

  it.each([
    ["condition", { condition: "mint" }],
    ["status", { status: "archived" }],
    ["category", { category: "furniture" }],
    ["price_cents zero", { price_cents: 0 }],
    ["price_cents negative", { price_cents: -5 }],
    ["original price below price", { price_cents: 500000, original_price_cents: 400000 }],
    ["title too short", { title: "ab" }],
    ["title too long", { title: "x".repeat(121) }],
    ["description too long", { description: "x".repeat(4001) }],
  ] as Array<[string, ItemOverrides]>)("rejects invalid %s with a CHECK violation", async (_n, o) => {
    await expect(insertItem(o)).rejects.toMatchObject({ code: "23514" });
    const count = await dataSource.query(`SELECT count(*)::int AS n FROM items`);
    expect(count[0].n).toBe(0);
  });

  it("rejects status=reserved without reserved_by", async () => {
    await expect(insertItem({ status: "reserved", reserved_by: null })).rejects.toMatchObject({
      code: "23514",
    });
  });

  it("rejects reserved_by set while status is not reserved", async () => {
    await expect(insertItem({ status: "published", reserved_by: buyerId })).rejects.toMatchObject({
      code: "23514",
    });
  });

  it("accepts status=reserved with reserved_by", async () => {
    await expect(insertItem({ status: "reserved", reserved_by: buyerId })).resolves.toBeTruthy();
  });

  it("rejects an unknown seller (foreign key)", async () => {
    await expect(
      dataSource.query(
        `INSERT INTO items (seller_id, title, description, category, brand, model, condition,
           price_cents, city, status)
         VALUES ($1,'Titulo valido','d','phones','A','B','good',100,'CDMX','draft')`,
        [randomUUID()],
      ),
    ).rejects.toMatchObject({ code: "23503" });
  });

  it("defaults currency=MXN and version=1", async () => {
    const id = await insertItem();
    const rows = await dataSource.query(`SELECT currency, version FROM items WHERE id = $1`, [id]);
    expect(rows[0]).toEqual({ currency: "MXN", version: 1 });
  });
});

describe("items constraints (L12 hardening)", () => {
  it.each([
    ["version zero", { version: 0 }],
    ["published without published_at", { status: "published", published_at: null }],
    ["reserved without reserved_at", { status: "reserved", reserved_by: "BUYER", reserved_at: null }],
  ] as Array<[string, ItemOverrides]>)("rejects %s (23514)", async (_n, o) => {
    const over = { ...o };
    if (over.reserved_by === "BUYER") over.reserved_by = buyerId;
    await expect(insertItem(over)).rejects.toMatchObject({ code: "23514" });
    const count = await dataSource.query(`SELECT count(*)::int AS n FROM items`);
    expect(count[0].n).toBe(0);
  });

  it.each(["paused", "sold"])("a %s item may keep published_at", async (status) => {
    await expect(insertItem({ status, published_at: "now" })).resolves.toBeTruthy();
  });

  it("a draft may have no published_at", async () => {
    await expect(insertItem({ status: "draft", published_at: null })).resolves.toBeTruthy();
  });
});

describe("clothing (S11)", () => {
  it("accepts a valid clothing item", async () => {
    await expect(insertItem(CLOTHING)).resolves.toBeTruthy();
  });

  it.each([
    ["size", { size: null }],
    ["fit", { fit: null }],
    ["color", { color: null }],
    ["material", { material: null }],
  ] as Array<[string, ItemOverrides]>)("rejects clothing without %s", async (_n, o) => {
    await expect(insertItem({ ...CLOTHING, ...o })).rejects.toMatchObject({ code: "23514" });
  });

  it.each([
    ["size", { size: "M" }],
    ["fit", { fit: "unisex" }],
  ] as Array<[string, ItemOverrides]>)("rejects a phone with %s", async (_n, o) => {
    await expect(
      insertItem({ category: "phones", brand: "Apple", model: "iPhone 12", ...o }),
    ).rejects.toMatchObject({ code: "23514" });
    const count = await dataSource.query(`SELECT count(*)::int AS n FROM items`);
    expect(count[0].n).toBe(0);
  });

  it("rejects an invalid size or fit", async () => {
    await expect(insertItem({ ...CLOTHING, size: "XXXL" })).rejects.toMatchObject({ code: "23514" });
    await expect(insertItem({ ...CLOTHING, fit: "kids" })).rejects.toMatchObject({ code: "23514" });
  });

  it.each(["XS", "S", "M", "L", "XL", "XXL"])("accepts size %s", async (size) => {
    await expect(insertItem({ ...CLOTHING, size })).resolves.toBeTruthy();
  });

  it.each(["men", "women", "unisex"])("accepts fit %s", async (fit) => {
    await expect(insertItem({ ...CLOTHING, fit })).resolves.toBeTruthy();
  });

  it("search 'lino azul' finds a clothing item by material and color (weight B)", async () => {
    const id = await insertItem({
      ...CLOTHING,
      title: "Camisa manga larga",
      description: "Prenda en buen estado",
    });
    await insertItem({ ...CLOTHING, title: "Camisa de algodón", color: "rojo", material: "algodón", description: "Prenda" });
    const rows = await dataSource.query(
      `SELECT id FROM items WHERE search_vector @@ plainto_tsquery('spanish', f_unaccent($1))`,
      ["lino azul"],
    );
    expect(rows.map((r: { id: string }) => r.id)).toEqual([id]);
  });

  it("the published clothing size+fit+sleeve+occasion filter uses the partial index", async () => {
    await dataSource.query(
      `INSERT INTO items (seller_id, title, description, category, brand, model, condition,
         price_cents, city, status, published_at, size, fit, color, material, occasion, sleeve, color_family)
       SELECT $1, 'Camisa ' || g, 'desc', 'clothing', 'Zara', 'Camisa Oxford', 'good',
         10000 + g, 'Puebla', 'published', now(),
         (ARRAY['XS','S','M','L','XL','XXL'])[1 + g % 6],
         (ARRAY['men','women','unisex'])[1 + g % 3], 'azul', 'lino',
         (ARRAY['sea','trail','ranch','city'])[1 + g % 4],
         (ARRAY['long','short'])[1 + g % 2], 'sea'
       FROM generate_series(1, 3000) g`,
      [sellerId],
    );
    await dataSource.query("ANALYZE items");
    const plan = await explain(
      `SELECT id FROM items WHERE status = 'published' AND category = 'clothing'
       AND size = 'M' AND fit = 'men' AND sleeve = 'long' AND occasion = 'city'
       ORDER BY price_cents, id LIMIT 20`,
    );
    expect(plan).toContain("items_published_clothing_idx");
  });
});

describe("outbox_events and idempotency_keys", () => {
  it("outbox row gets a bigserial id, occurred_at and null published_at", async () => {
    const rows = await dataSource.query(
      `INSERT INTO outbox_events (aggregate_type, aggregate_id, event_type, payload)
       VALUES ('item', $1, 'item.created', '{"a":1}') RETURNING id, occurred_at, published_at`,
      [randomUUID()],
    );
    expect(Number(rows[0].id)).toBeGreaterThan(0);
    expect(rows[0].occurred_at).toBeInstanceOf(Date);
    expect(rows[0].published_at).toBeNull();
  });

  it("idempotency key is unique per (user_id, key)", async () => {
    const insert = (user: string) =>
      dataSource.query(
        `INSERT INTO idempotency_keys (user_id, key, request_fingerprint, response_status, response_body)
         VALUES ($1, 'k1', 'fp', 201, '{}')`,
        [user],
      );
    await insert(sellerId);
    await expect(insert(sellerId)).rejects.toMatchObject({ code: "23505" });
    await expect(insert(buyerId)).resolves.toBeDefined();
  });
});

describe("search", () => {
  it("accent-insensitive full-text query: 'camara' finds 'Cámara Sony' via search_vector", async () => {
    const id = await insertItem({ title: "Cámara Sony Alpha" });
    await insertItem({ title: "Laptop Lenovo ThinkPad", category: "laptops", brand: "Lenovo", model: "T14", description: "Equipo de trabajo" });
    const rows = await dataSource.query(
      `SELECT id FROM items WHERE search_vector @@ plainto_tsquery('spanish', f_unaccent($1))`,
      ["camara"],
    );
    expect(rows.map((r: { id: string }) => r.id)).toEqual([id]);
  });

  it("matches the accented query against unaccented stored text and vice versa", async () => {
    const id = await insertItem({ title: "Audifonos inalambricos", brand: "Bose", model: "QC35" });
    const rows = await dataSource.query(
      `SELECT id FROM items WHERE search_vector @@ plainto_tsquery('spanish', f_unaccent($1))`,
      ["audífonos inalámbricos"],
    );
    expect(rows.map((r: { id: string }) => r.id)).toEqual([id]);
  });

  it("matches on brand and model with title weight", async () => {
    const id = await insertItem({ title: "Celular reacondicionado", brand: "Samsung", model: "Galaxy S21" });
    const rows = await dataSource.query(
      `SELECT id FROM items WHERE search_vector @@ plainto_tsquery('spanish', f_unaccent($1))`,
      ["samsung galaxy"],
    );
    expect(rows.map((r: { id: string }) => r.id)).toEqual([id]);
  });

  it("trigram index tolerates typos", async () => {
    const id = await insertItem({ title: "Celular reacondicionado", brand: "Samsung", model: "Galaxy S21" });
    const rows = await dataSource.query(
      `SELECT id FROM items
       WHERE f_unaccent(lower($1)) <% f_unaccent(lower(title || ' ' || brand || ' ' || model))`,
      ["samsumg"],
    );
    expect(rows.map((r: { id: string }) => r.id)).toEqual([id]);
  });

  it("full-text and trigram queries are served by their GIN indexes", async () => {
    await insertItem();
    const fts = await explain(
      `SELECT id FROM items WHERE search_vector @@ plainto_tsquery('spanish', f_unaccent('camara'))`,
    );
    expect(fts).toContain("items_search_vector_gin");
    const trgm = await explain(
      `SELECT id FROM items
       WHERE 'samsumg' <% f_unaccent(lower(title || ' ' || brand || ' ' || model))`,
    );
    expect(trgm).toContain("items_trgm_gin");
  });
});

describe("index usage", () => {
  beforeEach(async () => {
    await dataSource.query(
      `INSERT INTO items (seller_id, title, description, category, brand, model, condition,
         price_cents, city, status, published_at)
       SELECT $1, 'Artículo ' || g, 'desc', (ARRAY['phones','laptops','tablets','consoles'])[1 + g % 4],
         'Marca', 'Modelo ' || g, 'good', 10000 + g, 'Monterrey',
         CASE WHEN g % 10 = 0 THEN 'draft' ELSE 'published' END,
         now() - (g || ' minutes')::interval
       FROM generate_series(1, 5000) g`,
      [sellerId],
    );
    await dataSource.query("ANALYZE items");
  });

  it("the published keyset feed uses the partial index", async () => {
    const plan = await explain(
      `SELECT id FROM items WHERE status = 'published'
       AND (published_at, id) < (now(), 'ffffffff-ffff-ffff-ffff-ffffffffffff')
       ORDER BY published_at DESC, id DESC LIMIT 20`,
    );
    expect(plan).toContain("items_published_feed_idx");
    expect(plan).not.toMatch(/Sort/);
  });

  it("the category + price filter uses the partial composite index", async () => {
    const plan = await explain(
      `SELECT id FROM items WHERE status = 'published' AND category = 'phones'
       AND price_cents BETWEEN 10000 AND 11000 ORDER BY price_cents, id LIMIT 20`,
    );
    expect(plan).toContain("items_published_category_price_idx");
  });

  it("'my items' uses the seller index", async () => {
    const plan = await explain(
      `SELECT id FROM items WHERE seller_id = $1 ORDER BY created_at DESC LIMIT 20`,
      [sellerId],
    );
    expect(plan).toContain("items_seller_created_idx");
  });

  it("the outbox relay uses the unpublished partial index", async () => {
    await dataSource.query(
      `INSERT INTO outbox_events (aggregate_type, aggregate_id, event_type, payload)
       SELECT 'item', gen_random_uuid(), 'item.created', '{}' FROM generate_series(1, 200)`,
    );
    const plan = await explain(
      `SELECT id FROM outbox_events WHERE published_at IS NULL ORDER BY id LIMIT 50`,
    );
    expect(plan).toContain("outbox_events_unpublished_idx");
  });
});
