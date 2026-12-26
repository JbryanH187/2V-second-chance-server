import request from "supertest";
import { DataSource } from "typeorm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.ts";
import { config } from "../src/config.ts";

describe("API skeleton", () => {
  let dataSource: DataSource;

  beforeAll(async () => {
    dataSource = new DataSource({ type: "postgres", url: config.testDatabaseUrl });
    await dataSource.initialize();
  });

  afterAll(async () => {
    await dataSource.destroy();
  });

  it("GET /api/health returns 200 ok/up against a real PostgreSQL", async () => {
    const res = await request(createApp(dataSource)).get("/api/health");
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ status: "ok", db: "up" });
  });

  it("GET /api/health returns 503 degraded/down when the query fails", async () => {
    const failing = {
      query: () => Promise.reject(new Error("connection lost")),
    } as unknown as DataSource;
    const res = await request(createApp(failing)).get("/api/health");
    expect(res.status).toBe(503);
    expect(res.body).toEqual({ status: "degraded", db: "down" });
  });

  it("returns a JSON 404 for unknown routes", async () => {
    const res = await request(createApp(dataSource)).get("/api/nope");
    expect(res.status).toBe(404);
    expect(res.headers["content-type"]).toMatch(/application\/json/);
    expect(res.body).toEqual({ error: "not_found" });
  });
});
