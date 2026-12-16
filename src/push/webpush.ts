/**
 * Web Push (RFC 8030) with encrypted payloads (RFC 8291, aes128gcm per RFC 8188) and VAPID
 * (RFC 8292), on Node's own crypto. Used to tell the person's phone that an approval is waiting
 * or a task finished, even when the phone remote isn't open.
 *
 * The push service (Apple, Google, Mozilla, Microsoft) only sees ciphertext: the payload is
 * encrypted to the phone's own key.
 */
import { createCipheriv, createECDH, createHmac, createPrivateKey, randomBytes, sign } from "node:crypto";

const b64u = (b: Buffer) => b.toString("base64url");

function hmac(key: Buffer, data: Buffer): Buffer {
  return createHmac("sha256", key).update(data).digest();
}

/**
 * Encrypts one push message for a subscription (RFC 8291 §3.4, a single aes128gcm record).
 * `asPrivate` and `salt` are only given by tests (RFC 8291 appendix A).
 */
export function encryptPayload(
  plaintext: Buffer,
  uaPublic: Buffer,
  authSecret: Buffer,
  opts: { asPrivate?: Buffer; salt?: Buffer; rs?: number } = {},
): Buffer {
  if (uaPublic.length !== 65 || uaPublic[0] !== 4) throw new Error("bad p256dh key");
  if (authSecret.length < 16) throw new Error("bad auth secret");
  const ecdh = createECDH("prime256v1");
  if (opts.asPrivate) ecdh.setPrivateKey(opts.asPrivate);
  else ecdh.generateKeys();
  const asPublic = ecdh.getPublicKey();
  const salt = opts.salt ?? randomBytes(16);
  const shared = ecdh.computeSecret(uaPublic);
  // HKDF-SHA256 with one block of output each time (all lengths are <= 32 bytes).
  const prkKey = hmac(authSecret, shared);
  const keyInfo = Buffer.concat([Buffer.from("WebPush: info\0", "latin1"), uaPublic, asPublic, Buffer.from([1])]);
  const ikm = hmac(prkKey, keyInfo);
  const prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.from("Content-Encoding: aes128gcm\0\x01", "latin1")).subarray(0, 16);
  const nonce = hmac(prk, Buffer.from("Content-Encoding: nonce\0\x01", "latin1")).subarray(0, 12);
  const rs = opts.rs ?? 4096;
  // One record: the text, then the last-record delimiter (0x02), no padding.
  if (plaintext.length + 1 + 16 > rs) throw new Error("payload too large");
  const cipher = createCipheriv("aes-128-gcm", cek, nonce);
  const body = Buffer.concat([cipher.update(Buffer.concat([plaintext, Buffer.from([2])])), cipher.final(), cipher.getAuthTag()]);
  const header = Buffer.alloc(21);
  salt.copy(header, 0);
  header.writeUInt32BE(rs, 16);
  header.writeUInt8(asPublic.length, 20);
  return Buffer.concat([header, asPublic, body]);
}

export interface Vapid {
  privateKey: Buffer;
  /** Uncompressed P-256 point (65 bytes); the browser's applicationServerKey. */
  publicKey: Buffer;
}

/** A VAPID key pair from a 32-byte private key. */
export function vapidFromPrivate(d: Buffer): Vapid {
  const ecdh = createECDH("prime256v1");
  ecdh.setPrivateKey(d);
  return { privateKey: d, publicKey: ecdh.getPublicKey() };
}

/** The Authorization header value for a push to `endpoint` (RFC 8292 §3). */
export function vapidAuthorization(v: Vapid, endpoint: string, subject: string, nowS = Math.floor(Date.now() / 1000)): string {
  const header = b64u(Buffer.from(JSON.stringify({ typ: "JWT", alg: "ES256" })));
  const claims = b64u(Buffer.from(JSON.stringify({ aud: new URL(endpoint).origin, exp: nowS + 12 * 3600, sub: subject })));
  const key = createPrivateKey({
    key: { kty: "EC", crv: "P-256", d: b64u(v.privateKey), x: b64u(v.publicKey.subarray(1, 33)), y: b64u(v.publicKey.subarray(33, 65)) },
    format: "jwk",
  });
  const sig = sign("sha256", Buffer.from(`${header}.${claims}`), { key, dsaEncoding: "ieee-p1363" });
  return `vapid t=${header}.${claims}.${b64u(sig)}, k=${b64u(v.publicKey)}`;
}

/** Push services browsers use. The server only ever sends to these (plus test hosts). */
const PUSH_HOSTS = [/^fcm\.googleapis\.com$/, /^android\.googleapis\.com$/, /(^|\.)push\.services\.mozilla\.com$/, /(^|\.)push\.apple\.com$/, /(^|\.)notify\.windows\.com$/];

export function allowedEndpoint(endpoint: string, extraHosts: string[] = []): boolean {
  let u: URL;
  try {
    u = new URL(endpoint);
  } catch {
    return false;
  }
  if (extraHosts.includes(u.host)) return u.protocol === "https:" || u.protocol === "http:";
  return u.protocol === "https:" && !u.port && PUSH_HOSTS.some((re) => re.test(u.hostname));
}

export interface PushTarget {
  endpoint: string;
  p256dh: string;
  auth: string;
}

/** Sends one push. Returns the push service's HTTP status (201 = accepted; 404/410 = gone). */
export async function sendPush(
  v: Vapid,
  sub: PushTarget,
  payload: unknown,
  opts: { subject: string; ttlS?: number; urgency?: "very-low" | "low" | "normal" | "high"; topic?: string; timeoutMs?: number },
): Promise<number> {
  const body = encryptPayload(Buffer.from(JSON.stringify(payload)), Buffer.from(sub.p256dh, "base64url"), Buffer.from(sub.auth, "base64url"));
  const res = await fetch(sub.endpoint, {
    method: "POST",
    headers: {
      authorization: vapidAuthorization(v, sub.endpoint, opts.subject),
      "content-encoding": "aes128gcm",
      "content-type": "application/octet-stream",
      ttl: String(opts.ttlS ?? 600),
      urgency: opts.urgency ?? "normal",
      ...(opts.topic ? { topic: opts.topic } : {}),
    },
    body: new Uint8Array(body),
    signal: AbortSignal.timeout(opts.timeoutMs ?? 10_000),
  });
  await res.arrayBuffer().catch(() => undefined);
  return res.status;
}
