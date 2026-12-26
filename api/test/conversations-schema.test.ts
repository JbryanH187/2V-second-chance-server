import { DataSource } from "typeorm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { config } from "../src/config.ts";
import { createDataSource } from "../src/db/data-source.ts";

let ds: DataSource;
let sellerId: string;
let buyerId: string;
let otherId: string;

async function user(name: string): Promise<string> {
  return (
    await ds.query(
      `INSERT INTO users (username, display_name, password_hash, role, city)
       VALUES ($1, $1, 'h', 'user', 'CDMX') RETURNING id`,
      [name],
    )
  )[0].id as string;
}

const insertItem = async (
  status: "published" | "reserved" = "published",
  extra = "",
): Promise<string> =>
  (
    await ds.query(
      `INSERT INTO items (seller_id, title, category, brand, model, condition, price_cents, city,
          status, reserved_by, reserved_at, published_at ${extra ? ", hold_until" : ""})
       VALUES ($1, 'Pieza de prueba', 'phones', 'Apple', 'X', 'good', 100000, 'Puebla', $2,
          CASE WHEN $2 = 'reserved' THEN $3::uuid END, CASE WHEN $2 = 'reserved' THEN now() END, now()
          ${extra ? ", " + extra : ""})
       RETURNING id`,
      [sellerId, status, buyerId],
    )
  )[0].id as string;

const conversation = (itemId: string, closed = false, buyer = buyerId, seller = sellerId) =>
  ds.query(
    `INSERT INTO conversations (item_id, buyer_id, seller_id, closed_at)
     VALUES ($1, $2, $3, CASE WHEN $4 THEN now() END) RETURNING id`,
    [itemId, buyer, seller, closed],
  );

beforeAll(async () => {
  ds = createDataSource(config.testDatabaseUrl);
  await ds.initialize();
});
beforeEach(async () => {
  await ds.query("TRUNCATE outbox_events, idempotency_keys, items, users CASCADE");
  [sellerId, buyerId, otherId] = [await user("seller"), await user("buyer"), await user("other")];
});
afterAll(async () => {
  await ds.query("TRUNCATE outbox_events, idempotency_keys, items, users CASCADE");
  await ds.destroy();
});

describe("hold_until", () => {
  it("a reservation written without a hold (an older API) gets reserved_at + 15 minutes", async () => {
    const id = await insertItem("reserved");
    const [row] = await ds.query(
      `SELECT hold_until = reserved_at + interval '15 minutes' AS ok FROM items WHERE id = $1`,
      [id],
    );
    expect(row.ok).toBe(true);
  });

  it("an older API that reserves a released item (stale hold left behind) gets a fresh default hold", async () => {
    const id = await insertItem("reserved", `now() - interval '1 day'`);
    // The older API cancels: it knows nothing of hold_until, so the stale value stays.
    await ds.query(`UPDATE items SET status = 'published', reserved_by = NULL, reserved_at = NULL WHERE id = $1`, [id]);
    expect((await ds.query(`SELECT hold_until FROM items WHERE id = $1`, [id]))[0].hold_until).not.toBeNull();
    // ...and reserves again, still without writing it.
    await ds.query(`UPDATE items SET status = 'reserved', reserved_by = $2, reserved_at = now() WHERE id = $1`, [id, buyerId]);
    const [row] = await ds.query(
      `SELECT hold_until = reserved_at + interval '15 minutes' AS ok, hold_until > now() AS ahead FROM items WHERE id = $1`,
      [id],
    );
    expect(row).toEqual({ ok: true, ahead: true });
  });

  it("an update of a reservation that already holds does not touch its hold", async () => {
    const id = await insertItem("reserved", `now() + interval '3 hours'`);
    const before = (await ds.query(`SELECT hold_until FROM items WHERE id = $1`, [id]))[0].hold_until;
    await ds.query(`UPDATE items SET version = version + 1 WHERE id = $1`, [id]);
    expect((await ds.query(`SELECT hold_until FROM items WHERE id = $1`, [id]))[0].hold_until).toEqual(before);
  });

  it("keeps a hold that was written, and published items have none", async () => {
    const id = await insertItem("reserved", `now() + interval '3 hours'`);
    const [row] = await ds.query(`SELECT hold_until > now() + interval '2 hours' AS later FROM items WHERE id = $1`, [id]);
    expect(row.later).toBe(true);
    const published = await insertItem("published");
    expect((await ds.query(`SELECT hold_until FROM items WHERE id = $1`, [published]))[0].hold_until).toBeNull();
  });

  it("the migration gives the reservations that exist when it runs reserved_at + 15 minutes", async () => {
    const migrations = createDataSource(config.testDatabaseUrl);
    await migrations.initialize();
    try {
      const reserved = await insertItem("reserved");
      // Back to just before hold_until existed, however many migrations came after it.
      const names = migrations.migrations.map((m) => m.name ?? "");
      const steps = names.length - names.findIndex((n) => n.startsWith("ConversationsAndHold"));
      for (let i = 0; i < steps; i++) await migrations.undoLastMigration();
      // Without the column nothing can be asked of it; rows from before the migration have none.
      await migrations.query(`ALTER TABLE items ADD COLUMN hold_until timestamptz`);
      await migrations.query(`UPDATE items SET reserved_at = now() - interval '2 hours' WHERE id = $1`, [reserved]);
      await migrations.query(`ALTER TABLE items DROP COLUMN hold_until`);
      await migrations.runMigrations();
      const [row] = await migrations.query(
        `SELECT hold_until = reserved_at + interval '15 minutes' AS ok, hold_until < now() AS past FROM items WHERE id = $1`,
        [reserved],
      );
      expect(row).toEqual({ ok: true, past: true });
    } finally {
      // Whatever happened, leave the schema migrated for the tests that follow.
      await migrations.runMigrations();
      await migrations.destroy();
    }
  });
});

describe("conversations and messages constraints", () => {
  it("allows one open conversation per item and any number of closed ones", async () => {
    const item = await insertItem();
    await conversation(item, true);
    await conversation(item, true);
    await conversation(item, false);
    await expect(conversation(item, false, otherId)).rejects.toMatchObject({ code: "23505" });
    const other = await insertItem();
    await expect(conversation(other, false)).resolves.toBeDefined();
  });

  it("a person cannot talk to themselves", async () => {
    await expect(conversation(await insertItem(), false, sellerId, sellerId)).rejects.toMatchObject({ code: "23514" });
  });

  it("deleting the item deletes its conversations and messages; deleting a user that has one is refused", async () => {
    const item = await insertItem();
    const [{ id }] = await conversation(item);
    await ds.query(`INSERT INTO messages (conversation_id, sender_id, kind, body) VALUES ($1, $2, 'text', 'hola')`, [id, buyerId]);
    await expect(ds.query(`DELETE FROM users WHERE id = $1`, [buyerId])).rejects.toMatchObject({ code: "23503" });
    await ds.query(`DELETE FROM items WHERE id = $1`, [item]);
    expect((await ds.query(`SELECT count(*)::int AS n FROM conversations`))[0].n).toBe(0);
    expect((await ds.query(`SELECT count(*)::int AS n FROM messages`))[0].n).toBe(0);
  });

  it.each([
    ["an unknown kind", `'shout', 'hola', NULL, NULL, NULL`],
    ["a text without body", `'text', NULL, NULL, NULL, NULL`],
    ["an empty text", `'text', '', NULL, NULL, NULL`],
    ["a text of 501 characters", `'text', repeat('a', 501), NULL, NULL, NULL`],
    ["a text carrying a meeting", `'text', 'hola', 'Plaza Sur', now(), 'proposed'`],
    ["a meeting with a body", `'meeting', 'hola', 'Plaza Sur', now(), 'proposed'`],
    ["a meeting without a place", `'meeting', NULL, NULL, now(), 'proposed'`],
    ["a meeting place of 2 characters", `'meeting', NULL, 'ab', now(), 'proposed'`],
    ["a meeting place of 81 characters", `'meeting', NULL, repeat('p', 81), now(), 'proposed'`],
    ["a meeting without a time", `'meeting', NULL, 'Plaza Sur', NULL, 'proposed'`],
    ["a meeting with an unknown status", `'meeting', NULL, 'Plaza Sur', now(), 'done'`],
  ])("rejects %s", async (_name, values) => {
    const [{ id }] = await conversation(await insertItem());
    await expect(
      ds.query(
        `INSERT INTO messages (conversation_id, sender_id, kind, body, meeting_place, meeting_at, meeting_status)
         VALUES ($1, $2, ${values})`,
        [id, buyerId],
      ),
    ).rejects.toMatchObject({ code: "23514" });
  });

  it("accepts a well-formed text and meeting", async () => {
    const [{ id }] = await conversation(await insertItem());
    await ds.query(`INSERT INTO messages (conversation_id, sender_id, kind, body) VALUES ($1, $2, 'text', repeat('a', 500))`, [id, buyerId]);
    await ds.query(
      `INSERT INTO messages (conversation_id, sender_id, kind, meeting_place, meeting_at, meeting_status)
       VALUES ($1, $2, 'meeting', 'Plaza Sur', now(), 'proposed')`,
      [id, buyerId],
    );
  });
});
