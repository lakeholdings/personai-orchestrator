import { WebSocket } from "ws";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { json, linkComputer, startHarness, type Harness } from "./helpers.js";
import { loadConfig } from "../src/config.js";

let h: Harness;
beforeAll(async () => {
  h = await startHarness({ env: { TEST_MODE: "1" } });
});
afterAll(async () => h.close());

describe("test console (local test server only)", () => {
  it("serves the page and signs in as a ready-to-use test account", async () => {
    const page = await fetch(`${h.base}/test`);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain("person.ai");
    const s = await (await fetch(`${h.base}/test/api/session`, { method: "POST" })).json();
    expect(s.token).toMatch(/^put_/);
    expect((await json(h, "GET", "/v1/me", undefined, s.token)).status).toBe(200);
    // The account can link a computer and make a key, like a paying customer.
    const pc = await linkComputer(h, s.token, "Test PC");
    const key = await json(h, "POST", `/v1/devices/${pc.deviceId}/keys`, { name: "k", scopes: ["full"] }, s.token);
    expect(key.status).toBe(200);
    expect(key.body.key).toMatch(/^pai_/);
    // A second session reuses the same account.
    const s2 = await (await fetch(`${h.base}/test/api/session`, { method: "POST" })).json();
    expect((await json(h, "GET", "/v1/devices", undefined, s2.token)).body.devices).toHaveLength(1);
  });

  it("keeps saved connections that can be copied again, and revokes them", async () => {
    const s = await (await fetch(`${h.base}/test/api/session`, { method: "POST" })).json();
    const pc = await linkComputer(h, s.token, "Conn PC");
    const post = (body: unknown) =>
      fetch(`${h.base}/test/api/connections`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    expect((await post({ device_id: "dev_nope", label: "x" })).status).toBe(404);
    const made = await (await post({ device_id: pc.deviceId, label: "Muse on laptop" })).json();
    expect(made.key).toMatch(/^pai_/);
    expect(made.header).toBe(`Authorization: Bearer ${made.key}`);
    expect(made.mcp_url).toMatch(/\/mcp$/);
    // Still there on a later visit, with the same token.
    const list = await (await fetch(`${h.base}/test/api/connections`)).json();
    const saved = list.connections.find((c: { key_id: string }) => c.key_id === made.key_id);
    expect(saved).toMatchObject({ label: "Muse on laptop", key: made.key, device_name: "Conn PC" });
    // The token works on the MCP gateway (not a 401).
    const mcp = await fetch(`${h.base}/mcp`, { method: "POST", headers: { authorization: `Bearer ${made.key}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } }) });
    expect(mcp.status).not.toBe(401);
    // Revoke: gone from the list, and the token stops working.
    expect((await fetch(`${h.base}/test/api/connections/${made.key_id}`, { method: "DELETE" })).status).toBe(200);
    const after = await (await fetch(`${h.base}/test/api/connections`)).json();
    expect(after.connections.some((c: { key_id: string }) => c.key_id === made.key_id)).toBe(false);
    const dead = await fetch(`${h.base}/mcp`, { method: "POST", headers: { authorization: `Bearer ${made.key}`, "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } }) });
    expect(dead.status).toBe(401);
  });

  it("checks the AI models from the test page", async () => {
    const r = await (await fetch(`${h.base}/test/api/agent-check`, { method: "POST" })).json();
    expect(r.list).toEqual({ configured: false });
    expect(r.checks).toEqual([]);
  });

  it("in the cloud, asks for the console password", async () => {
    const pw = "correct-horse-battery-staple-42";
    const cloud = await startHarness({ env: { TEST_MODE: "1", TEST_CONSOLE_PASSWORD: pw } });
    try {
      const none = await fetch(`${cloud.base}/test`);
      expect(none.status).toBe(401);
      expect(await none.text()).toContain("Sign in");
      expect((await fetch(`${cloud.base}/test/api/session`, { method: "POST" })).status).toBe(401);
      const login = (password: string) =>
        fetch(`${cloud.base}/test/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password }) });
      expect((await login("wrong-password-wrong-password")).status).toBe(401);
      const ok = await login(pw);
      expect(ok.status).toBe(200);
      const cookie = ok.headers.get("set-cookie")!.split(";")[0]!;
      expect(ok.headers.get("set-cookie")).toContain("HttpOnly");
      // Stays signed in for a year by default; "remember: false" lasts until the browser closes.
      expect(ok.headers.get("set-cookie")).toContain(`Max-Age=${365 * 86400}`);
      const once = await fetch(`${cloud.base}/test/login`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ password: pw, remember: false }) });
      expect(once.headers.get("set-cookie")).not.toContain("Max-Age");
      expect((await fetch(`${cloud.base}/test`, { headers: { cookie } })).status).toBe(200);
      expect((await fetch(`${cloud.base}/test/api/session`, { method: "POST", headers: { cookie } })).status).toBe(200);
      expect((await fetch(`${cloud.base}/test`, { headers: { cookie: "pai_test_console=" + "0".repeat(64) } })).status).toBe(401);
      // HTTP Basic still works for scripts.
      const basic = "Basic " + Buffer.from(`any:${pw}`).toString("base64");
      expect((await fetch(`${cloud.base}/test`, { headers: { authorization: basic } })).status).toBe(200);
    } finally {
      await cloud.close();
    }
  });

  it("lets an automated test run in with the admin diagnostics token", async () => {
    const admin = "a".repeat(40);
    const cloud = await startHarness({ env: { TEST_MODE: "1", TEST_CONSOLE_PASSWORD: "correct-horse-battery-staple-42", ADMIN_DIAG_TOKEN: admin } });
    try {
      expect((await fetch(`${cloud.base}/test/api/session`, { method: "POST", headers: { authorization: `Bearer ${admin}` } })).status).toBe(200);
      expect((await fetch(`${cloud.base}/test/api/session`, { method: "POST", headers: { authorization: `Bearer ${"b".repeat(40)}` } })).status).toBe(401);
    } finally {
      await cloud.close();
    }
  });

  it("derives every public address from one base URL (Render)", () => {
    const c = loadConfig({
      DATABASE_URL: "x", INTERNAL_SECRET_REPLIT_TO_ORCH: "x".repeat(32), TEST_MODE: "1",
      RENDER_EXTERNAL_URL: "https://personai-test.onrender.com",
    });
    expect(c).toMatchObject({
      PUBLIC_API_URL: "https://personai-test.onrender.com",
      RELAY_PUBLIC_URL: "wss://personai-test.onrender.com/device",
      MCP_PUBLIC_URL: "https://personai-test.onrender.com/mcp",
      LINK_PAGE_URL: "https://personai-test.onrender.com/test",
    });
  });

  it("doesn't exist unless TEST_MODE is on, and can't be turned on in production", async () => {
    const plain = await startHarness();
    try {
      expect((await fetch(`${plain.base}/test`)).status).toBe(404);
      expect((await fetch(`${plain.base}/test/api/session`, { method: "POST" })).status).toBe(404);
    } finally {
      await plain.close();
    }
    expect(() =>
      loadConfig({ NODE_ENV: "production", TEST_MODE: "1", DATABASE_URL: "x", INTERNAL_SECRET_REPLIT_TO_ORCH: "x".repeat(32) }),
    ).toThrow(/TEST_MODE/);
  });
});

describe("test console diagnostics", () => {
  it("shows when a computer last checked in and tried the relay", async () => {
    const h3 = await startHarness({ env: { TEST_MODE: "1" } });
    try {
      const s = await (await fetch(`${h3.base}/test/api/session`, { method: "POST" })).json();
      const pc = await linkComputer(h3, s.token, "Diag PC");
      await json(h3, "GET", "/v1/device/state", undefined, pc.deviceToken);
      const status = await new Promise<number>((resolve) => {
        const ws = new WebSocket(`${h3.wsBase}/device`, { headers: { authorization: "Bearer pdt_nope" } });
        ws.on("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0));
        ws.on("open", () => resolve(101));
        ws.on("error", () => {});
      });
      expect(status).toBe(401);
      const g = await (await fetch(`${h3.base}/test/api/diagnostics`)).json();
      expect(g.relay_url).toContain("/device");
      expect(g.devices[pc.deviceId].state_at).toBeTruthy();
      expect(g.relay_rejected[0].reason).toContain("unknown");
    } finally {
      await h3.close();
    }
  });
});
