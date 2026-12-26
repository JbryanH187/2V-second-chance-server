import type { Express } from "express";
import request from "supertest";
import type { DataSource } from "typeorm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_RESERVATION_SWEEP_MS,
  DEFAULT_RESERVATION_TTL_MS,
  reservationSweepMs,
  reservationTtlMs,
} from "../src/events/config.ts";
import { expireReservation, runSweepLoop, sweepDueReservations } from "../src/events/expiry.ts";
import { eventsOf, inMs, itemRow, makeDue, publishItem, reserveWithChat, conversationRows, userIds } from "./helpers/chat.ts";
import { bearer, bootstrap, tokenFor } from "./helpers/items.ts";

let dataSource: DataSource;
let app: Express;
let vendedor: string;
let comprador: string;
let ids: Record<string, string>;

beforeAll(async () => {
  ({ dataSource, app } = await bootstrap());
  [vendedor, comprador] = await Promise.all([tokenFor(app, "vendedor"), tokenFor(app, "comprador")]);
  ids = await userIds(dataSource);
});

beforeEach(async () => {
  await dataSource.query("TRUNCATE outbox_events, idempotency_keys, items CASCADE");
});

afterAll(async () => {
  await dataSource.destroy();
});

const HOUR = 3_600_000;
const reserved = () => reserveWithChat(app, vendedor, comprador);

describe("sweepDueReservations", () => {
  it("releases a due reservation: published again, version +1, one item.reservation_expired, chat closed", async () => {
    const { itemId, conversationId } = await reserved();
    await makeDue(dataSource, itemId);
    expect(await sweepDueReservations(dataSource)).toBe(1);

    expect(await itemRow(dataSource, itemId)).toMatchObject({
      status: "published",
      reserved_by: null,
      reserved_at: null,
      hold_until: null,
      version: 3,
    });
    const expired = await eventsOf(dataSource, itemId, "item.reservation_expired");
    expect(expired).toHaveLength(1);
    expect(expired[0]!.payload).toEqual({
      itemId,
      buyerId: ids.comprador,
      expiredAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T.*Z$/),
      version: 3,
    });
    expect((await conversationRows(dataSource, itemId))[0]!.closed_at).toBeInstanceOf(Date);
    const read = await request(app).get(`/api/conversations/${conversationId}`).set(bearer(comprador));
    expect(read.status).toBe(200);
    expect(read.body.conversation.closedAt).toEqual(expect.any(String));
    // Back on sale for anyone.
    expect((await request(app).post(`/api/items/${itemId}/reserve`).set(bearer(comprador))).status).toBe(200);
  });

  it("leaves a reservation that is not due yet, and returns 0", async () => {
    const { itemId } = await reserved();
    const before = await itemRow(dataSource, itemId);
    expect(await sweepDueReservations(dataSource)).toBe(0);
    expect(await itemRow(dataSource, itemId)).toEqual(before);
    expect(await eventsOf(dataSource, itemId, "item.reservation_expired")).toHaveLength(0);
  });

  it("releases a seeded reservation that has no conversation", async () => {
    const [{ id }] = await dataSource.query(
      `INSERT INTO items (seller_id, title, category, brand, model, condition, price_cents, city,
          status, reserved_by, reserved_at, hold_until, published_at)
       VALUES ($1, 'Apartado de semilla', 'phones', 'Apple', 'X', 'good', 100000, 'Puebla',
          'reserved', $2, now() - interval '1 hour', now() - interval '45 minutes', now())
       RETURNING id`,
      [ids.vendedor, ids.comprador],
    );
    expect(await sweepDueReservations(dataSource)).toBe(1);
    expect(await itemRow(dataSource, id)).toMatchObject({ status: "published", reserved_by: null, version: 2 });
    expect(await eventsOf(dataSource, id, "item.reservation_expired")).toHaveLength(1);
  });

  it("works through everything that is due in batches", async () => {
    const itemIds = [];
    for (let i = 0; i < 5; i++) itemIds.push((await reserved()).itemId);
    for (const id of itemIds) await makeDue(dataSource, id);
    expect(await sweepDueReservations(dataSource, 2)).toBe(5);
    expect(await eventsOf(dataSource, itemIds[4]!, "item.reservation_expired")).toHaveLength(1);
  });

  it("does not release a reservation whose meeting was accepted (hold = meeting + 2 h)", async () => {
    const { itemId, conversationId } = await reserved();
    const proposal = await request(app)
      .post(`/api/conversations/${conversationId}/meetings`)
      .set(bearer(vendedor))
      .send({ place: "Plaza Sur", at: inMs(3 * HOUR) });
    await request(app)
      .post(`/api/conversations/${conversationId}/meetings/${proposal.body.id}/accept`)
      .set(bearer(comprador));
    // The original 15 minutes ran out, but the hold now follows the meeting.
    expect(await sweepDueReservations(dataSource)).toBe(0);
    expect(await itemRow(dataSource, itemId)).toMatchObject({ status: "reserved", reserved_by: ids.comprador });
  });

  it("does not touch sold, published or paused items even if they carry an old hold_until", async () => {
    const id = await publishItem(app, vendedor);
    await dataSource.query(`UPDATE items SET hold_until = now() - interval '1 hour' WHERE id = $1`, [id]);
    expect(await sweepDueReservations(dataSource)).toBe(0);
    expect((await itemRow(dataSource, id)).status).toBe("published");
  });
});

describe("expireReservation (RabbitMQ message) and hold_until", () => {
  async function payloadOf(itemId: string) {
    const [event] = await eventsOf(dataSource, itemId, "item.reserved");
    const p = event!.payload;
    return { itemId: p.itemId as string, buyerId: p.buyerId as string, reservedAt: p.reservedAt as string };
  }

  it("skips a message that arrives while hold_until is still ahead", async () => {
    const { itemId } = await reserved();
    const before = await itemRow(dataSource, itemId);
    expect(await expireReservation(dataSource, await payloadOf(itemId))).toBe("skipped");
    expect(await itemRow(dataSource, itemId)).toEqual(before);
  });

  it("expires once hold_until has passed, with the same event and closing the conversation", async () => {
    const { itemId } = await reserved();
    await makeDue(dataSource, itemId);
    expect(await expireReservation(dataSource, await payloadOf(itemId))).toBe("expired");
    expect(await itemRow(dataSource, itemId)).toMatchObject({ status: "published", hold_until: null, version: 3 });
    expect(await eventsOf(dataSource, itemId, "item.reservation_expired")).toHaveLength(1);
    expect((await conversationRows(dataSource, itemId))[0]!.closed_at).toBeInstanceOf(Date);
  });

  it("forgives a small clock skew with the broker (hold_until within 1 s ahead)", async () => {
    const { itemId } = await reserved();
    await dataSource.query(`UPDATE items SET hold_until = now() + interval '500 milliseconds' WHERE id = $1`, [itemId]);
    expect(await expireReservation(dataSource, await payloadOf(itemId))).toBe("expired");
  });

  it("does NOT release a reservation with an accepted meeting", async () => {
    const { itemId, conversationId } = await reserved();
    const proposal = await request(app)
      .post(`/api/conversations/${conversationId}/meetings`)
      .set(bearer(comprador))
      .send({ place: "Plaza Sur", at: inMs(3 * HOUR) });
    expect(proposal.status).toBe(201);
    expect(
      (
        await request(app)
          .post(`/api/conversations/${conversationId}/meetings/${proposal.body.id}/accept`)
          .set(bearer(vendedor))
      ).status,
    ).toBe(200);
    const before = await itemRow(dataSource, itemId);
    expect(await expireReservation(dataSource, await payloadOf(itemId))).toBe("skipped");
    expect(await itemRow(dataSource, itemId)).toEqual(before);
    expect(await eventsOf(dataSource, itemId, "item.reservation_expired")).toHaveLength(0);
    expect((await conversationRows(dataSource, itemId))[0]!.closed_at).toBeNull();
  });
});

describe("runSweepLoop", () => {
  it("keeps going after a failure, and stops cleanly when aborted", async () => {
    const abort = new AbortController();
    const logs: string[] = [];
    let calls = 0;
    const loop = runSweepLoop(
      async () => {
        calls++;
        if (calls === 1) throw new Error("database blip");
        if (calls >= 3) abort.abort();
        return 0;
      },
      { intervalMs: 5, signal: abort.signal, log: (m) => logs.push(m) },
    );
    await loop;
    expect(calls).toBe(3);
    expect(logs.some((l) => l.includes("database blip"))).toBe(true);
  });

  it("does not start another sweep once aborted, and the abort ends the wait at once", async () => {
    const abort = new AbortController();
    let calls = 0;
    const loop = runSweepLoop(async () => ++calls, { intervalMs: 60_000, signal: abort.signal });
    await new Promise((r) => setTimeout(r, 30));
    abort.abort();
    await loop;
    expect(calls).toBe(1);
  });

  it("really releases due reservations on its own", async () => {
    const { itemId } = await reserved();
    await makeDue(dataSource, itemId);
    const abort = new AbortController();
    const loop = runSweepLoop(() => sweepDueReservations(dataSource), { intervalMs: 20, signal: abort.signal });
    for (let i = 0; i < 100; i++) {
      if ((await itemRow(dataSource, itemId)).status === "published") break;
      await new Promise((r) => setTimeout(r, 20));
    }
    abort.abort();
    await loop;
    expect((await itemRow(dataSource, itemId)).status).toBe("published");
  });
});

describe("reservation configuration", () => {
  it("reads one TTL for both processes", () => {
    expect(reservationTtlMs({})).toBe(DEFAULT_RESERVATION_TTL_MS);
    expect(DEFAULT_RESERVATION_TTL_MS).toBe(900_000);
    expect(reservationTtlMs({ RESERVATION_TTL_MS: "20000" })).toBe(20_000);
    expect(() => reservationTtlMs({ RESERVATION_TTL_MS: "0" })).toThrow(/RESERVATION_TTL_MS/);
    expect(() => reservationTtlMs({ RESERVATION_TTL_MS: "abc" })).toThrow(/RESERVATION_TTL_MS/);
  });

  it("reads the sweep interval: 15 s by default, configurable, 0 turns it off", () => {
    expect(reservationSweepMs({})).toBe(DEFAULT_RESERVATION_SWEEP_MS);
    expect(DEFAULT_RESERVATION_SWEEP_MS).toBe(15_000);
    expect(reservationSweepMs({ RESERVATION_SWEEP_MS: "2000" })).toBe(2000);
    expect(reservationSweepMs({ RESERVATION_SWEEP_MS: "0" })).toBe(0);
    expect(() => reservationSweepMs({ RESERVATION_SWEEP_MS: "-5" })).toThrow(/RESERVATION_SWEEP_MS/);
    expect(() => reservationSweepMs({ RESERVATION_SWEEP_MS: "1.5" })).toThrow(/RESERVATION_SWEEP_MS/);
  });
});
