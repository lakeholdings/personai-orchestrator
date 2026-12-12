import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { internal, json, seedAccount, startHarness, type Harness } from "./helpers.js";
import { signHeaders } from "../src/util/signing.js";

let h: Harness;
beforeAll(async () => {
  h = await startHarness();
});
afterAll(async () => h.close());

describe("internal API", () => {
  it("rejects unsigned, wrongly signed and stale requests", async () => {
    const path = "/internal/v1/accounts/acct_x";
    const body = JSON.stringify({ email: "x@example.com" });
    const plain = await fetch(h.base + path, { method: "PUT", headers: { "content-type": "application/json", "x-pai-idempotency-key": randomUUID() }, body });
    expect(plain.status).toBe(401);
    const wrong = await fetch(h.base + path, { method: "PUT", headers: { "content-type": "application/json", "x-pai-idempotency-key": randomUUID(), ...signHeaders("not-the-secret-not-the-secret-123", "PUT", path, body) }, body });
    expect(wrong.status).toBe(401);
    const stale = await internal(h, "PUT", path, { email: "x@example.com" }, signHeaders("x", "PUT", path, body, Date.now() - 3600_000));
    expect(stale.status).toBe(401);
  });

  it("replays an idempotent request and refuses a reused key", async () => {
    const key = randomUUID();
    const path = "/internal/v1/accounts/acct_idem";
    const send = async (email: string) => {
      const raw = JSON.stringify({ email });
      return fetch(h.base + path, { method: "PUT", headers: { "content-type": "application/json", "x-pai-idempotency-key": key, ...signHeaders("test-secret-replit-to-orch-0123456789abcdef", "PUT", path, raw) }, body: raw });
    };
    const a = await send("a@example.com");
    expect(a.status).toBe(200);
    const b = await send("a@example.com");
    expect(b.status).toBe(200);
    expect(b.headers.get("x-pai-replayed")).toBe("true");
    expect((await send("other@example.com")).status).toBe(409);
  });

  it("mints user tokens that work, and kills them on sign-out", async () => {
    const token = await seedAccount(h, "acct_tok");
    expect((await json(h, "GET", "/v1/me", undefined, token)).body.account.id).toBe("acct_tok");
    expect((await internal(h, "POST", "/internal/v1/user-tokens/revoke", { session_id: "sess_acct_tok" })).body.revoked).toBe(1);
    expect((await json(h, "GET", "/v1/me", undefined, token)).status).toBe(401);
  });

  it("refuses user tokens for suspended accounts", async () => {
    await seedAccount(h, "acct_susp");
    await internal(h, "PUT", "/internal/v1/accounts/acct_susp", { email: "s@example.com", status: "suspended" });
    const t = await internal(h, "POST", "/internal/v1/user-tokens", { account_id: "acct_susp", session_id: "s2" });
    expect(t.status).toBe(403);
  });

  it("never stores a user token for replay", async () => {
    await seedAccount(h, "acct_replay");
    const rows = await h.db.query("select body from idempotency where body::text like '%put_%'");
    expect(rows.rowCount).toBe(0);
  });

  it("reads an account back for repair", async () => {
    await seedAccount(h, "acct_read");
    const r = await internal(h, "GET", "/internal/v1/accounts/acct_read");
    expect(r.body.subscription.status).toBe("active");
    expect((await internal(h, "GET", "/internal/v1/accounts/acct_none")).status).toBe(404);
  });

  it("deletes an account: computers unlinked, keys revoked", async () => {
    const t = await seedAccount(h, "acct_del");
    const s = await json(h, "POST", "/v1/devices/link/start", { device_name: "X", os: "windows", os_version: "x", app_version: "0.1.0" });
    await json(h, "POST", `/v1/link/${s.body.user_code}/approve`, {}, t);
    const linked = await json(h, "POST", "/v1/devices/link/poll", { poll_token: s.body.poll_token });
    const k = await json(h, "POST", "/v1/device/keys", { name: "k" }, linked.body.device_token);
    expect((await internal(h, "DELETE", "/internal/v1/accounts/acct_del")).status).toBe(202);
    expect((await json(h, "GET", "/v1/device/state", undefined, linked.body.device_token)).status).toBe(401);
    const res = await fetch(`${h.base}/mcp`, { method: "POST", headers: { authorization: `Bearer ${k.body.key}`, "content-type": "application/json" }, body: "{}" });
    expect(res.status).toBe(401);
  });
});
