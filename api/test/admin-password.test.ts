import request from "supertest";
import type { DataSource } from "typeorm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.ts";
import { seedUsers } from "../src/db/seed-users.ts";
import { seedIfEmpty } from "../src/seed/seed-on-start.ts";
import { bootstrap } from "./helpers/items.ts";

let dataSource: DataSource;
let app: ReturnType<typeof createApp>;

const login = (username: string, password: string) => request(app).post("/api/auth/login").send({ username, password });

beforeAll(async () => {
  ({ dataSource, app } = await bootstrap());
});

afterAll(async () => {
  await dataSource.query(`DELETE FROM items`);
  await seedUsers(dataSource, {});
  await dataSource.destroy();
});

describe("ADMIN_PASSWORD", () => {
  it("unset keeps every password equal to its username", async () => {
    await seedUsers(dataSource, {});
    for (const name of ["admin", "vendedor", "comprador", "comprador2"]) expect((await login(name, name)).status).toBe(200);
  });

  it("an empty value counts as unset", async () => {
    await seedUsers(dataSource, { ADMIN_PASSWORD: "" });
    expect((await login("admin", "admin")).status).toBe(200);
  });

  it("sets the admin's own password and leaves the other users alone", async () => {
    await seedUsers(dataSource, { ADMIN_PASSWORD: "una-clave-de-prueba" });
    expect((await login("admin", "una-clave-de-prueba")).status).toBe(200);
    expect((await login("admin", "admin")).status).toBe(401);
    for (const name of ["vendedor", "comprador", "comprador2"]) {
      expect((await login(name, name)).status).toBe(200);
      expect((await login(name, "una-clave-de-prueba")).status).toBe(401);
    }
  });

  it("changing it and seeding again updates the hash, one admin row", async () => {
    await seedUsers(dataSource, { ADMIN_PASSWORD: "primera-clave" });
    const [{ password_hash: before }] = await dataSource.query(`SELECT password_hash FROM users WHERE username = 'admin'`);
    await seedUsers(dataSource, { ADMIN_PASSWORD: "segunda-clave" });
    const rows = await dataSource.query(`SELECT password_hash FROM users WHERE username = 'admin'`);
    expect(rows).toHaveLength(1);
    expect(rows[0].password_hash).not.toBe(before);
    expect((await login("admin", "segunda-clave")).status).toBe(200);
    expect((await login("admin", "primera-clave")).status).toBe(401);
  });

  it("removing it goes back to password = username on the next seeding", async () => {
    await seedUsers(dataSource, { ADMIN_PASSWORD: "temporal-123" });
    await seedUsers(dataSource, {});
    expect((await login("admin", "admin")).status).toBe(200);
  });

  it("the start-up seeding passes it through", async () => {
    // One item of its own: the catalog counts as already seeded, only the users are ensured.
    const [seller] = await dataSource.query(`SELECT id FROM users WHERE username = 'vendedor'`);
    await dataSource.query(
      `INSERT INTO items (seller_id, title, category, brand, model, condition, price_cents, city, status, published_at)
       VALUES ($1, 'Artículo manual', 'phones', 'Apple', 'iPhone 12', 'good', 100000, 'Culiacán', 'published', now())`,
      [seller.id],
    );
    await seedIfEmpty(dataSource, { env: { ADMIN_PASSWORD: "desde-el-arranque" } });
    expect((await login("admin", "desde-el-arranque")).status).toBe(200);
  });

  it("refuses a password bcrypt would cut short, without printing it", async () => {
    const tooLong = "x".repeat(73);
    const error = await seedUsers(dataSource, { ADMIN_PASSWORD: tooLong }).then(
      () => null,
      (e: Error) => e,
    );
    expect(error?.message).toMatch(/ADMIN_PASSWORD must be at most 72 bytes/);
    expect(error?.message).not.toContain(tooLong);
  });

  it("never logs the password", async () => {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) => vi.spyOn(console, m).mockImplementation(() => undefined));
    try {
      await seedUsers(dataSource, { ADMIN_PASSWORD: "no-debe-aparecer" });
    } finally {
      const printed = spies.flatMap((s) => s.mock.calls).flat().join(" ");
      spies.forEach((s) => s.mockRestore());
      expect(printed).not.toContain("no-debe-aparecer");
    }
  });
});
