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
