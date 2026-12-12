/**
 * Request signing for the internal API (both directions), like Stripe's webhook signatures:
 *   X-PAI-Timestamp: unix seconds
 *   X-PAI-Signature: v1=<hex HMAC-SHA256(secret, "<timestamp>.<METHOD>.<path with query>.<sha256 hex of body>")>
 * Several secrets may be valid at once during a rotation.
 */
import { hmacHex, safeEqualHex, sha256Hex } from "./crypto.js";

export const MAX_SKEW_S = 300;

export function signature(secret: string, ts: number, method: string, path: string, body: string): string {
  return hmacHex(secret, `${ts}.${method.toUpperCase()}.${path}.${sha256Hex(body)}`);
}

export function signHeaders(secret: string, method: string, path: string, body: string, now = Date.now()): Record<string, string> {
  const ts = Math.floor(now / 1000);
  return { "X-PAI-Timestamp": String(ts), "X-PAI-Signature": `v1=${signature(secret, ts, method, path, body)}` };
}

export type VerifyResult = "ok" | "missing" | "stale" | "bad_signature";

export function verify(
  secrets: string[],
  headers: { timestamp?: string; signature?: string },
  method: string,
  path: string,
  body: string,
  now = Date.now(),
): VerifyResult {
  if (!headers.timestamp || !headers.signature) return "missing";
  const ts = Number(headers.timestamp);
  if (!Number.isInteger(ts) || Math.abs(now / 1000 - ts) > MAX_SKEW_S) return "stale";
  const given = headers.signature
    .split(",")
    .map((p) => p.trim())
    .filter((p) => p.startsWith("v1="))
    .map((p) => p.slice(3));
  for (const s of secrets) {
    const want = signature(s, ts, method, path, body);
    if (given.some((g) => safeEqualHex(g, want))) return "ok";
  }
  return "bad_signature";
}

export const splitSecrets = (v: string | undefined) => (v ?? "").split(",").map((s) => s.trim()).filter(Boolean);
