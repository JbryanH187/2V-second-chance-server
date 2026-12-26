import bcrypt from "bcryptjs";
import { DataSource, type EntityManager } from "typeorm";
import { fileURLToPath } from "node:url";
import { createDataSource } from "./data-source.ts";
import { UserEntity } from "./entities.ts";

// Demo accounts (D7). Password equals the username: for seed/demo data only. The one exception is
// ADMIN_PASSWORD (S3): a deployment that is not a local demo gives `admin` its own password.
export const SEED_USERS = [
  { username: "admin", displayName: "Administración", role: "admin", city: "Ciudad de México" },
  { username: "vendedor", displayName: "Vendedor Demo", role: "user", city: "Guadalajara" },
  { username: "comprador", displayName: "Comprador Demo", role: "user", city: "Monterrey" },
  { username: "comprador2", displayName: "Comprador Dos", role: "user", city: "Puebla" },
] as const;

const BCRYPT_COST = 10;

/**
 * The password a seeded user gets: the username, except `admin` when ADMIN_PASSWORD is set (an empty
 * value counts as unset). Seeding again with another value, or none, updates the hash. The value is
 * never logged or put in an error message.
 */
function passwordFor(username: string, env: NodeJS.ProcessEnv): string {
  if (username !== "admin" || !env.ADMIN_PASSWORD) return username;
  // bcrypt only uses the first 72 bytes: a longer one would be silently cut short.
  if (Buffer.byteLength(env.ADMIN_PASSWORD, "utf8") > 72) throw new Error("ADMIN_PASSWORD must be at most 72 bytes");
  return env.ADMIN_PASSWORD;
}

/**
 * Idempotent upsert by (case-insensitive) username. Safe to run repeatedly.
 *
 * The conflict target is the expression index users_username_lower_uq ON users (lower(username)).
 * TypeORM quotes conflict targets as column names, which Postgres cannot match to an expression,
 * so escaping is disabled for this statement: every identifier in it is a constant from this
 * file and the values still travel as bind parameters.
 */
export async function seedUsers(
  source: DataSource | EntityManager,
  env: NodeJS.ProcessEnv = process.env,
): Promise<void> {
  const manager = source instanceof DataSource ? source.manager : source;
  for (const u of SEED_USERS) {
    await manager
      .createQueryBuilder()
      .insert()
      .into(UserEntity)
      .values({
        username: u.username,
        displayName: u.displayName,
        passwordHash: await bcrypt.hash(passwordFor(u.username, env), BCRYPT_COST),
        role: u.role,
        city: u.city,
      })
      .orUpdate(["display_name", "password_hash", "role", "city"], ["lower(username)"])
      .disableEscaping()
      .updateEntity(false)
      .execute();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const dataSource = createDataSource();
  await dataSource.initialize();
  try {
    await seedUsers(dataSource);
    console.log(`seed:users upserted ${SEED_USERS.length} users`);
  } finally {
    await dataSource.destroy();
  }
}
