import { Router, type Request, type RequestHandler, type Response, type NextFunction } from "express";
import type { DataSource } from "typeorm";
import { requireAuth } from "../auth/middleware.ts";
import {
  forbidden,
  fromZod,
  notFound,
  preconditionRequired,
  sendResult,
  validationError,
  type HttpResult,
} from "../http/errors.ts";
import { POINTS_INTO_UPLOADS, uploadExists } from "../uploads.ts";
import { idempotencyKeyOr400, isUuid, runMutation } from "../http/idempotency.ts";
import { optionalAuth } from "../http/optional-auth.ts";
import {
  cancelReservation,
  createItem,
  decodeCursor,
  deleteItem,
  findItemForViewer,
  listOwnItems,
  listReservations,
  reserveItem,
  sellItem,
  transitionItem,
  updateItem,
  type Denied,
} from "./repository.ts";
import {
  createItemSchema,
  listQuerySchema,
  patchItemSchema,
} from "./schemas.ts";

function denial(d: Denied): HttpResult {
  switch (d.kind) {
    case "not_found":
      return notFound();
    case "forbidden":
      return forbidden();
    case "paused_by_admin":
      return { status: 403, body: { error: "paused_by_admin" } };
    case "invalid_state":
      return { status: 409, body: { error: "invalid_state", status: d.status } };
    case "invalid_transition":
      return { status: 409, body: { error: "invalid_transition", from: d.from, to: d.to } };
    case "version_conflict":
      return { status: 409, body: { error: "version_conflict", currentVersion: d.currentVersion } };
  }
}

type AsyncHandler = (req: Request, res: Response) => Promise<void>;
const wrap =
  (fn: AsyncHandler) =>
  (req: Request, res: Response, next: NextFunction): void => {
    fn(req, res).catch(next);
  };

/** Parses `If-Match: 3` or `If-Match: "3"` (weak validators are not supported). */
function parseIfMatch(raw: string | undefined): number | null {
  const m = /^"?(\d{1,9})"?$/.exec((raw ?? "").trim());
  return m ? Number(m[1]) : null;
}

export interface ItemsRouterOptions {
  assetsDir: string;
  reservationTtlMs: number;
  /** Per-user limit on creating listings (S5). Runs after requireAuth. */
  createLimit: RequestHandler;
}

export function createItemsRouter(dataSource: DataSource, options: ItemsRouterOptions): Router {
  const router = Router();

  /** An `uploads/…` imagePath must name a file that exists; sends the 400 itself when it does not. */
  async function uploadedPhotoExistsOr400(res: Response, imagePath: string | null | undefined): Promise<boolean> {
    if (!imagePath || !POINTS_INTO_UPLOADS.test(imagePath) || (await uploadExists(options.assetsDir, imagePath))) {
      return true;
    }
    sendResult(res, validationError([{ path: "imagePath", message: "That upload does not exist" }]));
    return false;
  }

  router.post(
    "/items",
    requireAuth,
    options.createLimit,
    wrap(async (req, res) => {
      const key = idempotencyKeyOr400(req, res);
      if (key === undefined) return;
      const parsed = createItemSchema.safeParse(req.body ?? {});
      if (!parsed.success) return sendResult(res, fromZod(parsed.error));
      if (!(await uploadedPhotoExistsOr400(res, parsed.data.imagePath))) return;
      await runMutation(dataSource, req, res, key, async (m) => ({
        status: 201,
        body: await createItem(m, req.user!.id, parsed.data),
      }));
    }),
  );

  router.get(
    "/items/:id",
    optionalAuth,
    wrap(async (req, res) => {
      const id = String(req.params.id);
      const item = isUuid(id) ? await findItemForViewer(dataSource, id, req.user) : null;
      if (!item) return sendResult(res, notFound());
      res.status(200).json(item);
    }),
  );

  router.get(
    "/me/items",
    requireAuth,
    wrap(async (req, res) => {
      const query = listQuerySchema.safeParse(req.query);
      if (!query.success) return sendResult(res, fromZod(query.error));
      let cursor = null;
      if (query.data.cursor !== undefined) {
        cursor = decodeCursor(query.data.cursor);
        if (!cursor) {
          return sendResult(res, validationError([{ path: "cursor", message: "Invalid cursor" }]));
        }
      }
      res.status(200).json(await listOwnItems(dataSource, req.user!.id, query.data.limit, cursor));
    }),
  );

  router.patch(
    "/items/:id",
    requireAuth,
    wrap(async (req, res) => {
      const id = String(req.params.id);
      if (!isUuid(id)) return sendResult(res, notFound());
      const key = idempotencyKeyOr400(req, res);
      if (key === undefined) return;
      const ifMatchHeader = req.header("if-match");
      if (ifMatchHeader === undefined) return sendResult(res, preconditionRequired());
      const version = parseIfMatch(ifMatchHeader);
      if (version === null) {
        return sendResult(
          res,
          validationError([{ path: "If-Match", message: "Must be the integer item version" }]),
        );
      }
      const parsed = patchItemSchema.safeParse(req.body ?? {});
      if (!parsed.success) return sendResult(res, fromZod(parsed.error));
      if (!(await uploadedPhotoExistsOr400(res, parsed.data.imagePath))) return;
      await runMutation(dataSource, req, res, key, async (m) => {
        const out = await updateItem(m, id, req.user!, version, parsed.data);
        if (out.ok) return { status: 200, body: out.item };
        if ("invalid" in out) return validationError(out.invalid);
        return denial(out.denied);
      });
    }),
  );

  for (const action of ["publish", "pause"] as const) {
    router.post(
      `/items/:id/${action}`,
      requireAuth,
      wrap(async (req, res) => {
        const id = String(req.params.id);
        if (!isUuid(id)) return sendResult(res, notFound());
        await runMutation(dataSource, req, res, null, async (m) => {
          const out = await transitionItem(m, id, req.user!, action);
          return out.ok ? { status: 200, body: out.item } : denial(out.denied);
        });
      }),
    );
  }

  router.post(
    "/items/:id/reserve",
    requireAuth,
    wrap(async (req, res) => {
      const id = String(req.params.id);
      if (!isUuid(id)) return sendResult(res, notFound());
      await runMutation(dataSource, req, res, null, async (m) => {
        const out = await reserveItem(m, id, req.user!.id, options.reservationTtlMs);
        if (out.ok) return { status: 200, body: { ...out.item, conversationId: out.conversationId } };
        switch (out.denied.kind) {
          case "not_found":
            return notFound();
          case "own_item":
            return { status: 403, body: { error: "cannot_reserve_own_item" } };
          case "not_available":
            return { status: 409, body: { error: "not_available", status: out.denied.status } };
        }
      });
    }),
  );

  router.post(
    "/items/:id/cancel-reservation",
    requireAuth,
    wrap(async (req, res) => {
      const id = String(req.params.id);
      if (!isUuid(id)) return sendResult(res, notFound());
      await runMutation(dataSource, req, res, null, async (m) => {
        const out = await cancelReservation(m, id, req.user!);
        return out.ok ? { status: 200, body: out.item } : denial(out.denied);
      });
    }),
  );

  router.post(
    "/items/:id/sell",
    requireAuth,
    wrap(async (req, res) => {
      const id = String(req.params.id);
      if (!isUuid(id)) return sendResult(res, notFound());
      await runMutation(dataSource, req, res, null, async (m) => {
        const out = await sellItem(m, id, req.user!);
        return out.ok ? { status: 200, body: out.item } : denial(out.denied);
      });
    }),
  );

  router.get(
    "/me/reservations",
    requireAuth,
    wrap(async (req, res) => {
      res.status(200).json(await listReservations(dataSource, req.user!.id));
    }),
  );

  router.delete(
    "/items/:id",
    requireAuth,
    wrap(async (req, res) => {
      const id = String(req.params.id);
      if (!isUuid(id)) return sendResult(res, notFound());
      await runMutation(dataSource, req, res, null, async (m) => {
        const out = await deleteItem(m, id, req.user!);
        return out.ok ? { status: 204 } : denial(out.denied);
      });
    }),
  );

  return router;
}
