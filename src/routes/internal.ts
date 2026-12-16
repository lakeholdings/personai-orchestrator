/**
 * The internal API Replit calls (docs/internal-api.md §1–3). Every request is HMAC-signed
 * and carries an idempotency key; nothing here ever returns a secret other than a user token.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import type { Ctx } from "../context.js";
import { sha256Hex } from "../util/crypto.js";
import { splitSecrets, verify } from "../util/signing.js";
import { getAccount, setEntitlements, subscriptionFor, upsertAccount } from "../store/accounts.js";
import { devicesForAccount, unlinkDevice } from "../store/devices.js";
import { mintUserToken, revokeSession } from "../store/userTokens.js";
import { createOrg, getOrg, membersOf, ownerCount, removeMember, roleIn, setMember, toWireMember } from "../store/orgs.js";

const OrgBody = z.object({
  name: z.string().trim().min(1).max(100),
  owner_account_id: z.string().min(1).max(100),
  /** Until entitlements are set for the organization's account. */
  computers_allowed: z.number().int().min(0).max(1_000_000).default(1),
});
const MemberBody = z.object({ role: z.enum(["owner", "admin", "member"]) });
import { CREDIT_REASONS, checkPhoneVerification, postCredits, startPhoneVerification } from "../billing.js";
import type { SmsSender } from "../sms/sendblue.js";

declare module "fastify" {
  interface FastifyRequest {
    rawBody?: string;
  }
}

const ts = z.string().datetime({ offset: true });

const AccountBody = z.object({
  email: z.string().email().max(320),
  display_name: z.string().max(200).nullish(),
  status: z.enum(["active", "suspended", "deleted"]).default("active"),
  stripe_customer_id: z.string().max(100).nullish(),
  created_at: ts.optional(),
  updated_at: ts.optional(),
});

const EntitlementsBody = z.object({
  source_event_at: ts,
  plan: z.string().max(100),
  status: z.enum(["trialing", "active", "past_due", "unpaid", "canceled", "none"]),
  current_period_start: ts.nullish(),
  current_period_end: ts.nullish(),
  grace_ends_at: ts.nullish(),
  cancel_at_period_end: z.boolean().default(false),
  computers_allowed: z.number().int().min(0).max(1_000_000),
  hosted_ai: z.record(z.string(), z.unknown()).default({}),
  byok_allowed: z.boolean().default(false),
  max_file_mb: z.number().int().min(1).max(512).default(512),
  /** Freemium: tasks at once across the account (free 1, Plus 3). */
  concurrent_tasks: z.number().int().min(1).max(1000).optional(),
  auto_refill: z
    .object({
      enabled: z.boolean(),
      amount_cents: z.number().int().min(0).max(1_000_000).optional(),
      when_below_credits: z.number().min(0).max(1_000_000).optional(),
      monthly_cap_cents: z.number().int().min(0).max(100_000_000).optional(),
    })
    .optional(),
});

const CreditBody = z
  .object({
    credit_id: z.string().min(1).max(200),
    amount_cents: z.number().int().min(-10_000_000).max(10_000_000),
    reason: z.enum(CREDIT_REASONS),
    stripe_payment_intent: z.string().max(200).nullish(),
    at: ts.nullish(),
  })
  .refine((b) => (b.reason === "refund" ? b.amount_cents < 0 : b.amount_cents > 0), {
    message: "amount_cents must be negative for a refund and positive otherwise",
  });

const UserTokenBody = z.object({
  account_id: z.string().min(1).max(100),
  session_id: z.string().min(1).max(200),
  scopes: z.array(z.enum(["owner", "approve"])).min(1).default(["owner"]),
  client: z.object({ ip: z.string().max(64).nullish(), user_agent: z.string().max(500).nullish() }).optional(),
});

const idOf = (req: FastifyRequest) => (req.params as { id: string }).id;

export async function internalRoutes(app: FastifyInstance, ctx: Ctx, sms: SmsSender | null = null) {
  const secrets = splitSecrets(ctx.config.INTERNAL_SECRET_REPLIT_TO_ORCH);

  const signed = async (req: FastifyRequest, reply: FastifyReply) => {
    const v = verify(
      secrets,
      { timestamp: req.headers["x-pai-timestamp"] as string, signature: req.headers["x-pai-signature"] as string },
      req.method,
      req.url,
      req.rawBody ?? "",
    );
    if (v !== "ok") return reply.code(401).send({ error: "unauthorized", message: `signature ${v}` });
  };

  /** Replays the first answer to an idempotency key; a different request with the same key is a 409. */
  const idempotent =
    (handler: (req: FastifyRequest, reply: FastifyReply) => Promise<{ status: number; body: unknown }>) =>
    async (req: FastifyRequest, reply: FastifyReply) => {
      const key = req.headers["x-pai-idempotency-key"];
      if (typeof key !== "string" || key.length < 8 || key.length > 200) {
        return reply.code(400).send({ error: "bad_request", message: "X-PAI-Idempotency-Key is required" });
      }
      const fp = sha256Hex(`${req.method} ${req.url} ${req.rawBody ?? ""}`);
      const prior = await ctx.db.query<{ fingerprint: string; status: number; body: unknown }>(
        "select fingerprint, status, body from idempotency where key = $1 and created_at > now() - interval '24 hours'",
        [key],
      );
      const p = prior.rows[0];
      if (p) {
        if (p.fingerprint !== fp) return reply.code(409).send({ error: "idempotency_conflict", message: "key reused for a different request" });
        return reply.code(p.status).header("x-pai-replayed", "true").send(p.body);
      }
      const out = await handler(req, reply);
      // User tokens are secrets: never store them for replay. A retry mints a fresh one.
      const storeBody = req.url.startsWith("/internal/v1/user-tokens") && out.status < 300 ? null : out.body;
      await ctx.db.query(
        "insert into idempotency (key, fingerprint, status, body) values ($1,$2,$3,$4) on conflict (key) do nothing",
        [key, fp, out.status, storeBody === null ? null : JSON.stringify(storeBody)],
      );
      return reply.code(out.status).send(out.body);
    };

  app.register(async (r) => {
    r.addHook("preHandler", signed);

    r.put<{ Params: { id: string } }>("/internal/v1/accounts/:id", idempotent(async (req) => {
      const b = AccountBody.safeParse(req.body);
      if (!b.success) return { status: 400, body: { error: "bad_request", message: b.error.issues[0]?.message } };
      await upsertAccount(ctx.db, {
        id: idOf(req), email: b.data.email, display_name: b.data.display_name ?? null,
        status: b.data.status, stripe_customer_id: b.data.stripe_customer_id ?? null,
      });
      if (b.data.status !== "active") await stateChangedForAccount(ctx, idOf(req));
      return { status: 200, body: { ok: true } };
    }));

    r.get<{ Params: { id: string } }>("/internal/v1/accounts/:id", async (req, reply) => {
      const a = await getAccount(ctx.db, idOf(req));
      if (!a) return reply.code(404).send({ error: "not_found" });
      const devices = await devicesForAccount(ctx.db, a.id);
      return {
        account: a,
        subscription: await subscriptionFor(ctx.db, a.id),
        devices: devices.map((d) => ({ id: d.id, name: d.name, last_seen_at: d.last_seen_at })),
      };
    });

    r.put<{ Params: { id: string } }>("/internal/v1/accounts/:id/entitlements", idempotent(async (req) => {
      const b = EntitlementsBody.safeParse(req.body);
      if (!b.success) return { status: 400, body: { error: "bad_request", message: b.error.issues[0]?.message } };
      if (!(await getAccount(ctx.db, idOf(req)))) return { status: 404, body: { error: "unknown_account" } };
      const applied = await setEntitlements(ctx.db, idOf(req), {
        ...b.data,
        current_period_start: b.data.current_period_start ?? null,
        current_period_end: b.data.current_period_end ?? null,
        grace_ends_at: b.data.grace_ends_at ?? null,
      });
      if (applied) await stateChangedForAccount(ctx, idOf(req));
      return { status: 200, body: { ok: true, applied } };
    }));

    // Credits the website sold or granted (internal-api.md §2). 1 credit = 1 cent. credit_id counts once.
    r.post<{ Params: { id: string } }>("/internal/v1/accounts/:id/credits", idempotent(async (req) => {
      const b = CreditBody.safeParse(req.body);
      if (!b.success) return { status: 400, body: { error: "bad_request", message: b.error.issues[0]?.message } };
      if (!(await getAccount(ctx.db, idOf(req)))) return { status: 404, body: { error: "unknown_account" } };
      const { applied, balance } = await postCredits(ctx.db, {
        account_id: idOf(req), credit_id: b.data.credit_id, credits: b.data.amount_cents, reason: b.data.reason, at: b.data.at,
      });
      return { status: 200, body: { ok: true, applied, balance_cents: Math.floor(balance * 100) / 100 } };
    }));

    // Phone verification for the welcome bonus: the website collects the number, we text the code.
    r.post<{ Params: { id: string } }>("/internal/v1/accounts/:id/phone/start", idempotent(async (req) => {
      const b = z.object({ phone: z.string().min(5).max(30) }).safeParse(req.body);
      if (!b.success) return { status: 400, body: { error: "bad_request", message: b.error.issues[0]?.message } };
      if (!(await getAccount(ctx.db, idOf(req)))) return { status: 404, body: { error: "unknown_account" } };
      const s = await startPhoneVerification(ctx, idOf(req), b.data.phone, sms);
      if (!s.ok) return { status: s.status, body: { error: s.error, message: s.message } };
      return { status: 200, body: { ok: true, phone: s.phone, ...(s.test_code ? { test_code: s.test_code } : {}) } };
    }));

    r.post<{ Params: { id: string } }>("/internal/v1/accounts/:id/phone/verify", idempotent(async (req) => {
      const b = z.object({ phone: z.string().min(5).max(30), code: z.string().min(4).max(10) }).safeParse(req.body);
      if (!b.success) return { status: 400, body: { error: "bad_request", message: b.error.issues[0]?.message } };
      if (!(await getAccount(ctx.db, idOf(req)))) return { status: 404, body: { error: "unknown_account" } };
      const c = await checkPhoneVerification(ctx, idOf(req), b.data.phone, b.data.code);
      if (!c.ok) return { status: c.status, body: { error: c.error, message: c.message } };
      return { status: 200, body: { ok: true, phone: c.phone, welcome_granted: c.welcome_granted, balance_cents: Math.floor(c.balance * 100) / 100 } };
    }));

    r.delete<{ Params: { id: string } }>("/internal/v1/accounts/:id", idempotent(async (req) => {
      const a = await getAccount(ctx.db, idOf(req));
      if (!a) return { status: 404, body: { error: "not_found" } };
      await upsertAccount(ctx.db, { ...a, status: "deleted" });
      for (const d of await devicesForAccount(ctx.db, a.id)) {
        await unlinkDevice(ctx.db, d.id);
        for (const sid of await ctx.hub.sessionsForDevice(d.id)) await ctx.hub.endSession(sid, "account_deleted", { tellDevice: true });
        await ctx.hub.sendToDevice(d.id, { type: "state_changed" });
      }
      await ctx.db.query("update user_tokens set revoked_at = now() where account_id = $1 and revoked_at is null", [a.id]);
      return { status: 202, body: { ok: true } };
    }));

    // ---- organizations (enterprise fleets). The organization's id is also its account id, so its
    // entitlements are set with PUT /internal/v1/accounts/:id/entitlements like any account.
    r.put<{ Params: { id: string } }>("/internal/v1/orgs/:id", idempotent(async (req) => {
      const b = OrgBody.safeParse(req.body);
      if (!b.success) return { status: 400, body: { error: "bad_request", message: b.error.issues[0]?.message } };
      const id = idOf(req);
      if (!/^org_[A-Za-z0-9_-]{4,60}$/.test(id)) return { status: 400, body: { error: "bad_request", message: "organization ids start with org_" } };
      const owner = await getAccount(ctx.db, b.data.owner_account_id);
      if (!owner || owner.status !== "active") return { status: 404, body: { error: "unknown_account" } };
      const existingAccount = await getAccount(ctx.db, id);
      const existingOrg = (await ctx.db.query("select 1 from orgs where id = $1", [id])).rowCount;
      if (existingAccount && !existingOrg) return { status: 409, body: { error: "id_in_use" } };
      const org = await createOrg(ctx.db, { id, name: b.data.name, owner_id: owner.id, computers_allowed: b.data.computers_allowed });
      return { status: 200, body: { ok: true, org: { id: org.id, name: org.name } } };
    }));

    r.get<{ Params: { id: string } }>("/internal/v1/orgs/:id", async (req, reply) => {
      const org = await getOrg(ctx.db, idOf(req));
      if (!org) return reply.code(404).send({ error: "not_found" });
      return {
        org: { id: org.id, name: org.name, created_at: org.created_at },
        members: (await membersOf(ctx.db, org.id)).map(toWireMember),
        subscription: await subscriptionFor(ctx.db, org.id),
      };
    });

    r.put<{ Params: { id: string; account: string } }>("/internal/v1/orgs/:id/members/:account", idempotent(async (req) => {
      const b = MemberBody.safeParse(req.body);
      if (!b.success) return { status: 400, body: { error: "bad_request" } };
      const { account } = req.params as { account: string };
      if (!(await getOrg(ctx.db, idOf(req)))) return { status: 404, body: { error: "not_found" } };
      const person = await getAccount(ctx.db, account);
      if (!person || person.status !== "active") return { status: 404, body: { error: "unknown_account" } };
      if ((await roleIn(ctx.db, idOf(req), account)) === "owner" && b.data.role !== "owner" && (await ownerCount(ctx.db, idOf(req))) <= 1) {
        return { status: 409, body: { error: "last_owner" } };
      }
      await setMember(ctx.db, idOf(req), account, b.data.role, "internal");
      return { status: 200, body: { ok: true } };
    }));

    r.delete<{ Params: { id: string; account: string } }>("/internal/v1/orgs/:id/members/:account", idempotent(async (req) => {
      const { account } = req.params as { account: string };
      const role = await roleIn(ctx.db, idOf(req), account);
      if (!role) return { status: 404, body: { error: "not_found" } };
      if (role === "owner" && (await ownerCount(ctx.db, idOf(req))) <= 1) return { status: 409, body: { error: "last_owner" } };
      await removeMember(ctx.db, idOf(req), account);
      return { status: 200, body: { ok: true } };
    }));

    r.post("/internal/v1/user-tokens", idempotent(async (req) => {
      const b = UserTokenBody.safeParse(req.body);
      if (!b.success) return { status: 400, body: { error: "bad_request", message: b.error.issues[0]?.message } };
      const a = await getAccount(ctx.db, b.data.account_id);
      if (!a || a.status !== "active") return { status: 403, body: { error: "account_not_active" } };
      const t = await mintUserToken(ctx.db, { account_id: a.id, session_id: b.data.session_id, scopes: b.data.scopes });
      return { status: 200, body: { token: t.token, expires_at: t.expires_at.toISOString() } };
    }));

    r.post("/internal/v1/user-tokens/revoke", idempotent(async (req) => {
      const b = z.object({ session_id: z.string().min(1) }).safeParse(req.body);
      if (!b.success) return { status: 400, body: { error: "bad_request" } };
      return { status: 200, body: { ok: true, revoked: await revokeSession(ctx.db, b.data.session_id) } };
    }));
  });
}

/** Every computer of the account re-reads its state now (keys, subscription). */
export async function stateChangedForAccount(ctx: Ctx, accountId: string): Promise<void> {
  for (const d of await devicesForAccount(ctx.db, accountId)) {
    await ctx.hub.sendToDevice(d.id, { type: "state_changed" });
  }
}
