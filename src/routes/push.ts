/**
 * Phone notifications (docs/push.md), for the signed-in person's own browsers:
 *
 *   GET    /v1/push/key             the server's VAPID public key (applicationServerKey)
 *   POST   /v1/push/subscriptions   { endpoint, keys: { p256dh, auth }, label? }  turn them on here
 *   DELETE /v1/push/subscriptions   { endpoint }                                 turn them off here
 *   GET    /v1/push/subscriptions?endpoint=  is this browser on?
 *   POST   /v1/push/test            send a test notification to this account's browsers
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { bearer, type Ctx } from "../context.js";
import { checkUserToken } from "../store/userTokens.js";
import { addSubscription, endpointOk, notifyAccount, removeSubscription, subscriptionsFor, vapid } from "../push/notify.js";

const b64u = z.string().regex(/^[A-Za-z0-9_-]+={0,2}$/);
const Sub = z.object({
  endpoint: z.string().url().max(2000),
  keys: z.object({ p256dh: b64u.min(80).max(120), auth: b64u.min(16).max(64) }),
  label: z.string().max(80).optional().nullable(),
});

export async function pushRoutes(app: FastifyInstance, ctx: Ctx) {
  app.get("/v1/push/key", async () => {
    const v = vapid(ctx.config);
    return v ? { enabled: true, public_key: v.publicKey.toString("base64url") } : { enabled: false, public_key: null };
  });

  const auth = async (req: FastifyRequest, reply: FastifyReply) => {
    const t = bearer(req.headers.authorization);
    const u = t ? await checkUserToken(ctx.db, t) : null;
    if (!u) return reply.code(401).send({ error: "unauthorized", message: "Sign in again." });
    req.user = u;
  };

  app.register(async (r) => {
    r.addHook("preHandler", auth);

    r.post("/v1/push/subscriptions", async (req, reply) => {
      if (!vapid(ctx.config)) return reply.code(503).send({ error: "not_configured", message: "Notifications aren't set up on this server." });
      const b = Sub.safeParse(req.body);
      if (!b.success) return reply.code(400).send({ error: "bad_request", message: "That isn't a browser push subscription." });
      if (!endpointOk(ctx.config, b.data.endpoint)) return reply.code(400).send({ error: "bad_endpoint", message: "That push service isn't supported." });
      const p256dh = Buffer.from(b.data.keys.p256dh, "base64url");
      if (p256dh.length !== 65 || p256dh[0] !== 4) return reply.code(400).send({ error: "bad_request", message: "That isn't a browser push key." });
      const row = await addSubscription(ctx, req.user!.account_id, {
        endpoint: b.data.endpoint, p256dh: p256dh.toString("base64url"), auth: Buffer.from(b.data.keys.auth, "base64url").toString("base64url"),
        label: b.data.label ?? (req.headers["user-agent"] ? label(String(req.headers["user-agent"])) : null),
        can_approve: req.user!.scopes.includes("approve") || req.user!.scopes.includes("owner"),
      });
      return reply.code(201).send({ id: row.id, on: true });
    });

    r.get<{ Querystring: { endpoint?: string } }>("/v1/push/subscriptions", async (req) => {
      const subs = await subscriptionsFor(ctx, req.user!.account_id);
      return {
        on: req.query.endpoint ? subs.some((s) => s.endpoint === req.query.endpoint) : subs.length > 0,
        subscriptions: subs.map((s) => ({ id: s.id, label: s.label, created_at: s.created_at.toISOString(), last_ok_at: s.last_ok_at?.toISOString() ?? null })),
      };
    });

    r.delete("/v1/push/subscriptions", async (req, reply) => {
      const endpoint = (req.body as { endpoint?: unknown } | null)?.endpoint;
      if (typeof endpoint !== "string") return reply.code(400).send({ error: "bad_request" });
      return { ok: true, removed: await removeSubscription(ctx, req.user!.account_id, endpoint) };
    });

    r.post("/v1/push/test", async (req) => {
      const r2 = await notifyAccount(ctx, req.user!.account_id, {
        title: "person.ai notifications are on",
        body: "You'll hear from person.ai here when an AI needs your OK or a task finishes.",
        url: "/remote",
        tag: "test",
      });
      return r2;
    });
  });
}

/** "iPhone", "Android", "Windows"...: enough to tell your browsers apart. */
function label(ua: string): string {
  const os = /iPhone/.test(ua) ? "iPhone" : /iPad/.test(ua) ? "iPad" : /Android/.test(ua) ? "Android" : /Windows/.test(ua) ? "Windows" : /Mac OS X/.test(ua) ? "Mac" : "Browser";
  const br = /Edg\//.test(ua) ? "Edge" : /Firefox\//.test(ua) ? "Firefox" : /Chrome\//.test(ua) ? "Chrome" : /Safari\//.test(ua) ? "Safari" : "";
  return br ? `${os}, ${br}` : os;
}
