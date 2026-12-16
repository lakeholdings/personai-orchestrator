import { createDecipheriv, createECDH, createHmac, createPublicKey, randomBytes, verify, type ECDH } from "node:crypto";
import { createServer, type IncomingHttpHeaders, type Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FakePc, json, linkComputer, seedAccount, startHarness, waitFor, type Harness } from "./helpers.js";
import { allowedEndpoint, encryptPayload, vapidAuthorization, vapidFromPrivate } from "../src/push/webpush.js";

const d = (s: string) => Buffer.from(s, "base64url");
const hmac = (k: Buffer, data: Buffer) => createHmac("sha256", k).update(data).digest();

/** What a browser does with a push: undo RFC 8291 with its own private key. */
function decrypt(body: Buffer, ua: ECDH, auth: Buffer): Buffer {
  const salt = body.subarray(0, 16);
  const idlen = body[20]!;
  const asPublic = body.subarray(21, 21 + idlen);
  const ct = body.subarray(21 + idlen);
  const prkKey = hmac(auth, ua.computeSecret(asPublic));
  const ikm = hmac(prkKey, Buffer.concat([Buffer.from("WebPush: info\0", "latin1"), ua.getPublicKey(), asPublic, Buffer.from([1])]));
  const prk = hmac(salt, ikm);
  const cek = hmac(prk, Buffer.from("Content-Encoding: aes128gcm\0\x01", "latin1")).subarray(0, 16);
  const nonce = hmac(prk, Buffer.from("Content-Encoding: nonce\0\x01", "latin1")).subarray(0, 12);
  const dec = createDecipheriv("aes-128-gcm", cek, nonce);
  dec.setAuthTag(ct.subarray(ct.length - 16));
  const pt = Buffer.concat([dec.update(ct.subarray(0, ct.length - 16)), dec.final()]);
  let i = pt.length - 1;
  while (i >= 0 && pt[i] === 0) i--;
  if (pt[i] !== 2) throw new Error("no last-record delimiter");
  return pt.subarray(0, i);
}

describe("Web Push crypto", () => {
  it("matches the RFC 8291 example exactly", () => {
    const out = encryptPayload(
      Buffer.from("When I grow up, I want to be a watermelon"),
      d("BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4"),
      d("BTBZMqHH6r4Tts7J_aSIgg"),
      { asPrivate: d("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw"), salt: d("DGv6ra1nlYgDCS1FRnbzlw") },
    );
    expect(out.toString("base64url")).toBe(
      "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
    );
  });

  it("round-trips with a fresh browser key", () => {
    const ua = createECDH("prime256v1");
    ua.generateKeys();
    const auth = randomBytes(16);
    const body = encryptPayload(Buffer.from('{"title":"hi"}'), ua.getPublicKey(), auth);
    expect(decrypt(body, ua, auth).toString()).toBe('{"title":"hi"}');
  });

  it("signs a VAPID token push services accept (ES256, audience = the push origin)", () => {
    const v = vapidFromPrivate(randomBytes(32));
    const h = vapidAuthorization(v, "https://fcm.googleapis.com/fcm/send/abc", "https://person.ai", 1_700_000_000);
    const m = /^vapid t=([^.]+)\.([^.]+)\.([^,]+), k=(.+)$/.exec(h)!;
    expect(m).toBeTruthy();
    expect(JSON.parse(d(m[1]!).toString())).toEqual({ typ: "JWT", alg: "ES256" });
    expect(JSON.parse(d(m[2]!).toString())).toEqual({ aud: "https://fcm.googleapis.com", exp: 1_700_000_000 + 12 * 3600, sub: "https://person.ai" });
    const k = d(m[4]!);
    expect(k.equals(v.publicKey)).toBe(true);
    const pub = createPublicKey({ key: { kty: "EC", crv: "P-256", x: k.subarray(1, 33).toString("base64url"), y: k.subarray(33).toString("base64url") }, format: "jwk" });
    expect(verify("sha256", Buffer.from(`${m[1]}.${m[2]}`), { key: pub, dsaEncoding: "ieee-p1363" }, d(m[3]!))).toBe(true);
  });

  it("only sends to browsers' push services", () => {
    expect(allowedEndpoint("https://fcm.googleapis.com/fcm/send/x")).toBe(true);
    expect(allowedEndpoint("https://web.push.apple.com/QGv")).toBe(true);
    expect(allowedEndpoint("https://updates.push.services.mozilla.com/wpush/v2/x")).toBe(true);
    expect(allowedEndpoint("https://wns2-par02p.notify.windows.com/w/?token=x")).toBe(true);
    expect(allowedEndpoint("http://fcm.googleapis.com/x")).toBe(false);
    expect(allowedEndpoint("https://fcm.googleapis.com:8443/x")).toBe(false);
    expect(allowedEndpoint("https://evil.example.com/fcm.googleapis.com")).toBe(false);
    expect(allowedEndpoint("https://169.254.169.254/latest")).toBe(false);
    expect(allowedEndpoint("http://127.0.0.1:9/x", ["127.0.0.1:9"])).toBe(true);
  });
});

/** Stands in for a push service: keeps what it was sent; /gone answers 410 like an expired subscription. */
class FakePushService {
  server!: Server;
  port = 0;
  got: { path: string; headers: IncomingHttpHeaders; body: Buffer }[] = [];
  async start() {
    this.server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (c) => chunks.push(c));
      req.on("end", () => {
        this.got.push({ path: req.url ?? "", headers: req.headers, body: Buffer.concat(chunks) });
        res.statusCode = req.url?.startsWith("/gone") ? 410 : 201;
        res.end();
      });
    });
    await new Promise<void>((r) => this.server.listen(0, "127.0.0.1", () => r()));
    this.port = (this.server.address() as { port: number }).port;
  }
}

describe("Phone notifications", () => {
  let h: Harness;
  let push: FakePushService;
  let user: string;
  let deviceToken: string;
  let pc: FakePc;
  const ua = createECDH("prime256v1");
  ua.generateKeys();
  const auth = randomBytes(16);

  beforeAll(async () => {
    push = new FakePushService();
    await push.start();
    h = await startHarness({ env: { TEST_MODE: "1", PUSH_EXTRA_HOSTS: `127.0.0.1:${push.port}` } });
    user = await seedAccount(h, "acct_push", 2);
    ({ deviceToken } = await linkComputer(h, user, "Travel PC"));
    pc = await new FakePc(h.wsBase, deviceToken).connect();
  });
  afterAll(async () => {
    await pc.close();
    await h.close();
    push.server.close();
  });

  const endpoint = () => `http://127.0.0.1:${push.port}/push/phone1`;

  it("a phone turns them on and gets an encrypted notification when an approval waits", async () => {
    const key = await json(h, "GET", "/v1/push/key");
    expect(key.body.enabled).toBe(true);
    expect(d(key.body.public_key)).toHaveLength(65);

    // Only browsers' push services (and this test's).
    const bad = await json(h, "POST", "/v1/push/subscriptions", { endpoint: "https://evil.example.com/x", keys: { p256dh: ua.getPublicKey().toString("base64url"), auth: auth.toString("base64url") } }, user);
    expect(bad.status).toBe(400);
    expect((await json(h, "POST", "/v1/push/subscriptions", { endpoint: endpoint(), keys: { p256dh: ua.getPublicKey().toString("base64url"), auth: auth.toString("base64url") } })).status).toBe(401);

    const sub = await json(h, "POST", "/v1/push/subscriptions", { endpoint: endpoint(), keys: { p256dh: ua.getPublicKey().toString("base64url"), auth: auth.toString("base64url") } }, user);
    expect(sub.status).toBe(201);
    expect((await json(h, "GET", `/v1/push/subscriptions?endpoint=${encodeURIComponent(endpoint())}`, undefined, user)).body.on).toBe(true);

    const exp = Math.floor(Date.now() / 1000) + 600;
    const created = await json(h, "POST", "/v1/device/approvals", {
      id: "apr_push0001", nonce: "n0nce-123456", kind: "action", action_sha256: "cd".repeat(32), title: "Send the reply to Leah in Outlook",
      category: "send", key_id: "key_x", client: "Claude", expires_at: exp,
    }, deviceToken);
    expect(created.status).toBe(200);

    await waitFor(async () => push.got.some((g) => g.path === "/push/phone1"), 4000);
    const g = push.got.find((x) => x.path === "/push/phone1")!;
    expect(g.headers["content-encoding"]).toBe("aes128gcm");
    expect(g.headers.urgency).toBe("high");
    expect(Number(g.headers.ttl)).toBeGreaterThan(500);
    expect(String(g.headers.topic)).toMatch(/^[0-9a-f]{32}$/);
    expect(String(g.headers.authorization)).toContain(`k=${key.body.public_key}`);
    const msg = JSON.parse(decrypt(g.body, ua, auth).toString());
    expect(msg).toEqual({ title: "Approve on Travel PC?", body: "Send the reply to Leah in Outlook\nAsked by Claude", url: "/remote#approvals", tag: "apr_push0001" });

    // A test notification from Settings.
    const t = await json(h, "POST", "/v1/push/test", {}, user);
    expect(t.body).toEqual({ sent: 1, failed: 0 });
  });

  it("forgets a phone the push service says is gone, and turns off on request", async () => {
    const gone = `http://127.0.0.1:${push.port}/gone/old-phone`;
    const ua2 = createECDH("prime256v1");
    ua2.generateKeys();
    expect((await json(h, "POST", "/v1/push/subscriptions", { endpoint: gone, keys: { p256dh: ua2.getPublicKey().toString("base64url"), auth: randomBytes(16).toString("base64url") } }, user)).status).toBe(201);
    const t = await json(h, "POST", "/v1/push/test", {}, user);
    expect(t.body).toEqual({ sent: 1, failed: 1 });
    const list = await json(h, "GET", "/v1/push/subscriptions", undefined, user);
    expect(list.body.subscriptions).toHaveLength(1);

    expect((await json(h, "DELETE", "/v1/push/subscriptions", { endpoint: endpoint() }, user)).body).toEqual({ ok: true, removed: 1 });
    expect((await json(h, "GET", "/v1/push/subscriptions", undefined, user)).body.on).toBe(false);
  });

  it("serves the service worker and real app icons", async () => {
    const sw = await fetch(`${h.base}/remote/sw.js`);
    expect(sw.headers.get("service-worker-allowed")).toBe("/");
    expect(await sw.text()).toContain("showNotification");
    for (const p of ["/remote/icon-192.png", "/remote/icon-512.png", "/remote/icon-maskable-512.png", "/remote/apple-touch-icon.png", "/remote/badge.png"]) {
      const r = await fetch(`${h.base}${p}`);
      expect(r.headers.get("content-type")).toBe("image/png");
      expect(Buffer.from(await r.arrayBuffer()).subarray(1, 4).toString()).toBe("PNG");
    }
    const man = await (await fetch(`${h.base}/remote/manifest.webmanifest`)).json();
    expect(man.icons.map((i: any) => i.sizes)).toEqual(expect.arrayContaining(["192x192", "512x512"]));
  });
});
