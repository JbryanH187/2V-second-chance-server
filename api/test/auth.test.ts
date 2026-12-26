import express from "express";
import jwt from "jsonwebtoken";
import request from "supertest";
import { DataSource } from "typeorm";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.ts";
import { requireAuth, requireRole } from "../src/auth/middleware.ts";
import { config } from "../src/config.ts";
import { createDataSource } from "../src/db/data-source.ts";
import { UserEntity } from "../src/db/entities.ts";
import { seedUsers } from "../src/db/seed-users.ts";

let dataSource: DataSource;
let app: express.Express;

const SEEDED = [
  { username: "admin", role: "admin" },
  { username: "vendedor", role: "user" },
  { username: "comprador", role: "user" },
  { username: "comprador2", role: "user" },
] as const;

async function login(username: string, password: string) {
  return request(app).post("/api/auth/login").send({ username, password });
}

async function tokenFor(username: string): Promise<string> {
  const res = await login(username, username);
  expect(res.status).toBe(200);
  return res.body.token as string;
}

beforeAll(async () => {
  dataSource = createDataSource(config.testDatabaseUrl);
  await dataSource.initialize();
  await dataSource.query("TRUNCATE outbox_events, idempotency_keys, items, users CASCADE");
  await seedUsers(dataSource);
  app = createApp(dataSource);
});

afterAll(async () => {
  await dataSource.destroy();
});

describe("seed users", () => {
  it("is idempotent: running twice keeps exactly the 4 users", async () => {
    await seedUsers(dataSource);
    const rows = await dataSource.query(
      `SELECT username, role, password_hash FROM users ORDER BY username`,
    );
    expect(rows.map((r: { username: string; role: string }) => [r.username, r.role])).toEqual([
      ["admin", "admin"],
      ["comprador", "user"],
      ["comprador2", "user"],
      ["vendedor", "user"],
    ]);
    for (const r of rows) expect(r.password_hash).toMatch(/^\$2[aby]\$10\$/);
  });
});

describe("POST /api/auth/login", () => {
  it.each(SEEDED)("logs in $username (password = username)", async ({ username, role }) => {
    const res = await login(username, username);
    expect(res.status).toBe(200);
    expect(Object.keys(res.body).sort()).toEqual(["token", "user"]);
    expect(Object.keys(res.body.user).sort()).toEqual(["displayName", "id", "role", "username"]);
    expect(res.body.user).toMatchObject({ username, role });
    expect(res.body.user.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(res.body.user.displayName.length).toBeGreaterThan(0);
    expect(JSON.stringify(res.body)).not.toMatch(/password|\$2[aby]\$/);

    const claims = jwt.verify(res.body.token, config.jwtSecret, { complete: true });
    expect(claims.header.alg).toBe("HS256");
    const payload = claims.payload as jwt.JwtPayload;
    expect(payload.sub).toBe(res.body.user.id);
    expect(payload.role).toBe(role);
    expect((payload.exp as number) - (payload.iat as number)).toBe(8 * 3600);
  });

  it("wrong password → 401 invalid_credentials", async () => {
    const res = await login("admin", "nope");
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: "invalid_credentials" });
  });

  it("unknown user → 401 with the exact same body", async () => {
    const wrong = await login("admin", "nope");
    const unknown = await login("ghost", "whatever");
    expect(unknown.status).toBe(401);
    expect(unknown.body).toEqual({ error: "invalid_credentials" });
    expect(unknown.text).toBe(wrong.text);
  });

  it("unknown user costs a bcrypt comparison (dummy hash), not an instant return", async () => {
    await login("admin", "warmup");
    const time = async (u: string) => {
      const start = performance.now();
      await login(u, "nope");
      return performance.now() - start;
    };
    const known = Math.min(await time("admin"), await time("admin"), await time("admin"));
    const unknown = Math.min(await time("ghost"), await time("ghost"), await time("ghost"));
    expect(unknown).toBeGreaterThan(known * 0.5);
  });

  it("username is matched case-insensitively", async () => {
    const res = await login("ADMIN", "admin");
    expect(res.status).toBe(200);
    expect(res.body.user.username).toBe("admin");
  });

  it.each([
    ["missing body fields", {}],
    ["missing password", { username: "admin" }],
    ["empty username", { username: "", password: "x" }],
    ["non-string password", { username: "admin", password: 123 }],
  ])("invalid body (%s) → 400 validation_error with details", async (_n, body) => {
    const res = await request(app).post("/api/auth/login").send(body);
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("validation_error");
    expect(Array.isArray(res.body.details)).toBe(true);
    expect(res.body.details.length).toBeGreaterThan(0);
  });

  it("S4: NUL in username or password → 400 validation_error, not a driver error", async () => {
    for (const [field, body] of [
      ["username", { username: "adm\u0000in", password: "admin" }],
      ["password", { username: "admin", password: "ad\u0000min" }],
    ] as const) {
      const res = await request(app).post("/api/auth/login").send(body);
      expect(res.status, field).toBe(400);
      expect(res.body.error).toBe("validation_error");
      expect(res.body.details.map((d: { path: string }) => d.path)).toEqual([field]);
    }
  });

  it("malformed JSON → 400 validation_error", async () => {
    const res = await request(app)
      .post("/api/auth/login")
      .set("content-type", "application/json")
      .send("{not json");
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("validation_error");
  });
});

describe("GET /api/auth/me", () => {
  it("valid token → 200 with the user and no password_hash", async () => {
    const token = await tokenFor("vendedor");
    const res = await request(app).get("/api/auth/me").set("Authorization", `Bearer ${token}`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ username: "vendedor", role: "user" });
    expect(Object.keys(res.body).sort()).toEqual(["displayName", "id", "role", "username"]);
    expect(JSON.stringify(res.body)).not.toMatch(/password|\$2[aby]\$/);
  });

  it("tampered token → 401 unauthorized", async () => {
    const token = await tokenFor("vendedor");
    const [h, p, s] = token.split(".");
    const forgedPayload = Buffer.from(
      JSON.stringify({ ...JSON.parse(Buffer.from(p!, "base64url").toString()), role: "admin" }),
    ).toString("base64url");
    for (const bad of [`${h}.${forgedPayload}.${s}`, `${token}x`]) {
      const res = await request(app).get("/api/auth/me").set("Authorization", `Bearer ${bad}`);
      expect(res.status).toBe(401);
      expect(res.body).toEqual({ error: "unauthorized" });
    }
  });

  it("no token / wrong scheme / garbage → 401 unauthorized", async () => {
    const none = await request(app).get("/api/auth/me");
    expect(none.status).toBe(401);
    expect(none.body).toEqual({ error: "unauthorized" });
    const token = await tokenFor("vendedor");
    const basic = await request(app).get("/api/auth/me").set("Authorization", `Basic ${token}`);
    expect(basic.status).toBe(401);
    const garbage = await request(app).get("/api/auth/me").set("Authorization", "Bearer abc");
    expect(garbage.status).toBe(401);
    expect(garbage.body).toEqual({ error: "unauthorized" });
  });

  it("expired token → 401 unauthorized", async () => {
    const id = (await login("vendedor", "vendedor")).body.user.id;
    const expired = jwt.sign({ role: "user" }, config.jwtSecret, {
      algorithm: "HS256",
      subject: id,
      expiresIn: -10,
    });
    const res = await request(app).get("/api/auth/me").set("Authorization", `Bearer ${expired}`);
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: "unauthorized" });
  });

  it("token signed with another secret or alg=none → 401 unauthorized", async () => {
    const id = (await login("vendedor", "vendedor")).body.user.id;
    const other = jwt.sign({ role: "admin" }, "other-secret", { subject: id, expiresIn: "1h" });
    const none = jwt.sign({ role: "admin" }, "", { subject: id, algorithm: "none" });
    for (const t of [other, none]) {
      const res = await request(app).get("/api/auth/me").set("Authorization", `Bearer ${t}`);
      expect(res.status).toBe(401);
      expect(res.body).toEqual({ error: "unauthorized" });
    }
  });

  it("valid token for a user that no longer exists → 401 unauthorized", async () => {
    const ghost = jwt.sign({ role: "user" }, config.jwtSecret, {
      subject: "00000000-0000-4000-8000-000000000000",
      expiresIn: "1h",
    });
    const res = await request(app).get("/api/auth/me").set("Authorization", `Bearer ${ghost}`);
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: "unauthorized" });
  });
});

describe("token hardening (L12)", () => {
  async function userId() {
    return (await login("vendedor", "vendedor")).body.user.id as string;
  }
  const me = (t: string) => request(app).get("/api/auth/me").set("Authorization", `Bearer ${t}`);

  it("token without exp → 401 unauthorized", async () => {
    const noExp = jwt.sign({ role: "user" }, config.jwtSecret, {
      algorithm: "HS256",
      subject: await userId(),
    });
    const res = await me(noExp);
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: "unauthorized" });
  });

  it("alg:none token → 401 unauthorized", async () => {
    const none = jwt.sign({ role: "user" }, "", {
      algorithm: "none",
      subject: await userId(),
      expiresIn: "1h",
    });
    const res = await me(none);
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: "unauthorized" });
  });

  it("HS512 token signed with the right secret → 401 unauthorized", async () => {
    const hs512 = jwt.sign({ role: "user" }, config.jwtSecret, {
      algorithm: "HS512",
      subject: await userId(),
      expiresIn: "1h",
    });
    const res = await me(hs512);
    expect(res.status).toBe(401);
    expect(res.body).toEqual({ error: "unauthorized" });
  });

  it("token with an unknown role claim → 401 unauthorized", async () => {
    const t = jwt.sign({ role: "root" }, config.jwtSecret, {
      algorithm: "HS256",
      subject: await userId(),
      expiresIn: "1h",
    });
    expect((await me(t)).status).toBe(401);
  });

  it("token whose lifetime exceeds 8h → 401 unauthorized", async () => {
    const t = jwt.sign({ role: "user" }, config.jwtSecret, {
      algorithm: "HS256",
      subject: await userId(),
      expiresIn: "30d",
    });
    expect((await me(t)).status).toBe(401);
  });

  it("oversized body → 413 bad_request", async () => {
    const res = await request(app)
      .post("/api/auth/login")
      .send({ username: "admin", password: "x".repeat(200_000) });
    expect(res.status).toBe(413);
    expect(res.body).toEqual({ error: "bad_request" });
  });

  it("password longer than 72 bytes → 400 validation_error", async () => {
    const res = await login("admin", "a".repeat(73));
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("validation_error");
    expect(res.body.details.length).toBeGreaterThan(0);
  });

  it("multibyte password over 72 bytes (but under 72 chars) → 400", async () => {
    const res = await login("admin", "ñ".repeat(40)); // 80 bytes
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("validation_error");
  });

  it("a password of exactly 72 bytes is accepted for validation (wrong creds → 401)", async () => {
    const res = await login("admin", "a".repeat(72));
    expect(res.status).toBe(401);
  });

  it("passwordHash is not selected by default through the entity", async () => {
    const user = await dataSource.getRepository(UserEntity).findOneByOrFail({ username: "admin" });
    expect(user.passwordHash).toBeUndefined();
    const withHash = await dataSource
      .getRepository(UserEntity)
      .findOneOrFail({ where: { username: "admin" }, select: { passwordHash: true } });
    expect(withHash.passwordHash).toMatch(/^\$2[aby]\$10\$/);
  });
});

describe("requireAuth / requireRole", () => {
  function guardedApp() {
    const a = express();
    a.use(express.json());
    a.get("/admin-only", requireAuth, requireRole("admin"), (req, res) => {
      res.json({ ok: true, who: req.user });
    });
    a.post("/echo-role", requireAuth, (req, res) => {
      res.json({ role: req.user?.role });
    });
    return a;
  }

  it("vendedor → 403 forbidden; admin → 200; anonymous → 401", async () => {
    const a = guardedApp();
    const vendedor = await request(a)
      .get("/admin-only")
      .set("Authorization", `Bearer ${await tokenFor("vendedor")}`);
    expect(vendedor.status).toBe(403);
    expect(vendedor.body).toEqual({ error: "forbidden" });

    const admin = await request(a)
      .get("/admin-only")
      .set("Authorization", `Bearer ${await tokenFor("admin")}`);
    expect(admin.status).toBe(200);
    expect(admin.body.ok).toBe(true);
    expect(admin.body.who).toMatchObject({ role: "admin" });

    const anon = await request(a).get("/admin-only");
    expect(anon.status).toBe(401);
    expect(anon.body).toEqual({ error: "unauthorized" });
  });

  it("never trusts a role sent in the request body", async () => {
    const res = await request(guardedApp())
      .post("/echo-role")
      .set("Authorization", `Bearer ${await tokenFor("vendedor")}`)
      .send({ role: "admin" });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ role: "user" });
  });
});
