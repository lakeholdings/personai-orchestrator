/** The desktop app's API (api-contracts.md §1–3, 6, 7). Device endpoints take the device token. */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { ActivityUpload, CreateKeyRequest, LinkPollRequest, LinkStartRequest, type DeviceState } from "../contracts.js";
import { bearer, type Ctx } from "../context.js";
import { getAccount, subscriptionFor, toWireAccount } from "../store/accounts.js";
import {
  LINK_POLL_INTERVAL_S, LINK_TTL_S, deviceByToken, pollLink, startLink, unlinkDevice, type DeviceRow,
} from "../store/devices.js";
import { createKey, keysForDevice, revokeKey } from "../store/keys.js";
import { notificationsFor } from "../store/notifications.js";
import { ReplitUnavailable } from "../replit/client.js";

declare module "fastify" {
  interface FastifyRequest {
    device?: DeviceRow;
  }
}

export function deviceAuth(ctx: Ctx) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    const token = bearer(req.headers.authorization);
    const device = token ? await deviceByToken(ctx.db, token) : null;
    if (!device) return reply.code(401).send({ error: "unlinked", message: "This computer isn't connected to an account." });
    req.device = device;
  };
}

export async function deviceRoutes(app: FastifyInstance, ctx: Ctx) {
  const auth = deviceAuth(ctx);

  app.post("/v1/devices/link/start", async (req, reply) => {
    const body = LinkStartRequest.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: "bad_request", message: "device_name, os, os_version and app_version are required" });
    const limited = await ctx.limiter.take(`link:${req.ip}`, 20);
    if (limited) return reply.code(429).header("retry-after", limited).send({ error: "rate_limited" });
    const { user_code, poll_token } = await startLink(ctx.db, body.data);
    const url = new URL(ctx.config.LINK_PAGE_URL);
    url.searchParams.set("code", user_code);
    return { user_code, poll_token, verification_url: url.toString(), expires_in: LINK_TTL_S, interval: LINK_POLL_INTERVAL_S };
  });

  app.post("/v1/devices/link/poll", async (req, reply) => {
    const body = LinkPollRequest.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: "bad_request" });
    const r = await pollLink(ctx.db, body.data.poll_token);
    if (r.status !== "linked") return { status: r.status };
    const account = await getAccount(ctx.db, r.account_id);
    void ctx.replit
      .sendEvents([{ id: `evt_link_${r.device_id}`, type: "device_linked", account_id: r.account_id, at: new Date().toISOString(), data: { device_id: r.device_id, device_name: r.device_name } }])
      .catch(() => {});
    return {
      status: "linked",
      device_id: r.device_id,
      device_token: r.device_token,
      device_name: r.device_name,
      account: account ? toWireAccount(account) : { id: r.account_id, email: "", display_name: null },
    };
  });

  app.post("/v1/device/unlink", { preHandler: auth }, async (req) => {
    const d = req.device!;
    await unlinkDevice(ctx.db, d.id);
    for (const sid of await sessionsOf(ctx, d.id)) await ctx.hub.endSession(sid, "computer_unlinked", { tellDevice: true });
    return { ok: true };
  });

  app.get("/v1/device/state", { preHandler: auth }, async (req, reply) => {
    const d = req.device!;
    const account = await getAccount(ctx.db, d.account_id);
    if (!account || account.status === "deleted") return reply.code(401).send({ error: "unlinked" });
    const state: DeviceState = {
      device_id: d.id,
      device_name: d.name,
      account: toWireAccount(account),
      subscription: await subscriptionFor(ctx.db, d.account_id),
      keys: await keysForDevice(ctx.db, d.id),
      relay: { url: ctx.config.RELAY_PUBLIC_URL, mcp_url: ctx.config.MCP_PUBLIC_URL },
      app: {
        latest_version: ctx.config.APP_LATEST_VERSION,
        min_supported_version: ctx.config.APP_MIN_SUPPORTED_VERSION,
        download_url: ctx.config.APP_DOWNLOAD_URL,
        release_notes_url: null,
      },
      notifications: await notificationsFor(ctx.db, d.account_id, d.id),
    };
    return state;
  });

  app.post("/v1/device/keys", { preHandler: auth }, async (req, reply) => {
    const body = CreateKeyRequest.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: "bad_request", message: body.error.issues[0]?.message });
    const d = req.device!;
    const { key, record } = await createKey(ctx.db, {
      account_id: d.account_id, device_id: d.id, name: body.data.name, scopes: body.data.scopes,
      expires_at: body.data.expires_at ?? null, allowed_clients: body.data.allowed_clients,
    });
    await ctx.hub.sendToDevice(d.id, { type: "state_changed" });
    return { key, record, mcp_url: ctx.config.MCP_PUBLIC_URL };
  });

  app.delete<{ Params: { id: string } }>("/v1/device/keys/:id", { preHandler: auth }, async (req, reply) => {
    const d = req.device!;
    const k = await revokeKey(ctx.db, req.params.id, { account_id: d.account_id, device_id: d.id });
    if (!k) return reply.code(404).send({ error: "not_found" });
    await afterKeyRevoked(ctx, k.id, d.id);
    const { device_id: _omit, ...record } = k;
    return record;
  });

  app.post("/v1/device/billing/portal", { preHandler: auth }, async (req, reply) => {
    try {
      return await ctx.replit.billingPortal(req.device!.account_id, "https://person.ai/billing/done");
    } catch (e) {
      if (e instanceof ReplitUnavailable) return reply.code(503).send("Billing is unavailable right now. Try again in a minute.");
      throw e;
    }
  });

  app.post("/v1/device/activity", { preHandler: auth }, async (req, reply) => {
    const body = ActivityUpload.safeParse(req.body);
    if (!body.success) return reply.code(400).send({ error: "bad_request" });
    const d = req.device!;
    const rows = body.data.entries.filter((e) => !Number.isNaN(Date.parse(e.at)));
    if (rows.length) {
      const values: unknown[] = [];
      const tuples = rows.map((e, i) => {
        values.push(d.id, e.at, e.key_id ?? null, e.client ?? null, e.tool, e.outcome, e.reason ?? null, e.duration_ms ?? null);
        const b = i * 8;
        return `($${b + 1},$${b + 2},$${b + 3},$${b + 4},$${b + 5},$${b + 6},$${b + 7},$${b + 8})`;
      });
      await ctx.db.query(
        `insert into activity (device_id, at, key_id, client, tool, outcome, reason, duration_ms) values ${tuples.join(",")}`,
        values,
      );
    }
    return { ok: true };
  });
}

const sessionsOf = (ctx: Ctx, deviceId: string) => ctx.hub.sessionsForDevice(deviceId);

/** After a revoke: the computer re-reads its state now, and the key's open sessions end. */
export async function afterKeyRevoked(ctx: Ctx, keyId: string, deviceId: string): Promise<void> {
  await ctx.hub.sendToDevice(deviceId, { type: "state_changed" });
  for (const sid of await sessionsOf(ctx, deviceId)) {
    const s = await ctx.hub.getSession(sid);
    if (s?.key_id === keyId) await ctx.hub.endSession(sid, "key_revoked", { tellDevice: true });
  }
}
