/**
 * OAuth 2.1 for AI apps that connect by URL (Claude.ai and Claude Desktop connectors, ChatGPT,
 * Claude Code, MCP Inspector), as the MCP authorization spec asks:
 *
 *   /.well-known/oauth-protected-resource[/mcp]   RFC 9728: which server signs people in
 *   /.well-known/oauth-authorization-server       RFC 8414: its endpoints
 *   POST /oauth/register                           RFC 7591: apps register themselves (public clients)
 *   GET  /oauth/authorize                          the person signs in and picks a computer
 *   POST /oauth/token                              code (+ PKCE S256) -> access token; refresh
 *
 * The access token is an ordinary pai_ key for the chosen computer, named after the app. So the
 * owner sees it in the app's key list and can revoke it there like any other key.
 *
 * Who is signing in: on a test server, whoever has the test console password. Production
 * sign-in goes through the person.ai website and isn't wired up yet (the page says so).
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import type { Ctx } from "../context.js";
import { newId, randomString, sha256Hex, safeEqualHex } from "../util/crypto.js";
import { createKey } from "../store/keys.js";
import { devicesForAccount } from "../store/devices.js";
import { consoleAuth, ensureTestAccount } from "../routes/testConsole.js";
import { authorizePage, errorPage } from "./pages.js";

const CODE_TTL_S = 600;

const RegisterBody = z.object({
  redirect_uris: z.array(z.string().url().max(2000)).min(1).max(10),
  client_name: z.string().max(200).optional(),
  token_endpoint_auth_method: z.string().max(50).optional(),
  grant_types: z.array(z.string()).optional(),
  response_types: z.array(z.string()).optional(),
  scope: z.string().max(500).optional(),
});

const AuthorizeQuery = z.object({
  response_type: z.literal("code"),
  client_id: z.string().min(1).max(200),
  redirect_uri: z.string().url().max(2000),
  code_challenge: z.string().min(43).max(128),
  code_challenge_method: z.literal("S256"),
  state: z.string().max(2000).optional(),
  scope: z.string().max(500).optional(),
  resource: z.string().max(2000).optional(),
});

const ApproveBody = AuthorizeQuery.extend({
  device_id: z.string().min(1).max(100),
  password: z.string().max(500).optional(),
});

/** https anywhere, or http only back to this same machine (Claude Code's local callback). */
function redirectAllowed(uri: string): boolean {
  try {
    const u = new URL(uri);
    if (u.hash) return false;
    if (u.protocol === "https:") return true;
    if (u.protocol === "http:") return ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
    // Native apps' private-use schemes (e.g. cursor://) are allowed; javascript:, data: and friends aren't.
    return /^[a-z][a-z0-9+.-]*\.[a-z0-9+.-]+:$|^(cursor|vscode|vscode-insiders|claude):$/.test(u.protocol);
  } catch {
    return false;
  }
}

interface ClientRow {
  client_id: string;
  client_name: string | null;
  redirect_uris: string[];
}

async function getClient(ctx: Ctx, id: string): Promise<ClientRow | null> {
  const r = await ctx.db.query<ClientRow>("select client_id, client_name, redirect_uris from oauth_clients where client_id = $1", [id]);
  return r.rows[0] ?? null;
}

function withParams(uri: string, params: Record<string, string | undefined>): string {
  const u = new URL(uri);
  for (const [k, v] of Object.entries(params)) if (v !== undefined) u.searchParams.set(k, v);
  return u.toString();
}

const html = (reply: FastifyReply, code: number, body: string) =>
  reply.code(code).header("content-type", "text/html; charset=utf-8").header("cache-control", "no-store")
    .header("x-frame-options", "DENY").header("content-security-policy", "frame-ancestors 'none'").send(body);

const tokenError = (reply: FastifyReply, code: number, error: string, description: string) =>
  reply.code(code).header("cache-control", "no-store").send({ error, error_description: description });

export async function oauthRoutes(app: FastifyInstance, ctx: Ctx) {
  const issuer = ctx.config.PUBLIC_API_URL.replace(/\/$/, "");
  const auth = consoleAuth(ctx.config);
  const signInAvailable = ctx.config.TEST_MODE;

  // Token requests arrive form-encoded (RFC 6749).
  app.addContentTypeParser("application/x-www-form-urlencoded", { parseAs: "string" }, (_req, body, done) => {
    done(null, Object.fromEntries(new URLSearchParams(body as string)));
  });

  const resourceMetadata = async () => ({
    resource: ctx.config.MCP_PUBLIC_URL,
    authorization_servers: [issuer],
    bearer_methods_supported: ["header"],
    resource_name: "person.ai",
  });
  app.get("/.well-known/oauth-protected-resource", resourceMetadata);
  app.get("/.well-known/oauth-protected-resource/mcp", resourceMetadata);

  const serverMetadata = async () => ({
    issuer,
    authorization_endpoint: `${issuer}/oauth/authorize`,
    token_endpoint: `${issuer}/oauth/token`,
    registration_endpoint: `${issuer}/oauth/register`,
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
    scopes_supported: ["full"],
  });
  app.get("/.well-known/oauth-authorization-server", serverMetadata);
  app.get("/.well-known/openid-configuration", serverMetadata);

  app.post("/oauth/register", async (req, reply) => {
    const limited = await ctx.limiter.take(`oauthreg:${req.ip}`, 30);
    if (limited) return reply.code(429).header("retry-after", limited).send({ error: "rate_limited" });
    const b = RegisterBody.safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: "invalid_client_metadata", error_description: b.error.issues[0]?.message });
    const bad = b.data.redirect_uris.find((u) => !redirectAllowed(u));
    if (bad) return reply.code(400).send({ error: "invalid_redirect_uri", error_description: `not allowed: ${bad}` });
    const clientId = newId("pcl", 16);
    await ctx.db.query("insert into oauth_clients (client_id, client_name, redirect_uris) values ($1,$2,$3)", [
      clientId, b.data.client_name ?? null, JSON.stringify(b.data.redirect_uris),
    ]);
    return reply.code(201).send({
      client_id: clientId,
      client_id_issued_at: Math.floor(Date.now() / 1000),
      client_name: b.data.client_name,
      redirect_uris: b.data.redirect_uris,
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    });
  });

  /** Checks an authorization request. Errors that can't safely go back to the app are shown here. */
  const checkRequest = async (q: unknown, reply: FastifyReply) => {
    const raw = (q ?? {}) as Record<string, string>;
    const client = raw.client_id ? await getClient(ctx, raw.client_id) : null;
    if (!client) return { error: html(reply, 400, errorPage("This app isn't registered with person.ai. Remove the connector and add it again.")) };
    if (!raw.redirect_uri || !client.redirect_uris.includes(raw.redirect_uri)) {
      return { error: html(reply, 400, errorPage("The app sent a return address person.ai doesn't know. Remove the connector and add it again.")) };
    }
    const p = AuthorizeQuery.safeParse(raw);
    if (!p.success) {
      const issue = p.error.issues[0];
      const field = String(issue?.path[0] ?? "");
      const error = field === "response_type" ? "unsupported_response_type" : "invalid_request";
      return { error: reply.redirect(withParams(raw.redirect_uri, { error, error_description: `${field}: ${issue?.message}`, state: raw.state })) };
    }
    return { client, q: p.data };
  };

  app.get("/oauth/authorize", async (req, reply) => {
    const c = await checkRequest(req.query, reply);
    if ("error" in c) return c.error;
    if (!signInAvailable) {
      return html(reply, 501, errorPage("Signing in with person.ai from AI apps isn't available on this server yet. Use a key from the person.ai app instead."));
    }
    const accountId = await ensureTestAccount(ctx);
    const devices = (await devicesForAccount(ctx.db, accountId)).map((d) => ({ id: d.id, name: d.name }));
    return html(reply, 200, authorizePage({
      appName: c.client.client_name ?? "An AI app",
      redirectHost: new URL(c.q.redirect_uri).host,
      devices,
      needsPassword: auth.needsPassword && !auth.allowed(req),
      params: c.q,
    }));
  });

  app.post("/oauth/authorize", async (req, reply) => {
    const limited = await ctx.limiter.take(`oauthapprove:${req.ip}`, 20);
    if (limited) return reply.code(429).header("retry-after", limited).send({ error: "rate_limited", message: "Too many tries. Wait a minute." });
    const b = ApproveBody.safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: "invalid_request", message: b.error.issues[0]?.message });
    const client = await getClient(ctx, b.data.client_id);
    if (!client || !client.redirect_uris.includes(b.data.redirect_uri)) return reply.code(400).send({ error: "invalid_client", message: "Unknown app or return address." });
    if (!signInAvailable) return reply.code(501).send({ error: "unavailable" });
    if (!auth.allowed(req) && !(b.data.password && auth.passwordOk(b.data.password))) {
      return reply.code(401).send({ error: "wrong_password", message: auth.needsPassword ? "That isn't the password." : "Not allowed from here." });
    }
    const accountId = await ensureTestAccount(ctx);
    const device = (await devicesForAccount(ctx.db, accountId)).find((d) => d.id === b.data.device_id);
    if (!device) return reply.code(400).send({ error: "invalid_request", message: "Pick one of your computers." });
    const code = `pac_${randomString(40)}`;
    await ctx.db.query(
      `insert into oauth_codes (code_sha256, client_id, redirect_uri, code_challenge, account_id, device_id, expires_at)
       values ($1,$2,$3,$4,$5,$6, now() + make_interval(secs => $7))`,
      [sha256Hex(code), client.client_id, b.data.redirect_uri, b.data.code_challenge, accountId, device.id, CODE_TTL_S],
    );
    req.log.info({ client_id: client.client_id, device_id: device.id }, "oauth: computer access approved");
    return { redirect: withParams(b.data.redirect_uri, { code, state: b.data.state, iss: issuer }) };
  });

  app.post("/oauth/token", async (req, reply) => {
    const limited = await ctx.limiter.take(`oauthtoken:${req.ip}`, 60);
    if (limited) return reply.code(429).header("retry-after", limited).send({ error: "rate_limited" });
    const b = (req.body ?? {}) as Record<string, string | undefined>;
    if (b.grant_type === "authorization_code") return exchangeCode(ctx, reply, b);
    if (b.grant_type === "refresh_token") return refresh(ctx, reply, b);
    return tokenError(reply, 400, "unsupported_grant_type", "Use authorization_code or refresh_token.");
  });
}

async function issue(ctx: Ctx, reply: FastifyReply, p: { client: ClientRow; accountId: string; deviceId: string; oldRefresh?: string }) {
  const { key, record } = await createKey(ctx.db, {
    account_id: p.accountId, device_id: p.deviceId,
    name: `${(p.client.client_name ?? "AI app").slice(0, 60)} (signed in)`,
    scopes: ["full"], expires_at: null, allowed_clients: [],
  });
  const refreshToken = `par_${randomString(48)}`;
  await ctx.db.query(
    "insert into oauth_refresh (token_sha256, client_id, account_id, device_id, key_id) values ($1,$2,$3,$4,$5)",
    [sha256Hex(refreshToken), p.client.client_id, p.accountId, p.deviceId, record.id],
  );
  await ctx.hub.sendToDevice(p.deviceId, { type: "state_changed" });
  return reply.header("cache-control", "no-store").header("pragma", "no-cache").send({
    access_token: key,
    token_type: "Bearer",
    refresh_token: refreshToken,
    scope: "full",
  });
}

async function exchangeCode(ctx: Ctx, reply: FastifyReply, b: Record<string, string | undefined>) {
  if (!b.code || !b.code_verifier || !b.client_id || !b.redirect_uri) {
    return tokenError(reply, 400, "invalid_request", "code, code_verifier, client_id and redirect_uri are required");
  }
  // One use only: the update marks it used, so a replayed code finds nothing.
  const r = await ctx.db.query<{ client_id: string; redirect_uri: string; code_challenge: string; account_id: string; device_id: string }>(
    `update oauth_codes set used_at = now()
      where code_sha256 = $1 and used_at is null and expires_at > now()
      returning client_id, redirect_uri, code_challenge, account_id, device_id`,
    [sha256Hex(b.code)],
  );
  const c = r.rows[0];
  if (!c || c.client_id !== b.client_id || c.redirect_uri !== b.redirect_uri) {
    return tokenError(reply, 400, "invalid_grant", "The code is unknown, used, expired, or for another app.");
  }
  const challenge = Buffer.from(sha256Hex(b.code_verifier), "hex").toString("base64url");
  if (challenge !== c.code_challenge) return tokenError(reply, 400, "invalid_grant", "PKCE check failed.");
  const client = await getClient(ctx, c.client_id);
  if (!client) return tokenError(reply, 400, "invalid_client", "Unknown app.");
  return issue(ctx, reply, { client, accountId: c.account_id, deviceId: c.device_id });
}

async function refresh(ctx: Ctx, reply: FastifyReply, b: Record<string, string | undefined>) {
  if (!b.refresh_token) return tokenError(reply, 400, "invalid_request", "refresh_token is required");
  // Rotation: the old refresh token and its key end here; a new pair is issued.
  const r = await ctx.db.query<{ client_id: string; account_id: string; device_id: string; key_id: string }>(
    `update oauth_refresh set revoked_at = now() where token_sha256 = $1 and revoked_at is null
      returning client_id, account_id, device_id, key_id`,
    [sha256Hex(b.refresh_token)],
  );
  const row = r.rows[0];
  if (!row || (b.client_id && !safeEqualHex(sha256Hex(b.client_id), sha256Hex(row.client_id)))) {
    return tokenError(reply, 400, "invalid_grant", "The refresh token is unknown or already used.");
  }
  // Still allowed? The owner may have revoked the key or unlinked the computer.
  const live = await ctx.db.query(
    `select 1 from api_keys k join devices d on d.id = k.device_id
      where k.id = $1 and k.revoked_at is null and d.unlinked_at is null`,
    [row.key_id],
  );
  if (!live.rowCount) return tokenError(reply, 400, "invalid_grant", "Access to this computer was removed. Sign in again.");
  await ctx.db.query("update api_keys set revoked_at = now() where id = $1", [row.key_id]);
  const client = await getClient(ctx, row.client_id);
  if (!client) return tokenError(reply, 400, "invalid_client", "Unknown app.");
  return issue(ctx, reply, { client, accountId: row.account_id, deviceId: row.device_id });
}

export type { FastifyRequest };
