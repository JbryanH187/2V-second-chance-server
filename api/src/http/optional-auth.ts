import type { NextFunction, Request, Response } from "express";
import { verifyToken } from "../auth/middleware.ts";

/**
 * Sets req.user when a valid bearer token is present. A missing or invalid token
 * leaves the request anonymous: it never fails the request.
 */
export function optionalAuth(req: Request, _res: Response, next: NextFunction): void {
  const match = /^Bearer ([^\s]+)$/.exec(req.header("authorization") ?? "");
  const user = match?.[1] ? verifyToken(match[1]) : null;
  if (user) req.user = user;
  next();
}
