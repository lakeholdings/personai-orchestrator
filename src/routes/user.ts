/**
 * The API a signed-in person's browser or phone calls with a short-lived user token
 * (minted by Replit through the internal API). Everything is scoped to the token's account.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { CreateKeyRequest } from "../contracts.js";
import { bearer, type Ctx } from "../context.js";
import { getAccount, subscriptionFor, toWireAccount } from "../store/accounts.js";
import { decideLink, deviceById, devicesForAccount, findLinkByCode, renameDevice, unlinkDevice } from "../store/devices.js";
import { createKey, keysForAccount, revokeKey } from "../store/keys.js";
import { checkUserToken, type UserAuth } from "../store/userTokens.js";
import { afterKeyRevoked } from "./device.js";
import { orgEvent } from "../store/orgEvents.js";

declare module "fastify" {
  interface FastifyRequest {
    user?: UserAuth;
  }
}

const Name = z.object({ name: z.string().trim().min(1).max(100) });

export async function userRoutes(app: FastifyInstance, ctx: Ctx) {
  const auth = async (req: FastifyRequest, reply: FastifyReply) => {
    const t = bearer(req.headers.authorization);
    const u = t ? await checkUserToken(ctx.db, t) : null;
    if (!u) return reply.code(401).send({ error: "unauthorized", message: "Sign in again." });
    req.user = u;
  };

  /** Organization members (not owners/admins) use the computers but don't manage them. */
  const manager = async (req: FastifyRequest, reply: FastifyReply) => {
    if (req.user!.org_id && !req.user!.scopes.includes("owner")) {
      return reply.code(403).send({ error: "forbidden", message: "Only an owner or admin of the organization can do that." });
    }
  };

  /** A device of the signed-in account, or a 404 (never reveals other accounts' devices). */
  const ownDevice = async (req: FastifyRequest, id: string) => {
    const d = await deviceById(ctx.db, id);
    return d && d.account_id === req.user!.account_id ? d : null;
  };

  app.register(async (r) => {
    r.addHook("preHandler", auth);

    r.get("/v1/me", async (req) => {
      const a = (await getAccount(ctx.db, req.user!.account_id))!;
      return { account: toWireAccount(a), subscription: await subscriptionFor(ctx.db, a.id) };
    });

    // ---- linking a computer (the website's /link?code= page)
    r.get<{ Params: { code: string } }>("/v1/link/:code", async (req, reply) => {
      const l = await findLinkByCode(ctx.db, req.params.code);
      if (!l || l.status !== "pending") return reply.code(404).send({ error: "not_found", message: "That code has expired or was already used. Start again from the app." });
      return {
        user_code: l.user_code, device_name: l.device_name, os: l.os, os_version: l.os_version,
        app_version: l.app_version, expires_at: l.expires_at.toISOString(),
        subscription: await subscriptionFor(ctx.db, req.user!.account_id),
      };
    });

    r.post<{ Params: { code: string } }>("/v1/link/:code/approve", { preHandler: manager }, async (req, reply) => {
      const b = z.object({ name: z.string().trim().min(1).max(100).optional() }).safeParse(req.body ?? {});
      if (!b.success) return reply.code(400).send({ error: "bad_request" });
      const res = await decideLink(ctx.db, req.params.code, req.user!.account_id, "approve", b.data.name);
      return linkAnswer(reply, res);
    });

    r.post<{ Params: { code: string } }>("/v1/link/:code/deny", { preHandler: manager }, async (req, reply) => {
      return linkAnswer(reply, await decideLink(ctx.db, req.params.code, req.user!.account_id, "deny"));
    });

    // ---- computers
    r.get("/v1/devices", async (req) => {
      const out = [];
      for (const d of await devicesForAccount(ctx.db, req.user!.account_id)) {
        out.push({
          id: d.id, name: d.name, os: d.os, app_version: d.app_version, created_at: d.created_at,
          last_seen_at: d.last_seen_at, online: await ctx.hub.isOnline(d.id), status: d.last_status,
          jobs: d.last_jobs?.jobs ?? [], jobs_as_of: d.jobs_as_of,
        });
      }
      return { devices: out };
    });

    r.patch<{ Params: { id: string } }>("/v1/devices/:id", { preHandler: manager }, async (req, reply) => {
      const b = Name.safeParse(req.body);
      if (!b.success) return reply.code(400).send({ error: "bad_request" });
      const d = await ownDevice(req, req.params.id);
      if (!d) return reply.code(404).send({ error: "not_found" });
      await renameDevice(ctx.db, d.id, b.data.name);
      await ctx.hub.sendToDevice(d.id, { type: "state_changed" });
      return { ok: true };
    });

    r.delete<{ Params: { id: string } }>("/v1/devices/:id", { preHandler: manager }, async (req, reply) => {
      const d = await ownDevice(req, req.params.id);
      if (!d) return reply.code(404).send({ error: "not_found" });
      await unlinkDevice(ctx.db, d.id);
      await orgEvent(ctx, d.account_id, "device.removed", { actor: req.user!.person_id, device_id: d.id });
      for (const sid of await ctx.hub.sessionsForDevice(d.id)) await ctx.hub.endSession(sid, "computer_unlinked", { tellDevice: true });
      await ctx.hub.sendToDevice(d.id, { type: "state_changed" });
      return { ok: true };
    });

    // ---- keys
    r.get("/v1/keys", async (req) => ({ keys: await keysForAccount(ctx.db, req.user!.account_id) }));

    r.post<{ Params: { id: string } }>("/v1/devices/:id/keys", { preHandler: manager }, async (req, reply) => {
      const b = CreateKeyRequest.safeParse(req.body);
      if (!b.success) return reply.code(400).send({ error: "bad_request", message: b.error.issues[0]?.message });
      const d = await ownDevice(req, req.params.id);
      if (!d) return reply.code(404).send({ error: "not_found" });
      const { key, record } = await createKey(ctx.db, {
        account_id: d.account_id, device_id: d.id, name: b.data.name, scopes: b.data.scopes,
        expires_at: b.data.expires_at ?? null, allowed_clients: b.data.allowed_clients,
      });
      await ctx.hub.sendToDevice(d.id, { type: "state_changed" });
      await orgEvent(ctx, d.account_id, "key.created", { actor: req.user!.person_id, device_id: d.id, data: { key_id: record.id, name: record.name, scopes: record.scopes } });
      return { key, record, mcp_url: ctx.config.MCP_PUBLIC_URL };
    });

    r.delete<{ Params: { id: string } }>("/v1/keys/:id", { preHandler: manager }, async (req, reply) => {
      const k = await revokeKey(ctx.db, req.params.id, { account_id: req.user!.account_id });
      if (!k) return reply.code(404).send({ error: "not_found" });
      await afterKeyRevoked(ctx, k.id, k.device_id);
      await orgEvent(ctx, req.user!.account_id, "key.revoked", { actor: req.user!.person_id, device_id: k.device_id, data: { key_id: k.id } });
      return k;
    });

    // ---- usage
    r.get<{ Querystring: { from?: string; to?: string } }>("/v1/usage", async (req, reply) => {
      const from = req.query.from ? new Date(req.query.from) : new Date(Date.now() - 30 * 86400_000);
      const to = req.query.to ? new Date(req.query.to) : new Date();
      if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime())) return reply.code(400).send({ error: "bad_request" });
      await ctx.meter.flush();
      const rows = await ctx.db.query<{ day: string; kind: string; n: string; bytes: string }>(
        `select to_char(date_trunc('day', at), 'YYYY-MM-DD') as day, kind, count(*) as n, sum(bytes_in + bytes_out) as bytes
           from usage_events where account_id = $1 and at >= $2 and at < $3
          group by 1, 2 order by 1`,
        [req.user!.account_id, from, to],
      );
      return {
        from: from.toISOString(),
        to: to.toISOString(),
        days: rows.rows.map((r) => ({ day: r.day, kind: r.kind, count: Number(r.n), bytes: Number(r.bytes) })),
      };
    });
  });
}

function linkAnswer(reply: FastifyReply, res: Awaited<ReturnType<typeof decideLink>>) {
  switch (res) {
    case "ok":
      return { ok: true };
    case "not_found":
      return reply.code(404).send({ error: "not_found", message: "That code has expired. Start again from the app." });
    case "already_decided":
      return reply.code(409).send({ error: "already_decided" });
    case "computer_limit":
      return reply.code(402).send({ error: "computer_limit", message: "Your plan's computer limit is reached. Unlink a computer or upgrade." });
  }
}
