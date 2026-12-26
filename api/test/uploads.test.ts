import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import type { Express } from "express";
import request from "supertest";
import type { DataSource } from "typeorm";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createApp } from "../src/app.ts";
import { bearer, bootstrap, tokenFor, validItem } from "./helpers/items.ts";
import { jpeg, png, webp } from "./helpers/images.ts";

// Uploads write under <ASSETS_DIR>/uploads: every test app gets its own temporary directory.

let dataSource: DataSource;
let app: Express;
let assetsDir: string;
const scratchDirs: string[] = [];
let vendedor: string;
let comprador: string;

const MB = 1024 * 1024;
const JPEG = jpeg();
const PNG = png();
const WEBP = webp();

const uploadsDir = () => path.join(assetsDir, "uploads");
const files = () => (fs.existsSync(uploadsDir()) ? fs.readdirSync(uploadsDir()) : []);

const upload = (body: Buffer | string, contentType: string, token: string | null = vendedor) => {
  const r = request(app).post("/api/uploads").set("Content-Type", contentType);
  if (token) r.set(bearer(token));
  return r.send(body);
};

beforeAll(async () => {
  ({ dataSource } = await bootstrap());
  [vendedor, comprador] = await Promise.all([tokenFor(createApp(dataSource), "vendedor"), tokenFor(createApp(dataSource), "comprador")]);
});

beforeEach(() => {
  assetsDir = fs.mkdtempSync(path.join(os.tmpdir(), "relevo-uploads-"));
  scratchDirs.push(assetsDir);
  app = createApp(dataSource, { assetsDir });
});

afterAll(async () => {
  await dataSource.destroy();
  // Test scratch lives in the system temp directory; the ones this file made are removed here.
  for (const dir of scratchDirs) fs.rmSync(dir, { recursive: true, force: true });
});

describe("POST /api/uploads", () => {
  it.each([
    ["image/jpeg", JPEG, "jpg"],
    ["image/png", PNG, "png"],
    ["image/webp", WEBP, "webp"],
  ])("stores a real %s under uploads/ with a random name and returns its path", async (type, bytes, ext) => {
    const res = await upload(bytes, type);
    expect(res.status).toBe(201);
    expect(Object.keys(res.body)).toEqual(["imagePath"]);
    expect(res.body.imagePath).toMatch(new RegExp(`^uploads/[0-9a-f-]{36}\\.${ext}$`));
    expect(files()).toEqual([path.basename(res.body.imagePath)]);
    expect(fs.readFileSync(path.join(assetsDir, res.body.imagePath))).toEqual(bytes);
  });

  it("serves the file at /media/uploads/ with the right type, nosniff and a long cache", async () => {
    for (const [bytes, type] of [[JPEG, "image/jpeg"], [PNG, "image/png"], [WEBP, "image/webp"]] as const) {
      const { body } = await upload(bytes, type);
      const res = await request(app).get(`/media/${body.imagePath}`);
      expect(res.status).toBe(200);
      expect(res.headers["content-type"]).toBe(type);
      expect(res.headers["x-content-type-options"]).toBe("nosniff");
      expect(res.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
      expect(res.body).toEqual(bytes);
    }
  });

  it("two uploads of the same bytes get different names", async () => {
    const a = await upload(PNG, "image/png");
    const b = await upload(PNG, "image/png");
    expect(a.body.imagePath).not.toBe(b.body.imagePath);
  });

  it("judges the content, not the header: a lying image type with other bytes is 415 and writes nothing", async () => {
    for (const [bytes, type] of [
      [Buffer.from("<html><script>alert(1)</script></html>"), "image/png"],
      [Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>"), "image/jpeg"],
      [Buffer.from("GIF89a....."), "image/webp"],
      [Buffer.alloc(0), "image/png"],
      [Buffer.from("RIFF....WAVEfmt "), "image/webp"],
    ] as Array<[Buffer, string]>) {
      const res = await upload(bytes, type);
      expect(res.status).toBe(415);
      expect(res.body).toEqual({ error: "unsupported_media_type" });
    }
    expect(files()).toEqual([]);
  });

  it("rejects files that only start like an image: bare signatures, truncated files and trailing content", async () => {
    const html = Buffer.from("<html><script>alert(1)</script></html>");
    const noSize = Buffer.from(PNG);
    noSize.writeUInt32BE(0, 16); // IHDR width 0
    for (const bytes of [
      JPEG.subarray(0, 3), PNG.subarray(0, 8), Buffer.from("RIFF0000WEBP"),
      Buffer.concat([JPEG.subarray(0, 3), html]),
      JPEG.subarray(0, -2), PNG.subarray(0, -12), WEBP.subarray(0, -4),
      Buffer.concat([JPEG, html]), Buffer.concat([PNG, html]), Buffer.concat([WEBP, html]),
      noSize,
    ]) {
      const res = await upload(bytes, "image/jpeg");
      expect(res.status, bytes.toString("latin1").slice(0, 60)).toBe(415);
      expect(res.body).toEqual({ error: "unsupported_media_type" });
    }
    expect(files()).toEqual([]);
  });

  it("accepts a real image whatever the header says (it is the bytes that count)", async () => {
    for (const type of ["text/plain", "application/octet-stream", "application/x-whatever"]) {
      const res = await upload(PNG, type);
      expect(res.status, type).toBe(201);
      expect(res.body.imagePath).toMatch(/\.png$/);
    }
  });

  it("answers 413 above 4 MB and writes nothing; exactly 4 MB is accepted", async () => {
    const big = png(4 * MB + 1);
    expect(big.length).toBe(4 * MB + 1);
    // A real listener: supertest's one-shot server closes as soon as the 413 arrives, which resets
    // a client that is still sending the rest of 4 MB.
    const server = app.listen(0);
    await once(server, "listening");
    let tooBig: request.Response;
    try {
      tooBig = await request(`http://127.0.0.1:${(server.address() as AddressInfo).port}`)
        .post("/api/uploads")
        .set("Content-Type", "image/png")
        .set(bearer(vendedor))
        .send(big);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    expect(tooBig.status).toBe(413);
    expect(tooBig.body).toEqual({ error: "payload_too_large" });
    expect(files()).toEqual([]);

    const exact = await upload(png(4 * MB), "image/png");
    expect(exact.status).toBe(201);
    expect(files()).toHaveLength(1);
  });

  it("requires authentication", async () => {
    const res = await upload(PNG, "image/png", null);
    expect(res.status).toBe(401);
    expect(files()).toEqual([]);
  });

  it("leaves no temporary file behind", async () => {
    await upload(PNG, "image/png");
    await upload(Buffer.from("nope"), "image/png");
    expect(files().filter((f) => !/^[0-9a-f-]{36}\.png$/.test(f))).toEqual([]);
  });

  it("does not serve anything else from /media/uploads", async () => {
    await upload(PNG, "image/png");
    fs.writeFileSync(path.join(uploadsDir(), "note.txt"), "secret");
    for (const url of [
      "/media/uploads/note.txt",
      "/media/uploads/..%2fnote.txt",
      "/media/uploads/%2e%2e%2f%2e%2e%2fpackage.json",
      "/media/uploads/a%00.png",
      `/media/uploads/${randomUUID()}.png`,
      `/media/uploads/${randomUUID()}.svg`,
    ]) {
      const res = await request(app).get(url);
      expect([400, 404], url).toContain(res.status);
    }
  });
});

describe("imagePath uploads/… when creating and editing items", () => {
  async function uploaded(): Promise<string> {
    return (await upload(PNG, "image/png")).body.imagePath as string;
  }
  const create = (imagePath: unknown, token = vendedor) =>
    request(app).post("/api/items").set(bearer(token)).send(validItem({ imagePath }));

  it("creates an item with the path of an existing upload", async () => {
    const imagePath = await uploaded();
    const res = await create(imagePath);
    expect(res.status).toBe(201);
    expect(res.body.imagePath).toBe(imagePath);
  });

  it("edits an item to use an existing upload", async () => {
    const imagePath = await uploaded();
    const item = (await request(app).post("/api/items").set(bearer(vendedor)).send(validItem())).body;
    const res = await request(app)
      .patch(`/api/items/${item.id}`)
      .set(bearer(vendedor))
      .set("If-Match", String(item.version))
      .set("Idempotency-Key", randomUUID())
      .send({ imagePath });
    expect(res.status).toBe(200);
    expect(res.body.imagePath).toBe(imagePath);
  });

  it("rejects a well-formed upload path whose file does not exist", async () => {
    const res = await create(`uploads/${randomUUID()}.png`);
    expect(res.status).toBe(400);
    expect(res.body).toMatchObject({ error: "validation_error", details: [{ path: "imagePath" }] });
  });

  it.each([
    ["traversal", "uploads/../package.json"],
    ["traversal with a real file name", "uploads/../uploads/x.png"],
    ["encoded traversal", "uploads/%2e%2e/secret.png"],
    ["backslash", "uploads\\..\\x.png"],
    ["a subdirectory", `uploads/sub/${randomUUID()}.png`],
    ["a name that is not a uuid", "uploads/photo.png"],
    ["an extension that is not served", `uploads/${randomUUID()}.svg`],
    ["an upper-case prefix", `Uploads/${randomUUID()}.png`],
    ["a NUL byte", `uploads/${randomUUID()}.png\u0000`],
    ["a trailing space", `uploads/${randomUUID()}.png `],
  ])("rejects %s with 400", async (_name, imagePath) => {
    const real = await uploaded();
    fs.copyFileSync(path.join(assetsDir, real), path.join(assetsDir, "secret.png"));
    const res = await create(imagePath);
    expect(res.status).toBe(400);
    expect(res.body.error).toBe("validation_error");
  });

  it("keeps accepting the paths that were accepted before", async () => {
    for (const imagePath of ["items/apple-iphone-11-1-800.webp", "placeholder/phones.svg?fill=%23112233", "whatever/else.png", "uploader/x.png"]) {
      const res = await create(imagePath);
      expect(res.status, imagePath).toBe(201);
      expect(res.body.imagePath).toBe(imagePath);
    }
  });

  it("an upload by someone else can be used too (the path is random and only exists once uploaded)", async () => {
    const imagePath = (await upload(PNG, "image/png", comprador)).body.imagePath as string;
    expect((await create(imagePath)).status).toBe(201);
  });
});

describe("imagePath never climbs out of its folder", () => {
  it.each(["items/../placeholder/shirt-long.svg?fill=%23ffffff", "../items/a.webp", "items/./a.webp", "items\\..\\a.webp", "items/%2e%2e/placeholder/polo.svg"])(
    "%s is 400 on create",
    async (imagePath) => {
      const res = await request(app).post("/api/items").set(bearer(vendedor)).send(validItem({ imagePath }));
      expect(res.status).toBe(400);
      expect(res.body.details[0].path).toBe("imagePath");
    },
  );
});
