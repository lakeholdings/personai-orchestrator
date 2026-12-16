import Fastify, { type FastifyBaseLogger, type FastifyInstance } from "fastify";
import websocket from "@fastify/websocket";
import { TalkService } from "./talk/service.js";
import { talkRoutes } from "./routes/talk.js";
import { profileRoutes } from "./routes/profile.js";
import { remoteRoutes } from "./routes/remote.js";
import { pushRoutes } from "./routes/push.js";
import { orgRoutes } from "./routes/orgs.js";
import { ssoRoutes } from "./routes/sso.js";
import { fleetPageRoutes } from "./routes/fleetPage.js";
import { smsRoutes } from "./routes/sms.js";
import { SmsService } from "./sms/service.js";
import { SendblueSender, type SmsSender } from "./sms/sendblue.js";
import type { Computer } from "./agent/computer.js";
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
import { oauthRoutes } from "./oauth/routes.js";
import { taskRoutes } from "./routes/tasks.js";
import { adminDiagRoutes } from "./routes/adminDiag.js";
import { approvalRoutes } from "./routes/approvals.js";
import { agentFromConfig } from "./agent/index.js";
import { FREE_TIER } from "./store/accounts.js";
import type { AgentService } from "./agent/runner.js";

/** Builds the HTTP app. `ctx.log` is replaced by the app's own logger. */
export async function buildApp(
  ctx: Omit<Ctx, "log">,
  opts: { logger?: FastifyBaseLogger; agent?: (ctx: Ctx) => AgentService; talkComputer?: (accountId: string, deviceId: string) => Computer; smsSender?: SmsSender } = {},
): Promise<{ app: FastifyInstance; ctx: Ctx; agent: AgentService; talk: TalkService; sms: SmsService }> {
  // The logger (main.ts) redacts authorization headers and signatures: secrets never reach logs.
  // Test servers also accept the key inside the MCP address (/mcp/k/<key>) for AI apps that
  // can't send a header. The key moves into the Authorization header before anything else runs.
  const keyInUrl = ctx.config.TEST_MODE;
  const rewriteUrl = (req: { url?: string; headers: Record<string, string | string[] | undefined> }) => {
    const url = req.url ?? "/";
    if (!keyInUrl || !url.startsWith("/mcp/k/")) return url;
    const m = /^\/mcp\/k\/(pai_[A-Za-z0-9]{10,100})(\?.*)?$/.exec(url);
    if (!m) return "/mcp/k/invalid";
    req.headers.authorization = `Bearer ${m[1]}`;
    return `/mcp${m[2] ?? ""}`;
  };
  const base = { trustProxy: true, bodyLimit: 1024 * 1024, rewriteUrl };
  const app = (opts.logger
    ? Fastify({ ...base, loggerInstance: opts.logger })
    : Fastify({ ...base, logger: false })) as unknown as FastifyInstance;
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
  const smsSender = opts.smsSender ?? new SendblueSender(full.config);
  await app.register(async (a) => internalRoutes(a, full, smsSender));
  await app.register(async (a) => userRoutes(a, full));
  await app.register(async (a) => relayRoutes(a, full));
  await app.register(async (a) => releaseRoutes(a, full));
  await app.register(async (a) => oauthRoutes(a, full));
  FREE_TIER.computers = full.config.FREE_COMPUTERS;
  FREE_TIER.tasks = full.config.FREE_CONCURRENT_TASKS;
  const agent = (opts.agent ?? agentFromConfig)(full);
  await app.register(async (a) => mcpRoutes(a, full, agent.moderator));
  agent.startHousekeeping?.();
  app.addHook("onClose", async () => agent.stopHousekeeping?.());
  await app.register(async (a) => taskRoutes(a, full, agent));
  await app.register(async (a) => testConsoleRoutes(a, full, agent));
  await app.register(async (a) => adminDiagRoutes(a, full, agent));
  await app.register(async (a) => approvalRoutes(a, full));
  const talk = new TalkService(full, agent.router, agent, opts.talkComputer);
  await app.register(async (a) => talkRoutes(a, full, talk));
  await app.register(async (a) => profileRoutes(a, full));
  await app.register(async (a) => remoteRoutes(a, full));
  await app.register(async (a) => pushRoutes(a, full));
  await app.register(async (a) => orgRoutes(a, full));
  await app.register(async (a) => ssoRoutes(a, full));
  await app.register(async (a) => fleetPageRoutes(a, full));
  const sms = new SmsService(full, agent, smsSender);
  await app.register(async (a) => smsRoutes(a, full, sms));

  app.setErrorHandler((err: Error & { statusCode?: number }, req, reply) => {
    const status = err.statusCode && err.statusCode >= 400 ? err.statusCode : 500;
    if (status >= 500) req.log.error({ err }, "request failed");
    reply.code(status).send({ error: status >= 500 ? "internal" : "bad_request", message: status >= 500 ? "Something went wrong." : err.message });
  });

  return { app, ctx: full, agent, talk, sms };
}
