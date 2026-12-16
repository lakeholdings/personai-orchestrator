/**
 * Bring your own AI keys (enterprise). An organization licensed for BYOK_MIN_COMPUTERS or more
 * computers (50 by default) may store its own Anthropic, OpenAI or Gemini key. The hosted agent
 * then runs the single-step actor calls on that key; the classifier, planner, checkers, summary
 * and routing stay on person.ai's own keys, so the orchestration never runs on the customer's
 * account. Keys are sealed with AES-256-GCM (bound to the account and provider), never returned,
 * never logged; only the last 4 characters show.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import type { Ctx } from "../context.js";
import type { Db } from "../db/pool.js";

export const BYOK_PROVIDERS = ["anthropic", "openai", "gemini"] as const;
export type ByokProvider = (typeof BYOK_PROVIDERS)[number];

/** The actor model used with each provider's key unless the organization names another. */
export const BYOK_DEFAULT_MODELS: Record<ByokProvider, string> = {
  anthropic: "claude-sonnet-5-5",
  openai: "gpt-5.6-terra",
  gemini: "gemini-3.8-flash",
};

type Config = Ctx["config"];

/** The sealing key: BYOK_ENCRYPTION_KEY, or on a test server one derived from its own secret. */
export function byokSecret(config: Config): Buffer | null {
  const k = config.BYOK_ENCRYPTION_KEY?.trim();
  if (k) {
    if (/^[0-9a-f]{64}$/i.test(k)) return Buffer.from(k, "hex");
    const b = Buffer.from(k, "base64");
    if (b.length === 32) return b;
    return createHash("sha256").update(`byok|${k}`).digest();
  }
  if (!config.TEST_MODE) return null;
  const first = config.INTERNAL_SECRET_REPLIT_TO_ORCH.split(",")[0]!.trim();
  return createHash("sha256").update(`byok-test-key|${first}`).digest();
}

const aad = (accountId: string, provider: string) => Buffer.from(`personai-byok:v1:${accountId}:${provider}`);

export function seal(secret: Buffer, accountId: string, provider: string, key: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", secret, iv);
  c.setAAD(aad(accountId, provider));
  const ct = Buffer.concat([c.update(key, "utf8"), c.final()]);
  return ["v1", iv.toString("base64url"), c.getAuthTag().toString("base64url"), ct.toString("base64url")].join(".");
}

export function unseal(secret: Buffer, accountId: string, provider: string, sealed: string): string {
  const [v, iv, tag, ct] = sealed.split(".");
  if (v !== "v1" || !iv || !tag || !ct) throw new Error("unknown key format");
  const d = createDecipheriv("aes-256-gcm", secret, Buffer.from(iv, "base64url"));
  d.setAAD(aad(accountId, provider));
  d.setAuthTag(Buffer.from(tag, "base64url"));
  return Buffer.concat([d.update(Buffer.from(ct, "base64url")), d.final()]).toString("utf8");
}

export const keyHint = (key: string) => `…${key.slice(-4)}`;

/** Removes a key from any text before it is stored or shown (provider errors can echo parts of it). */
export function scrub(text: string, key: string): string {
  let t = text;
  if (key.length >= 8) t = t.split(key).join("[key]");
  return t.replace(/\b(sk-(ant-)?[A-Za-z0-9_-]{8,}|AIza[0-9A-Za-z_-]{20,})/g, "[key]");
}

export interface Eligibility {
  eligible: boolean;
  computers_allowed: number;
  min_computers: number;
  reason: string | null;
}

/** BYOK is for organizations licensed for at least BYOK_MIN_COMPUTERS computers (decided 2026-12-16). */
export async function byokEligibility(db: Db, config: Config, accountId: string): Promise<Eligibility> {
  const min = config.BYOK_MIN_COMPUTERS;
  const r = await db.query<{ computers_allowed: number | null; org: boolean }>(
    `select (select computers_allowed from entitlements where account_id = $1) as computers_allowed,
            exists(select 1 from orgs where id = $1) as org`,
    [accountId],
  );
  const row = r.rows[0];
  const allowed = Number(row?.computers_allowed ?? 0);
  if (!row?.org) return { eligible: false, computers_allowed: allowed, min_computers: min, reason: "Only organizations can bring their own AI keys." };
  if (allowed < min) return { eligible: false, computers_allowed: allowed, min_computers: min, reason: `Your own AI keys are for organizations licensed for ${min} or more computers (this one has ${allowed}).` };
  return { eligible: true, computers_allowed: allowed, min_computers: min, reason: null };
}

export interface KeyRow {
  provider: ByokProvider;
  key_hint: string;
  model: string;
  status: "active" | "unverified" | "rejected";
  last_error: string | null;
  last_used_at: string | null;
  created_at: string;
  updated_at: string;
}

export async function listKeys(db: Db, accountId: string): Promise<KeyRow[]> {
  const r = await db.query<KeyRow>(
    `select provider, key_hint, model, status, last_error, last_used_at, created_at, updated_at
       from org_provider_keys where account_id = $1 order by provider`,
    [accountId],
  );
  const iso = (v: unknown) => (v ? new Date(v as string).toISOString() : null);
  return r.rows.map((k) => ({ ...k, last_used_at: iso(k.last_used_at), created_at: iso(k.created_at)!, updated_at: iso(k.updated_at)! }));
}

export async function saveKey(
  db: Db, secret: Buffer,
  p: { account_id: string; provider: ByokProvider; key: string; model: string; status: "active" | "unverified"; by: string | null },
): Promise<void> {
  await db.query(
    `insert into org_provider_keys (account_id, provider, key_sealed, key_hint, model, status, created_by)
     values ($1,$2,$3,$4,$5,$6,$7)
     on conflict (account_id, provider) do update set key_sealed = excluded.key_sealed, key_hint = excluded.key_hint,
       model = excluded.model, status = excluded.status, last_error = null, updated_at = now(), created_by = excluded.created_by`,
    [p.account_id, p.provider, seal(secret, p.account_id, p.provider, p.key), keyHint(p.key), p.model, p.status, p.by],
  );
}

export async function removeKey(db: Db, accountId: string, provider: ByokProvider): Promise<boolean> {
  const r = await db.query("delete from org_provider_keys where account_id = $1 and provider = $2", [accountId, provider]);
  return (r.rowCount ?? 0) > 0;
}

export async function markKey(db: Db, accountId: string, provider: string, outcome: { ok: true } | { ok: false; error: string; rejected: boolean }) {
  if (outcome.ok) {
    await db.query("update org_provider_keys set last_used_at = now(), status = case when status = 'unverified' then 'active' else status end, last_error = null where account_id = $1 and provider = $2", [accountId, provider]);
  } else {
    await db.query(
      `update org_provider_keys set last_error = $3, status = case when $4 then 'rejected' else status end where account_id = $1 and provider = $2`,
      [accountId, provider, outcome.error.slice(0, 300), outcome.rejected],
    );
  }
}

export interface UsableKey { provider: ByokProvider; key: string; model: string }

/** The keys a task on this account may use: only while it's eligible, and never rejected ones. */
export async function usableKeys(ctx: Pick<Ctx, "db" | "config" | "log">, accountId: string): Promise<UsableKey[]> {
  if (!accountId.startsWith("org_")) return [];
  const secret = byokSecret(ctx.config);
  if (!secret) return [];
  const r = await ctx.db.query<{ provider: ByokProvider; key_sealed: string; model: string }>(
    "select provider, key_sealed, model from org_provider_keys where account_id = $1 and status <> 'rejected' order by provider",
    [accountId],
  );
  if (!r.rows.length) return [];
  if (!(await byokEligibility(ctx.db, ctx.config, accountId)).eligible) return [];
  const out: UsableKey[] = [];
  for (const k of r.rows) {
    try {
      out.push({ provider: k.provider, key: unseal(secret, accountId, k.provider, k.key_sealed), model: k.model });
    } catch {
      // Sealed under another encryption key (it was rotated): the organization has to enter it again.
      ctx.log.warn({ account_id: accountId, provider: k.provider }, "byok key can't be opened");
      await markKey(ctx.db, accountId, k.provider, { ok: false, error: "This key can't be read any more. Enter it again.", rejected: true });
    }
  }
  // Anthropic first (the default actor family), then OpenAI, then Gemini.
  const rank: Record<ByokProvider, number> = { anthropic: 0, openai: 1, gemini: 2 };
  return out.sort((a, b) => rank[a.provider] - rank[b.provider]);
}

/** Asks the provider whether the key works. "bad" = the provider refused it; "unknown" = couldn't tell. */
export async function verifyProviderKey(provider: ByokProvider, key: string, fetchFn: typeof fetch = fetch): Promise<{ result: "ok" | "bad" | "unknown"; detail?: string }> {
  const req: Record<ByokProvider, [string, Record<string, string>]> = {
    anthropic: ["https://api.anthropic.com/v1/models?limit=1", { "x-api-key": key, "anthropic-version": "2023-06-01" }],
    openai: ["https://api.openai.com/v1/models", { authorization: `Bearer ${key}` }],
    gemini: ["https://generativelanguage.googleapis.com/v1beta/models?pageSize=1", { "x-goog-api-key": key }],
  };
  const [url, headers] = req[provider];
  try {
    const r = await fetchFn(url, { headers, signal: AbortSignal.timeout(10_000) });
    if (r.ok) return { result: "ok" };
    if (r.status === 400 || r.status === 401 || r.status === 403) return { result: "bad", detail: `${provider} answered ${r.status}` };
    return { result: "unknown", detail: `${provider} answered ${r.status}` };
  } catch (e) {
    return { result: "unknown", detail: scrub(String((e as Error).message ?? e), key).slice(0, 200) };
  }
}
