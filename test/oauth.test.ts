import { createHash, randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FakePc, json, linkComputer, mcp, startHarness, type Harness } from "./helpers.js";

const PW = "test-console-password-123456";
const REDIRECT = "https://claude.ai/api/mcp/auth_callback";
let h: Harness;
let pc: { deviceId: string; deviceToken: string };
let fake: FakePc;

const form = (path: string, body: Record<string, string>) =>
  fetch(h.base + path, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(body).toString() })
    .then(async (r) => ({ status: r.status, body: await r.json() }));
const post = (path: string, body: unknown) =>
  fetch(h.base + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
    .then(async (r) => ({ status: r.status, body: await r.json().catch(() => null) }));

function pkce() {
  const verifier = randomBytes(32).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

async function register(redirect = REDIRECT) {
  return post("/oauth/register", { client_name: "Claude", redirect_uris: [redirect] });
}

async function signIn(clientId: string, p = pkce(), password = PW) {
  const params = { response_type: "code", client_id: clientId, redirect_uri: REDIRECT, code_challenge: p.challenge, code_challenge_method: "S256", state: "st123" };
  const ok = await post("/oauth/authorize", { ...params, device_id: pc.deviceId, password });
  return { ...ok, p };
}

beforeAll(async () => {
  h = await startHarness({ env: { TEST_MODE: "1", TEST_CONSOLE_PASSWORD: PW, PUBLIC_BASE_URL: "https://personai-test.example.com" } });
  const basic = { authorization: "Basic " + Buffer.from(`x:${PW}`).toString("base64") };
  const s = await (await fetch(`${h.base}/test/api/session`, { method: "POST", headers: basic })).json();
  pc = await linkComputer(h, s.token, "Office PC");
  fake = await new FakePc(h.wsBase, pc.deviceToken).connect();
});
afterAll(async () => {
  await fake.close();
  await h.close();
});

describe("OAuth for AI apps", () => {
  it("points apps from a 401 to the sign-in metadata", async () => {
    const r = await fetch(`${h.base}/mcp`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect(r.status).toBe(401);
    expect(r.headers.get("www-authenticate")).toContain('resource_metadata="https://personai-test.example.com/.well-known/oauth-protected-resource"');
    const pr = await (await fetch(`${h.base}/.well-known/oauth-protected-resource/mcp`)).json();
    expect(pr).toMatchObject({ resource: "https://personai-test.example.com/mcp", authorization_servers: ["https://personai-test.example.com"] });
    const as = await (await fetch(`${h.base}/.well-known/oauth-authorization-server`)).json();
    expect(as).toMatchObject({
      issuer: "https://personai-test.example.com",
      token_endpoint: "https://personai-test.example.com/oauth/token",
      registration_endpoint: "https://personai-test.example.com/oauth/register",
      code_challenge_methods_supported: ["S256"],
    });
  });

  it("registers apps but refuses unsafe return addresses", async () => {
    expect((await register()).status).toBe(201);
    expect((await register("http://localhost:33418/callback")).status).toBe(201);
    expect((await register("http://evil.example.com/cb")).status).toBe(400);
    expect((await register("javascript:alert(1)")).status).toBe(400);
  });

  it("shows the consent page, needs the password, and only for registered return addresses", async () => {
    const { body: c } = await register();
    const p = pkce();
    const q = new URLSearchParams({ response_type: "code", client_id: c.client_id, redirect_uri: REDIRECT, code_challenge: p.challenge, code_challenge_method: "S256", state: "s" });
    const page = await fetch(`${h.base}/oauth/authorize?${q}`);
    expect(page.status).toBe(200);
    const text = await page.text();
    expect(text).toContain("Let Claude use your computer?");
    expect(text).toContain("Office PC");
    expect(text).toContain('id="pw"');
    q.set("redirect_uri", "https://evil.example.com/cb");
    expect((await fetch(`${h.base}/oauth/authorize?${q}`, { redirect: "manual" })).status).toBe(400);
    expect((await signIn(c.client_id, p, "wrong-password-xxxxxxxxx")).status).toBe(401);
  });

  it("swaps a code (with PKCE) for a key that works on /mcp, once", async () => {
    const { body: c } = await register();
    const s = await signIn(c.client_id);
    expect(s.status).toBe(200);
    const back = new URL(s.body.redirect);
    expect(back.origin + back.pathname).toBe(REDIRECT);
    expect(back.searchParams.get("state")).toBe("st123");
    const code = back.searchParams.get("code")!;

    const wrongVerifier = await form("/oauth/token", { grant_type: "authorization_code", code, code_verifier: pkce().verifier, client_id: c.client_id, redirect_uri: REDIRECT });
    expect(wrongVerifier.status).toBe(400);
    // The failed try used the code up.
    const again = await form("/oauth/token", { grant_type: "authorization_code", code, code_verifier: s.p.verifier, client_id: c.client_id, redirect_uri: REDIRECT });
    expect(again.body.error).toBe("invalid_grant");

    const s2 = await signIn(c.client_id);
    const code2 = new URL(s2.body.redirect).searchParams.get("code")!;
    const tok = await form("/oauth/token", { grant_type: "authorization_code", code: code2, code_verifier: s2.p.verifier, client_id: c.client_id, redirect_uri: REDIRECT });
    expect(tok.status).toBe(200);
    expect(tok.body).toMatchObject({ token_type: "Bearer" });
    expect(tok.body.access_token).toMatch(/^pai_/);
    expect(tok.body.refresh_token).toMatch(/^par_/);

    const init = await mcp(h, tok.body.access_token, { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "Claude", version: "1" } } });
    expect(init.status).toBe(200);
    expect((await form("/oauth/token", { grant_type: "authorization_code", code: code2, code_verifier: s2.p.verifier, client_id: c.client_id, redirect_uri: REDIRECT })).status).toBe(400);

    // Refresh rotates: new key works, old key and old refresh token don't.
    const ref = await form("/oauth/token", { grant_type: "refresh_token", refresh_token: tok.body.refresh_token, client_id: c.client_id });
    expect(ref.status).toBe(200);
    expect(ref.body.access_token).not.toBe(tok.body.access_token);
    expect((await mcp(h, tok.body.access_token, { jsonrpc: "2.0", id: 2, method: "ping" })).status).toBe(401);
    expect((await form("/oauth/token", { grant_type: "refresh_token", refresh_token: tok.body.refresh_token })).status).toBe(400);

    // The owner revokes it in the app: refreshing stops working.
    const keys = (await json(h, "GET", "/v1/device/state", undefined, pc.deviceToken)).body.keys;
    const k = keys.find((x: any) => !x.revoked_at && x.name.startsWith("Claude"));
    expect(k).toBeTruthy();
    expect((await json(h, "DELETE", `/v1/device/keys/${k.id}`, undefined, pc.deviceToken)).status).toBe(200);
    expect((await form("/oauth/token", { grant_type: "refresh_token", refresh_token: ref.body.refresh_token })).body.error).toBe("invalid_grant");
  });

  it("accepts the key inside the address on a test server", async () => {
    const tok = await (async () => {
      const { body: c } = await register();
      const s = await signIn(c.client_id);
      const code = new URL(s.body.redirect).searchParams.get("code")!;
      return (await form("/oauth/token", { grant_type: "authorization_code", code, code_verifier: s.p.verifier, client_id: c.client_id, redirect_uri: REDIRECT })).body;
    })();
    const r = await fetch(`${h.base}/mcp/k/${tok.access_token}`, {
      method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "x", version: "1" } } }),
    });
    expect(r.status).toBe(200);
    expect((await fetch(`${h.base}/mcp/k/pai_not-a-key`, { method: "POST" })).status).toBe(404);
  });
});
