/**
 * Enterprise fleets: organizations (F04), tenant isolation (F05), enrollment tokens (F06), repeat
 * installs (F07 server side), bulk keys (F08), per-tenant usage (F09) and the console API (F10).
 * The first block is the pilot: enroll two PCs silently, see both in one console, revoke their
 * keys, and confirm that a second tenant sees neither PC.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { FakePc, internal, json, mcp, seedAccount, startHarness, type Harness } from "./helpers.js";

let h: Harness;
let alice: string; // owner of Acme
let bob: string; // member of Acme, later removed
let carol: string; // owner of Globex (the other tenant)
let acme: string;
let globex: string;

const init = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", clientInfo: { name: "Claude", version: "1.0" }, capabilities: {} } };
const enroll = (token: string, machine: string | null, name = "LAPTOP") =>
  json(h, "POST", "/v1/devices/enroll", { enrollment_token: token, machine_id: machine, device_name: name, os: "windows", os_version: "10.0.26100", app_version: "0.1.5" });

beforeAll(async () => {
  h = await startHarness({ env: { ORG_DEFAULT_COMPUTERS: "10" } });
  alice = await seedAccount(h, "acct_alice", 1);
  bob = await seedAccount(h, "acct_bob", 1);
  carol = await seedAccount(h, "acct_carol", 1);
});
afterAll(async () => h.close());

describe("pilot: two PCs, one console, revoke, second tenant sees nothing", () => {
  const pcs: { id: string; token: string }[] = [];
  let keys: { device_id: string; key: string }[] = [];

  it("creates two organizations", async () => {
    const a = await json(h, "POST", "/v1/orgs", { name: "Acme" }, alice);
    expect(a.status).toBe(200);
    expect(a.body.role).toBe("owner");
    acme = a.body.org.id;
    const g = await json(h, "POST", "/v1/orgs", { name: "Globex" }, carol);
    globex = g.body.org.id;
    expect((await json(h, "GET", "/v1/orgs", undefined, alice)).body.orgs.map((o: any) => o.name)).toEqual(["Acme"]);
  });

  it("enrolls two PCs silently with one token, and a reinstall adds no duplicate", async () => {
    const t = await json(h, "POST", `/v1/orgs/${acme}/enrollment-tokens`, { label: "pilot", expires_in_hours: 24 }, alice);
    expect(t.status).toBe(200);
    expect(t.body.token).toMatch(/^pet_/);
    expect(t.body.install.msi).toContain("/qn");
    for (const [m, name] of [["machine-aaaa-1111", "LAPTOP-1"], ["machine-bbbb-2222", "LAPTOP-2"]] as const) {
      const r = await enroll(t.body.token, m, name);
      expect(r.status).toBe(200);
      expect(r.body).toMatchObject({ status: "linked", reused: false, org: { id: acme, name: "Acme" } });
      pcs.push({ id: r.body.device_id, token: r.body.device_token });
    }
    // Same machine again: same computer, new device token, the old one stops working.
    const again = await enroll(t.body.token, "machine-aaaa-1111", "LAPTOP-1");
    expect(again.body).toMatchObject({ device_id: pcs[0]!.id, reused: true });
    expect((await json(h, "GET", "/v1/device/state", undefined, pcs[0]!.token)).status).toBe(401);
    pcs[0]!.token = again.body.device_token;
    expect((await json(h, "GET", "/v1/device/state", undefined, pcs[0]!.token)).status).toBe(200);
    const list = await json(h, "GET", `/v1/orgs/${acme}/devices`, undefined, alice);
    expect(list.body.devices.map((d: any) => d.name).sort()).toEqual(["LAPTOP-1", "LAPTOP-2"]);
    const tokens = await json(h, "GET", `/v1/orgs/${acme}/enrollment-tokens`, undefined, alice);
    expect(tokens.body.tokens[0]).toMatchObject({ uses: 2, state: "active" });
  });

  it("shows both PCs online in one console", async () => {
    const a = await new FakePc(h.wsBase, pcs[0]!.token).connect();
    const b = await new FakePc(h.wsBase, pcs[1]!.token).connect();
    try {
      const list = await json(h, "GET", `/v1/orgs/${acme}/devices`, undefined, alice);
      expect(list.body.devices.every((d: any) => d.online && d.enrolled)).toBe(true);
      const o = await json(h, "GET", `/v1/orgs/${acme}`, undefined, alice);
      expect(o.body.computers).toEqual({ enrolled: 2, online: 2 });
    } finally {
      await a.close();
      await b.close();
    }
  });

  it("issues keys to both in one operation and revokes them in one operation", async () => {
    const issued = await json(h, "POST", `/v1/orgs/${acme}/keys/bulk`, { device_ids: pcs.map((p) => p.id), name: "pilot key" }, alice);
    expect(issued.status).toBe(200);
    expect(issued.body.ok).toBe(2);
    keys = issued.body.results.map((r: any) => ({ device_id: r.device_id, key: r.key }));

    const pc = await new FakePc(h.wsBase, pcs[0]!.token).connect();
    pc.answer = (_s, msg) => (msg.method === "initialize" ? { jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18" } } : null);
    try {
      expect((await mcp(h, keys[0]!.key, init)).status).toBe(200);
      const rev = await json(h, "POST", `/v1/orgs/${acme}/keys/bulk-revoke`, { device_ids: pcs.map((p) => p.id), name: "pilot key" }, alice);
      expect(rev.body.revoked).toBe(2);
      // Revocation is immediate (keys are checked on every request), well inside 60 seconds.
      expect((await mcp(h, keys[0]!.key, init)).status).toBe(401);
      expect((await mcp(h, keys[1]!.key, init)).status).toBe(401);
    } finally {
      await pc.close();
    }
  });

  it("a second tenant sees neither PC and can't touch them, even with their ids", async () => {
    const id = pcs[0]!.id;
    // Carol (Globex) by her own account, and by a Globex organization token.
    const gtok = (await json(h, "POST", `/v1/orgs/${globex}/session`, undefined, carol)).body.token;
    for (const tok of [carol, gtok]) {
      expect((await json(h, "GET", `/v1/orgs/${acme}/devices`, undefined, tok)).status).toBe(404);
      expect((await json(h, "GET", `/v1/orgs/${acme}/usage`, undefined, tok)).status).toBe(404);
      expect((await json(h, "POST", `/v1/orgs/${acme}/keys/bulk`, { device_ids: [id], name: "x" }, tok)).status).toBe(404);
      expect((await json(h, "GET", "/v1/devices", undefined, tok)).body.devices).toEqual([]);
      expect((await json(h, "POST", `/v1/devices/${id}/keys`, { name: "steal" }, tok)).status).toBe(404);
      expect((await json(h, "PATCH", `/v1/devices/${id}`, { name: "mine" }, tok)).status).toBe(404);
      expect((await json(h, "DELETE", `/v1/devices/${id}`, undefined, tok)).status).toBe(404);
      expect((await json(h, "POST", "/v1/tasks", { device_id: id, prompt: "open notepad" }, tok)).status).toBe(404);
      expect((await json(h, "GET", "/v1/keys", undefined, tok)).body.keys).toEqual([]);
    }
    // Globex's own bulk call with Acme's device id: refused per device, nothing created.
    const g = await json(h, "POST", `/v1/orgs/${globex}/keys/bulk`, { device_ids: [id], name: "x" }, carol);
    expect(g.body.results).toEqual([{ device_id: id, ok: false, error: "not_found" }]);
    const gr = await json(h, "POST", `/v1/orgs/${globex}/keys/bulk-revoke`, { device_ids: [id] }, carol);
    expect(gr.body.results).toEqual([{ device_id: id, ok: false, error: "not_found" }]);
    expect((await json(h, "GET", `/v1/orgs/${globex}/devices`, undefined, carol)).body.devices).toEqual([]);
    expect((await h.db.query("select count(*)::int as n from api_keys where device_id = $1", [id])).rows[0].n).toBe(1);
  });
});

describe("organizations and members (F04)", () => {
  it("adds a member, who sees the fleet but can't manage it", async () => {
    const add = await json(h, "POST", `/v1/orgs/${acme}/members`, { email: "acct_bob@example.com", role: "member" }, alice);
    expect(add.status).toBe(200);
    expect((await json(h, "GET", `/v1/orgs/${acme}/devices`, undefined, bob)).body.devices).toHaveLength(2);
    expect((await json(h, "POST", `/v1/orgs/${acme}/enrollment-tokens`, {}, bob)).status).toBe(403);
    expect((await json(h, "POST", `/v1/orgs/${acme}/keys/bulk`, { device_ids: ["x"], name: "x" }, bob)).status).toBe(403);
    expect((await json(h, "POST", `/v1/orgs/${acme}/members`, { email: "acct_carol@example.com" }, bob)).status).toBe(403);
    // Acting for the org, a member uses the PCs (lists them) but can't unlink or key them, or approve.
    const otok = (await json(h, "POST", `/v1/orgs/${acme}/session`, undefined, bob)).body.token;
    const devs = (await json(h, "GET", "/v1/devices", undefined, otok)).body.devices;
    expect(devs).toHaveLength(2);
    expect((await json(h, "DELETE", `/v1/devices/${devs[0].id}`, undefined, otok)).status).toBe(403);
    expect((await json(h, "POST", `/v1/devices/${devs[0].id}/keys`, { name: "k" }, otok)).status).toBe(403);
    // The org token reaches only its own organization.
    expect((await json(h, "GET", `/v1/orgs/${globex}/devices`, undefined, otok)).status).toBe(404);
  });

  it("removing a member ends their access at once, including tokens they already hold", async () => {
    const otok = (await json(h, "POST", `/v1/orgs/${acme}/session`, undefined, bob)).body.token;
    expect((await json(h, "GET", "/v1/devices", undefined, otok)).status).toBe(200);
    const list = await json(h, "GET", `/v1/orgs/${acme}/members`, undefined, alice);
    expect(list.body.members.map((m: any) => m.role).sort()).toEqual(["member", "owner"]);
    expect((await json(h, "DELETE", `/v1/orgs/${acme}/members/acct_bob`, undefined, alice)).status).toBe(200);
    expect((await json(h, "GET", "/v1/devices", undefined, otok)).status).toBe(401);
    expect((await json(h, "GET", `/v1/orgs/${acme}/devices`, undefined, bob)).status).toBe(404);
    expect((await json(h, "GET", "/v1/orgs", undefined, bob)).body.orgs).toEqual([]);
  });

  it("keeps at least one owner and lets only owners make admins", async () => {
    expect((await json(h, "DELETE", `/v1/orgs/${acme}/members/acct_alice`, undefined, alice)).status).toBe(409);
    await json(h, "POST", `/v1/orgs/${acme}/members`, { email: "acct_bob@example.com", role: "admin" }, alice);
    expect((await json(h, "POST", `/v1/orgs/${acme}/members`, { email: "acct_carol@example.com", role: "admin" }, bob)).status).toBe(403);
    expect((await json(h, "DELETE", `/v1/orgs/${acme}/members/acct_alice`, undefined, bob)).status).toBe(403);
    expect((await json(h, "POST", `/v1/orgs/${acme}/members`, { email: "nobody@example.com" }, alice)).status).toBe(404);
    // An admin's org token may approve; a member's may not (approve scope follows the role).
    expect((await json(h, "POST", `/v1/orgs/${acme}/session`, undefined, bob)).body.role).toBe("admin");
    await json(h, "DELETE", `/v1/orgs/${acme}/members/acct_bob`, undefined, alice);
  });

  it("can be created and staffed through the internal API", async () => {
    const r = await internal(h, "PUT", "/internal/v1/orgs/org_initech1", { name: "Initech", owner_account_id: "acct_bob", computers_allowed: 50 });
    expect(r.status).toBe(200);
    expect((await internal(h, "PUT", "/internal/v1/orgs/org_initech1/members/acct_carol", { role: "member" })).status).toBe(200);
    const g = await internal(h, "GET", "/internal/v1/orgs/org_initech1");
    expect(g.body.members).toHaveLength(2);
    expect(g.body.subscription.computers_allowed).toBe(50);
    // An unknown owner is refused.
    expect((await internal(h, "PUT", "/internal/v1/orgs/org_nobody1", { name: "x", owner_account_id: "acct_nobody" })).status).toBe(404);
  });
});

describe("enrollment tokens (F06)", () => {
  it("rejects revoked, expired, used-up and made-up tokens, and over-limit enrollment", async () => {
    const t = await json(h, "POST", `/v1/orgs/${acme}/enrollment-tokens`, { label: "one", max_uses: 1 }, alice);
    expect((await enroll(t.body.token, "m-cccc-3333")).status).toBe(200);
    expect((await enroll(t.body.token, "m-dddd-4444")).body.error).toBe("used_up");
    // But the machine it already enrolled can still reinstall with it.
    expect((await enroll(t.body.token, "m-cccc-3333")).body.reused).toBe(true);

    const t2 = await json(h, "POST", `/v1/orgs/${acme}/enrollment-tokens`, { label: "two" }, alice);
    await json(h, "DELETE", `/v1/orgs/${acme}/enrollment-tokens/${t2.body.record.id}`, undefined, alice);
    expect((await enroll(t2.body.token, "m-eeee-5555")).body.error).toBe("revoked");

    const t3 = await json(h, "POST", `/v1/orgs/${acme}/enrollment-tokens`, { label: "three" }, alice);
    await h.db.query("update enrollment_tokens set expires_at = now() - interval '1 second' where id = $1", [t3.body.record.id]);
    expect((await enroll(t3.body.token, "m-ffff-6666")).body.error).toBe("expired");

    expect((await enroll("pet_madeupmadeupmadeupmadeup", "m-gggg-7777")).status).toBe(401);

    // Another tenant can't revoke Acme's token, and Acme's token only ever enrolls into Acme.
    const t4 = await json(h, "POST", `/v1/orgs/${acme}/enrollment-tokens`, { label: "four" }, alice);
    expect((await json(h, "DELETE", `/v1/orgs/${globex}/enrollment-tokens/${t4.body.record.id}`, undefined, carol)).status).toBe(404);
    const e = await json(h, "POST", "/v1/devices/enroll", { enrollment_token: t4.body.token, machine_id: "m-hhhh-8888", device_name: "X", os: "windows", os_version: "10", app_version: "0.1.5", org_id: globex, account_id: globex });
    expect(e.body.org.id).toBe(acme);

    await h.db.query("update entitlements set computers_allowed = 4 where account_id = $1", [acme]);
    expect((await enroll(t4.body.token, "m-iiii-9999")).body.error).toBe("computer_limit");
  });
});

describe("per-tenant usage (F09)", () => {
  it("each tenant sees only its own usage, and credits reconcile to the ledger", async () => {
    const [d] = (await json(h, "GET", `/v1/orgs/${acme}/devices`, undefined, alice)).body.devices;
    // Two tenants' worth of usage written straight into the ledgers.
    await h.db.query(`insert into usage_events (account_id, device_id, kind, tool, outcome) values ($1,$2,'tool_call','ghost_click','ok'),($1,$2,'tool_call','ghost_type','refused')`, [acme, d.id]);
    await h.db.query(`insert into usage_events (account_id, kind, tool, outcome) values ($1,'tool_call','ghost_click','ok')`, [globex]);
    await h.db.query(`insert into agent_tasks (id, account_id, device_id, prompt, status) values ('task_acme1',$1,$2,'p','done')`, [acme, d.id]);
    await h.db.query(`insert into credit_ledger (account_id, credits, kind, ref, cost_usd, model) values ($1,-12.5,'model_use','task_acme1:c1',0.06,'m'),($1,100,'grant','welcome',null,null)`, [acme]);
    await h.db.query(`insert into talk_sessions (id, account_id, device_id, origin, model, speech_seconds) values ('talk_acme1',$1,$2,'app','g',90)`, [acme, d.id]);
    await h.db.query(`insert into credit_ledger (account_id, credits, kind, ref, model) values ($1,-3,'model_use','talk:talk_acme1:m1','g')`, [acme]);
    await h.db.query(`insert into credit_ledger (account_id, credits, kind, ref, model) values ($1,-7,'model_use','talk:other:m1','g')`, [globex]);

    const a = (await json(h, "GET", `/v1/orgs/${acme}/usage`, undefined, alice)).body;
    expect(a.mcp).toMatchObject({ calls: 2, ok: 1, refused: 1 });
    expect(a.hosted_agent).toMatchObject({ tasks: 1, credits: 12.5 });
    expect(a.talk).toMatchObject({ sessions: 1, speech_minutes: 1.5, credits: 3 });
    expect(a.ledger.model_use_credits).toBe(15.5);
    expect(a.ledger.balance).toBe(84.5);
    expect(a.reconciled).toBe(true);
    expect(a.devices.find((x: any) => x.device_id === d.id)).toMatchObject({ mcp_calls: 2, agent_credits: 12.5, talk_credits: 3 });

    const g = (await json(h, "GET", `/v1/orgs/${globex}/usage`, undefined, carol)).body;
    expect(g.mcp.calls).toBe(1);
    expect(g.talk.credits).toBe(7);
    expect(g.hosted_agent.credits).toBe(0);
    expect(g.reconciled).toBe(true);
  });
});

describe("fleet console page (F10)", () => {
  it("serves the console", async () => {
    const r = await fetch(`${h.base}/fleet`);
    expect(r.status).toBe(200);
    expect(await r.text()).toContain("Fleet console");
  });
});
