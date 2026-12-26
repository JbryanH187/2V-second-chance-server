import type { Express } from "express";
import request from "supertest";
import type { DataSource } from "typeorm";
import { expect } from "vitest";
import { createApp } from "../../src/app.ts";
import { config } from "../../src/config.ts";
import { createDataSource } from "../../src/db/data-source.ts";
import { seedUsers } from "../../src/db/seed-users.ts";

export interface TestContext {
  dataSource: DataSource;
  app: Express;
}

/** Real Postgres (relevo_test): clean tables, seeded users, app wired to the same DataSource. */
export async function bootstrap(): Promise<TestContext> {
  const dataSource = createDataSource(config.testDatabaseUrl);
  await dataSource.initialize();
  await dataSource.query("TRUNCATE outbox_events, idempotency_keys, items, users CASCADE");
  await seedUsers(dataSource);
  return { dataSource, app: createApp(dataSource) };
}

export async function tokenFor(app: Express, username: string): Promise<string> {
  const res = await request(app).post("/api/auth/login").send({ username, password: username });
  expect(res.status).toBe(200);
  return res.body.token as string;
}

export function bearer(token: string): { Authorization: string } {
  return { Authorization: `Bearer ${token}` };
}

export function validItem(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    title: "iPhone 12 128 GB",
    description: "Muy buen estado, batería al 90 %",
    category: "phones",
    brand: "Apple",
    model: "iPhone 12",
    condition: "very_good",
    priceCents: 650000,
    originalPriceCents: 1100000,
    city: "Guadalajara",
    ...overrides,
  };
}

export function validClothing(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return validItem({
    title: "Camisa de lino azul",
    category: "clothing",
    brand: "Zara",
    model: "Lino slim",
    priceCents: 45000,
    originalPriceCents: 90000,
    size: "M",
    fit: "men",
    color: "azul",
    material: "lino",
    occasion: "city",
    sleeve: "long",
    colorFamily: "sea",
    techFeatures: ["upf50", "vented"],
    ...overrides,
  });
}
