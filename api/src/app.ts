import path from "node:path";
import express from "express";
import type { NextFunction, Request, Response } from "express";
import type { DataSource } from "typeorm";
import { createAuthRouter } from "./auth/routes.ts";
import { createConversationsRouter } from "./conversations/routes.ts";
import { reservationTtlMs } from "./events/config.ts";
import { createRateLimiters, rateLimitsFromEnv, trustProxyFromEnv, type RateLimitsConfig } from "./http/rate-limits.ts";
import { createItemsRouter } from "./items/routes.ts";
import { mountMedia } from "./media.ts";
import { createSearchRouter } from "./search/routes.ts";
import { createUploadsRouter } from "./uploads.ts";

export interface AppOptions {
  /** Photos, placeholders and uploads live here. Default: ASSETS_DIR, or assets/ next to api/. */
  assetsDir?: string;
  /** How long a reservation holds without an accepted meeting. Default: RESERVATION_TTL_MS (15 min). */
  reservationTtlMs?: number;
  /** Request limits (S5). Default: the RATE_*_MAX variables, or the generous built-in ones. */
  rateLimits?: Partial<RateLimitsConfig>;
  /** Own proxies in front of the API, counted from the socket; false trusts none. Default: TRUST_PROXY. */
  trustProxy?: number | false;
}

export function createApp(dataSource: DataSource, options: AppOptions = {}) {
  const assetsDir =
    options.assetsDir ?? process.env.ASSETS_DIR ?? path.resolve(import.meta.dirname, "../../assets");
  const ttlMs = options.reservationTtlMs ?? reservationTtlMs();
  const limiters = createRateLimiters({ ...rateLimitsFromEnv(), ...options.rateLimits });
  const app = express();
  // Off unless asked: the client address is the socket's, and X-Forwarded-For is only read from proxies we own.
  app.set("trust proxy", options.trustProxy ?? trustProxyFromEnv());
  // Before the JSON parser: an upload is the raw image, and the parser would read (or reject)
  // it according to a header the client controls.
  app.use("/api", createUploadsRouter(assetsDir, limiters.uploads));
  app.use(express.json());

  app.get("/api/health", async (_req, res) => {
    try {
      // Raw on purpose: a connectivity probe with nothing to map.
      await dataSource.query("SELECT 1");
      res.status(200).json({ status: "ok", db: "up" });
    } catch {
      res.status(503).json({ status: "degraded", db: "down" });
    }
  });

  app.use("/api/auth", createAuthRouter(dataSource, limiters.login));
  // Public catalog search first: GET /api/items is served here, items/routes keeps /items/:id etc.
  app.use("/api", createSearchRouter(dataSource));
  app.use("/api", createItemsRouter(dataSource, { assetsDir, reservationTtlMs: ttlMs, createLimit: limiters.listings }));
  app.use("/api", createConversationsRouter(dataSource, { messageLimit: limiters.messages, proposalLimit: limiters.proposals }));

  // Photos, placeholders and uploads. In the image, assets/ sits next to api/ (/app/assets).
  mountMedia(app, assetsDir);

  app.use((_req, res) => {
    res.status(404).json({ error: "not_found" });
  });

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    // body-parser failures (malformed JSON, payload too large) carry a 4xx status.
    const status = (err as { status?: number }).status;
    if (status === 400 && (err as { type?: string }).type === "entity.parse.failed") {
      res.status(400).json({
        error: "validation_error",
        details: [{ path: "", message: "Malformed JSON body" }],
      });
      return;
    }
    if (typeof status === "number" && status >= 400 && status < 500) {
      res.status(status).json({ error: "bad_request" });
      return;
    }
    console.error(err);
    res.status(500).json({ error: "internal_error" });
  });

  return app;
}
