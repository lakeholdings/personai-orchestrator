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
import { TEST_CONSOLE_HTML } from "./testConsolePage.js";

export const TEST_ACCOUNT = "acct_localtest";

const local = (req: FastifyRequest) => {
  const ip = req.socket.remoteAddress ?? "";
  return ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1";
};

export async function testConsoleRoutes(app: FastifyInstance, ctx: Ctx) {
  if (!ctx.config.TEST_MODE) return;

  const pw = ctx.config.TEST_CONSOLE_PASSWORD;
  const passwordOk = (req: FastifyRequest) => {
    const h = req.headers.authorization ?? "";
    if (!pw || !h.startsWith("Basic ")) return false;
    const decoded = Buffer.from(h.slice(6), "base64").toString("utf8");
    const given = decoded.slice(decoded.indexOf(":") + 1);
    return safeEqualHex(sha256Hex(given), sha256Hex(pw));
  };
  const onlyLocal = async (req: FastifyRequest, reply: FastifyReply) => {
    if (local(req) && !pw) return;
    if (passwordOk(req)) return;
    if (!pw) return reply.code(403).send({ error: "forbidden", message: "The test console only answers this computer." });
    const limited = await ctx.limiter.take(`testconsole:${req.ip}`, 30);
    if (limited) return reply.code(429).header("retry-after", limited).send({ error: "rate_limited" });
    return reply.code(401).header("www-authenticate", 'Basic realm="person.ai test server", charset="UTF-8"').send({ error: "password_required" });
  };

  app.get("/", { preHandler: onlyLocal }, async (_req, reply) => reply.redirect("/test"));

  app.get("/test", { preHandler: onlyLocal }, async (_req, reply) =>
    reply.header("content-type", "text/html; charset=utf-8").header("cache-control", "no-store").send(TEST_CONSOLE_HTML),
  );

  /** Makes sure the test account exists with an active plan, and signs the console in as it. */
  app.post("/test/api/session", { preHandler: onlyLocal }, async () => {
    if (!(await getAccount(ctx.db, TEST_ACCOUNT))) {
      await upsertAccount(ctx.db, {
        id: TEST_ACCOUNT, email: "test@person.ai.local", display_name: "Local test", status: "active", stripe_customer_id: null,
      });
      const now = new Date();
      await setEntitlements(ctx.db, TEST_ACCOUNT, {
        plan: "personai_99_monthly", status: "active",
        current_period_start: now.toISOString(),
        current_period_end: new Date(now.getTime() + 365 * 86400_000).toISOString(),
        grace_ends_at: null, cancel_at_period_end: false, computers_allowed: 5,
        hosted_ai: {}, byok_allowed: false, max_file_mb: 512, source_event_at: now.toISOString(),
      });
    }
    const t = await mintUserToken(ctx.db, { account_id: TEST_ACCOUNT, session_id: "test-console", scopes: ["owner", "approve"] });
    return {
      token: t.token,
      expires_at: t.expires_at,
      account_id: TEST_ACCOUNT,
      backend_url: ctx.config.PUBLIC_API_URL,
      mcp_url: ctx.config.MCP_PUBLIC_URL,
    };
  });
}
