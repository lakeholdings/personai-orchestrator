import type { FastifyBaseLogger } from "fastify";
import type { Config } from "./config.js";
import type { Db } from "./db/pool.js";
import type { RelayHub } from "./relay/hub.js";
import type { Meter } from "./metering/meter.js";
import type { RateLimiter } from "./metering/rateLimit.js";
import type { ReplitClient } from "./replit/client.js";

export interface Ctx {
  config: Config;
  db: Db;
  hub: RelayHub;
  meter: Meter;
  limiter: RateLimiter;
  replit: ReplitClient;
  log: FastifyBaseLogger;
}

export function bearer(h: string | undefined): string | null {
  if (!h) return null;
  const m = /^Bearer\s+(.+)$/i.exec(h.trim());
  return m?.[1]?.trim() || null;
}
