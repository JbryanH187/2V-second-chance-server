import type { DataSource } from "typeorm";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { config } from "../src/config.ts";
import { createDataSource } from "../src/db/data-source.ts";
import { SEED_USERS } from "../src/db/seed-users.ts";
import { seedIfEmpty } from "../src/seed/seed-on-start.ts";

// Clean-clone bootstrap (S10): `docker compose up` must end with users and 1,000 items, and a
// restart must never touch data that is already there.

let ds: DataSource;

async function wipe(): Promise<void> {
  await ds.query("TRUNCATE outbox_events, idempotency_keys, items, users CASCADE");
}

async function count(table: "items" | "users"): Promise<number> {
  const found = await ds.query(`SELECT count(*)::int AS n FROM ${table}`);
  return found[0].n as number;
}

async function itemFingerprint(): Promise<Array<{ id: string; updated_at: string }>> {
  return ds.query(`SELECT id, updated_at::text AS updated_at FROM items ORDER BY id`);
}

async function insertManualItem(): Promise<string> {
  const [user] = await ds.query(`SELECT id FROM users WHERE username = 'vendedor'`);
  const [row] = await ds.query(
    `INSERT INTO items (seller_id, title, category, brand, model, condition, price_cents, city, status, published_at)
     VALUES ($1, 'Artículo manual de prueba', 'phones', 'Apple', 'iPhone 12', 'good', 100000,
             'Culiacán', 'published', now())
     RETURNING id`,
    [user.id],
  );
  return row.id as string;
}

beforeEach(async () => {
  ds ??= await (async () => {
    const source = createDataSource(config.testDatabaseUrl);
    await source.initialize();
    return source;
  })();
  await wipe();
});

afterAll(async () => {
  await wipe();
  await ds.destroy();
});

describe("seedIfEmpty (S10)", () => {
  it("fills an empty database with the 4 demo users and the 1,000 deterministic items", async () => {
    const result = await seedIfEmpty(ds, { env: {} });

    expect(result).toEqual({ seeded: true, items: 1000 });
    expect(await count("items")).toBe(1000);
    expect(await count("users")).toBe(4);
    const names: Array<{ username: string }> = await ds.query(`SELECT username FROM users ORDER BY username`);
    expect(names.map((u) => u.username)).toEqual(SEED_USERS.map((u) => u.username).sort());
    const [published] = await ds.query(`SELECT count(*)::int AS n FROM items WHERE status = 'published'`);
    expect(published.n).toBe(850);
  });

  it("does nothing on the second call: item ids and updated_at are unchanged and a manual item survives", async () => {
    await seedIfEmpty(ds, { env: {} });
    const manualId = await insertManualItem();
    const before = await itemFingerprint();

    const result = await seedIfEmpty(ds, { env: {} });

    expect(result).toEqual({ seeded: false, items: 0 });
    expect(await count("items")).toBe(1001);
    expect(await itemFingerprint()).toEqual(before);
    const kept = await ds.query(`SELECT id FROM items WHERE id = $1`, [manualId]);
    expect(kept).toHaveLength(1);
  });

  it("does not wipe data that is not seed data: a non-empty items table is left alone", async () => {
    await seedIfEmpty(ds, { env: {} });
    await ds.query(`DELETE FROM items`);
    const manualId = await insertManualItem();
    const before = await itemFingerprint();

    const result = await seedIfEmpty(ds, { env: {} });

    expect(result).toEqual({ seeded: false, items: 0 });
    expect(await count("items")).toBe(1);
    expect(await itemFingerprint()).toEqual(before);
    expect(before[0]?.id).toBe(manualId);
  });

  it("still guarantees the 4 demo users when the items table already has rows", async () => {
    await seedIfEmpty(ds, { env: {} });
    // One item owned by someone else, then the demo users (and their items) go away.
    await ds.query(
      `INSERT INTO users (username, display_name, password_hash, role, city)
       VALUES ('otro', 'Otro', 'x', 'user', 'Mérida')`,
    );
    const [other] = await ds.query(`SELECT id FROM users WHERE username = 'otro'`);
    await ds.query(`DELETE FROM items`);
    await ds.query(
      `INSERT INTO items (seller_id, title, category, brand, model, condition, price_cents, city, status, published_at)
       VALUES ($1, 'Artículo de otro', 'phones', 'Apple', 'iPhone 12', 'good', 100000, 'Mérida', 'published', now())`,
      [other.id],
    );
    await ds.query(`DELETE FROM users WHERE username <> 'otro'`);
    expect(await count("users")).toBe(1);

    const result = await seedIfEmpty(ds, { env: {} });

    expect(result).toEqual({ seeded: false, items: 0 });
    expect(await count("items")).toBe(1);
    expect(await count("users")).toBe(5);
  });

  it("SEED_ON_START=false leaves an empty database empty", async () => {
    const result = await seedIfEmpty(ds, { env: { SEED_ON_START: "false" } });

    expect(result).toEqual({ seeded: false, items: 0 });
    expect(await count("items")).toBe(0);
    expect(await count("users")).toBe(0);
  });

  it("treats any value other than the string 'false' as enabled", async () => {
    const result = await seedIfEmpty(ds, { env: { SEED_ON_START: "true" } });

    expect(result).toEqual({ seeded: true, items: 1000 });
    expect(await count("items")).toBe(1000);
  });
});
