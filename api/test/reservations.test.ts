import { randomUUID } from "node:crypto";
import { once } from "node:events";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Express } from "express";
import request from "supertest";
import type { DataSource } from "typeorm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { signToken } from "../src/auth/middleware.ts";
import { bearer, bootstrap, tokenFor, validItem } from "./helpers/items.ts";

let dataSource: DataSource;
let app: Express;
let server: Server;
let baseUrl: string;
let vendedor: string;
let comprador: string;
let comprador2: string;
let admin: string;
const ids: Record<string, string> = {};

async function userId(username: string): Promise<string> {
  const [row] = await dataSource.query(`SELECT id FROM users WHERE username = $1`, [username]);
  return row.id as string;
}

async function itemRow(id: string): Promise<Record<string, any>> {
  const rows = await dataSource.query(`SELECT * FROM items WHERE id = $1`, [id]);
  return rows[0];
}

async function events(type?: string): Promise<{ event_type: string; aggregate_id: string; payload: any }[]> {
  return dataSource.query(
    `SELECT event_type, aggregate_id, payload FROM outbox_events
      WHERE ($1::text IS NULL OR event_type = $1) ORDER BY id`,
    [type ?? null],
  );
}

async function eventCount(): Promise<number> {
  const [row] = await dataSource.query(`SELECT count(*)::int AS n FROM outbox_events`);
  return row.n as number;
}

/** Item row + outbox size: a rejected request must leave both exactly as they were. */
async function snapshot(id: string) {
  return { row: await itemRow(id), events: await eventCount() };
}

async function publishedItem(token = vendedor): Promise<string> {
  const res = await request(app)
    .post("/api/items")
    .set(bearer(token))
    .send(validItem({ status: "published" }));
  expect(res.status).toBe(201);
  return res.body.id as string;
}

const reserve = (id: string, token: string) =>
  request(app).post(`/api/items/${id}/reserve`).set(bearer(token));
const cancel = (id: string, token: string) =>
  request(app).post(`/api/items/${id}/cancel-reservation`).set(bearer(token));
const sell = (id: string, token: string) =>
  request(app).post(`/api/items/${id}/sell`).set(bearer(token));

beforeAll(async () => {
  ({ dataSource, app } = await bootstrap());
  [vendedor, comprador, comprador2, admin] = await Promise.all([
    tokenFor(app, "vendedor"),
    tokenFor(app, "comprador"),
    tokenFor(app, "comprador2"),
    tokenFor(app, "admin"),
  ]);
  for (const name of ["vendedor", "comprador", "comprador2", "admin"]) {
    ids[name] = await userId(name);
  }
  // A real HTTP listener: the race below needs genuinely concurrent connections.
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

describe("POST /api/items/:id/reserve", () => {
  it("reserves a published item for the caller and records item.reserved", async () => {
    const id = await publishedItem();
    const before = await eventCount();
    const res = await reserve(id, comprador);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      id,
      status: "reserved",
      version: 2,
      reservedByMe: true,
      reservedBy: ids.comprador,
    });
    expect(typeof res.body.reservedAt).toBe("string");
    const row = await itemRow(id);
    expect(row).toMatchObject({ status: "reserved", reserved_by: ids.comprador, version: 2 });
    expect(row.reserved_at).toBeInstanceOf(Date);

    expect(await eventCount()).toBe(before + 1);
    const reserved = await events("item.reserved");
    expect(reserved).toHaveLength(1);
    expect(reserved[0]!.aggregate_id).toBe(id);
    expect(reserved[0]!.payload).toEqual({
      itemId: id,
      buyerId: ids.comprador,
      sellerId: ids.vendedor,
      reservedAt: res.body.reservedAt,
      version: 2,
    });
  });

  it("requires authentication and answers 404 for malformed or unknown ids", async () => {
    const id = await publishedItem();
    const anon = await request(app).post(`/api/items/${id}/reserve`);
    expect(anon.status).toBe(401);
    expect(anon.body).toEqual({ error: "unauthorized" });
    for (const bad of ["not-a-uuid", randomUUID()]) {
      const res = await reserve(bad, comprador);
      expect(res.status).toBe(404);
      expect(res.body).toEqual({ error: "not_found" });
    }
    expect((await itemRow(id)).status).toBe("published");
    expect((await events("item.reserved")).length).toBe(0);
  });

  it("answers 403 cannot_reserve_own_item when the owner reserves their own item", async () => {
    const id = await publishedItem();
    const before = await snapshot(id);
    const res = await reserve(id, vendedor);
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: "cannot_reserve_own_item" });
    expect(await snapshot(id)).toEqual(before);
  });

  it("answers 404 for draft and paused items, even to the owner", async () => {
    const draft = await request(app).post("/api/items").set(bearer(vendedor)).send(validItem());
    const paused = await publishedItem();
    expect((await request(app).post(`/api/items/${paused}/pause`).set(bearer(vendedor))).status).toBe(200);
    for (const id of [draft.body.id as string, paused]) {
      for (const token of [comprador, vendedor]) {
        const before = await snapshot(id);
        const res = await reserve(id, token);
        expect(res.status).toBe(404);
        expect(res.body).toEqual({ error: "not_found" });
        expect(await snapshot(id)).toEqual(before);
      }
    }
  });

  it("answers 409 not_available with the current status for reserved-by-other and sold", async () => {
    const reservedId = await publishedItem();
    expect((await reserve(reservedId, comprador)).status).toBe(200);
    const soldId = await publishedItem();
    expect((await reserve(soldId, comprador)).status).toBe(200);
    expect((await sell(soldId, vendedor)).status).toBe(200);

    for (const [id, status] of [[reservedId, "reserved"], [soldId, "sold"]] as const) {
      const before = await snapshot(id);
      const res = await reserve(id, comprador2);
      expect(res.status).toBe(409);
      expect(res.body).toEqual({ error: "not_available", status });
      expect(await snapshot(id)).toEqual(before);
    }
  });

  it("is idempotent for the buyer who already holds the reservation (200, no new event)", async () => {
    const id = await publishedItem();
    const first = await reserve(id, comprador);
    expect(first.status).toBe(200);
    const before = await snapshot(id);
    const again = await reserve(id, comprador);
    expect(again.status).toBe(200);
    expect(again.body).toMatchObject({ id, status: "reserved", version: 2, reservedByMe: true });
    expect(again.body.reservedAt).toBe(first.body.reservedAt);
    expect(await snapshot(id)).toEqual(before);
    expect((await events("item.reserved")).length).toBe(1);
  });

  it("shows who holds the reservation only to the seller and the buyer", async () => {
    const id = await publishedItem();
    expect((await reserve(id, comprador)).status).toBe(200);

    const anon = await request(app).get(`/api/items/${id}`);
    expect(anon.status).toBe(200);
    expect(anon.body.status).toBe("reserved");
    expect(anon.body).not.toHaveProperty("reservedBy");
    expect(anon.body.reservedByMe ?? false).toBe(false);

    const buyer = await request(app).get(`/api/items/${id}`).set(bearer(comprador));
    expect(buyer.body).toMatchObject({ reservedByMe: true, reservedBy: ids.comprador });

    const seller = await request(app).get(`/api/items/${id}`).set(bearer(vendedor));
    expect(seller.body).toMatchObject({ reservedByMe: false, reservedBy: ids.comprador });

    const third = await request(app).get(`/api/items/${id}`).set(bearer(comprador2));
    expect(third.body.reservedByMe).toBe(false);
    expect(third.body).not.toHaveProperty("reservedBy");
  });

  it("PATCH and DELETE of a reserved item are still 409 invalid_state", async () => {
    const id = await publishedItem();
    expect((await reserve(id, comprador)).status).toBe(200);
    const before = await snapshot(id);
    const patch = await request(app)
      .patch(`/api/items/${id}`)
      .set(bearer(vendedor))
      .set("If-Match", "2")
      .send({ title: "Nuevo título" });
    expect(patch.status).toBe(409);
    expect(patch.body).toEqual({ error: "invalid_state", status: "reserved" });
    const del = await request(app).delete(`/api/items/${id}`).set(bearer(vendedor));
    expect(del.status).toBe(409);
    expect(del.body).toEqual({ error: "invalid_state", status: "reserved" });
    expect(await snapshot(id)).toEqual(before);
  });
});

describe("POST /api/items/:id/reserve under concurrency (S5)", () => {
  const BUYERS = 10;
  const ROUNDS = 5;
  const tokens: { id: string; token: string }[] = [];

  beforeAll(async () => {
    for (let i = 1; i <= BUYERS; i++) {
      const [row] = await dataSource.query(
        `INSERT INTO users (username, display_name, password_hash, role, city)
         VALUES ($1, $2, 'not-a-real-hash', 'user', 'Oaxaca') RETURNING id`,
        [`racer${i}`, `Racer ${i}`],
      );
      tokens.push({ id: row.id as string, token: signToken({ id: row.id as string, role: "user" }) });
    }
  });

  it(`exactly one of ${BUYERS} parallel reservations wins, ${ROUNDS} rounds in a row`, async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const id = await publishedItem();
      const eventsBefore = await eventCount();

      const results = await Promise.all(
        tokens.map(async ({ token }) => {
          const res = await fetch(`${baseUrl}/api/items/${id}/reserve`, {
            method: "POST",
            headers: { Authorization: `Bearer ${token}` },
          });
          return { status: res.status, body: (await res.json()) as Record<string, any> };
        }),
      );

      const winners = results.flatMap((r, i) => (r.status === 200 ? [i] : []));
      expect(winners).toHaveLength(1);
      const losers = results.filter((r) => r.status !== 200);
      expect(losers).toHaveLength(BUYERS - 1);
      for (const loser of losers) {
        expect(loser.status).toBe(409);
        expect(loser.body).toEqual({ error: "not_available", status: "reserved" });
      }

      const winner = tokens[winners[0]!]!;
      expect(results[winners[0]!]!.body).toMatchObject({ status: "reserved", reservedByMe: true });
      const row = await itemRow(id);
      expect(row).toMatchObject({ status: "reserved", reserved_by: winner.id, version: 2 });
      const reserved = (await events("item.reserved")).filter((e) => e.aggregate_id === id);
      expect(reserved).toHaveLength(1);
      expect(reserved[0]!.payload.buyerId).toBe(winner.id);
      expect(await eventCount()).toBe(eventsBefore + 1);
    }
  });

  const post = (path: string, token: string) =>
    fetch(`${baseUrl}${path}`, { method: "POST", headers: { Authorization: `Bearer ${token}` } })
      .then(async (r) => ({ status: r.status, body: (await r.json()) as Record<string, any> }));

  async function itemEvents(id: string) {
    const rows = await dataSource.query(
      `SELECT event_type, payload FROM outbox_events WHERE aggregate_id = $1 ORDER BY id`,
      [id],
    );
    return rows as { event_type: string; payload: Record<string, any> }[];
  }

  it("the owner racing buyers always gets 403 and never wins (S5)", async () => {
    const id = await publishedItem();
    const reqs = tokens.slice(0, 9).map(({ token }) => post(`/api/items/${id}/reserve`, token));
    reqs.splice(4, 0, post(`/api/items/${id}/reserve`, vendedor));
    const res = await Promise.all(reqs);
    expect(res[4]).toEqual({ status: 403, body: { error: "cannot_reserve_own_item" } });
    expect(res.filter((r) => r.status === 200)).toHaveLength(1);
    expect((await itemRow(id)).reserved_by).not.toBe(ids.vendedor);
  });

  it("cancel racing sell: exactly one wins and one event is written (S5, S9)", async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const id = await publishedItem();
      expect((await post(`/api/items/${id}/reserve`, tokens[0]!.token)).status).toBe(200);
      const [a, b] = await Promise.all([
        post(`/api/items/${id}/cancel-reservation`, tokens[0]!.token),
        post(`/api/items/${id}/sell`, vendedor),
      ]);
      expect([a.status, b.status].sort()).toEqual([200, 409]);
      const ev = (await itemEvents(id)).filter((e) =>
        ["item.sold", "item.reservation_cancelled"].includes(e.event_type),
      );
      expect(ev).toHaveLength(1);
    }
  });

  it("a reserve/cancel storm keeps the outbox replayable to the final row (S5, S9)", async () => {
    const id = await publishedItem();
    const ops = Array.from({ length: 40 }, (_, k) =>
      k % 4 === 0
        ? post(`/api/items/${id}/cancel-reservation`, vendedor)
        : post(`/api/items/${id}/reserve`, tokens[k % BUYERS]!.token),
    );
    const res = await Promise.all(ops);
    expect(res.filter((r) => r.status >= 500)).toHaveLength(0);
    let holder: string | null = null;
    const ev = await itemEvents(id);
    for (const e of ev) {
      if (e.event_type === "item.reserved") {
        expect(holder).toBeNull();
        holder = e.payload.buyerId as string;
      }
      if (e.event_type === "item.reservation_cancelled") {
        expect(holder).not.toBeNull();
        holder = null;
      }
    }
    const row = await itemRow(id);
    expect(row.reserved_by).toBe(holder);
    expect(row.status).toBe(holder ? "reserved" : "published");
    const transitions = ev.filter((e) => !["item.created", "item.published"].includes(e.event_type));
    expect(row.version).toBe(1 + transitions.length);
  });
});

describe("POST /api/items/:id/cancel-reservation", () => {
  const cases = [
    ["the buyer", () => comprador, "buyer"],
    ["the seller", () => vendedor, "seller"],
    ["an admin", () => admin, "admin"],
  ] as const;

  for (const [label, token, reason] of cases) {
    it(`lets ${label} cancel: back to published, reservation cleared, version + 1`, async () => {
      const id = await publishedItem();
      expect((await reserve(id, comprador)).status).toBe(200);
      const reservedRow = await itemRow(id);
      const actorId = reason === "buyer" ? ids.comprador : reason === "seller" ? ids.vendedor : ids.admin;

      const res = await cancel(id, token());
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ id, status: "published", version: 3, reservedByMe: false });
      expect(res.body.reservedAt).toBeNull();
      expect(res.body).not.toHaveProperty("reservedBy");
      const row = await itemRow(id);
      expect(row).toMatchObject({ status: "published", reserved_by: null, reserved_at: null, version: 3 });
      expect(row.published_at).toEqual(reservedRow.published_at);

      const cancelled = await events("item.reservation_cancelled");
      expect(cancelled).toHaveLength(1);
      expect(cancelled[0]!.aggregate_id).toBe(id);
      expect(cancelled[0]!.payload).toEqual({ itemId: id, by: actorId, reason, version: 3 });
    });
  }

  it("answers 403 to a user who is neither buyer, seller nor admin, and changes nothing", async () => {
    const id = await publishedItem();
    expect((await reserve(id, comprador)).status).toBe(200);
    const before = await snapshot(id);
    const res = await cancel(id, comprador2);
    expect(res.status).toBe(403);
    expect(res.body).toEqual({ error: "forbidden" });
    expect(await snapshot(id)).toEqual(before);
  });

  it("answers 409 invalid_transition on a published item and changes nothing", async () => {
    const id = await publishedItem();
    const before = await snapshot(id);
    for (const token of [vendedor, admin]) {
      const res = await cancel(id, token);
      expect(res.status).toBe(409);
      expect(res.body).toEqual({ error: "invalid_transition", from: "published", to: "published" });
    }
    // Nobody holds a reservation, so there is nothing to authorize: state is judged first (S2).
    const stranger = await cancel(id, comprador);
    expect(stranger.status).toBe(409);
    expect(stranger.body).toEqual({ error: "invalid_transition", from: "published", to: "published" });
    expect(await snapshot(id)).toEqual(before);
  });

  it("S2: the buyer whose reservation was sold gets 409 (not 403), and cancelling twice is 409", async () => {
    const sold = await publishedItem();
    expect((await reserve(sold, comprador)).status).toBe(200);
    expect((await sell(sold, vendedor)).status).toBe(200);
    const afterSale = await snapshot(sold);
    const late = await cancel(sold, comprador);
    expect(late.status).toBe(409);
    expect(late.body).toEqual({ error: "invalid_transition", from: "sold", to: "published" });
    expect(await snapshot(sold)).toEqual(afterSale);

    const twice = await publishedItem();
    expect((await reserve(twice, comprador)).status).toBe(200);
    expect((await cancel(twice, comprador)).status).toBe(200);
    const afterCancel = await snapshot(twice);
    const again = await cancel(twice, comprador);
    expect(again.status).toBe(409);
    expect(again.body).toEqual({ error: "invalid_transition", from: "published", to: "published" });
    expect(await snapshot(twice)).toEqual(afterCancel);
  });

  it("requires authentication; unknown ids and others' drafts are 404", async () => {
    const id = await publishedItem();
    expect((await request(app).post(`/api/items/${id}/cancel-reservation`)).status).toBe(401);
    const unknown = await cancel(randomUUID(), comprador);
    expect(unknown.status).toBe(404);
    expect(unknown.body).toEqual({ error: "not_found" });
    expect((await cancel("not-a-uuid", comprador)).status).toBe(404);
    const draft = await request(app).post("/api/items").set(bearer(vendedor)).send(validItem());
    const hidden = await cancel(draft.body.id, comprador);
    expect(hidden.status).toBe(404);
    expect(hidden.body).toEqual({ error: "not_found" });
  });

  it("lets the item be reserved again by someone else after the cancel", async () => {
    const id = await publishedItem();
    expect((await reserve(id, comprador)).status).toBe(200);
    expect((await cancel(id, comprador)).status).toBe(200);
    const res = await reserve(id, comprador2);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ version: 4, reservedByMe: true });
    expect((await itemRow(id)).reserved_by).toBe(ids.comprador2);
  });
});

describe("S6: version in every reservation event", () => {
  it("item.reservation_cancelled and item.sold carry the row version, above every earlier event", async () => {
    const id = await publishedItem();
    expect((await reserve(id, comprador)).status).toBe(200);
    expect((await cancel(id, comprador)).status).toBe(200);
    expect((await reserve(id, comprador2)).status).toBe(200);
    expect((await sell(id, vendedor)).status).toBe(200);

    const cancelled = (await events("item.reservation_cancelled")).filter((e) => e.aggregate_id === id);
    const sold = (await events("item.sold")).filter((e) => e.aggregate_id === id);
    expect(cancelled.map((e) => e.payload.version)).toEqual([3]);
    expect(sold.map((e) => e.payload.version)).toEqual([5]);
    expect((await itemRow(id)).version).toBe(5);
    const reserved = (await events("item.reserved")).filter((e) => e.aggregate_id === id);
    expect(reserved.map((e) => e.payload.version)).toEqual([2, 4]);
  });
});

describe("POST /api/items/:id/sell", () => {
  it("lets the seller sell a reserved item and records the buyer in item.sold", async () => {
    const id = await publishedItem();
    expect((await reserve(id, comprador)).status).toBe(200);
    const res = await sell(id, vendedor);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id, status: "sold", version: 3 });
    expect(res.body.reservedAt).toBeNull();
    const row = await itemRow(id);
    expect(row).toMatchObject({ status: "sold", reserved_by: null, reserved_at: null, version: 3 });

    const sold = await events("item.sold");
    expect(sold).toHaveLength(1);
    expect(sold[0]!.aggregate_id).toBe(id);
    expect(sold[0]!.payload).toEqual({ itemId: id, buyerId: ids.comprador, sellerId: ids.vendedor, version: 3 });
  });

  it("answers 403 to the buyer, a third user and an admin, and changes nothing", async () => {
    const id = await publishedItem();
    expect((await reserve(id, comprador)).status).toBe(200);
    const before = await snapshot(id);
    for (const token of [comprador, comprador2, admin]) {
      const res = await sell(id, token);
      expect(res.status).toBe(403);
      expect(res.body).toEqual({ error: "forbidden" });
    }
    expect(await snapshot(id)).toEqual(before);
  });

  it("answers 409 invalid_transition on a published or already sold item", async () => {
    const published = await publishedItem();
    const sold = await publishedItem();
    expect((await reserve(sold, comprador)).status).toBe(200);
    expect((await sell(sold, vendedor)).status).toBe(200);
    for (const [id, from] of [[published, "published"], [sold, "sold"]] as const) {
      const before = await snapshot(id);
      const res = await sell(id, vendedor);
      expect(res.status).toBe(409);
      expect(res.body).toEqual({ error: "invalid_transition", from, to: "sold" });
      expect(await snapshot(id)).toEqual(before);
    }
  });

  it("requires authentication; unknown ids are 404", async () => {
    const id = await publishedItem();
    expect((await request(app).post(`/api/items/${id}/sell`)).status).toBe(401);
    const res = await sell(randomUUID(), vendedor);
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ error: "not_found" });
  });
});

describe("GET /api/me/reservations", () => {
  it("lists only the caller's active reservations, newest first, with the seller", async () => {
    const a = await publishedItem();
    const b = await publishedItem();
    const c = await publishedItem();
    const d = await publishedItem();
    expect((await reserve(a, comprador)).status).toBe(200);
    expect((await reserve(b, comprador)).status).toBe(200);
    expect((await reserve(c, comprador2)).status).toBe(200);
    expect((await reserve(d, comprador)).status).toBe(200);
    expect((await cancel(d, comprador)).status).toBe(200);

    const mine = await request(app).get("/api/me/reservations").set(bearer(comprador));
    expect(mine.status).toBe(200);
    expect(mine.body.items.map((i: { id: string }) => i.id)).toEqual([b, a]);
    expect(mine.body.items[0]).toMatchObject({
      status: "reserved",
      reservedByMe: true,
      seller: { id: ids.vendedor, displayName: "Vendedor Demo", city: "Guadalajara" },
    });

    const other = await request(app).get("/api/me/reservations").set(bearer(comprador2));
    expect(other.body.items.map((i: { id: string }) => i.id)).toEqual([c]);

    const seller = await request(app).get("/api/me/reservations").set(bearer(vendedor));
    expect(seller.body).toEqual({ items: [] });
  });

  it("drops a reservation once the item is sold, and requires authentication", async () => {
    const id = await publishedItem();
    expect((await reserve(id, comprador)).status).toBe(200);
    expect((await sell(id, vendedor)).status).toBe(200);
    const res = await request(app).get("/api/me/reservations").set(bearer(comprador));
    expect(res.body).toEqual({ items: [] });
    const anon = await request(app).get("/api/me/reservations");
    expect(anon.status).toBe(401);
    expect(anon.body).toEqual({ error: "unauthorized" });
  });
});
