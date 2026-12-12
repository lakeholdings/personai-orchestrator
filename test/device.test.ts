import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { ACCOUNT, FakePc, internal, json, linkComputer, seedAccount, startHarness, type Harness } from "./helpers.js";

let h: Harness;
let user: string;

beforeAll(async () => {
  h = await startHarness();
  user = await seedAccount(h, ACCOUNT, 1);
});
afterAll(async () => h.close());

describe("linking a computer", () => {
  it("runs the TV-style sign-in and returns the token exactly once", async () => {
    const start = await json(h, "POST", "/v1/devices/link/start", { device_name: "DESKTOP-830QL2Q", os: "windows", os_version: "Windows_NT", app_version: "0.1.0" });
    expect(start.status).toBe(200);
    expect(start.body.user_code).toMatch(/^[A-Z0-9]{4}-[A-Z0-9]{4}$/);
    expect(start.body.verification_url).toContain(`code=${start.body.user_code}`);
    expect(start.body).toMatchObject({ expires_in: 600, interval: 3 });

    expect((await json(h, "POST", "/v1/devices/link/poll", { poll_token: start.body.poll_token })).body).toEqual({ status: "pending" });

    const info = await json(h, "GET", `/v1/link/${start.body.user_code}`, undefined, user);
    expect(info.body.device_name).toBe("DESKTOP-830QL2Q");

    expect((await json(h, "POST", `/v1/link/${start.body.user_code}/approve`, { name: "Office PC" }, user)).status).toBe(200);
    const linked = await json(h, "POST", "/v1/devices/link/poll", { poll_token: start.body.poll_token });
    expect(linked.body).toMatchObject({ status: "linked", device_name: "Office PC", account: { id: ACCOUNT, email: `${ACCOUNT}@example.com` } });
    expect(linked.body.device_token).toMatch(/^pdt_/);

    // Once only.
    expect((await json(h, "POST", "/v1/devices/link/poll", { poll_token: start.body.poll_token })).body).toEqual({ status: "expired" });
    // The plan allows one computer, so a second link is refused.
    const s2 = await json(h, "POST", "/v1/devices/link/start", { device_name: "LAPTOP", os: "windows", os_version: "x", app_version: "0.1.0" });
    const a2 = await json(h, "POST", `/v1/link/${s2.body.user_code}/approve`, {}, user);
    expect(a2.status).toBe(402);
    expect(a2.body.error).toBe("computer_limit");
  });

  it("reports denied", async () => {
    const s = await json(h, "POST", "/v1/devices/link/start", { device_name: "X", os: "windows", os_version: "x", app_version: "0.1.0" });
    expect((await json(h, "POST", `/v1/link/${s.body.user_code}/deny`, {}, user)).status).toBe(200);
    expect((await json(h, "POST", "/v1/devices/link/poll", { poll_token: s.body.poll_token })).body).toEqual({ status: "denied" });
  });

  it("needs a user token to approve", async () => {
    const s = await json(h, "POST", "/v1/devices/link/start", { device_name: "X", os: "windows", os_version: "x", app_version: "0.1.0" });
    expect((await json(h, "POST", `/v1/link/${s.body.user_code}/approve`, {})).status).toBe(401);
    expect((await json(h, "POST", `/v1/link/${s.body.user_code}/approve`, {}, "put_nope")).status).toBe(401);
  });
});

describe("device state, keys and unlink", () => {
  it("serves state, mints and revokes keys, and tells the computer", async () => {
    // Free a slot first: unlink everything from the earlier test.
    const devs = await json(h, "GET", "/v1/devices", undefined, user);
    for (const d of devs.body.devices) await json(h, "DELETE", `/v1/devices/${d.id}`, undefined, user);

    const { deviceToken, deviceId } = await linkComputer(h, user);
    const pc = await new FakePc(h.wsBase, deviceToken).connect();

    const state = await json(h, "GET", "/v1/device/state", undefined, deviceToken);
    expect(state.status).toBe(200);
    expect(state.headers.get("x-personai-contract")).toBe("2026-12-11");
    expect(state.body).toMatchObject({
      device_id: deviceId,
      device_name: "Office PC",
      subscription: { status: "active", plan: "personal_monthly", computers_allowed: 1, computers_linked: 1 },
      keys: [],
      relay: { url: h.config.RELAY_PUBLIC_URL, mcp_url: h.config.MCP_PUBLIC_URL },
    });

    const created = await json(h, "POST", "/v1/device/keys", { name: "Muse on my phone", scopes: ["full"], expires_at: null, allowed_clients: [] }, deviceToken);
    expect(created.status).toBe(200);
    expect(created.body.key).toMatch(/^pai_[A-Za-z0-9]{40}$/);
    expect(created.body.record).toMatchObject({ name: "Muse on my phone", prefix: created.body.key.slice(0, 12), scopes: ["full"], revoked_at: null });
    await pc.next("state_changed");

    const listed = await json(h, "GET", "/v1/device/state", undefined, deviceToken);
    expect(listed.body.keys).toHaveLength(1);
    expect(JSON.stringify(listed.body)).not.toContain(created.body.key); // never the key itself

    const revoked = await json(h, "DELETE", `/v1/device/keys/${created.body.record.id}`, undefined, deviceToken);
    expect(revoked.body.revoked_at).toBeTruthy();
    await pc.next("state_changed");

    expect((await json(h, "POST", "/v1/device/activity", { entries: [{ at: new Date().toISOString(), key_id: null, client: "Claude", tool: "ghost_click", outcome: "done", reason: null, duration_ms: 12 }] }, deviceToken)).body).toEqual({ ok: true });

    expect((await json(h, "POST", "/v1/device/unlink", {}, deviceToken)).body).toEqual({ ok: true });
    expect((await json(h, "GET", "/v1/device/state", undefined, deviceToken)).status).toBe(401);
    await pc.close();
  });

  it("refuses unknown device tokens and the relay socket without one", async () => {
    expect((await json(h, "GET", "/v1/device/state", undefined, "pdt_nope")).status).toBe(401);
    await expect(new FakePc(h.wsBase, "pdt_nope").connect()).rejects.toThrow(/401/);
  });

  it("answers the billing portal with a clear 503 while billing isn't connected", async () => {
    const { deviceToken } = await linkComputer(h, user);
    const r = await json(h, "POST", "/v1/device/billing/portal", {}, deviceToken);
    expect(r.status).toBe(503);
  });
});

describe("subscription changes reach the computer", () => {
  it("pushes state_changed and ignores out-of-order Stripe events", async () => {
    const devs = await json(h, "GET", "/v1/devices", undefined, user);
    for (const d of devs.body.devices) await json(h, "DELETE", `/v1/devices/${d.id}`, undefined, user);
    const { deviceToken } = await linkComputer(h, user);
    const pc = await new FakePc(h.wsBase, deviceToken).connect();

    const newer = new Date().toISOString();
    const r = await internal(h, "PUT", `/internal/v1/accounts/${ACCOUNT}/entitlements`, {
      source_event_at: newer, plan: "personal_monthly", status: "past_due",
      grace_ends_at: new Date(Date.now() + 7 * 86400_000).toISOString(), computers_allowed: 1,
    });
    expect(r.body).toEqual({ ok: true, applied: true });
    await pc.next("state_changed");
    const older = await internal(h, "PUT", `/internal/v1/accounts/${ACCOUNT}/entitlements`, {
      source_event_at: new Date(Date.now() - 3600_000).toISOString(), plan: "personal_monthly", status: "active", computers_allowed: 1,
    });
    expect(older.body).toEqual({ ok: true, applied: false });

    const state = await json(h, "GET", "/v1/device/state", undefined, deviceToken);
    expect(state.body.subscription.status).toBe("past_due");
    expect(state.body.subscription.grace_ends_at).toBeTruthy();
    await pc.close();
  });
});
