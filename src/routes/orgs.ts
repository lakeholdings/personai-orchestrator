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
import { ssoFor } from "./sso.js";
import { ORG_EVENT_TYPES, checkWebhookUrl, orgEvent, testWebhook } from "../store/orgEvents.js";
import { randomString } from "../util/crypto.js";
import { auditRows, auditCsv } from "../store/audit.js";
import { BYOK_DEFAULT_MODELS, BYOK_PROVIDERS, byokEligibility, byokSecret, listKeys, removeKey, saveKey, verifyProviderKey, type ByokProvider } from "../store/byok.js";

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
const OrgPatch = z.object({
  name: z.string().trim().min(1).max(100).optional(),
  settings: z.object({ unattended: z.boolean().optional() }).optional(),
});
const NewWebhook = z.object({
  url: z.string().trim().max(2000),
  events: z.array(z.enum(ORG_EVENT_TYPES)).max(ORG_EVENT_TYPES.length).default([]),
});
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
const ProviderKey = z.object({
  key: z.string().trim().min(20).max(500).regex(/^[\x21-\x7e]+$/, "That doesn't look like an API key."),
  model: z.string().trim().regex(/^[a-z0-9][a-z0-9._:-]{1,79}$/i, "That model name isn't valid.").optional(),
});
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
    // SSO required: only a sign-in through the organization's provider gets in (owners keep a way in).
    if (role !== "owner" && !(u.org_id === org.id && u.session_id.startsWith("sso:"))) {
      const sso = await ssoFor(ctx, org.id);
      if (sso?.required) return reply.code(403).send({ error: "sso_required", message: "Sign in through your organization's single sign-on.", sign_in_url: `${ctx.config.PUBLIC_API_URL.replace(/\/$/, "")}/sso/${encodeURIComponent(org.id)}/start` });
    }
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
          settings: { unattended: req.org!.settings.unattended !== false },
          subscription: await subscriptionFor(ctx.db, req.org!.id),
          computers: { enrolled: devices.length, online },
        };
      });

      o.patch<{ Params: { org: string } }>("/v1/orgs/:org", { preHandler: admin }, async (req, reply) => {
        const b = OrgPatch.safeParse(req.body);
        if (!b.success) return reply.code(400).send({ error: "bad_request", message: b.error.issues[0]?.message });
        if (b.data.name) await renameOrg(ctx.db, req.org!.id, b.data.name);
        if (b.data.settings) {
          await ctx.db.query("update orgs set settings = settings || $2::jsonb where id = $1", [req.org!.id, JSON.stringify(b.data.settings)]);
          // Every PC re-reads its state (unattended on or off).
          for (const d of await devicesForAccount(ctx.db, req.org!.id)) await ctx.hub.sendToDevice(d.id, { type: "state_changed" });
        }
        return { ok: true };
      });

      /** A token that acts for the organization (its computers, tasks, Talk, approvals, remote page). */
      o.post<{ Params: { org: string } }>("/v1/orgs/:org/session", async (req) => {
        const t = await mintOrgToken(ctx.db, { org_id: req.org!.id, person_id: req.user!.person_id, session_id: req.user!.session_id });
        // (An SSO session's id starts with "sso:", so a token made from it still counts as SSO.)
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
        await orgEvent(ctx, req.org!.id, current ? "member.role_changed" : "member.added", { actor: req.user!.person_id, data: { account_id: person.id, role: b.data.role, previous_role: current } });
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
        await orgEvent(ctx, req.org!.id, "member.removed", { actor: req.user!.person_id, data: { account_id: req.params.account, role: target } });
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
        await orgEvent(ctx, req.org!.id, "enrollment_token.created", { actor: req.user!.person_id, data: { token_id: record.id, label: record.label, expires_at: record.expires_at, max_uses: record.max_uses } });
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
        await orgEvent(ctx, req.org!.id, "enrollment_token.revoked", { actor: req.user!.person_id, data: { token_id: t.id, label: t.label } });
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
            await orgEvent(ctx, req.org!.id, "key.created", { actor: req.user!.person_id, device_id: id, data: { key_id: record.id, name: record.name, scopes: record.scopes, batch } });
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
        for (const k of r.rows) {
          if (k.was_revoked) continue;
          await afterKeyRevoked(ctx, k.id, k.device_id);
          await orgEvent(ctx, req.org!.id, "key.revoked", { actor: req.user!.person_id, device_id: k.device_id, data: { key_id: k.id } });
        }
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
          await orgEvent(ctx, req.org!.id, "device.removed", { actor: req.user!.person_id, device_id: id });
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

      // ---- audit export (this tenant only; names and outcomes, never content)
      o.get<{ Params: { org: string }; Querystring: { from?: string; to?: string; format?: string } }>("/v1/orgs/:org/audit", { preHandler: admin }, async (req, reply) => {
        const from = req.query.from ? new Date(req.query.from) : new Date(Date.now() - 30 * 86400_000);
        const to = req.query.to ? new Date(req.query.to) : new Date();
        if (Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || from >= to) return reply.code(400).send({ error: "bad_request", message: "from and to must be dates, from before to" });
        if (to.getTime() - from.getTime() > 366 * 86400_000) return reply.code(400).send({ error: "bad_request", message: "Export at most a year at a time." });
        await ctx.meter.flush();
        const rows = await auditRows(ctx.db, req.org!.id, from, to);
        if (req.query.format === "csv") {
          const name = `person-ai-audit-${req.org!.id}-${from.toISOString().slice(0, 10)}-${to.toISOString().slice(0, 10)}.csv`;
          return reply.header("content-type", "text/csv; charset=utf-8").header("content-disposition", `attachment; filename="${name}"`).send(auditCsv(rows));
        }
        return { org_id: req.org!.id, from: from.toISOString(), to: to.toISOString(), count: rows.length, rows };
      });

      // ---- bring your own AI keys (enterprise, docs/byok.md)
      o.get<{ Params: { org: string } }>("/v1/orgs/:org/ai-keys", { preHandler: admin }, async (req) => ({
        ...(await byokEligibility(ctx.db, ctx.config, req.org!.id)),
        configured: byokSecret(ctx.config) !== null,
        providers: BYOK_PROVIDERS.map((p) => ({ provider: p, default_model: BYOK_DEFAULT_MODELS[p] })),
        keys: await listKeys(ctx.db, req.org!.id),
        used_for: "actor",
      }));

      o.put<{ Params: { org: string; provider: string } }>("/v1/orgs/:org/ai-keys/:provider", { preHandler: admin }, async (req, reply) => {
        const provider = req.params.provider as ByokProvider;
        if (!BYOK_PROVIDERS.includes(provider)) return reply.code(404).send({ error: "not_found", message: `Providers: ${BYOK_PROVIDERS.join(", ")}.` });
        const el = await byokEligibility(ctx.db, ctx.config, req.org!.id);
        if (!el.eligible) return reply.code(403).send({ error: "not_eligible", message: el.reason });
        const secret = byokSecret(ctx.config);
        if (!secret) return reply.code(503).send({ error: "not_configured", message: "This server can't store AI keys yet (BYOK_ENCRYPTION_KEY isn't set)." });
        const b = ProviderKey.safeParse(req.body);
        if (!b.success) return reply.code(400).send({ error: "bad_request", message: b.error.issues[0]?.message });
        let status: "active" | "unverified" = "unverified";
        let note: string | undefined;
        if (ctx.config.BYOK_VERIFY) {
          const v = await verifyProviderKey(provider, b.data.key);
          if (v.result === "bad") return reply.code(400).send({ error: "key_rejected", message: `The provider didn't accept this key (${v.detail}).` });
          if (v.result === "ok") status = "active";
          else note = `Saved, but the key couldn't be checked yet (${v.detail}). It is checked again on first use.`;
        }
        const model = b.data.model ?? BYOK_DEFAULT_MODELS[provider];
        await saveKey(ctx.db, secret, { account_id: req.org!.id, provider, key: b.data.key, model, status, by: req.user!.person_id });
        await orgEvent(ctx, req.org!.id, "ai_key.set", { actor: req.user!.person_id, data: { provider, model, status } });
        const key = (await listKeys(ctx.db, req.org!.id)).find((k) => k.provider === provider);
        return { key, ...(note ? { note } : {}) };
      });

      o.delete<{ Params: { org: string; provider: string } }>("/v1/orgs/:org/ai-keys/:provider", { preHandler: admin }, async (req, reply) => {
        const provider = req.params.provider as ByokProvider;
        if (!BYOK_PROVIDERS.includes(provider) || !(await removeKey(ctx.db, req.org!.id, provider))) return reply.code(404).send({ error: "not_found" });
        await orgEvent(ctx, req.org!.id, "ai_key.removed", { actor: req.user!.person_id, data: { provider } });
        return { ok: true };
      });

      // ---- webhooks
      o.get<{ Params: { org: string } }>("/v1/orgs/:org/webhooks", { preHandler: admin }, async (req) => {
        const r = await ctx.db.query<{ id: string; url: string; events: string[]; created_at: Date; disabled_at: Date | null; delivered: string; failed: string; pending: string }>(
          `select w.id, w.url, w.events, w.created_at, w.disabled_at,
                  count(d.*) filter (where d.status = 'delivered') as delivered,
                  count(d.*) filter (where d.status = 'failed') as failed,
                  count(d.*) filter (where d.status = 'pending') as pending
             from org_webhooks w left join webhook_deliveries d on d.webhook_id = w.id
            where w.org_id = $1 and w.disabled_at is null group by w.id order by w.created_at`,
          [req.org!.id],
        );
        return { event_types: ORG_EVENT_TYPES, webhooks: r.rows.map((w) => ({ ...w, delivered: Number(w.delivered), failed: Number(w.failed), pending: Number(w.pending) })) };
      });

      o.post<{ Params: { org: string } }>("/v1/orgs/:org/webhooks", { preHandler: admin }, async (req, reply) => {
        const b = NewWebhook.safeParse(req.body);
        if (!b.success) return reply.code(400).send({ error: "bad_request", message: b.error.issues[0]?.message });
        const bad = await checkWebhookUrl(b.data.url, ctx.config.TEST_MODE);
        if (bad) return reply.code(400).send({ error: "bad_url", message: bad });
        const n = await ctx.db.query<{ n: string }>("select count(*) as n from org_webhooks where org_id = $1 and disabled_at is null", [req.org!.id]);
        if (Number(n.rows[0]?.n ?? 0) >= 10) return reply.code(409).send({ error: "too_many", message: "An organization can have 10 webhooks." });
        const id = newId("whk", 12);
        const secret = `whsec_${randomString(40)}`;
        await ctx.db.query(
          "insert into org_webhooks (id, org_id, url, secret, events, created_by) values ($1,$2,$3,$4,$5,$6)",
          [id, req.org!.id, b.data.url, secret, b.data.events, req.user!.person_id],
        );
        return { id, url: b.data.url, events: b.data.events, secret };
      });

      o.delete<{ Params: { org: string; id: string } }>("/v1/orgs/:org/webhooks/:id", { preHandler: admin }, async (req, reply) => {
        const r = await ctx.db.query("update org_webhooks set disabled_at = now() where id = $1 and org_id = $2 and disabled_at is null", [req.params.id, req.org!.id]);
        if (!r.rowCount) return reply.code(404).send({ error: "not_found" });
        return { ok: true };
      });

      o.post<{ Params: { org: string; id: string } }>("/v1/orgs/:org/webhooks/:id/test", { preHandler: admin }, async (req, reply) => {
        const w = await ctx.db.query("select 1 from org_webhooks where id = $1 and org_id = $2 and disabled_at is null", [req.params.id, req.org!.id]);
        if (!w.rowCount) return reply.code(404).send({ error: "not_found" });
        return { event_id: await testWebhook(ctx.db, req.org!.id, req.params.id, req.user!.person_id) };
      });

      o.get<{ Params: { org: string; id: string } }>("/v1/orgs/:org/webhooks/:id/deliveries", { preHandler: admin }, async (req, reply) => {
        const w = await ctx.db.query("select 1 from org_webhooks where id = $1 and org_id = $2", [req.params.id, req.org!.id]);
        if (!w.rowCount) return reply.code(404).send({ error: "not_found" });
        const r = await ctx.db.query(
          `select id, event_id, type, status, attempts, last_status, last_error, created_at, next_attempt_at, delivered_at
             from webhook_deliveries where webhook_id = $1 order by id desc limit 100`,
          [req.params.id],
        );
        return { deliveries: r.rows };
      });

      /** Sends a failed delivery again now, with the same event id. */
      o.post<{ Params: { org: string; id: string; delivery: string } }>("/v1/orgs/:org/webhooks/:id/deliveries/:delivery/retry", { preHandler: admin }, async (req, reply) => {
        const r = await ctx.db.query(
          `update webhook_deliveries d set status = 'pending', next_attempt_at = now()
             from org_webhooks w where d.id = $1::bigint and d.webhook_id = $2 and w.id = d.webhook_id and w.org_id = $3 and d.status <> 'delivered'`,
          [req.params.delivery.replace(/\D/g, "") || "0", req.params.id, req.org!.id],
        );
        if (!r.rowCount) return reply.code(404).send({ error: "not_found" });
        return { ok: true };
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
