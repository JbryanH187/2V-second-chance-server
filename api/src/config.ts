// Runtime configuration. Dev defaults only; override through environment variables.
export const DEV_JWT_SECRET = "dev-only-secret";

export const config = {
  databaseUrl: process.env.DATABASE_URL ?? "postgres://relevo:relevo@localhost:5440/relevo",
  testDatabaseUrl:
    process.env.TEST_DATABASE_URL ?? "postgres://relevo:relevo@localhost:5440/relevo_test",
  // An empty JWT_SECRET counts as unset.
  jwtSecret: process.env.JWT_SECRET || DEV_JWT_SECRET,
  port: Number(process.env.PORT ?? 3000),
};

/**
 * Returns a startup warning when production runs with the public dev JWT secret, or null.
 * It only warns: the demo must start with `docker compose up` and no .env file (L8).
 */
export function jwtSecretWarning(env: NodeJS.ProcessEnv = process.env): string | null {
  if (env.NODE_ENV !== "production") return null;
  const secret = env.JWT_SECRET;
  if (secret && secret !== DEV_JWT_SECRET) return null;
  return "WARNING: JWT_SECRET is unset or equals the public development default while NODE_ENV=production. Tokens can be forged by anyone; set a private JWT_SECRET for any real deployment.";
}
