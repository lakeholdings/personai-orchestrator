/**
 * Approvals (api-contracts.md §8, §8b, §8c): the computer asks the account owner before an
 * admin action or an "are you sure?" action (pay, send, delete, publish, submit). The owner
 * decides on the website or phone; this server signs the decision with Ed25519 and tells the
 * computer, which checks the signature against GET /v1/approvals/public-key.
 *
 * The AI and its key can never approve: deciding needs the owner's own user token.
 */
import { createPrivateKey, createPublicKey, sign, type KeyObject } from "node:crypto";
import { orgEvent } from "../store/orgEvents.js";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { bearer, type Ctx } from "../context.js";
import { checkUserToken } from "../store/userTokens.js";
import { sha256Hex } from "../util/crypto.js";
import { deviceAuth } from "./device.js";
import { notifyAccount } from "../push/notify.js";

const Create = z.object({
  id: z.string().regex(/^apr_[A-Za-z0-9_-]{6,80}$/),
  nonce: z.string().min(8).max(200),
  kind: z.enum(["command", "uac_prompt", "action", "admin_window"]),
  action_sha256: z.string().regex(/^[0-9a-f]{64}$/i),
  title: z.string().min(1).max(500),
  command: z.string().max(10_000).optional().nullable(),
  prompt_text: z.string().max(5_000).optional().nullable(),
  image_jpeg_base64: z.string().max(6_000_000).optional().nullable(),
  category: z.string().max(40).optional().nullable(),
  target: z.string().max(1_000).optional().nullable(),
  window: z.string().max(1_000).optional().nullable(),
  image_base64: z.string().max(6_000_000).optional().nullable(),
  image_mime: z.enum(["image/jpeg", "image/png"]).optional().nullable(),
  key_id: z.string().max(100),
  client: z.string().max(200),
  task_id: z.string().max(100).optional().nullable(),
  expires_at: z.number().int(),
});

interface Row {
  id: string;
  account_id: string;
  device_id: string;
  kind: string;
  nonce: string;
  action_sha256: string;
  title: string;
  command: string | null;
  prompt_text: string | null;
  category: string | null;
  target: string | null;
  win: string | null;
  image: string | null;
  image_mime: string | null;
  key_id: string;
  client: string;
  task_id: string | null;
  expires_at: string;
  state: "pending" | "approved" | "denied" | "expired";
  decision: Record<string, unknown> | null;
  created_at: Date;
}

/** The signing key: APPROVALS_PRIVATE_KEY, or on test servers one derived from the server's secret. */
export function approvalsKey(config: Ctx["config"]): KeyObject | null {
  let seed: Buffer | null = null;
  if (config.APPROVALS_PRIVATE_KEY) {
    const raw = Buffer.from(config.APPROVALS_PRIVATE_KEY, "base64");
    if (raw.length !== 32) return createPrivateKey({ key: raw, format: "der", type: "pkcs8" });
    seed = raw;
  } else if (config.TEST_MODE) {
    seed = Buffer.from(sha256Hex(`approvals-test-key|${config.INTERNAL_SECRET_REPLIT_TO_ORCH}`), "hex");
  }
  if (!seed) return null;
  // PKCS8 wrapper for a raw 32-byte Ed25519 seed.
  const der = Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), seed]);
  return createPrivateKey({ key: der, format: "der", type: "pkcs8" });
}

export function publicKeyB64(key: KeyObject): string {
  const spki = createPublicKey(key).export({ format: "der", type: "spki" });
  return Buffer.from(spki.subarray(spki.length - 32)).toString("base64");
}

export const decisionMessage = (id: string, nonce: string, sha: string, decision: "approve" | "deny", expiresAt: number) =>
  `personai-admin-approval:v1\n${id}\n${nonce}\n${sha}\n${decision}\n${expiresAt}`;

const nowS = () => Math.floor(Date.now() / 1000);

export async function approvalRoutes(app: FastifyInstance, ctx: Ctx) {
  const key = approvalsKey(ctx.config);
  const pub = key ? publicKeyB64(key) : null;
  const approveBase = ctx.config.TEST_MODE ? `${ctx.config.PUBLIC_API_URL.replace(/\/$/, "")}/test#approvals` : "https://person.ai/approvals";

  const expireOld = () =>
    ctx.db.query(`update approvals set state = 'expired', image = null where state = 'pending' and expires_at < $1`, [nowS()]);

  app.get("/v1/approvals/public-key", async (_req, reply) => {
    if (!pub) return reply.code(503).send({ error: "not_configured", message: "Approvals aren't set up on this server." });
    return { public_key: pub };
  });

  // ---- the computer asks
  app.register(async (r) => {
    r.addHook("preHandler", deviceAuth(ctx));

    r.post("/v1/device/approvals", { bodyLimit: 8 * 1024 * 1024 }, async (req, reply) => {
      if (!key) return reply.code(503).send({ error: "not_configured", message: "Approvals aren't set up on this server." });
      const b = Create.safeParse(req.body);
      if (!b.success) return reply.code(400).send({ error: "bad_request", message: b.error.issues[0]?.message });
      const a = b.data;
      if (a.expires_at < nowS()) return reply.code(400).send({ error: "expired" });
      const d = req.device!;
      await ctx.db.query(
        `insert into approvals (id, account_id, device_id, kind, nonce, action_sha256, title, command, prompt_text, category, target, win,
                                image, image_mime, key_id, client, task_id, expires_at, state)
         values ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,'pending')
         on conflict (id) do nothing`,
        [
          a.id, d.account_id, d.id, a.kind, a.nonce, a.action_sha256.toLowerCase(), a.title, a.command ?? null, a.prompt_text ?? null,
          a.category ?? null, a.target ?? null, a.window ?? null, a.image_base64 ?? a.image_jpeg_base64 ?? null,
          a.image_base64 ? (a.image_mime ?? "image/jpeg") : a.image_jpeg_base64 ? "image/jpeg" : null,
          a.key_id, a.client, a.task_id ?? null, a.expires_at,
        ],
      );
      const own = await ctx.db.query<{ device_id: string }>(`select device_id from approvals where id = $1`, [a.id]);
      if (own.rows[0]?.device_id !== d.id) return reply.code(409).send({ error: "conflict" });
      void orgEvent(ctx, d.account_id, "approval.requested", { actor: a.key_id, device_id: d.id, data: { approval_id: a.id, kind: a.kind, category: a.category ?? null, client: a.client, expires_at: a.expires_at } });
      // The owner's phone, even when the remote isn't open (docs/push.md).
      void notifyAccount(ctx, d.account_id, {
        title: `Approve on ${d.name}?`,
        body: `${a.title}${a.client ? `\nAsked by ${a.client}` : ""}`,
        url: `/remote#approvals`,
        tag: a.id,
        urgency: "high",
        ttl_s: Math.max(30, a.expires_at - nowS()),
      }, { approversOnly: true });
      return { id: a.id, approve_url: `${approveBase}?id=${encodeURIComponent(a.id)}` };
    });

    r.get<{ Params: { id: string } }>("/v1/device/approvals/:id", async (req, reply) => {
      await expireOld();
      const row = (await ctx.db.query<Row>(`select * from approvals where id = $1`, [req.params.id])).rows[0];
      if (!row || row.device_id !== req.device!.id) return reply.code(404).send({ error: "not_found" });
      return { id: row.id, state: row.state, ...(row.decision ? { decision: row.decision } : {}) };
    });
  });

  // ---- the owner decides
  const userAuth = async (req: FastifyRequest, reply: FastifyReply) => {
    const t = bearer(req.headers.authorization);
    const u = t ? await checkUserToken(ctx.db, t) : null;
    if (!u) return reply.code(401).send({ error: "unauthorized", message: "Sign in again." });
    req.user = u;
  };

  app.register(async (r) => {
    r.addHook("preHandler", userAuth);

    r.get<{ Querystring: { all?: string } }>("/v1/approvals", async (req) => {
      await expireOld();
      const rows = await ctx.db.query<Row>(
        `select a.*, d.name as device_name from approvals a join devices d on d.id = a.device_id
          where a.account_id = $1 ${req.query.all ? "" : "and a.state = 'pending'"}
          order by a.created_at desc limit 30`,
        [req.user!.account_id],
      );
      return {
        approvals: rows.rows.map((a) => ({
          id: a.id, device_id: a.device_id, device_name: (a as Row & { device_name: string }).device_name, kind: a.kind, title: a.title,
          command: a.command, prompt_text: a.prompt_text, category: a.category, target: a.target, window: a.win,
          image: a.image ? { mime: a.image_mime, base64: a.image } : null, key_id: a.key_id, client: a.client,
          state: a.state, expires_at: Number(a.expires_at), created_at: a.created_at.toISOString(),
        })),
      };
    });

    r.post<{ Params: { id: string } }>("/v1/approvals/:id/decide", async (req, reply) => {
      if (!key) return reply.code(503).send({ error: "not_configured" });
      if (!req.user!.scopes.includes("approve") && !req.user!.scopes.includes("owner")) {
        return reply.code(403).send({ error: "forbidden", message: "Only the account owner can approve." });
      }
      const decision = (req.body as { decision?: string } | null)?.decision;
      if (decision !== "approve" && decision !== "deny") return reply.code(400).send({ error: "bad_request", message: "decision must be approve or deny" });
      await expireOld();
      const row = (await ctx.db.query<Row>(`select * from approvals where id = $1`, [req.params.id])).rows[0];
      if (!row || row.account_id !== req.user!.account_id) return reply.code(404).send({ error: "not_found" });
      if (row.state !== "pending") return reply.code(409).send({ error: "already_decided", state: row.state });
      const expiresAt = Number(row.expires_at);
      const signature = sign(null, Buffer.from(decisionMessage(row.id, row.nonce, row.action_sha256, decision, expiresAt)), key).toString("base64");
      const signed = { request_id: row.id, nonce: row.nonce, action_sha256: row.action_sha256, decision, expires_at: expiresAt, signature };
      const upd = await ctx.db.query(
        `update approvals set state = $2, decision = $3::jsonb, decided_at = now(), image = null where id = $1 and state = 'pending'`,
        [row.id, decision === "approve" ? "approved" : "denied", JSON.stringify(signed)],
      );
      if (!upd.rowCount) return reply.code(409).send({ error: "already_decided" });
      await ctx.hub.sendToDevice(row.device_id, { type: "approval_decided", request_id: row.id });
      void orgEvent(ctx, row.account_id, "approval.decided", { actor: req.user!.person_id, device_id: row.device_id, data: { approval_id: row.id, kind: row.kind, decision } });
      return { id: row.id, state: decision === "approve" ? "approved" : "denied" };
    });
  });
}
