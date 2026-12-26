import path from "node:path";
import express from "express";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { PLACEHOLDER_KINDS, mountMedia } from "../src/media.ts";

const assetsDir = path.resolve(import.meta.dirname, "../../assets");

function makeApp() {
  const app = express();
  mountMedia(app, assetsDir);
  app.use((_req, res) => {
    res.status(404).json({ error: "not_found" });
  });
  return app;
}

// supertest only buffers text/json by default; collect the SVG body as text.
function getSvg(url: string) {
  return request(makeApp())
    .get(url)
    .buffer(true)
    .parse((res, cb) => {
      let data = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => (data += chunk));
      res.on("end", () => cb(null, data));
    });
}

const IMAGE = "apple-iphone-11-1-800.webp";

describe("GET /media/items/:file", () => {
  it("serves an existing webp with an immutable one-year cache", async () => {
    const res = await request(makeApp()).get(`/media/items/${IMAGE}`);
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toBe("image/webp");
    expect(res.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
    expect(res.body.length).toBeGreaterThan(1000);
  });

  it("returns 404 for a missing but well-formed file name", async () => {
    const res = await request(makeApp()).get("/media/items/does-not-exist-1-800.webp");
    expect(res.status).toBe(404);
  });

  it.each([
    ["encoded slash traversal", "/media/items/..%2fmanifest.json"],
    ["encoded double traversal", "/media/items/..%2f..%2fCREDITS.md"],
    ["encoded backslash", "/media/items/..%5cmanifest.json"],
    ["non-webp extension", "/media/items/manifest.json"],
    ["dotfile", "/media/items/.hidden.webp"],
    ["NUL byte", "/media/items/a%00.webp"],
  ])("rejects %s", async (_name, url) => {
    const res = await request(makeApp()).get(url);
    expect([400, 404]).toContain(res.status);
    expect(res.headers["content-type"]).not.toMatch(/json$|markdown/);
    expect(res.text ?? "").not.toContain("Créditos");
  });

  it("does not serve nested paths", async () => {
    const res = await request(makeApp()).get(`/media/items/../${IMAGE}`);
    expect([400, 404]).toContain(res.status);
  });
});

describe("GET /media/placeholder/:kind.svg", () => {
  it("renders the template with the requested fill", async () => {
    const res = await getSvg("/media/placeholder/shirt-long.svg?fill=%23840116");
    expect(res.status).toBe(200);
    expect(res.headers["content-type"]).toMatch(/^image\/svg\+xml/);
    expect(res.headers["cache-control"]).toBe("public, max-age=31536000, immutable");
    expect(res.body).toContain("#840116");
    expect(res.body).not.toContain("{{fill}}");
    expect(res.body.startsWith("<svg")).toBe(true);
  });

  it("serves every whitelisted kind", async () => {
    expect(PLACEHOLDER_KINDS).toEqual(
      expect.arrayContaining(["shirt-long", "shirt-short", "polo", "jacket", "hoodie", "phones", "appliances"]),
    );
    for (const kind of PLACEHOLDER_KINDS) {
      const res = await getSvg(`/media/placeholder/${kind}.svg?fill=%231C3E64`);
      expect(res.status, kind).toBe(200);
      expect(res.body, kind).toContain("#1C3E64");
    }
  });

  it.each([
    ["missing fill", "/media/placeholder/polo.svg"],
    ["short hex", "/media/placeholder/polo.svg?fill=%23fff"],
    ["no hash", "/media/placeholder/polo.svg?fill=840116"],
    ["non-hex digits", "/media/placeholder/polo.svg?fill=%23GGGGGG"],
    ["markup injection", "/media/placeholder/polo.svg?fill=%23840116%22%20onload%3D%22x"],
    ["repeated fill", "/media/placeholder/polo.svg?fill=%23840116&fill=%23000000"],
    ["unknown kind", "/media/placeholder/unknown.svg?fill=%23840116"],
    ["traversal kind", "/media/placeholder/..%2f..%2fpackage.svg?fill=%23840116"],
  ])("rejects %s with 400", async (_name, url) => {
    const res = await request(makeApp()).get(url);
    expect(res.status).toBe(400);
  });
});
