import { Redis } from "ioredis";
import { WebhookWorker } from "./store/orgEvents.js";
import pino from "pino";
import { loadConfig } from "./config.js";
import { migrate, openDb } from "./db/pool.js";
import { LocalBus, RedisBus, type Bus } from "./relay/bus.js";
import { RelayHub } from "./relay/hub.js";
import { Meter } from "./metering/meter.js";
import { MemoryRateLimiter, RedisRateLimiter, type RateLimiter } from "./metering/rateLimit.js";
import { HttpReplitClient, NoReplitClient, type ReplitClient } from "./replit/client.js";
import { buildApp } from "./server.js";
import { failOrphans } from "./agent/store.js";
import { endOrphanTalks } from "./talk/store.js";

const config = loadConfig();
const log = pino({
  level: config.LOG_LEVEL,
  redact: ["req.headers.authorization", "req.headers.cookie", "req.headers[\"x-pai-signature\"]"],
});

const db = await openDb(config.DATABASE_URL);
const applied = await migrate(db);
if (applied.length) log.info({ applied }, "database migrated");
// One copy of the server (no Redis): tasks it was running when it stopped can't continue.
if (!config.REDIS_URL) {
  const orphans = await failOrphans(db);
  if (orphans) log.warn({ orphans }, "marked tasks from before the restart as failed");
}
// Live Talk sessions are held in memory, so none survive a restart.
await endOrphanTalks(db);

let bus: Bus;
let limiter: RateLimiter;
if (config.REDIS_URL) {
  bus = RedisBus.connect(config.REDIS_URL);
  limiter = new RedisRateLimiter(new Redis(config.REDIS_URL));
} else {
  if (config.NODE_ENV === "production") throw new Error("REDIS_URL is required in production");
  bus = new LocalBus();
  limiter = new MemoryRateLimiter();
}

const replit: ReplitClient =
  config.REPLIT_INTERNAL_API_URL && config.INTERNAL_SECRET_ORCH_TO_REPLIT
    ? new HttpReplitClient(config.REPLIT_INTERNAL_API_URL, config.INTERNAL_SECRET_ORCH_TO_REPLIT)
    : new NoReplitClient();

const meter = new Meter(db, log);
const hub = new RelayHub(db, bus, config.INSTANCE_ID, log, {
  onJobEvent: (device, event) =>
    void replit
      .sendEvents([{ id: `evt_job_${Date.now()}_${device.id}`, type: "job_news", account_id: device.account_id, at: new Date().toISOString(), data: { device_id: device.id, event } }])
      .catch(() => {}),
});

const { app, talk } = await buildApp({ config, db, hub, meter, limiter, replit }, { logger: log });
await hub.start();
meter.start();
const webhooks = new WebhookWorker({ db, log, config });
webhooks.start();
await app.listen({ port: config.PORT, host: config.HOST });
log.info({ instance: config.INSTANCE_ID }, "orchestrator listening");

// Graceful drain: stop taking requests, tell computers to reconnect elsewhere, flush usage.
let stopping = false;
async function shutdown(signal: string) {
  if (stopping) return;
  stopping = true;
  log.info({ signal }, "shutting down");
  const force = setTimeout(() => process.exit(1), 25_000).unref();
  webhooks.stop();
  await talk.stopAll("server_restart").catch(() => {});
  await app.close().catch(() => {});
  await hub.stop();
  await meter.stop();
  await bus.close();
  await db.end();
  clearTimeout(force);
  process.exit(0);
}
process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));
