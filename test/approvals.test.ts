import { createPublicKey, verify } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FakePc, json, linkComputer, seedAccount, startHarness, type Harness } from "./helpers.js";
import { decisionMessage } from "../src/routes/approvals.js";

let h: Harness;
let user: string;
let deviceToken: string;
let pc: FakePc;

beforeAll(async () => {
  h = await startHarness({ env: { TEST_MODE: "1", ADMIN_DIAG_TOKEN: "d".repeat(40) } });
  user = await seedAccount(h, "acct_apr", 3);
  ({ deviceToken } = await linkComputer(h, user));
  pc = await new FakePc(h.wsBase, deviceToken).connect();
});
afterAll(async () => {
  await pc.close();
  await h.close();
});

const req = (id: string, extra: Record<string, unknown> = {}) => ({
  id, nonce: "a1b2c3d4e5f6", kind: "action", action_sha256: "ab".repeat(32), title: 'Send: "Send" in "Slack - design-team"',
  category: "send", target: "Send", window: "Slack - design-team", image_base64: "/9j/AAAA", image_mime: "image/jpeg",
  key_id: "key_x", client: "muse-custom-connector", expires_at: Math.floor(Date.now() / 1000) + 900, ...extra,
});

describe("approvals (are you sure? / admin)", () => {
  it("the owner approves; the computer gets a decision signed with the published key", async () => {
    const pub = await json(h, "GET", "/v1/approvals/public-key");
    expect(pub.status).toBe(200);
    const created = await json(h, "POST", "/v1/device/approvals", req("apr_test0001"), deviceToken);
    expect(created.status).toBe(200);
    expect(created.body.approve_url).toContain("apr_test0001");

    const pending = await json(h, "GET", "/v1/approvals", undefined, user);
    expect(pending.body.approvals).toHaveLength(1);
    expect(pending.body.approvals[0]).toMatchObject({ id: "apr_test0001", category: "send", image: { mime: "image/jpeg" } });

    expect((await json(h, "GET", "/v1/device/approvals/apr_test0001", undefined, deviceToken)).body.state).toBe("pending");
    // An AI key can't decide; neither can a device token.
    expect((await json(h, "POST", "/v1/approvals/apr_test0001/decide", { decision: "approve" }, deviceToken)).status).toBe(401);

    const d = await json(h, "POST", "/v1/approvals/apr_test0001/decide", { decision: "approve" }, user);
    expect(d.body.state).toBe("approved");
    expect((await pc.next("approval_decided")).request_id).toBe("apr_test0001");
    expect((await json(h, "POST", "/v1/approvals/apr_test0001/decide", { decision: "deny" }, user)).status).toBe(409);

    const st = await json(h, "GET", "/v1/device/approvals/apr_test0001", undefined, deviceToken);
    expect(st.body.state).toBe("approved");
    const s = st.body.decision;
    const key = createPublicKey({ key: Buffer.concat([Buffer.from("302a300506032b6570032100", "hex"), Buffer.from(pub.body.public_key, "base64")]), format: "der", type: "spki" });
    const msg = decisionMessage(s.request_id, s.nonce, s.action_sha256, s.decision, s.expires_at);
    expect(verify(null, Buffer.from(msg), key, Buffer.from(s.signature, "base64"))).toBe(true);
    // The picture is dropped once decided.
    expect((await json(h, "GET", "/v1/approvals?all=1", undefined, user)).body.approvals[0].image).toBeNull();
  });

  it("expires, and only the asking computer can read its approval", async () => {
    const short = req("apr_test0002", { expires_at: Math.floor(Date.now() / 1000) + 1 });
    expect((await json(h, "POST", "/v1/device/approvals", short, deviceToken)).status).toBe(200);
    const other = await linkComputer(h, user, "Other PC");
    expect((await json(h, "GET", "/v1/device/approvals/apr_test0002", undefined, other.deviceToken)).status).toBe(404);
    await new Promise((r) => setTimeout(r, 2100));
    expect((await json(h, "GET", "/v1/device/approvals/apr_test0002", undefined, deviceToken)).body.state).toBe("expired");
  });

  it("admin diagnostics need the token and show calls, devices and approvals", async () => {
    expect((await fetch(`${h.base}/admin/diagnostics`)).status).toBe(401);
    expect((await fetch(`${h.base}/admin/diagnostics`, { headers: { authorization: "Bearer wrong" } })).status).toBe(401);
    const r = await (await fetch(`${h.base}/admin/diagnostics`, { headers: { authorization: `Bearer ${"d".repeat(40)}` } })).json();
    expect(r.server.computers_connected).toBeGreaterThan(0);
    expect(r.devices.length).toBeGreaterThan(0);
    expect(r.approvals.map((a: { id: string }) => a.id)).toContain("apr_test0001");
    expect(Array.isArray(r.mcp_calls)).toBe(true);
    expect(Array.isArray(r.usage_events)).toBe(true);
    expect(JSON.stringify(r)).not.toContain("/9j/AAAA");
  });
});
