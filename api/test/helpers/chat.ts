import type { Express } from "express";
import request from "supertest";
import type { DataSource } from "typeorm";
import { expect } from "vitest";
import { bearer, validItem } from "./items.ts";

export const DAY_MS = 86_400_000;

/** An ISO instant `ms` from now on the test's own clock (only used to build request input). */
export const inMs = (ms: number): string => new Date(Date.now() + ms).toISOString();

export async function publishItem(
  app: Express,
  sellerToken: string,
  overrides: Record<string, unknown> = {},
): Promise<string> {
  const res = await request(app)
    .post("/api/items")
    .set(bearer(sellerToken))
    .send(validItem({ status: "published", ...overrides }));
  expect(res.status).toBe(201);
  return res.body.id as string;
}

/** Publishes an item and reserves it as the buyer; returns the item and its new conversation. */
export async function reserveWithChat(
  app: Express,
  sellerToken: string,
  buyerToken: string,
  overrides: Record<string, unknown> = {},
): Promise<{ itemId: string; conversationId: string }> {
  const itemId = await publishItem(app, sellerToken, overrides);
  const res = await request(app).post(`/api/items/${itemId}/reserve`).set(bearer(buyerToken));
  expect(res.status).toBe(200);
  expect(typeof res.body.conversationId).toBe("string");
  return { itemId, conversationId: res.body.conversationId as string };
}

export async function userIds(dataSource: DataSource): Promise<Record<string, string>> {
  const rows: Array<{ id: string; username: string }> = await dataSource.query(
    `SELECT id, username FROM users`,
  );
  return Object.fromEntries(rows.map((r) => [r.username, r.id]));
}

export const itemRow = async (ds: DataSource, id: string): Promise<Record<string, any>> =>
  (await ds.query(`SELECT * FROM items WHERE id = $1`, [id]))[0];

export const conversationRows = (ds: DataSource, itemId: string): Promise<Array<Record<string, any>>> =>
  ds.query(`SELECT * FROM conversations WHERE item_id = $1 ORDER BY created_at, id`, [itemId]);

export const eventsOf = (
  ds: DataSource,
  itemId: string,
  type?: string,
): Promise<Array<{ event_type: string; payload: any }>> =>
  ds.query(
    `SELECT event_type, payload FROM outbox_events
      WHERE aggregate_id = $1 AND ($2::text IS NULL OR event_type = $2) ORDER BY id`,
    [itemId, type ?? null],
  );

/** Moves a reservation's hold into the past, as if its time had run out. */
export const makeDue = (ds: DataSource, itemId: string): Promise<unknown> =>
  ds.query(`UPDATE items SET hold_until = now() - interval '1 second' WHERE id = $1`, [itemId]);
