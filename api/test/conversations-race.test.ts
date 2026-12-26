import { once } from "node:events";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { Express } from "express";
import request from "supertest";
import type { DataSource } from "typeorm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { sweepDueReservations } from "../src/events/expiry.ts";
import { eventsOf, inMs, itemRow, makeDue, reserveWithChat, userIds, conversationRows } from "./helpers/chat.ts";
import { bearer, bootstrap, tokenFor } from "./helpers/items.ts";

// Races between the writers of one reservation. They go through a real HTTP listener so the
// requests use separate connections and really overlap. Whatever the interleaving: exactly one
// outcome, no 5xx, no deadlock, and the item version goes up by exactly one per event.

let dataSource: DataSource;
let app: Express;
let server: Server;
let baseUrl: string;
let vendedor: string;
let comprador: string;
let ids: Record<string, string>;

const ROUNDS = 12;
const HOUR = 3_600_000;

beforeAll(async () => {
  ({ dataSource, app } = await bootstrap());
  [vendedor, comprador] = await Promise.all([tokenFor(app, "vendedor"), tokenFor(app, "comprador")]);
  ids = await userIds(dataSource);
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

const http = (method: "post", url: string, token: string, body: object = {}) =>
  request(baseUrl)[method](url).set(bearer(token)).send(body);

/** A reservation with a pending proposal by the seller that the buyer is about to accept. */
async function withProposal() {
  const chat = await reserveWithChat(app, vendedor, comprador);
  const proposal = await http("post", `/api/conversations/${chat.conversationId}/meetings`, vendedor, {
    place: "Plaza Sur",
    at: inMs(3 * HOUR),
  });
  expect(proposal.status).toBe(201);
  const accept = () =>
    http("post", `/api/conversations/${chat.conversationId}/meetings/${proposal.body.id}/accept`, comprador);
  return { ...chat, messageId: proposal.body.id as string, accept };
}

const eventTypes = async (itemId: string) => (await eventsOf(dataSource, itemId)).map((e) => e.event_type);

/** From item.reserved on, each event carries the previous version + 1 and the last equals the row's. */
async function expectVersionsAdvanceByOne(itemId: string) {
  const row = await itemRow(dataSource, itemId);
  const all = await eventsOf(dataSource, itemId);
  const versions = all
    .slice(all.findIndex((e) => e.event_type === "item.reserved"))
    .map((e) => e.payload.version as number | undefined)
    .filter((v): v is number => v !== undefined);
  expect(versions).toEqual(Array.from({ length: versions.length }, (_, i) => 2 + i));
  expect(row.version).toBe(versions[versions.length - 1]);
}

describe("accepting a meeting races the other writers of the reservation", () => {
  it("accept vs cancel: exactly one outcome", async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const { itemId, accept } = await withProposal();
      const [accepted, cancelled] = await Promise.all([
        accept(),
        http("post", `/api/items/${itemId}/cancel-reservation`, comprador),
      ]);
      expect(accepted.status).toBeLessThan(500);
      expect(cancelled.status).toBeLessThan(500);
      const row = await itemRow(dataSource, itemId);
      const types = await eventTypes(itemId);
      expect(cancelled.status).toBe(200); // cancelling is always allowed to the buyer
      const acceptedFirst = accepted.status === 200;
      if (acceptedFirst) {
        // Accepted, then cancelled: both events, version +1 each.
        expect(types.slice(-2)).toEqual(["item.meeting_accepted", "item.reservation_cancelled"]);
      } else {
        expect(accepted.status).toBe(409);
        expect(accepted.body).toEqual({ error: "conversation_closed" });
        expect(types.slice(-1)).toEqual(["item.reservation_cancelled"]);
        expect(types).not.toContain("item.meeting_accepted");
      }
      expect(row).toMatchObject({ status: "published", reserved_by: null, hold_until: null });
      expect((await conversationRows(dataSource, itemId))[0]!.closed_at).toBeInstanceOf(Date);
      await expectVersionsAdvanceByOne(itemId);
    }
  });

  it("accept vs sell: exactly one outcome", async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const { itemId, accept } = await withProposal();
      const [accepted, sold] = await Promise.all([accept(), http("post", `/api/items/${itemId}/sell`, vendedor)]);
      expect(accepted.status).toBeLessThan(500);
      expect(sold.status).toBe(200);
      const types = await eventTypes(itemId);
      if (accepted.status === 200) {
        expect(types.slice(-2)).toEqual(["item.meeting_accepted", "item.sold"]);
      } else {
        expect(accepted.status).toBe(409);
        expect(types.slice(-1)).toEqual(["item.sold"]);
      }
      expect(await itemRow(dataSource, itemId)).toMatchObject({ status: "sold", reserved_by: null, hold_until: null });
      expect((await conversationRows(dataSource, itemId))[0]!.closed_at).toBeInstanceOf(Date);
      await expectVersionsAdvanceByOne(itemId);
    }
  });

  it("accept vs the sweep: the meeting wins the item or the sweep releases it, never both", async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const { itemId, accept } = await withProposal();
      await makeDue(dataSource, itemId);
      const [accepted, swept] = await Promise.all([accept(), sweepDueReservations(dataSource)]);
      expect(accepted.status).toBeLessThan(500);
      const types = await eventTypes(itemId);
      const row = await itemRow(dataSource, itemId);
      if (accepted.status === 200) {
        // Accept locked the item first and moved the hold forward: the sweep found nothing due.
        expect(swept).toBe(0);
        expect(types).not.toContain("item.reservation_expired");
        expect(row).toMatchObject({ status: "reserved", reserved_by: ids.comprador });
        expect(row.hold_until.getTime()).toBeGreaterThan(Date.now());
        expect((await conversationRows(dataSource, itemId))[0]!.closed_at).toBeNull();
      } else {
        expect(accepted.status).toBe(409);
        expect(accepted.body).toEqual({ error: "conversation_closed" });
        expect(swept).toBe(1);
        expect(types.slice(-1)).toEqual(["item.reservation_expired"]);
        expect(types).not.toContain("item.meeting_accepted");
        expect(row).toMatchObject({ status: "published", reserved_by: null, hold_until: null });
        expect((await conversationRows(dataSource, itemId))[0]!.closed_at).toBeInstanceOf(Date);
      }
      await expectVersionsAdvanceByOne(itemId);
    }
  });

  it("accepting twice at the same time: both 200, one event, version +1", async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const { itemId, accept } = await withProposal();
      const before = await itemRow(dataSource, itemId);
      const results = await Promise.all([accept(), accept(), accept()]);
      expect(results.map((r) => r.status)).toEqual([200, 200, 200]);
      expect(await eventsOf(dataSource, itemId, "item.meeting_accepted")).toHaveLength(1);
      expect((await itemRow(dataSource, itemId)).version).toBe(before.version + 1);
    }
  });

  it("two proposals at the same time leave exactly one pending", async () => {
    const { conversationId } = await reserveWithChat(app, vendedor, comprador);
    const results = await Promise.all(
      [vendedor, comprador, vendedor, comprador].map((token, i) =>
        http("post", `/api/conversations/${conversationId}/meetings`, token, {
          place: `Lugar número ${i}`,
          at: inMs(3 * HOUR),
        }),
      ),
    );
    expect(results.map((r) => r.status)).toEqual([201, 201, 201, 201]);
    const statuses: Array<{ meeting_status: string }> = await dataSource.query(
      `SELECT meeting_status FROM messages WHERE conversation_id = $1`,
      [conversationId],
    );
    expect(statuses.filter((s) => s.meeting_status === "proposed")).toHaveLength(1);
    expect(statuses.filter((s) => s.meeting_status === "superseded")).toHaveLength(3);
  });

  it("a message sent while the reservation is cancelled: 201 means it was stored, 409 means it was not", async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const { itemId, conversationId } = await reserveWithChat(app, vendedor, comprador);
      const [sent, cancelled] = await Promise.all([
        http("post", `/api/conversations/${conversationId}/messages`, comprador, { body: "hola" }),
        http("post", `/api/items/${itemId}/cancel-reservation`, vendedor),
      ]);
      expect(cancelled.status).toBe(200);
      expect([201, 409]).toContain(sent.status);
      const [{ stored }] = await dataSource.query(
        `SELECT count(*)::int AS stored FROM messages WHERE conversation_id = $1`,
        [conversationId],
      );
      expect(stored).toBe(sent.status === 201 ? 1 : 0);
      expect((await conversationRows(dataSource, itemId))[0]!.closed_at).toBeInstanceOf(Date);
    }
  });
});

describe("sweeping due reservations", () => {
  it("two sweeps in parallel release each due reservation exactly once", async () => {
    const itemIds: string[] = [];
    for (let i = 0; i < 7; i++) itemIds.push((await reserveWithChat(app, vendedor, comprador)).itemId);
    for (const id of itemIds) await makeDue(dataSource, id);
    const [a, b] = await Promise.all([sweepDueReservations(dataSource, 3), sweepDueReservations(dataSource, 3)]);
    expect(a + b).toBe(7);
    for (const id of itemIds) {
      expect(await eventsOf(dataSource, id, "item.reservation_expired")).toHaveLength(1);
      expect(await itemRow(dataSource, id)).toMatchObject({ status: "published", version: 3, hold_until: null });
    }
  });

  it("sweeps against the cancel of the same reservation: one outcome each round", async () => {
    for (let round = 0; round < ROUNDS; round++) {
      const { itemId } = await reserveWithChat(app, vendedor, comprador);
      await makeDue(dataSource, itemId);
      const [swept, cancelled] = await Promise.all([
        sweepDueReservations(dataSource),
        http("post", `/api/items/${itemId}/cancel-reservation`, comprador),
      ]);
      expect(cancelled.status).toBeLessThan(500);
      const types = (await eventTypes(itemId)).filter(
        (t) => t === "item.reservation_expired" || t === "item.reservation_cancelled",
      );
      expect(types).toHaveLength(1);
      expect(swept === 1).toBe(types[0] === "item.reservation_expired");
      expect(cancelled.status === 200).toBe(types[0] === "item.reservation_cancelled");
      expect((await itemRow(dataSource, itemId)).version).toBe(3);
    }
  });
});
