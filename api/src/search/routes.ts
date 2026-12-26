import { Router, type NextFunction, type Request, type Response } from "express";
import type { DataSource } from "typeorm";
import { fromZod, sendResult, validationError } from "../http/errors.ts";
import { z } from "zod";
import { CATEGORIES } from "../items/schemas.ts";
import { decodeSearchCursor, parseSearchQuery } from "./query.ts";
import { listBrands, listFeatured, searchItems } from "./repository.ts";

type AsyncHandler = (req: Request, res: Response) => Promise<void>;
const wrap =
  (fn: AsyncHandler) =>
  (req: Request, res: Response, next: NextFunction): void => {
    fn(req, res).catch(next);
  };

/** Public catalog (no auth): GET /api/items, GET /api/featured and GET /api/facets/brands. */
export function createSearchRouter(dataSource: DataSource): Router {
  const router = Router();

  router.get(
    "/items",
    wrap(async (req, res) => {
      const parsed = parseSearchQuery(req.query);
      if (!parsed.ok) return sendResult(res, validationError(parsed.details));
      const { filters } = parsed;
      let cursor = null;
      if (filters.cursor !== null) {
        const decoded = decodeSearchCursor(filters.cursor, { sort: filters.sort, q: filters.q });
        if (!decoded.ok) {
          return sendResult(res, validationError([{ path: "cursor", message: decoded.message }]));
        }
        cursor = decoded.cursor;
      }
      res.status(200).json(await searchItems(dataSource, filters, cursor));
    }),
  );

  router.get(
    "/featured",
    wrap(async (_req, res) => {
      res.status(200).json(await listFeatured(dataSource));
    }),
  );

  const brandsQuery = z.object({ category: z.string().optional() });
  router.get(
    "/facets/brands",
    wrap(async (req, res) => {
      const raw = brandsQuery.safeParse({
        category: Array.isArray(req.query.category)
          ? req.query.category.join(",")
          : req.query.category,
      });
      if (!raw.success) return sendResult(res, fromZod(raw.error));
      const categories = (raw.data.category ?? "")
        .split(",")
        .map((c) => c.trim())
        .filter((c) => c !== "");
      const bad = categories.filter((c) => !(CATEGORIES as readonly string[]).includes(c));
      if (bad.length > 0) {
        return sendResult(
          res,
          validationError([{ path: "category", message: `Must be one of: ${CATEGORIES.join(", ")}` }]),
        );
      }
      res.status(200).json({ brands: await listBrands(dataSource, [...new Set(categories)]) });
    }),
  );

  return router;
}
