/**
 * Test console (TEST_MODE=1 only, never in production): a page at /test that stands in for the
 * person.ai website while there is no Replit backend. It makes one test account, approves the
 * desktop app's link code, creates MCP keys and calls the MCP gateway like an outside AI would.
 *
 * It answers requests from this computer (127.0.0.1 / ::1) only, unless TEST_CONSOLE_PASSWORD is
 * set (a test server in the cloud): then anyone with the password (HTTP Basic, any user name).
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Ctx } from "../context.js";
import { safeEqualHex, sha256Hex } from "../util/crypto.js";
import { getAccount, setEntitlements, upsertAccount } from "../store/accounts.js";
import { mintUserToken } from "../store/userTokens.js";
import { diag } from "../diag.js";
import { createKey, revokeKey } from "../store/keys.js";
import { deviceById } from "../store/devices.js";
import { afterKeyRevoked } from "./device.js";
import { recent } from "../mcp/recent.js";
import { grantCredits } from "../agent/store.js";
import type { AgentService } from "../agent/runner.js";
import { checkModels } from "../agent/selfTest.js";
import { TEST_CONSOLE_HTML, TEST_LOGIN_HTML } from "./testConsolePage.js";

export const TEST_ACCOUNT = "acct_localtest";

const local = (req: FastifyRequest) => {
  const ip = req.socket.remoteAddress ?? "";
  return ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1";
};

/** The one account a test server has: active plan, room for 5 computers. */
export async function ensureTestAccount(ctx: Ctx): Promise<string> {
  if (!(await getAccount(ctx.db, TEST_ACCOUNT))) {
    await upsertAccount(ctx.db, {
      id: TEST_ACCOUNT, email: "test@person.ai.local", display_name: "Local test", status: "active", stripe_customer_id: null,
    });
    const now = new Date();
    await setEntitlements(ctx.db, TEST_ACCOUNT, {
      plan: "plus", status: "active",
      current_period_start: now.toISOString(),
      current_period_end: new Date(now.getTime() + 365 * 86400_000).toISOString(),
      grace_ends_at: null, cancel_at_period_end: false, computers_allowed: 10,
      hosted_ai: {}, byok_allowed: false, max_file_mb: 512, source_event_at: now.toISOString(), concurrent_tasks: 3,
    });
  }
  // The test account is on Plus (freemium): 10 computers, 3 tasks at once. Older test servers catch up here.
  await ctx.db.query(
    `update entitlements set plan = 'plus', computers_allowed = greatest(computers_allowed, 10), concurrent_tasks = greatest(concurrent_tasks, 3)
      where account_id = $1`,
    [TEST_ACCOUNT],
  );
  if (ctx.config.TEST_WELCOME_CREDITS > 0) {
    await grantCredits(ctx.db, TEST_ACCOUNT, ctx.config.TEST_WELCOME_CREDITS, "grant", "test-welcome");
  }
  return TEST_ACCOUNT;
}

/**
 * Who may use the test console (and approve OAuth sign-ins on a test server): this computer when
 * no password is set; otherwise whoever has the password (cookie after sign-in, or HTTP Basic).
 */
export function consoleAuth(config: Ctx["config"]) {
  const pw = config.TEST_CONSOLE_PASSWORD;
  // Signed-in browsers carry this cookie: a hash of the password, so changing the password signs everyone out.
  const COOKIE = "pai_test_console";
  const cookieValue = pw ? sha256Hex(`test-console|${pw}`) : "";
  const passwordOk = (given: string) => !!pw && safeEqualHex(sha256Hex(given), sha256Hex(pw));
  const cookieOk = (req: FastifyRequest) => {
    if (!pw) return false;
    for (const part of (req.headers.cookie ?? "").split(";")) {
      const [k, v] = part.trim().split("=");
      if (k === COOKIE && v && safeEqualHex(v, cookieValue)) return true;
    }
    return false;
  };
  const basicOk = (req: FastifyRequest) => {
    const h = req.headers.authorization ?? "";
    if (!pw || !h.startsWith("Basic ")) return false;
    const decoded = Buffer.from(h.slice(6), "base64").toString("utf8");
    return passwordOk(decoded.slice(decoded.indexOf(":") + 1));
  };
  const allowed = (req: FastifyRequest) => (local(req) && !pw) || cookieOk(req) || basicOk(req);
  return { allowed, passwordOk, needsPassword: !!pw, COOKIE, cookieValue };
}

export async function testConsoleRoutes(app: FastifyInstance, ctx: Ctx, agent?: AgentService) {
  if (!ctx.config.TEST_MODE) return;

  const pw = ctx.config.TEST_CONSOLE_PASSWORD;
  const { allowed, passwordOk, COOKIE, cookieValue } = consoleAuth(ctx.config);

  /** Pages: show the sign-in form. */
  const pageGuard = async (req: FastifyRequest, reply: FastifyReply) => {
    if (allowed(req)) return;
    if (!pw) return reply.code(403).send({ error: "forbidden", message: "The test console only answers this computer." });
    return reply.code(401).header("content-type", "text/html; charset=utf-8").header("cache-control", "no-store").send(TEST_LOGIN_HTML);
  };
  /** API calls: a plain 401. */
  const apiGuard = async (req: FastifyRequest, reply: FastifyReply) => {
    if (allowed(req)) return;
    if (!pw) return reply.code(403).send({ error: "forbidden", message: "The test console only answers this computer." });
    return reply.code(401).send({ error: "password_required" });
  };

  app.post("/test/login", async (req, reply) => {
    if (!pw) return reply.code(404).send({ error: "not_found" });
    const limited = await ctx.limiter.take(`testlogin:${req.ip}`, 10);
    if (limited) return reply.code(429).header("retry-after", limited).send({ error: "rate_limited", message: "Too many tries. Wait a minute." });
    const given = String((req.body as { password?: unknown } | null)?.password ?? "");
    if (!passwordOk(given)) return reply.code(401).send({ error: "wrong_password", message: "That isn't the password." });
    const secure = req.protocol === "https" ? "; Secure" : "";
    // "Stay signed in" (the default): a year (browsers cap at 400 days), so a phone asks once.
    // Off: until the browser closes. Changing the password signs everyone out.
    const remember = (req.body as { remember?: unknown } | null)?.remember !== false;
    const age = remember ? `; Max-Age=${365 * 86400}` : "";
    return reply
      .header("set-cookie", `${COOKIE}=${cookieValue}; Path=/; HttpOnly; SameSite=Lax${age}${secure}`)
      .send({ ok: true });
  });

  app.get("/", { preHandler: pageGuard }, async (_req, reply) => reply.redirect("/test"));

  app.get("/test", { preHandler: pageGuard }, async (_req, reply) =>
    reply.header("content-type", "text/html; charset=utf-8").header("cache-control", "no-store").send(TEST_CONSOLE_HTML),
  );

  /** Makes sure the test account exists with an active plan, and signs the console in as it. */
  app.post<{ Querystring: { as?: string } }>("/test/api/session", { preHandler: apiGuard }, async (req, reply) => {
    await ensureTestAccount(ctx);
    // ?as=<name>: another test person (their own account, no computers), for organization and
    // tenant-isolation checks. Without it: the one test account.
    let account = TEST_ACCOUNT;
    if (req.query.as) {
      const slug = req.query.as.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 30);
      if (!slug) return reply.code(400).send({ error: "bad_request" });
      account = `acct_test_${slug}`;
      if (!(await getAccount(ctx.db, account))) {
        await upsertAccount(ctx.db, { id: account, email: `${slug}@person.ai.local`, display_name: req.query.as.slice(0, 60), status: "active", stripe_customer_id: null });
      }
    }
    const t = await mintUserToken(ctx.db, { account_id: account, session_id: `test-console:${account}`, scopes: ["owner", "approve"] });
    return {
      token: t.token,
      expires_at: t.expires_at,
      account_id: account,
      backend_url: ctx.config.PUBLIC_API_URL,
      relay_url: ctx.config.RELAY_PUBLIC_URL,
      mcp_url: ctx.config.MCP_PUBLIC_URL,
    };
  });

  // ---- Saved connections (test servers only): a key kept readable, so its address and header
  // can be copied again later. Real accounts never get this; their keys are shown once.
  const connView = (r: { key_id: string; label: string; key_plain: string; device_id: string; device_name: string | null; created_at: Date | string; last_used_at: Date | string | null }) => ({
    key_id: r.key_id,
    label: r.label,
    device_id: r.device_id,
    device_name: r.device_name,
    created_at: new Date(r.created_at).toISOString(),
    last_used_at: r.last_used_at ? new Date(r.last_used_at).toISOString() : null,
    mcp_url: ctx.config.MCP_PUBLIC_URL,
    header: `Authorization: Bearer ${r.key_plain}`,
    key: r.key_plain,
    link: `${ctx.config.MCP_PUBLIC_URL}/k/${r.key_plain}`,
  });

  app.get("/test/api/connections", { preHandler: apiGuard }, async (_req, reply) => {
    await ensureTestAccount(ctx);
    const r = await ctx.db.query<Parameters<typeof connView>[0]>(
      `select c.key_id, c.label, c.key_plain, c.created_at, k.device_id, k.last_used_at, d.name as device_name
         from test_saved_connections c
         join api_keys k on k.id = c.key_id
         left join devices d on d.id = k.device_id
        where k.account_id = $1 and k.revoked_at is null
        order by c.created_at desc`,
      [TEST_ACCOUNT],
    );
    return reply.header("cache-control", "no-store").send({ connections: r.rows.map(connView) });
  });

  app.post("/test/api/connections", { preHandler: apiGuard }, async (req, reply) => {
    await ensureTestAccount(ctx);
    const b = (req.body ?? {}) as { device_id?: unknown; label?: unknown };
    const deviceId = typeof b.device_id === "string" ? b.device_id : "";
    const label = (typeof b.label === "string" ? b.label.trim() : "").slice(0, 80) || `Connection ${new Date().toISOString().slice(0, 16).replace("T", " ")}`;
    const d = await deviceById(ctx.db, deviceId);
    if (!d || d.account_id !== TEST_ACCOUNT) return reply.code(404).send({ error: "not_found", message: "No such computer." });
    const { key, record } = await createKey(ctx.db, {
      account_id: TEST_ACCOUNT, device_id: d.id, name: label, scopes: ["full"], expires_at: null, allowed_clients: [],
    });
    await ctx.db.query(`insert into test_saved_connections (key_id, label, key_plain) values ($1,$2,$3)`, [record.id, label, key]);
    await ctx.hub.sendToDevice(d.id, { type: "state_changed" });
    return reply.header("cache-control", "no-store").send(connView({
      key_id: record.id, label, key_plain: key, device_id: d.id, device_name: d.name, created_at: new Date(), last_used_at: null,
    }));
  });

  app.delete<{ Params: { id: string } }>("/test/api/connections/:id", { preHandler: apiGuard }, async (req, reply) => {
    const k = await revokeKey(ctx.db, req.params.id, { account_id: TEST_ACCOUNT });
    if (!k) return reply.code(404).send({ error: "not_found" });
    await ctx.db.query(`delete from test_saved_connections where key_id = $1`, [k.id]);
    await afterKeyRevoked(ctx, k.id, k.device_id);
    return { ok: true };
  });

  /** The last MCP calls made with this account's keys: method, time taken, size, outcome. */
  app.get("/test/api/calls", { preHandler: apiGuard }, async (_req, reply) => {
    const r = await ctx.db.query<{ id: string; name: string }>(`select id, name from api_keys where account_id = $1`, [TEST_ACCOUNT]);
    const names = new Map(r.rows.map((k) => [k.id, k.name]));
    const calls = recent.forKeys(new Set(names.keys())).map((c) => ({ ...c, key_name: names.get(c.key_id) ?? c.key_id }));
    return reply.header("cache-control", "no-store").send({ calls });
  });

  /** Sends every role's first models a tiny test request and reports what works. */
  app.post("/test/api/agent-check", { preHandler: apiGuard }, async (req, reply) => {
    if (!agent) return reply.code(503).send({ error: "no_agent" });
    const limited = await ctx.limiter.take(`agentcheck:${req.ip}`, 6);
    if (limited) return reply.code(429).send({ error: "rate_limited", message: "Wait a minute before checking again." });
    return reply.header("cache-control", "no-store").send(await checkModels(agent.router));
  });

  /** Why a computer is offline: when it last fetched its state and tried the relay. */
  app.get("/test/api/diagnostics", { preHandler: apiGuard }, async () => ({
    relay_url: ctx.config.RELAY_PUBLIC_URL,
    ...diag.snapshot(),
  }));
}
