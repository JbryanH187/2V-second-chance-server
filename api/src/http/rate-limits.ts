import type { Request, RequestHandler, Response } from "express";
import { rateLimit } from "express-rate-limit";

// Request limits (S5). One API process, so the in-memory store of express-rate-limit is the right
// one: a counter only has to be shared by the requests of this process, and a restart forgetting
// the counts is harmless. With more than one instance behind a balancer each would count apart and
// a shared store (Redis) would be needed: see the ADR.
//
// Generous on purpose: a demo is tried by several people behind one address. The maximum of each
// limit is configurable; its window is fixed.

export interface RateLimit {
  max: number;
  windowMs: number;
}

export interface RateLimitsConfig {
  /** Failed logins, per IP. Successful ones are not counted. */
  login: RateLimit;
  /** Photo uploads, per user. */
  uploads: RateLimit;
  /** Chat messages, per user. */
  messages: RateLimit;
  /** Meeting proposals, per user. */
  proposals: RateLimit;
  /** New listings, per user. */
  listings: RateLimit;
}

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

export const DEFAULT_RATE_LIMITS: RateLimitsConfig = {
  login: { max: 30, windowMs: 15 * MINUTE },
  uploads: { max: 40, windowMs: HOUR },
  messages: { max: 60, windowMs: MINUTE },
  proposals: { max: 20, windowMs: 10 * MINUTE },
  listings: { max: 60, windowMs: HOUR },
};

const ENV_NAMES: Record<keyof RateLimitsConfig, string> = {
  login: "RATE_LOGIN_MAX",
  uploads: "RATE_UPLOADS_MAX",
  messages: "RATE_MESSAGES_MAX",
  proposals: "RATE_PROPOSALS_MAX",
  listings: "RATE_LISTINGS_MAX",
};

const INT4_MAX = 2_147_483_647;

export function rateLimitsFromEnv(env: NodeJS.ProcessEnv = process.env): RateLimitsConfig {
  const out = {} as RateLimitsConfig;
  for (const name of Object.keys(ENV_NAMES) as Array<keyof RateLimitsConfig>) {
    const raw = env[ENV_NAMES[name]];
    const fallback = DEFAULT_RATE_LIMITS[name];
    if (raw === undefined || raw === "") {
      out[name] = fallback;
      continue;
    }
    const max = Number(raw);
    if (!Number.isInteger(max) || max < 1 || max > INT4_MAX) {
      throw new Error(`${ENV_NAMES[name]} must be a positive integer (at most ${INT4_MAX}), got "${raw}"`);
    }
    out[name] = { ...fallback, max };
  }
  return out;
}

const MAX_PROXIES = 10;

/**
 * How many proxies of our own sit in front of the API (the number Express calls `trust proxy`).
 * Off by default: the address is then the socket's and X-Forwarded-For is ignored. A number means
 * that many hops are trusted, counted from the socket, so whatever a client writes at the start of
 * the header never becomes its address. `true` and subnet lists are refused on purpose: `true`
 * trusts the leftmost entry, which the client writes.
 */
export function trustProxyFromEnv(env: NodeJS.ProcessEnv = process.env): number | false {
  const raw = env.TRUST_PROXY;
  if (raw === undefined || raw === "") return false;
  const hops = Number(raw);
  if (!/^\d+$/.test(raw) || hops > MAX_PROXIES) {
    throw new Error(`TRUST_PROXY must be the number of your own proxies (0 to ${MAX_PROXIES}), got "${raw}"`);
  }
  return hops === 0 ? false : hops;
}

export interface RateLimiters {
  login: RequestHandler;
  uploads: RequestHandler;
  messages: RequestHandler;
  proposals: RequestHandler;
  listings: RequestHandler;
}

/** What is read and thrown away of a body nobody read, so the client can still read the 429 (see uploads.ts). */
const DRAIN_LIMIT_BYTES = 32 * 1024 * 1024;

const tooManyRequests = (req: Request, res: Response): void => {
  const answer = () => {
    if (!res.headersSent) res.status(429).json({ error: "too_many_requests" });
  };
  if (req.readableEnded || req.complete) return answer();
  // An upload is refused before its body is read. Answering while the client is still writing would
  // reset the connection under it before it saw the 429, so the body is drained first.
  let size = 0;
  req.on("data", (chunk: Buffer) => {
    size += chunk.length;
    if (size > DRAIN_LIMIT_BYTES) {
      req.removeAllListeners("data");
      answer();
    }
  });
  req.on("end", answer);
  req.on("error", answer);
  req.resume();
};

function limiter({ max, windowMs }: RateLimit, extra: Parameters<typeof rateLimit>[0] = {}): RequestHandler {
  return rateLimit({
    limit: max,
    windowMs,
    standardHeaders: true, // RateLimit-* and Retry-After on the 429
    legacyHeaders: false,
    handler: tooManyRequests,
    ...extra,
  });
}

/** Per user. Must run after requireAuth: the key is the authenticated user, never the address. */
const perUser = (config: RateLimit): RequestHandler =>
  limiter(config, { keyGenerator: (req) => req.user!.id });

export function createRateLimiters(config: RateLimitsConfig): RateLimiters {
  return {
    // Per IP, and only failed attempts count: people behind one address can all sign in.
    login: limiter(config.login, {
      skipSuccessfulRequests: true,
      // Without TRUST_PROXY a forwarded header is simply ignored (the key is the socket's address);
      // the library would log a warning for every such request.
      validate: { xForwardedForHeader: false },
    }),
    uploads: perUser(config.uploads),
    messages: perUser(config.messages),
    proposals: perUser(config.proposals),
    listings: perUser(config.listings),
  };
}
