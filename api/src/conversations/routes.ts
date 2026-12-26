import { Router, type NextFunction, type Request, type RequestHandler, type Response } from "express";
import type { DataSource } from "typeorm";
import { z } from "zod";
import { requireAuth } from "../auth/middleware.ts";
import { fromZod, notFound, sendResult, validationError, forbidden, type HttpResult } from "../http/errors.ts";
import { idempotencyKeyOr400, isUuid, runMutation } from "../http/idempotency.ts";
import { noNul } from "../http/validation.ts";
import {
  acceptMeeting,
  conversationView,
  findParticipating,
  listConversations,
  postMessage,
  proposeMeeting,
  readMeetings,
  readMessages,
  type MessageOutcome,
} from "./repository.ts";

const messageSchema = z.object({ body: noNul(z.string().trim().min(1).max(500)) });
const meetingSchema = z.object({
  place: noNul(z.string().trim().min(3).max(80)),
  // An ISO instant with an offset; the range (future, at most 7 days) is judged on the database clock.
  at: z.iso.datetime({ offset: true }),
});
// bigint ids: digits only and short enough for int8.
const MESSAGE_ID = /^\d{1,18}$/;

type AsyncHandler = (req: Request, res: Response) => Promise<void>;
const wrap =
  (fn: AsyncHandler) =>
  (req: Request, res: Response, next: NextFunction): void => {
    fn(req, res).catch(next);
  };

/** Maps the repository's outcome to the HTTP result; `ok` is the status of a success. */
function outcomeResult(out: MessageOutcome, ok: 200 | 201): HttpResult {
  if (out.ok) return { status: ok, body: out.message };
  if ("invalid" in out) return validationError([out.invalid]);
  switch (out.denied) {
    case "not_found":
      return notFound();
    case "forbidden":
      return forbidden();
    case "closed":
      return { status: 409, body: { error: "conversation_closed" } };
    case "not_pending":
      return { status: 409, body: { error: "meeting_not_pending" } };
  }
}

/** Chat between the buyer and the seller of a reservation. Anyone else (the admin too) gets 404. */
export interface ConversationsRouterOptions {
  /** Per-user limits on messages and on meeting proposals (S5). They run after requireAuth. */
  messageLimit: RequestHandler;
  proposalLimit: RequestHandler;
}

export function createConversationsRouter(dataSource: DataSource, limits: ConversationsRouterOptions): Router {
  const router = Router();
  /** Who is asking comes before what they ask: an outsider gets 404 even for a malformed request. */
  const participating = async (id: string, me: string) =>
    isUuid(id) ? findParticipating(dataSource.manager, id, me) : null;

  router.get(
    "/me/conversations",
    requireAuth,
    wrap(async (req, res) => {
      res.status(200).json(await listConversations(dataSource, req.user!.id));
    }),
  );

  router.get(
    "/conversations/:id",
    requireAuth,
    wrap(async (req, res) => {
      const id = String(req.params.id);
      const me = req.user!.id;
      const conversation = await participating(id, me);
      if (!conversation) return sendResult(res, notFound());
      const after = req.query.after;
      if (after !== undefined && !(typeof after === "string" && MESSAGE_ID.test(after))) {
        return sendResult(res, validationError([{ path: "after", message: "Must be a message id" }]));
      }
      const messages = await readMessages(dataSource, conversation, me, after ?? "0");
      // Built after the read so `unread` already counts what was just marked as read.
      const [view, meetings] = await Promise.all([
        conversationView(dataSource.manager, id, me),
        readMeetings(dataSource.manager, id, me),
      ]);
      res.status(200).json({ conversation: view, messages, meetings });
    }),
  );

  router.post(
    "/conversations/:id/messages",
    requireAuth,
    limits.messageLimit,
    wrap(async (req, res) => {
      const id = String(req.params.id);
      if (!(await participating(id, req.user!.id))) return sendResult(res, notFound());
      const key = idempotencyKeyOr400(req, res);
      if (key === undefined) return;
      const parsed = messageSchema.safeParse(req.body ?? {});
      if (!parsed.success) return sendResult(res, fromZod(parsed.error));
      await runMutation(dataSource, req, res, key, async (m) =>
        outcomeResult(await postMessage(m, id, req.user!.id, parsed.data.body), 201),
      );
    }),
  );

  router.post(
    "/conversations/:id/meetings",
    requireAuth,
    limits.proposalLimit,
    wrap(async (req, res) => {
      const id = String(req.params.id);
      if (!(await participating(id, req.user!.id))) return sendResult(res, notFound());
      const key = idempotencyKeyOr400(req, res);
      if (key === undefined) return;
      const parsed = meetingSchema.safeParse(req.body ?? {});
      if (!parsed.success) return sendResult(res, fromZod(parsed.error));
      await runMutation(dataSource, req, res, key, async (m) =>
        outcomeResult(await proposeMeeting(m, id, req.user!.id, parsed.data.place, new Date(parsed.data.at)), 201),
      );
    }),
  );

  router.post(
    "/conversations/:id/meetings/:messageId/accept",
    requireAuth,
    wrap(async (req, res) => {
      const id = String(req.params.id);
      const messageId = String(req.params.messageId);
      if (!(await participating(id, req.user!.id)) || !MESSAGE_ID.test(messageId)) return sendResult(res, notFound());
      const key = idempotencyKeyOr400(req, res);
      if (key === undefined) return;
      await runMutation(dataSource, req, res, key, async (m) =>
        outcomeResult(await acceptMeeting(m, id, messageId, req.user!.id), 200),
      );
    }),
  );

  return router;
}
