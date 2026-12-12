import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";

const ALNUM = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

/** Random [A-Za-z0-9] string with no modulo bias. */
export function randomString(n: number, alphabet = ALNUM): string {
  let out = "";
  while (out.length < n) {
    for (const b of randomBytes(n * 2)) {
      // 248 = largest multiple of 62 below 256 for the default alphabet; generic form below.
      const limit = 256 - (256 % alphabet.length);
      if (b < limit) out += alphabet[b % alphabet.length];
      if (out.length === n) break;
    }
  }
  return out;
}

export const newId = (prefix: string, n = 16) => `${prefix}_${randomString(n)}`;

export function sha256Hex(s: string | Buffer): string {
  return createHash("sha256").update(s).digest("hex");
}

export function hmacHex(secret: string, msg: string): string {
  return createHmac("sha256", secret).update(msg).digest("hex");
}

export function safeEqualHex(a: string, b: string): boolean {
  const ab = Buffer.from(a, "hex");
  const bb = Buffer.from(b, "hex");
  return ab.length === bb.length && ab.length > 0 && timingSafeEqual(ab, bb);
}

/** Link codes people read aloud: no 0/O, 1/I/L. */
export function userCode(): string {
  const a = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
  return `${randomString(4, a)}-${randomString(4, a)}`;
}

export const nowIso = () => new Date().toISOString().replace(/\.\d{3}Z$/, "Z");
