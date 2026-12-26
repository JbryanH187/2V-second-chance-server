import type { NextFunction, Request, Response } from "express";
import jwt from "jsonwebtoken";
import { config } from "../config.ts";

export type Role = "admin" | "user";

export interface AuthUser {
  id: string;
  role: Role;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      /** Set by requireAuth from the verified JWT claims. Never from the request body. */
      user?: AuthUser;
    }
  }
}

const TOKEN_TTL_SECONDS = 8 * 3600;

export function signToken(user: AuthUser): string {
  return jwt.sign({ role: user.role }, config.jwtSecret, {
    algorithm: "HS256",
    subject: user.id,
    expiresIn: TOKEN_TTL_SECONDS,
  });
}

function parseBearer(header: string | undefined): string | null {
  if (!header) return null;
  const match = /^Bearer ([^\s]+)$/.exec(header);
  return match?.[1] ?? null;
}

export function verifyToken(token: string): AuthUser | null {
  try {
    // Pin the algorithm so "none" and key-confusion tokens are rejected.
    const payload = jwt.verify(token, config.jwtSecret, { algorithms: ["HS256"] });
    if (typeof payload === "string") return null;
    const { sub, role } = payload;
    if (typeof sub !== "string" || (role !== "admin" && role !== "user")) return null;
    // A token must expire, and not later than our own issuing policy allows.
    const { exp } = payload;
    const now = Math.floor(Date.now() / 1000);
    if (typeof exp !== "number" || exp > now + TOKEN_TTL_SECONDS) return null;
    return { id: sub, role };
  } catch {
    return null;
  }
}

export function requireAuth(req: Request, res: Response, next: NextFunction): void {
  const token = parseBearer(req.header("authorization"));
  const user = token ? verifyToken(token) : null;
  if (!user) {
    res.status(401).json({ error: "unauthorized" });
    return;
  }
  req.user = user;
  next();
}

/** Must run after requireAuth. */
export function requireRole(role: Role) {
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!req.user) {
      res.status(401).json({ error: "unauthorized" });
      return;
    }
    if (req.user.role !== role) {
      res.status(403).json({ error: "forbidden" });
      return;
    }
    next();
  };
}
