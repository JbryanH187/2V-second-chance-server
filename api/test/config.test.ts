import { describe, expect, it } from "vitest";
import { DEV_JWT_SECRET, jwtSecretWarning } from "../src/config.ts";

describe("jwtSecretWarning", () => {
  it("warns in production when JWT_SECRET is unset", () => {
    const w = jwtSecretWarning({ NODE_ENV: "production" });
    expect(w).toMatch(/^WARNING: /);
    expect(w).toContain("JWT_SECRET");
  });

  it("warns in production when JWT_SECRET equals the dev default", () => {
    expect(jwtSecretWarning({ NODE_ENV: "production", JWT_SECRET: DEV_JWT_SECRET })).toMatch(
      /^WARNING: /,
    );
  });

  it("warns in production when JWT_SECRET is empty", () => {
    expect(jwtSecretWarning({ NODE_ENV: "production", JWT_SECRET: "" })).toMatch(/^WARNING: /);
  });

  it("does not warn in production with a custom secret", () => {
    expect(jwtSecretWarning({ NODE_ENV: "production", JWT_SECRET: "a-real-secret-123" })).toBeNull();
  });

  it("does not warn outside production", () => {
    expect(jwtSecretWarning({})).toBeNull();
    expect(jwtSecretWarning({ NODE_ENV: "development" })).toBeNull();
    expect(jwtSecretWarning({ NODE_ENV: "test", JWT_SECRET: DEV_JWT_SECRET })).toBeNull();
  });
});
