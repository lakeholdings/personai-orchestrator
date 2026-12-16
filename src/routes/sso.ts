/**
 * Single sign-on for organizations (OpenID Connect, authorization code + PKCE). The organization's
 * owner registers its identity provider (Okta, Entra ID, Google Workspace, ...). A person then signs
 * in at /sso/<org>/start; the provider vouches for their email, and only an ACTIVE member of the
 * organization with that verified email gets in. Removing them from the organization (or from the
 * provider) ends it. "Required" makes SSO the only way in for everyone but owners.
 */
import { createHash, createPublicKey, verify as verifySig, type JsonWebKey } from "node:crypto";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { bearer, type Ctx } from "../context.js";
import { checkUserToken, mintOrgToken } from "../store/userTokens.js";
import { getOrg, roleIn } from "../store/orgs.js";
import { randomString, sha256Hex } from "../util/crypto.js";

const SsoBody = z.object({
  issuer: z.string().trim().url().max(500),
  client_id: z.string().trim().min(1).max(500),
  /** Leave out to keep the current one. */
  client_secret: z.string().min(1).max(2000).optional(),
  email_domains: z.array(z.string().trim().toLowerCase().regex(/^[a-z0-9.-]+\.[a-z]{2,}$/)).max(20).default([]),
  required: z.boolean().default(false),
});

interface Discovery {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
}
const discoCache = new Map<string, { at: number; d: Discovery }>();
const jwksCache = new Map<string, { at: number; keys: (JsonWebKey & { kid?: string; alg?: string })[] }>();

export interface SsoRow {
  org_id: string;
  issuer: string;
  client_id: string;
  client_secret: string;
  email_domains: string[];
  required: boolean;
}

export async function ssoFor(ctx: Pick<Ctx, "db">, orgId: string): Promise<SsoRow | null> {
  const r = await ctx.db.query<SsoRow>("select org_id, issuer, client_id, client_secret, email_domains, required from org_sso where org_id = $1", [orgId]);
  return r.rows[0] ?? null;
}

async function discover(issuer: string, testMode: boolean): Promise<Discovery> {
  const hit = discoCache.get(issuer);
  if (hit && Date.now() - hit.at < 3600_000) return hit.d;
  const u = new URL(issuer);
  if (u.protocol !== "https:" && !testMode) throw new Error("The issuer must use https.");
  const res = await fetch(`${issuer.replace(/\/$/, "")}/.well-known/openid-configuration`, { signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error(`The provider answered ${res.status}.`);
  const d = (await res.json()) as Discovery;
  if (!d.authorization_endpoint || !d.token_endpoint || !d.jwks_uri) throw new Error("The provider's configuration is incomplete.");
  if (d.issuer.replace(/\/$/, "") !== issuer.replace(/\/$/, "")) throw new Error("The provider names a different issuer.");
  discoCache.set(issuer, { at: Date.now(), d });
  return d;
}

async function jwks(uri: string, refresh = false) {
  const hit = jwksCache.get(uri);
  if (hit && !refresh && Date.now() - hit.at < 3600_000) return hit.keys;
  const res = await fetch(uri, { signal: AbortSignal.timeout(8000) });
  if (!res.ok) throw new Error("couldn't read the provider's keys");
  const keys = ((await res.json()) as { keys: (JsonWebKey & { kid?: string; alg?: string })[] }).keys ?? [];
  jwksCache.set(uri, { at: Date.now(), keys });
  return keys;
}

const b64url = (s: string) => Buffer.from(s, "base64url");

/** Verifies an ID token's signature (RS256/ES256) and claims. Returns its claims. */
export async function verifyIdToken(
  idToken: string,
  p: { jwks_uri: string; issuer: string; client_id: string; nonce: string },
): Promise<Record<string, unknown>> {
  const parts = idToken.split(".");
  if (parts.length !== 3) throw new Error("malformed id_token");
  const header = JSON.parse(b64url(parts[0]!).toString("utf8")) as { alg?: string; kid?: string };
  const claims = JSON.parse(b64url(parts[1]!).toString("utf8")) as Record<string, unknown>;
  if (header.alg !== "RS256" && header.alg !== "ES256") throw new Error("unsupported signing algorithm");
  const pick = (keys: (JsonWebKey & { kid?: string })[]) => keys.find((k) => (!header.kid || k.kid === header.kid) && k.kty === (header.alg === "RS256" ? "RSA" : "EC"));
  let jwk = pick(await jwks(p.jwks_uri));
  if (!jwk) jwk = pick(await jwks(p.jwks_uri, true)); // the provider rotated its keys
  if (!jwk) throw new Error("unknown signing key");
  const key = createPublicKey({ key: jwk, format: "jwk" });
  const data = Buffer.from(`${parts[0]}.${parts[1]}`);
  const sig = b64url(parts[2]!);
  const ok = header.alg === "RS256"
    ? verifySig("RSA-SHA256", data, key, sig)
    : verifySig("SHA256", data, { key, dsaEncoding: "ieee-p1363" }, sig);
  if (!ok) throw new Error("bad signature");
  const now = Math.floor(Date.now() / 1000);
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (String(claims.iss).replace(/\/$/, "") !== p.issuer.replace(/\/$/, "")) throw new Error("wrong issuer");
  if (!aud.includes(p.client_id)) throw new Error("wrong audience");
  if (typeof claims.exp !== "number" || claims.exp < now - 60) throw new Error("expired");
  if (typeof claims.iat === "number" && claims.iat > now + 300) throw new Error("issued in the future");
  if (claims.nonce !== p.nonce) throw new Error("wrong nonce");
  return claims;
}

export async function ssoRoutes(app: FastifyInstance, ctx: Ctx) {
  const redirectUri = `${ctx.config.PUBLIC_API_URL.replace(/\/$/, "")}/sso/callback`;

  const page = (reply: FastifyReply, code: number, title: string, msg: string) =>
    reply.code(code).header("content-type", "text/html; charset=utf-8").header("cache-control", "no-store").send(
      `<!DOCTYPE html><meta name="viewport" content="width=device-width,initial-scale=1"><title>person.ai sign-in</title>` +
      `<body style="font:16px system-ui;background:#121110;color:#F6F3EE;display:grid;place-items:center;min-height:90vh;text-align:center">` +
      `<div><h2>${title}</h2><p style="color:#9c958d;max-width:420px">${msg}</p></div></body>`,
    );

  // ---- configuration (owners set it, admins see it)
  const owner = async (req: FastifyRequest<{ Params: { org: string } }>, reply: FastifyReply, min: "owner" | "admin") => {
    const t = bearer(req.headers.authorization);
    const u = t ? await checkUserToken(ctx.db, t) : null;
    if (!u) { reply.code(401).send({ error: "unauthorized" }); return null; }
    if (u.org_id && u.org_id !== req.params.org) { reply.code(404).send({ error: "not_found" }); return null; }
    const role = await roleIn(ctx.db, req.params.org, u.person_id);
    if (!role) { reply.code(404).send({ error: "not_found" }); return null; }
    if (min === "owner" ? role !== "owner" : role === "member") { reply.code(403).send({ error: "forbidden", message: "Only an owner can change sign-in settings." }); return null; }
    return u;
  };

  app.get<{ Params: { org: string } }>("/v1/orgs/:org/sso", async (req, reply) => {
    if (!(await owner(req, reply, "admin"))) return reply;
    const s = await ssoFor(ctx, req.params.org);
    return {
      configured: Boolean(s),
      sso: s ? { issuer: s.issuer, client_id: s.client_id, email_domains: s.email_domains, required: s.required } : null,
      redirect_uri: redirectUri,
      sign_in_url: `${ctx.config.PUBLIC_API_URL.replace(/\/$/, "")}/sso/${encodeURIComponent(req.params.org)}/start`,
    };
  });

  app.put<{ Params: { org: string } }>("/v1/orgs/:org/sso", async (req, reply) => {
    const u = await owner(req, reply, "owner");
    if (!u) return reply;
    const b = SsoBody.safeParse(req.body);
    if (!b.success) return reply.code(400).send({ error: "bad_request", message: b.error.issues[0]?.message });
    const prev = await ssoFor(ctx, req.params.org);
    const secret = b.data.client_secret ?? prev?.client_secret;
    if (!secret) return reply.code(400).send({ error: "bad_request", message: "client_secret is required" });
    try {
      await discover(b.data.issuer, ctx.config.TEST_MODE);
    } catch (e) {
      return reply.code(400).send({ error: "bad_issuer", message: `Couldn't read the provider's OpenID configuration: ${(e as Error).message}` });
    }
    await ctx.db.query(
      `insert into org_sso (org_id, issuer, client_id, client_secret, email_domains, required, updated_by) values ($1,$2,$3,$4,$5,$6,$7)
       on conflict (org_id) do update set issuer = excluded.issuer, client_id = excluded.client_id, client_secret = excluded.client_secret,
         email_domains = excluded.email_domains, required = excluded.required, updated_by = excluded.updated_by, updated_at = now()`,
      [req.params.org, b.data.issuer, b.data.client_id, secret, b.data.email_domains, b.data.required, u.person_id],
    );
    return { ok: true };
  });

  app.delete<{ Params: { org: string } }>("/v1/orgs/:org/sso", async (req, reply) => {
    if (!(await owner(req, reply, "owner"))) return reply;
    await ctx.db.query("delete from org_sso where org_id = $1", [req.params.org]);
    return { ok: true };
  });

  // ---- sign-in
  app.get<{ Params: { org: string } }>("/sso/:org/start", async (req, reply) => {
    const limited = await ctx.limiter.take(`sso:${req.ip}`, 30);
    if (limited) return page(reply, 429, "Too many tries", "Wait a minute and try again.");
    const s = await ssoFor(ctx, req.params.org);
    const org = s ? await getOrg(ctx.db, req.params.org) : null;
    if (!s || !org) return page(reply, 404, "Single sign-on isn't set up", "Ask your administrator for your organization's sign-in link.");
    let d: Discovery;
    try {
      d = await discover(s.issuer, ctx.config.TEST_MODE);
    } catch {
      return page(reply, 502, "Your sign-in provider isn't answering", "Try again in a minute.");
    }
    const state = randomString(40);
    const nonce = randomString(32);
    const verifier = randomString(64);
    await ctx.db.query("delete from sso_states where expires_at < now()");
    await ctx.db.query(
      "insert into sso_states (state_sha256, org_id, nonce, code_verifier, expires_at) values ($1,$2,$3,$4, now() + interval '10 minutes')",
      [sha256Hex(state), org.id, nonce, verifier],
    );
    const u = new URL(d.authorization_endpoint);
    u.searchParams.set("response_type", "code");
    u.searchParams.set("client_id", s.client_id);
    u.searchParams.set("redirect_uri", redirectUri);
    u.searchParams.set("scope", "openid email profile");
    u.searchParams.set("state", state);
    u.searchParams.set("nonce", nonce);
    u.searchParams.set("code_challenge", createHash("sha256").update(verifier).digest("base64url"));
    u.searchParams.set("code_challenge_method", "S256");
    return reply.redirect(u.toString());
  });

  app.get<{ Querystring: { code?: string; state?: string; error?: string } }>("/sso/callback", async (req, reply) => {
    if (req.query.error || !req.query.code || !req.query.state) return page(reply, 400, "Sign-in was cancelled", "Start again from your organization's sign-in link.");
    const st = (await ctx.db.query<{ org_id: string; nonce: string; code_verifier: string }>(
      "delete from sso_states where state_sha256 = $1 and expires_at > now() returning org_id, nonce, code_verifier",
      [sha256Hex(req.query.state)],
    )).rows[0];
    if (!st) return page(reply, 400, "That sign-in expired", "Start again from your organization's sign-in link.");
    const s = await ssoFor(ctx, st.org_id);
    if (!s) return page(reply, 404, "Single sign-on isn't set up", "Ask your administrator.");
    let claims: Record<string, unknown>;
    try {
      const d = await discover(s.issuer, ctx.config.TEST_MODE);
      const res = await fetch(d.token_endpoint, {
        method: "POST",
        signal: AbortSignal.timeout(10_000),
        headers: { "content-type": "application/x-www-form-urlencoded", authorization: `Basic ${Buffer.from(`${encodeURIComponent(s.client_id)}:${encodeURIComponent(s.client_secret)}`).toString("base64")}` },
        body: new URLSearchParams({ grant_type: "authorization_code", code: req.query.code, redirect_uri: redirectUri, code_verifier: st.code_verifier }).toString(),
      });
      const tok = (await res.json().catch(() => ({}))) as { id_token?: string };
      if (!res.ok || !tok.id_token) throw new Error(`token endpoint answered ${res.status}`);
      claims = await verifyIdToken(tok.id_token, { jwks_uri: d.jwks_uri, issuer: s.issuer, client_id: s.client_id, nonce: st.nonce });
    } catch (e) {
      req.log.warn({ err: (e as Error).message, org: st.org_id }, "sso sign-in failed");
      return page(reply, 401, "Couldn't sign you in", "Your sign-in provider's answer didn't check out. Try again, or ask your administrator.");
    }
    const email = typeof claims.email === "string" ? claims.email.trim().toLowerCase() : "";
    if (!email || claims.email_verified === false) return page(reply, 403, "No verified email", "Your sign-in provider didn't share a verified email address.");
    const domain = email.split("@")[1] ?? "";
    if (s.email_domains.length && !s.email_domains.includes(domain)) return page(reply, 403, "Not allowed", "That account's email domain isn't allowed for this organization.");
    // The verified email must belong to an active member of this organization.
    const m = (await ctx.db.query<{ account_id: string }>(
      `select m.account_id from org_members m join accounts a on a.id = m.account_id
        where m.org_id = $1 and m.removed_at is null and a.status = 'active' and lower(a.email) = $2
        order by m.added_at limit 1`,
      [st.org_id, email],
    )).rows[0];
    if (!m) {
      req.log.info({ org: st.org_id }, "sso sign-in by a non-member refused");
      return page(reply, 403, "You're not a member of this organization", "Ask an administrator to add you.");
    }
    const t = await mintOrgToken(ctx.db, { org_id: st.org_id, person_id: m.account_id, session_id: `sso:${st.org_id}:${randomString(12)}` });
    return reply.redirect(`/fleet?org=${encodeURIComponent(st.org_id)}#token=${t.token}`);
  });
}
