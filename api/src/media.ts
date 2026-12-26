import fs from "node:fs";
import path from "node:path";
import type { Express, Request, Response } from "express";
import { UPLOAD_FILE, uploadMime, uploadsDir } from "./uploads.ts";

// Static media for listings (D10): downloaded WebP photos plus parametrized SVG placeholders.
//   GET /media/items/<file>.webp                        immutable photos from assets/items
//   GET /media/placeholder/<kind>.svg?fill=%23RRGGBB    garment/device silhouette in a given color
//   GET /media/uploads/<uuid>.<jpg|png|webp>            photos uploaded by sellers (POST /api/uploads)

const ONE_YEAR_SECONDS = 31_536_000;
const IMMUTABLE_CACHE = `public, max-age=${ONE_YEAR_SECONDS}, immutable`;

// File names are generated slugs (lowercase letters, digits, dashes). Anything else is rejected
// before it can reach the filesystem, which rules out traversal, dotfiles and other extensions.
const ITEM_FILE = /^[a-z0-9][a-z0-9-]*\.webp$/;
const HEX_COLOR = /^#[0-9a-fA-F]{6}$/;

export const PLACEHOLDER_KINDS = [
  "shirt-long",
  "shirt-short",
  "polo",
  "jacket",
  "hoodie",
  "phones",
  "laptops",
  "tablets",
  "consoles",
  "audio",
  "cameras",
  "wearables",
  "appliances",
] as const;

export type PlaceholderKind = (typeof PLACEHOLDER_KINDS)[number];

function badRequest(res: Response, message: string): void {
  res.status(400).json({ error: "bad_request", message });
}

export function mountMedia(app: Express, assetsDir: string): void {
  const itemsDir = path.resolve(assetsDir, "items");
  const placeholdersDir = path.resolve(assetsDir, "placeholders");
  const uploadsRoot = uploadsDir(assetsDir);
  const templates = new Map<string, string>();

  function template(kind: PlaceholderKind): string {
    let svg = templates.get(kind);
    if (svg === undefined) {
      svg = fs.readFileSync(path.join(placeholdersDir, `${kind}.svg`), "utf8");
      templates.set(kind, svg);
    }
    return svg;
  }

  // Slug-shaped .webp names under one directory.
  for (const [route, root] of [
    ["/media/items/:file", itemsDir],
  ] as const) {
    app.get(route, (req: Request, res: Response) => {
      const file = String(req.params.file);
      if (!ITEM_FILE.test(file)) {
        badRequest(res, "Invalid file name");
        return;
      }
      res.sendFile(file, { root, dotfiles: "deny", cacheControl: false, headers: { "Cache-Control": IMMUTABLE_CACHE } }, (err) => {
        if (!err || res.headersSent) return;
        res.status(404).json({ error: "not_found" });
      });
    });
  }

  // Only the names this API generates (random uuid + a served extension). The type is the one
  // the bytes were sniffed as at upload time, and nosniff keeps a browser from second-guessing it.
  app.get("/media/uploads/:file", (req: Request, res: Response) => {
    const file = String(req.params.file);
    if (!UPLOAD_FILE.test(file)) {
      badRequest(res, "Invalid file name");
      return;
    }
    res.sendFile(
      file,
      {
        root: uploadsRoot,
        dotfiles: "deny",
        cacheControl: false,
        headers: {
          "Content-Type": uploadMime(path.extname(file).slice(1))!,
          "X-Content-Type-Options": "nosniff",
          "Cache-Control": IMMUTABLE_CACHE,
        },
      },
      (err) => {
        if (!err || res.headersSent) return;
        res.status(404).json({ error: "not_found" });
      },
    );
  });

  app.get("/media/placeholder/:file", (req: Request, res: Response) => {
    const match = /^([a-z-]+)\.svg$/.exec(String(req.params.file));
    const kind = match?.[1] as PlaceholderKind | undefined;
    if (!kind || !(PLACEHOLDER_KINDS as readonly string[]).includes(kind)) {
      badRequest(res, "Unknown placeholder kind");
      return;
    }
    const fill = req.query.fill;
    if (typeof fill !== "string" || !HEX_COLOR.test(fill)) {
      badRequest(res, "fill must be a color like %23RRGGBB");
      return;
    }
    res
      .status(200)
      .set("Content-Type", "image/svg+xml; charset=utf-8")
      .set("Cache-Control", IMMUTABLE_CACHE)
      .send(template(kind).replaceAll("{{fill}}", fill));
  });
}
