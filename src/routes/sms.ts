/**
 * SMS requests (docs/sms.md).
 *  - The account owner (user token) adds a phone, confirms the texted code, and removes phones.
 *  - Sendblue posts every inbound text to /v1/sms/webhook with our webhook secret in a header.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { bearer, type Ctx } from "../context.js";
import { checkUserToken } from "../store/userTokens.js";
import { safeEqualHex, sha256Hex } from "../util/crypto.js";
import { normalizePhone } from "../sms/sendblue.js";
import type { Inbound, SmsService } from "../sms/service.js";

const Phone = z.object({ phone: z.string().min(7).max(32) });
const Confirm = Phone.extend({ code: z.string().regex(/^\s*\d{6}\s*$/) });

export async function smsRoutes(app: FastifyInstance, ctx: Ctx, sms: SmsService) {
  const auth = async (req: FastifyRequest, reply: FastifyReply) => {
    const t = bearer(req.headers.authorization);
    const u = t ? await checkUserToken(ctx.db, t) : null;
    if (!u) return reply.code(401).send({ error: "unauthorized", message: "Sign in again." });
    req.user = u;
  };

  app.register(async (r) => {
    r.addHook("preHandler", auth);
    r.get("/v1/sms", async (req) => ({
      available: sms.available,
      number: ctx.config.SENDBLUE_FROM_NUMBER ?? null,
      phones: (await sms.senders(req.user!.account_id)).map((s) => ({ phone: s.phone, verified: Boolean(s.verified_at), device_id: s.device_id })),
    }));
    r.post("/v1/sms/phones", async (req, reply) => {
      if (!sms.available) return reply.code(503).send({ error: "sms_not_ready", message: "Texting isn't set up on this server yet." });
      const b = Phone.safeParse(req.body);
      const phone = b.success ? normalizePhone(b.data.phone) : null;
      if (!phone) return reply.code(400).send({ error: "bad_request", message: "Enter a phone number with its country code." });
      const r2 = await sms.startVerify(req.user!.account_id, phone);
      if (r2 === "taken") return reply.code(409).send({ error: "taken", message: "That number is already confirmed on another account." });
      if (r2 === "rate_limited") return reply.code(429).send({ error: "rate_limited", message: "Too many codes. Wait a minute." });
      return reply.code(202).send({ phone, sent: true });
    });
    r.post("/v1/sms/phones/confirm", async (req, reply) => {
      const b = Confirm.safeParse(req.body);
      const phone = b.success ? normalizePhone(b.data.phone) : null;
      if (!b.success || !phone) return reply.code(400).send({ error: "bad_request", message: "Enter the 6-digit code." });
      const r2 = await sms.confirm(req.user!.account_id, phone, b.data.code);
      if (r2 === "ok") return { phone, verified: true };
      return reply.code(400).send({ error: r2 === "wrong" ? "wrong_code" : "code_expired", message: r2 === "wrong" ? "That code isn't right." : "That code expired. Ask for a new one." });
    });
    r.delete<{ Params: { phone: string } }>("/v1/sms/phones/:phone", async (req, reply) => {
      const phone = normalizePhone(decodeURIComponent(req.params.phone));
      if (!phone || !(await sms.remove(req.user!.account_id, phone))) return reply.code(404).send({ error: "not_found" });
      return { ok: true };
    });
  });

  // Sendblue's receive webhook. Answer at once: Sendblue retries on anything but 2xx, and the
  // message id makes a retry harmless.
  const want = ctx.config.SENDBLUE_WEBHOOK_SECRET ? sha256Hex(ctx.config.SENDBLUE_WEBHOOK_SECRET) : "";
  app.post("/v1/sms/webhook", async (req, reply) => {
    if (!want) return reply.code(404).send({ error: "not_found" });
    const given = String(req.headers["x-webhook-secret"] ?? req.headers["sb-signing-secret"] ?? "");
    if (!given || !safeEqualHex(sha256Hex(given), want)) return reply.code(401).send({ error: "unauthorized" });
    const m = (req.body ?? {}) as Inbound;
    void sms.handle(m).catch((e) => ctx.log.error({ err: (e as Error).message }, "SMS handling failed"));
    return { ok: true };
  });
}
