import bcrypt from "bcryptjs";
import { Router, type RequestHandler } from "express";
import type { DataSource } from "typeorm";
import { z } from "zod";
import { UserEntity, type UserRecord } from "../db/entities.ts";
import { noNul } from "../http/validation.ts";
import { requireAuth, signToken } from "./middleware.ts";

const loginSchema = z.object({
  username: noNul(z.string().min(1).max(100)),
  // bcrypt only uses the first 72 bytes, so longer passwords are rejected, not truncated.
  password: noNul(z.string().min(1))
    .refine((p) => Buffer.byteLength(p, "utf8") <= 72, {
      message: "Password must be at most 72 bytes",
    }),
});

// Compared against when the username does not exist, so a miss costs the same bcrypt
// work as a wrong password (no user enumeration through response time).
const DUMMY_HASH = bcrypt.hashSync("relevo-dummy-password", 10);

function publicUser(row: UserRecord) {
  return { id: row.id, username: row.username, displayName: row.displayName, role: row.role };
}

export function createAuthRouter(dataSource: DataSource, loginLimit: RequestHandler): Router {
  const router = Router();

  router.post("/login", loginLimit, async (req, res, next) => {
    try {
      const parsed = loginSchema.safeParse(req.body);
      if (!parsed.success) {
        res.status(400).json({
          error: "validation_error",
          details: parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message })),
        });
        return;
      }
      const { username, password } = parsed.data;
      // passwordHash is select:false on the entity, so login asks for it explicitly. The
      // match is on lower(username), the expression the unique index users_username_lower_uq serves.
      const user = await dataSource
        .getRepository(UserEntity)
        .createQueryBuilder("u")
        .addSelect("u.passwordHash")
        .where("lower(u.username) = lower(:username)", { username })
        .getOne();
      const ok = await bcrypt.compare(password, user?.passwordHash ?? DUMMY_HASH);
      if (!user || !ok) {
        res.status(401).json({ error: "invalid_credentials" });
        return;
      }
      res.status(200).json({
        token: signToken({ id: user.id, role: user.role }),
        user: publicUser(user),
      });
    } catch (err) {
      next(err);
    }
  });

  router.get("/me", requireAuth, async (req, res, next) => {
    try {
      // The hash is never selected here (select:false): /me has no use for it.
      const user = await dataSource.getRepository(UserEntity).findOneBy({ id: req.user!.id });
      if (!user) {
        res.status(401).json({ error: "unauthorized" });
        return;
      }
      res.status(200).json(publicUser(user));
    } catch (err) {
      next(err);
    }
  });

  return router;
}
