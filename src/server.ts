import Fastify, { type FastifyBaseLogger, type FastifyInstance } from "fastify";
import websocket from "@fastify/websocket";
import cors from "@fastify/cors";
import { CONTRACT_VERSION } from "./contracts.js";
import type { Ctx } from "./context.js";
import { deviceRoutes } from "./routes/device.js";
import { internalRoutes } from "./routes/internal.js";
import { userRoutes } from "./routes/user.js";
import { relayRoutes } from "./routes/relay.js";
import { mcpRoutes } from "./mcp/gateway.js";
import { releaseRoutes } from "./routes/releases.js";
import { testConsoleRoutes } from "./routes/testConsole.js";

/** Builds the HTTP app. `ctx.log` is replaced by the app's own logger. */
export async function buildApp(ctx: Omit<Ctx, "log">, opts: { logger?: FastifyBaseLogger } = {}): Promise<{ app: FastifyInstance; ctx: Ctx }> {
  // The logger (main.ts) redacts authorization headers and signatures: secrets never reach logs.
  const app = (opts.logger
    ? Fastify({ loggerInstance: opts.logger, trustProxy: true, bodyLimit: 1024 * 1024 })
    : Fastify({ logger: false, trustProxy: true, bodyLimit: 1024 * 1024 })) as unknown as FastifyInstance;
  const full: Ctx = { ...ctx, log: app.log };

  // Keep the raw body: the internal API's signatures are over the exact bytes.
  app.addContentTypeParser("application/json", { parseAs: "string" }, (req, body, done) => {
    const raw = body as string;
    req.rawBody = raw;
    if (raw.length === 0) return done(null, undefined);
    try {
      done(null, JSON.parse(raw));
    } catch {
      const err = new Error("Body is not valid JSON") as Error & { statusCode: number };
      err.statusCode = 400;
      done(err, undefined);
    }
  });

  await app.register(cors, {
    origin: full.config.CORS_ORIGINS.split(",").map((s) => s.trim()).filter(Boolean),
    methods: ["GET", "POST", "PATCH", "DELETE"],
    allowedHeaders: ["authorization", "content-type"],
    maxAge: 600,
  });
  await app.register(websocket, { options: { maxPayload: 32 * 1024 * 1024 } });

  app.addHook("onSend", async (_req, reply) => {
    reply.header("x-personai-contract", CONTRACT_VERSION);
  });

  app.get("/healthz", async () => ({ ok: true }));
  app.get("/readyz", async (_req, reply) => {
    try {
      await full.db.query("select 1");
      return { ok: true, instance: full.hub.instance, computers_connected: full.hub.connectedCount };
    } catch {
      return reply.code(503).send({ ok: false });
    }
  });

  await app.register(async (a) => deviceRoutes(a, full));
  await app.register(async (a) => internalRoutes(a, full));
  await app.register(async (a) => userRoutes(a, full));
  await app.register(async (a) => relayRoutes(a, full));
  await app.register(async (a) => mcpRoutes(a, full));
  await app.register(async (a) => releaseRoutes(a, full));
  await app.register(async (a) => testConsoleRoutes(a, full));

  app.setErrorHandler((err: Error & { statusCode?: number }, req, reply) => {
    const status = err.statusCode && err.statusCode >= 400 ? err.statusCode : 500;
    if (status >= 500) req.log.error({ err }, "request failed");
    reply.code(status).send({ error: status >= 500 ? "internal" : "bad_request", message: status >= 500 ? "Something went wrong." : err.message });
  });

  return { app, ctx: full };
}
