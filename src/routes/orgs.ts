/**
 * Enterprise fleets: organizations, members, enrollment tokens, bulk keys and per-tenant usage.
 *
 * Every route takes a user token. The person behind it (their own token, or an organization token
 * they hold) must be an active member of the organization in the path; anything else answers 404,
 * so an organization's id, computers and keys are never confirmed to outsiders.
 *
 * Roles: owner (everything), admin (computers, keys, enrollment, members other than owners),
 * member (sees the fleet and uses its computers; manages nothing).
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { SCOPES } from "../contracts.js";
import { bearer, type Ctx } from "../context.js";
import { subscriptionFor } from "../store/accounts.js";
import { devicesForAccount, unlinkDevice } from "../store/devices.js";
import { createKey } from "../store/keys.js";
import {
  accountByEmail, createEnrollToken, createOrg, enrollTokensFor, getOrg, membersOf, orgsForPerson, ownerCount,
  removeMember, renameOrg, revokeEnrollToken, roleIn, setMember, toWireEnrollToken, toWireMember, type OrgRow,
} from "../store/orgs.js";
import { checkUserToken, mintOrgToken, type OrgRole } from "../store/userTokens.js";
import { afterKeyRevoked } from "./device.js";
import { newId } from "../util/crypto.js";
import { fleetUsage } from "../store/fleetUsage.js";

declare module "fastify" {
  interface FastifyRequest {
    org?: OrgRow;
    orgRole?: OrgRole;
  }
}

const RANK: Record<OrgRole, number> = { member: 0, admin: 1, owner: 2 };
const Role = z.enum(["owner", "admin", "member"]);
const MAX_BULK = 1000;

const NewOrg = z.object({ name: z.string().trim().min(1).max(100) });
const AddMember = z.object({
  email: z.string().trim().email().max(320).optional(),
  account_id: z.string().min(1).max(100).optional(),
  role: Role.default("member"),
}).refine((b) => b.email || b.account_id, { message: "email or account_id is required" });
const NewEnrollToken = z.object({
  label: z.string().trim().min(1).max(100).default("Fleet rollout"),
  expires_in_hours: z.number().int().min(1).max(24 * 366).default(24 * 7),
  max_uses: z.number().int().min(1).max(1_000_000).nullish(),
});
const BulkKeys = z.object({
  device_ids: z.array(z.string().min(1).max(100)).min(1).max(MAX_BULK),
  name: z.string().trim().min(1).max(100),
  scopes: z.array(z.enum(SCOPES)).default([]),
  expires_at: z.string().datetime({ offset: true }).nullish(),
  allowed_clients: z.array(z.string().min(1).max(100)).max(20).default([]),
});
const BulkRevoke = z.object({
  device_ids: z.array(z.string().min(1).max(100)).max(MAX_BULK).default([]),
  key_ids: z.array(z.string().min(1).max(100)).max(MAX_BULK * 10).default([]),
  /** Only keys with this name (e.g. the name a bulk issue used). Empty = every key of the devices. */
  name: z.string().trim().max(100).optional(),
}).refine((b) => b.device_ids.length || b.key_ids.length, { message: "device_ids or key_ids is required" });
const BulkDevices = z.object({ device_ids: z.array(z.string().min(1).max(100)).min(1).max(MAX_BULK) });

export async function orgRoutes(app: FastifyInstance, ctx: Ctx) {
  const computersForNewOrg = ctx.config.ORG_DEFAULT_COMPUTERS ?? (ctx.config.TEST_MODE ? 100 : 1);

  const auth = async (req: FastifyRequest, reply: FastifyReply) => {
    const t = bearer(req.headers.authorization);
    const u = t ? await checkUserToken(ctx.db, t) : null;
    if (!u) return reply.code(401).send({ error: "unauthorized", message: "Sign in again." });
    req.user = u;
  };

  /** Loads the organization in the path and the person's role in it; 404 unless they're a member. */
  const member = async (req: FastifyRequest<{ Params: { org: string } }>, reply: FastifyReply) => {
    const u = req.user!;
    // A token acting for one organization can't reach another one.
    if (u.org_id && u.org_id !== req.params.org) return reply.code(404).send({ error: "not_found" });
    const role = await roleIn(ctx.db, req.params.org, u.person_id);
    const org = role ? await getOrg(ctx.db, req.params.org) : null;
    if (!role || !org) return reply.code(404).send({ error: "not_found" });
    req.org = org;
    req.orgRole = role;
  };
  const atLeast = (min: OrgRole) => async (req: FastifyRequest, reply: FastifyReply) => {
    if (RANK[req.orgRole!] < RANK[min]) {
      return reply.code(403).send({ error: "forbidden", message: min === "owner" ? "Only an owner of the organization can do that." : "Only an owner or admin of the organization can do that." });
    }
  };
  const admin = atLeast("admin");
  const owner = atLeast("owner");

  app.register(async (r) => {
    r.addHook("preHandler", auth);

    r.post("/v1/orgs", async (req, reply) => {
      const b = NewOrg.safeParse(req.body);
      if (!b.success) return reply.code(400).send({ error: "bad_request", message: b.error.issues[0]?.message });
      if (req.user!.org_id) return reply.code(403).send({ error: "forbidden", message: "Create organizations from your own account." });
      const org = await createOrg(ctx.db, { name: b.data.name, owner_id: req.user!.person_id, computers_allowed: computersForNewOrg });
      return { org: wireOrg(org), role: "owner" };
    });

    r.get("/v1/orgs", async (req) => ({
      orgs: (await orgsForPerson(ctx.db, req.user!.person_id))
        .filter((o) => !req.user!.org_id || o.id === req.user!.org_id)
        .map((o) => ({ ...wireOrg(o), role: o.role })),
    }));

    r.register(async (o) => {
      o.addHook("preHandler", member);

      o.get<{ Params: { org: string } }>("/v1/orgs/:org", async (req) => {
        const devices = await devicesForAccount(ctx.db, req.org!.id);
        let online = 0;
        for (const d of devices) if (await ctx.hub.isOnline(d.id)) online++;
        return {
          org: wireOrg(req.org!), role: req.orgRole,
          subscription: await subscriptionFor(ctx.db, req.org!.id),
          computers: { enrolled: devices.length, online },
        };
      });

      o.patch<{ Params: { org: string } }>("/v1/orgs/:org", { preHandler: admin }, async (req, reply) => {
        const b = NewOrg.safeParse(req.body);
        if (!b.success) return reply.code(400).send({ error: "bad_request", message: b.error.issues[0]?.message });
        await renameOrg(ctx.db, req.org!.id, b.data.name);
        return { ok: true };
      });

      /** A token that acts for the organization (its computers, tasks, Talk, approvals, remote page). */
      o.post<{ Params: { org: string } }>("/v1/orgs/:org/session", async (req) => {
        const t = await mintOrgToken(ctx.db, { org_id: req.org!.id, person_id: req.user!.person_id, session_id: req.user!.session_id });
        return { token: t.token, expires_at: t.expires_at.toISOString(), account_id: req.org!.id, role: req.orgRole };
      });

      // ---- members
      o.get<{ Params: { org: string } }>("/v1/orgs/:org/members", async (req) => ({
        members: (await membersOf(ctx.db, req.org!.id)).map(toWireMember),
      }));

      o.post<{ Params: { org: string } }>("/v1/orgs/:org/members", { preHandler: admin }, async (req, reply) => {
        const b = AddMember.safeParse(req.body);
        if (!b.success) return reply.code(400).send({ error: "bad_request", message: b.error.issues[0]?.message });
        if (RANK[b.data.role] > RANK[req.orgRole!] || (b.data.role !== "member" && req.orgRole !== "owner")) {
          return reply.code(403).send({ error: "forbidden", message: "Only an owner can add admins or owners." });
        }
        const person = b.data.account_id
          ? (await ctx.db.query<{ id: string }>(
            "select id from accounts where id = $1 and status = 'active' and not exists (select 1 from orgs where orgs.id = accounts.id)",
            [b.data.account_id],
          )).rows[0] ?? null
          : await accountByEmail(ctx.db, b.data.email!);
        if (!person) return reply.code(404).send({ error: "unknown_person", message: "No person.ai account uses that email yet. Ask them to sign up first, then add them." });
        const current = await roleIn(ctx.db, req.org!.id, person.id);
        if (current === "owner" && b.data.role !== "owner" && (req.orgRole !== "owner" || (await ownerCount(ctx.db, req.org!.id)) <= 1)) {
          return reply.code(409).send({ error: "last_owner", message: "An organization needs at least one owner." });
        }
        if (current && RANK[current] > RANK[req.orgRole!]) return reply.code(403).send({ error: "forbidden" });
        await setMember(ctx.db, req.org!.id, person.id, b.data.role, req.user!.person_id);
        return { ok: true, account_id: person.id, role: b.data.role };
      });

      o.delete<{ Params: { org: string; account: string } }>("/v1/orgs/:org/members/:account", async (req, reply) => {
        const target = await roleIn(ctx.db, req.org!.id, req.params.account);
        if (!target) return reply.code(404).send({ error: "not_found" });
        const self = req.params.account === req.user!.person_id;
        // Anyone may leave; admins remove members and admins; only owners remove owners.
        if (!self && (RANK[req.orgRole!] < RANK.admin || RANK[target] > RANK[req.orgRole!])) {
          return reply.code(403).send({ error: "forbidden", message: "You can't remove that person." });
        }
        if (target === "owner" && (await ownerCount(ctx.db, req.org!.id)) <= 1) {
          return reply.code(409).send({ error: "last_owner", message: "An organization needs at least one owner. Add another owner first." });
        }
        await removeMember(ctx.db, req.org!.id, req.params.account);
        return { ok: true };
      });

      // ---- enrollment tokens (silent install)
      o.get<{ Params: { org: string } }>("/v1/orgs/:org/enrollment-tokens", { preHandler: admin }, async (req) => ({
        tokens: (await enrollTokensFor(ctx.db, req.org!.id)).map(toWireEnrollToken),
      }));

      o.post<{ Params: { org: string } }>("/v1/orgs/:org/enrollment-tokens", { preHandler: admin }, async (req, reply) => {
        const b = NewEnrollToken.safeParse(req.body ?? {});
        if (!b.success) return reply.code(400).send({ error: "bad_request", message: b.error.issues[0]?.message });
        const hours = Math.min(b.data.expires_in_hours, ctx.config.ENROLL_TOKEN_MAX_DAYS * 24);
        const { token, record } = await createEnrollToken(ctx.db, {
          org_id: req.org!.id, label: b.data.label, max_uses: b.data.max_uses ?? null,
          expires_at: new Date(Date.now() + hours * 3600_000), created_by: req.user!.person_id,
        });
        const api = ctx.config.PUBLIC_API_URL;
        return {
          token, record, api_url: api,
          install: {
            msi: `msiexec /i person.ai-windows-x64.msi /qn ENROLL_TOKEN=${token} PAI_API_URL=${api}`,
            exe: `person.ai-windows-x64-setup.exe /S /ENROLL_TOKEN=${token} /PAI_API_URL=${api}`,
          },
        };
      });

      o.delete<{ Params: { org: string; id: string } }>("/v1/orgs/:org/enrollment-tokens/:id", { preHandler: admin }, async (req, reply) => {
        const t = await revokeEnrollToken(ctx.db, req.org!.id, req.params.id);
        if (!t) return reply.code(404).send({ error: "not_found" });
        return toWireEnrollToken(t);
      });

      // ---- the fleet
      o.get<{ Params: { org: string } }>("/v1/orgs/:org/devices", async (req) => {
        const devices = await devicesForAccount(ctx.db, req.org!.id);
        const keys = await ctx.db.query<{ device_id: string; active: string; total: string }>(
          `select device_id, count(*) filter (where revoked_at is null and (expires_at is null or expires_at > now())) as active, count(*) as total
             from api_keys where account_id = $1 group by device_id`,
          [req.org!.id],
        );
        const calls = await ctx.db.query<{ device_id: string; n: string }>(
          `select device_id, count(*) as n from usage_events
            where account_id = $1 and kind = 'tool_call' and at > now() - interval '30 days' group by device_id`,
          [req.org!.id],
        );
        const extra = await ctx.db.query<{ id: string; machine_id: string | null; enrolled_via: string | null }>(
          "select id, machine_id, enrolled_via from devices where account_id = $1 and unlinked_at is null",
          [req.org!.id],
        );
        const k = new Map(keys.rows.map((x) => [x.device_id, x]));
        const c = new Map(calls.rows.map((x) => [x.device_id, Number(x.n)]));
        const e = new Map(extra.rows.map((x) => [x.id, x]));
        const out = [];
        for (const d of devices) {
          out.push({
            id: d.id, name: d.name, os: d.os, os_version: d.os_version, app_version: d.app_version,
            created_at: d.created_at, last_seen_at: d.last_seen_at, online: await ctx.hub.isOnline(d.id),
            paused: Boolean((d.last_status as { paused?: boolean } | null)?.paused),
            keys_active: Number(k.get(d.id)?.active ?? 0), keys_total: Number(k.get(d.id)?.total ?? 0),
            tool_calls_30d: c.get(d.id) ?? 0,
            enrolled: Boolean(e.get(d.id)?.enrolled_via),
          });
        }
        return { devices: out };
      });

      o.get<{ Params: { org: string } }>("/v1/orgs/:org/keys", { preHandler: admin }, async (req) => {
        const r = await ctx.db.query<{ id: string; device_id: string; name: string; prefix: string; scopes: string[]; created_at: Date; expires_at: Date | null; revoked_at: Date | null; last_used_at: Date | null }>(
          `select id, device_id, name, prefix, scopes, created_at, expires_at, revoked_at, last_used_at
             from api_keys where account_id = $1 order by created_at desc limit 5000`,
          [req.org!.id],
        );
        return { keys: r.rows };
      });

      /** One key per selected computer. Each result says what happened; other computers are untouched. */
      o.post<{ Params: { org: string } }>("/v1/orgs/:org/keys/bulk", { preHandler: admin }, async (req, reply) => {
        const b = BulkKeys.safeParse(req.body);
        if (!b.success) return reply.code(400).send({ error: "bad_request", message: b.error.issues[0]?.message });
        const mine = new Set((await devicesForAccount(ctx.db, req.org!.id)).map((d) => d.id));
        const batch = newId("bulk", 10);
        const results = [];
        for (const id of [...new Set(b.data.device_ids)]) {
          if (!mine.has(id)) {
            results.push({ device_id: id, ok: false, error: "not_found" });
            continue;
          }
          try {
            const { key, record } = await createKey(ctx.db, {
              account_id: req.org!.id, device_id: id, name: b.data.name, scopes: b.data.scopes,
              expires_at: b.data.expires_at ?? null, allowed_clients: b.data.allowed_clients,
            });
            await ctx.hub.sendToDevice(id, { type: "state_changed" });
            results.push({ device_id: id, ok: true, key, record });
          } catch (e) {
            req.log.warn({ err: e, device_id: id }, "bulk key failed");
            results.push({ device_id: id, ok: false, error: "failed" });
          }
        }
        return { batch, mcp_url: ctx.config.MCP_PUBLIC_URL, ok: results.filter((x) => x.ok).length, failed: results.filter((x) => !x.ok).length, results };
      });

      /** Revokes keys at once. Takes effect on the next request (keys are checked on every call) and ends live sessions now. */
      o.post<{ Params: { org: string } }>("/v1/orgs/:org/keys/bulk-revoke", { preHandler: admin }, async (req, reply) => {
        const b = BulkRevoke.safeParse(req.body);
        if (!b.success) return reply.code(400).send({ error: "bad_request", message: b.error.issues[0]?.message });
        const r = await ctx.db.query<{ id: string; device_id: string; was_revoked: boolean }>(
          `with target as (
             select id, revoked_at is not null as was_revoked from api_keys
              where account_id = $1
                and (id = any($2::text[]) or device_id = any($3::text[]))
                and ($4::text is null or name = $4)
              for update)
           update api_keys k set revoked_at = coalesce(k.revoked_at, now())
             from target t where k.id = t.id
           returning k.id, k.device_id, t.was_revoked`,
          [req.org!.id, b.data.key_ids, b.data.device_ids, b.data.name || null],
        );
        for (const k of r.rows) if (!k.was_revoked) await afterKeyRevoked(ctx, k.id, k.device_id);
        const found = new Set(r.rows.map((k) => k.id));
        const devicesHit = new Set(r.rows.map((k) => k.device_id));
        const mine = new Set((await devicesForAccount(ctx.db, req.org!.id)).map((d) => d.id));
        return {
          revoked: r.rows.filter((k) => !k.was_revoked).length,
          already_revoked: r.rows.filter((k) => k.was_revoked).length,
          results: [
            ...r.rows.map((k) => ({ key_id: k.id, device_id: k.device_id, ok: true, state: k.was_revoked ? "already_revoked" : "revoked" })),
            ...b.data.key_ids.filter((id) => !found.has(id)).map((id) => ({ key_id: id, ok: false, error: "not_found" })),
            ...[...new Set(b.data.device_ids)].filter((id) => !devicesHit.has(id)).map((id) =>
              mine.has(id) ? { device_id: id, ok: true, state: "no_keys" } : { device_id: id, ok: false, error: "not_found" }),
          ],
        };
      });

      /** Removes computers from the fleet (their keys stop working; the PC shows "not connected"). */
      o.post<{ Params: { org: string } }>("/v1/orgs/:org/devices/bulk-remove", { preHandler: admin }, async (req, reply) => {
        const b = BulkDevices.safeParse(req.body);
        if (!b.success) return reply.code(400).send({ error: "bad_request", message: b.error.issues[0]?.message });
        const mine = new Set((await devicesForAccount(ctx.db, req.org!.id)).map((d) => d.id));
        const results = [];
        for (const id of [...new Set(b.data.device_ids)]) {
          if (!mine.has(id)) {
            results.push({ device_id: id, ok: false, error: "not_found" });
            continue;
          }
          await unlinkDevice(ctx.db, id);
          for (const sid of await ctx.hub.sessionsForDevice(id)) await ctx.hub.endSession(sid, "computer_unlinked", { tellDevice: true });
          await ctx.hub.sendToDevice(id, { type: "state_changed" });
          results.push({ device_id: id, ok: true });
        }
        return { results };
      });

      // ---- usage (this tenant only)
      o.get<{ Params: { org: string }; Querystring: { from?: string; to?: string } }>("/v1/orgs/:org/usage", async (req, reply) => {
        const from = req.query.from ? new Date(req.query.from) : new Date(Date.now() - 30 * 86400_000);
        const to = req.query.to ? new Date(req.query.to) : new Date();
        if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || from >= to) return reply.code(400).send({ error: "bad_request", message: "from and to must be dates, from before to" });
        await ctx.meter.flush();
        return await fleetUsage(ctx.db, req.org!.id, from, to);
      });

      o.delete<{ Params: { org: string } }>("/v1/orgs/:org", { preHandler: owner }, async (req, reply) => {
        const devices = await devicesForAccount(ctx.db, req.org!.id);
        if (devices.length) return reply.code(409).send({ error: "has_computers", message: "Remove the organization's computers first." });
        await ctx.db.query("update orgs set deleted_at = now() where id = $1", [req.org!.id]);
        await ctx.db.query("update user_tokens set revoked_at = now() where org_id = $1 and revoked_at is null", [req.org!.id]);
        return { ok: true };
      });
    });
  });
}

function wireOrg(o: OrgRow) {
  return { id: o.id, name: o.name, created_at: new Date(o.created_at).toISOString() };
}
