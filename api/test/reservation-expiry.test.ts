import { once } from "node:events";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Express } from "express";
import request from "supertest";
import type { DataSource } from "typeorm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { expireReservation, parseReservedMessage, PoisonMessageError, type ReservedPayload } from "../src/events/expiry.ts";
import { bearer, bootstrap, tokenFor, validItem } from "./helpers/items.ts";

let dataSource: DataSource;
let app: Express;
let server: Server;
let baseUrl: string;
let vendedor: string;
let comprador: string;
let comprador2: string;
const ids: Record<string, string> = {};

async function userId(username: string): Promise<string> {
  const [row] = await dataSource.query(`SELECT id FROM users WHERE username = $1`, [username]);
  return row.id as string;
}

const itemRow = async (id: string): Promise<Record<string, any>> =>
  (await dataSource.query(`SELECT * FROM items WHERE id = $1`, [id]))[0];

const events = (type: string): Promise<{ aggregate_id: string; payload: any }[]> =>
  dataSource.query(`SELECT aggregate_id, payload FROM outbox_events WHERE event_type = $1 ORDER BY id`, [type]);

async function eventCount(): Promise<number> {
  const [row] = await dataSource.query(`SELECT count(*)::int AS n FROM outbox_events`);
  return row.n as number;
}

async function publishedItem(): Promise<string> {
  const res = await request(app).post("/api/items").set(bearer(vendedor)).send(validItem({ status: "published" }));
  expect(res.status).toBe(201);
  return res.body.id as string;
}

const reserve = (id: string, token: string) => request(app).post(`/api/items/${id}/reserve`).set(bearer(token));
const cancel = (id: string, token: string) => request(app).post(`/api/items/${id}/cancel-reservation`).set(bearer(token));
const sell = (id: string, token: string) => request(app).post(`/api/items/${id}/sell`).set(bearer(token));

/** The payload the relay would deliver for the item's latest item.reserved event. */
async function reservedPayload(id: string): Promise<ReservedPayload> {
  const all = (await events("item.reserved")).filter((e) => e.aggregate_id === id);
  const p = all[all.length - 1]!.payload;
  return { itemId: p.itemId, buyerId: p.buyerId, reservedAt: p.reservedAt };
}

/** Moves the hold into the past: the reservation's 15 minutes have run out. */
const makeDue = (id: string) =>
  dataSource.query(`UPDATE items SET hold_until = now() - interval '1 second' WHERE id = $1`, [id]);

/** A reservation whose hold is already over (the expiry only releases what is due). */
async function reservedItem(token = comprador): Promise<{ id: string; payload: ReservedPayload }> {
  const id = await publishedItem();
  expect((await reserve(id, token)).status).toBe(200);
  await makeDue(id);
  return { id, payload: await reservedPayload(id) };
}

beforeAll(async () => {
  ({ dataSource, app } = await bootstrap());
  [vendedor, comprador, comprador2] = await Promise.all([
    tokenFor(app, "vendedor"),
    tokenFor(app, "comprador"),
    tokenFor(app, "comprador2"),
  ]);
  for (const name of ["vendedor", "comprador", "comprador2"]) ids[name] = await userId(name);
  server = app.listen(0);
  await once(server, "listening");
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

beforeEach(async () => {
  await dataSource.query("TRUNCATE outbox_events, idempotency_keys, items CASCADE");
});

afterAll(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await dataSource.destroy();
});

describe("expireReservation", () => {
  it("releases a still-matching reservation and records exactly one item.reservation_expired", async () => {
    const { id, payload } = await reservedItem();
    const before = await itemRow(id);

    expect(await expireReservation(dataSource, payload)).toBe("expired");

    const row = await itemRow(id);
    expect(row).toMatchObject({ status: "published", reserved_by: null, reserved_at: null });
    expect(row.version).toBe(before.version + 1);
    expect(row.updated_at.getTime()).toBeGreaterThanOrEqual(before.updated_at.getTime());
    const expired = await events("item.reservation_expired");
    expect(expired).toHaveLength(1);
    expect(expired[0]!.aggregate_id).toBe(id);
    expect(expired[0]!.payload).toEqual({
      itemId: id,
      buyerId: ids.comprador,
      expiredAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T.*Z$/),
      version: 3, // S6: the new row version, above the item.reserved event (2)
    });
  });

  it("makes the item reservable again after it expired", async () => {
    const { id, payload } = await reservedItem();
    await expireReservation(dataSource, payload);
    const res = await reserve(id, comprador2);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: "reserved", reservedBy: ids.comprador2 });
  });

  it("is idempotent: applying the same message twice changes nothing the second time", async () => {
    const { id, payload } = await reservedItem();
    expect(await expireReservation(dataSource, payload)).toBe("expired");
    const rowAfterFirst = await itemRow(id);
    const eventsAfterFirst = await eventCount();

    expect(await expireReservation(dataSource, payload)).toBe("skipped");
    expect(await itemRow(id)).toEqual(rowAfterFirst);
    expect(await eventCount()).toBe(eventsAfterFirst);
  });

  async function expectNoOp(id: string, payload: ReservedPayload): Promise<void> {
    const rowBefore = await itemRow(id);
    const eventsBefore = await eventCount();
    expect(await expireReservation(dataSource, payload)).toBe("skipped");
    expect(await itemRow(id)).toEqual(rowBefore);
    expect(await eventCount()).toBe(eventsBefore);
    expect(await events("item.reservation_expired")).toHaveLength(0);
  }

  it("is a no-op when the reservation was cancelled", async () => {
    const { id, payload } = await reservedItem();
    expect((await cancel(id, comprador)).status).toBe(200);
    await expectNoOp(id, payload);
    expect((await itemRow(id)).status).toBe("published");
  });

  it("is a no-op when the item was sold", async () => {
    const { id, payload } = await reservedItem();
    expect((await sell(id, vendedor)).status).toBe(200);
    await expectNoOp(id, payload);
    expect((await itemRow(id)).status).toBe("sold");
  });

  it("is a no-op when another buyer re-reserved it after the original was cancelled", async () => {
    const { id, payload } = await reservedItem(comprador);
    expect((await cancel(id, comprador)).status).toBe(200);
    expect((await reserve(id, comprador2)).status).toBe(200);
    await expectNoOp(id, payload);
    expect(await itemRow(id)).toMatchObject({ status: "reserved", reserved_by: ids.comprador2 });
  });

  it("is a no-op for a NEWER reservation by the same buyer (stale event of the first one)", async () => {
    const { id, payload } = await reservedItem(comprador);
    expect((await cancel(id, comprador)).status).toBe(200);
    // Guarantee the new reservation lands clearly after the old reserved_at.
    await new Promise((r) => setTimeout(r, 20));
    expect((await reserve(id, comprador)).status).toBe(200);
    await makeDue(id);
    await expectNoOp(id, payload);
    expect(await itemRow(id)).toMatchObject({ status: "reserved", reserved_by: ids.comprador });
    // ...while the event of the new reservation does expire it.
    expect(await expireReservation(dataSource, await reservedPayload(id))).toBe("expired");
  });

  it("S8: skips a message that arrives before hold_until, and expires it once due", async () => {
    const { id, payload } = await reservedItem();
    // A message from a stale (shorter) delay queue: the hold still has a minute to go.
    await dataSource.query(`UPDATE items SET hold_until = now() + interval '60 seconds' WHERE id = $1`, [id]);
    const before = { row: await itemRow(id), events: await eventCount() };
    expect(await expireReservation(dataSource, payload)).toBe("skipped");
    expect({ row: await itemRow(id), events: await eventCount() }).toEqual(before);

    await makeDue(id);
    expect(await expireReservation(dataSource, payload)).toBe("expired");
    expect(await itemRow(id)).toMatchObject({ status: "published", reserved_by: null, reserved_at: null });
    expect(await events("item.reservation_expired")).toHaveLength(1);
  });

  it("is a no-op for an unknown item", async () => {
    const eventsBefore = await eventCount();
    expect(
      await expireReservation(dataSource, {
        itemId: "00000000-0000-4000-8000-000000000000",
        buyerId: ids.comprador!,
        reservedAt: new Date().toISOString(),
      }),
    ).toBe("skipped");
    expect(await eventCount()).toBe(eventsBefore);
  });

  it("rolls back (no half state) when the database rejects the work", async () => {
    const { id, payload } = await reservedItem();
    const before = { row: await itemRow(id), events: await eventCount() };
    await expect(
      expireReservation(dataSource, { ...payload, buyerId: "not-a-uuid" }),
    ).rejects.toThrow();
    expect({ row: await itemRow(id), events: await eventCount() }).toEqual(before);
  });

  it("races against cancel-reservation: exactly one transition wins and the CHECKs hold", async () => {
    for (let round = 0; round < 15; round++) {
      const { id, payload } = await reservedItem();
      const [expired, cancelled] = await Promise.all([
        expireReservation(dataSource, payload),
        request(baseUrl).post(`/api/items/${id}/cancel-reservation`).set(bearer(comprador)),
      ]);
      const row = await itemRow(id);
      expect(row).toMatchObject({ status: "published", reserved_by: null, reserved_at: null });
      // Exactly one of the two released it: the loser saw 0 rows / 409 and changed nothing.
      const expiredWon = expired === "expired";
      const cancelWon = cancelled.status === 200;
      expect(expiredWon !== cancelWon).toBe(true);
      expect(row.version).toBe(3);
      const e = (await events("item.reservation_expired")).filter((x) => x.aggregate_id === id);
      const c = (await events("item.reservation_cancelled")).filter((x) => x.aggregate_id === id);
      expect(e).toHaveLength(expiredWon ? 1 : 0);
      expect(c).toHaveLength(cancelWon ? 1 : 0);
      if (!cancelWon) expect([403, 409]).toContain(cancelled.status);
    }
  });

  it("races against sell: exactly one of sold / expired, never both", async () => {
    for (let round = 0; round < 15; round++) {
      const { id, payload } = await reservedItem();
      const [expired, sold] = await Promise.all([
        expireReservation(dataSource, payload),
        request(baseUrl).post(`/api/items/${id}/sell`).set(bearer(vendedor)),
      ]);
      const row = await itemRow(id);
      const expiredWon = expired === "expired";
      expect(expiredWon).toBe(sold.status !== 200);
      expect(row.status).toBe(expiredWon ? "published" : "sold");
      expect(row).toMatchObject({ reserved_by: null, reserved_at: null, version: 3 });
      expect((await events("item.reservation_expired")).filter((x) => x.aggregate_id === id)).toHaveLength(
        expiredWon ? 1 : 0,
      );
    }
  });

  it("races two handlers on the same message: one expires, the other skips", async () => {
    const { id, payload } = await reservedItem();
    const results = await Promise.all([1, 2, 3, 4].map(() => expireReservation(dataSource, payload)));
    expect(results.filter((r) => r === "expired")).toHaveLength(1);
    expect(results.filter((r) => r === "skipped")).toHaveLength(3);
    expect((await events("item.reservation_expired")).filter((x) => x.aggregate_id === id)).toHaveLength(1);
    expect((await itemRow(id)).version).toBe(3);
  });
});

describe("parseReservedMessage", () => {
  const body = (o: unknown) => Buffer.from(JSON.stringify(o));
  const good = {
    id: "1",
    type: "item.reserved",
    aggregateId: "00000000-0000-4000-8000-000000000001",
    occurredAt: "2026-01-01T00:00:00.000Z",
    payload: {
      itemId: "00000000-0000-4000-8000-000000000001",
      buyerId: "00000000-0000-4000-8000-000000000002",
      reservedAt: "2026-01-01T00:00:00.123Z",
      version: 2,
    },
  };

  it("extracts itemId, buyerId and reservedAt from the relay envelope", () => {
    expect(parseReservedMessage(body(good))).toEqual({
      itemId: good.payload.itemId,
      buyerId: good.payload.buyerId,
      reservedAt: good.payload.reservedAt,
    });
  });

  it.each([
    ["not JSON", Buffer.from("nope{")],
    ["another event type", body({ ...good, type: "item.sold" })],
    ["missing payload", body({ ...good, payload: undefined })],
    ["non-uuid itemId", body({ ...good, payload: { ...good.payload, itemId: "x" } })],
    ["bad reservedAt", body({ ...good, payload: { ...good.payload, reservedAt: "yesterday" } })],
  ])("rejects %s as a poison message", (_name, content) => {
    expect(() => parseReservedMessage(content)).toThrow(PoisonMessageError);
  });
});
