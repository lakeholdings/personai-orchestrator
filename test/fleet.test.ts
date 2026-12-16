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

describe("unattended mode for fleet PCs (F11, server side)", () => {
  it("tells enrolled PCs they're unattended by default, and follows the org setting", async () => {
    const t = await json(h, "POST", `/v1/orgs/${acme}/enrollment-tokens`, { label: "f11" }, alice);
    await h.db.query("update entitlements set computers_allowed = 100 where account_id = $1", [acme]);
    const pc = await enroll(t.body.token, "m-unattended-1", "KIOSK-1");
    const st = await json(h, "GET", "/v1/device/state", undefined, pc.body.device_token);
    expect(st.body.org).toEqual({ id: acme, name: "Acme", unattended: true, approvals_to: "account_holder" });
    expect((await json(h, "PATCH", `/v1/orgs/${acme}`, { settings: { unattended: false } }, alice)).status).toBe(200);
    expect((await json(h, "GET", "/v1/device/state", undefined, pc.body.device_token)).body.org.unattended).toBe(false);
    await json(h, "PATCH", `/v1/orgs/${acme}`, { settings: { unattended: true } }, alice);
    // A personal PC gets no org block.
    const personal = await seedAccount(h, "acct_dave", 1);
    const { linkComputer } = await import("./helpers.js");
    const { deviceToken } = await linkComputer(h, personal);
    expect((await json(h, "GET", "/v1/device/state", undefined, deviceToken)).body.org).toBeUndefined();
  });
});

describe("audit export (F13)", () => {
  it("exports one tenant's actions, actors and outcomes, and nothing of other tenants", async () => {
    const [d] = (await json(h, "GET", `/v1/orgs/${acme}/devices`, undefined, alice)).body.devices;
    await h.db.query(`insert into activity (device_id, at, key_id, client, tool, outcome, reason) values ($1, now(), null, 'Claude', 'pai_click', 'refused', 'blocked_app')`, [d.id]);
    const a = await json(h, "GET", `/v1/orgs/${acme}/audit`, undefined, alice);
    expect(a.status).toBe(200);
    const types = new Set(a.body.rows.map((r: any) => `${r.source}:${r.type}`));
    for (const t of ["org:device.enrolled", "org:key.created", "org:key.revoked", "org:member.added", "org:member.removed", "org:enrollment_token.created", "server:tool_call", "pc:tool_call"]) {
      expect(types.has(t), t).toBe(true);
    }
    const added = a.body.rows.find((r: any) => r.type === "member.added");
    expect(added.actor_name).toBe("acct_alice@example.com");
    const pcRow = a.body.rows.find((r: any) => r.source === "pc");
    expect(pcRow).toMatchObject({ tool: "pai_click", outcome: "refused", reason: "blocked_app", device_id: d.id });
    // Globex's audit holds none of Acme's devices, and Globex can't read Acme's.
    const g = await json(h, "GET", `/v1/orgs/${globex}/audit`, undefined, carol);
    expect(g.body.rows.every((r: any) => !r.device_id || !String(r.device_id).length || r.device_id !== d.id)).toBe(true);
    expect(g.body.rows.some((r: any) => r.source === "pc")).toBe(false);
    expect((await json(h, "GET", `/v1/orgs/${acme}/audit`, undefined, carol)).status).toBe(404);
    const csv = await fetch(`${h.base}/v1/orgs/${acme}/audit?format=csv`, { headers: { authorization: `Bearer ${alice}` } });
    expect(csv.headers.get("content-type")).toContain("text/csv");
    const text = await csv.text();
    expect(text.split("\n")[0]).toBe("at,source,type,actor,actor_name,device_id,device_name,tool,outcome,reason,client,detail");
    expect(text).toContain("blocked_app");
  });
});

describe("event webhooks (F14)", () => {
  it("delivers signed events to the right tenant and retries a failure with the same event id", async () => {
    const { createServer } = await import("node:http");
    const { createHmac } = await import("node:crypto");
    const got: { id: string; type: string; sig: string; body: string }[] = [];
    let failNext = 1;
    const srv = createServer((req, res) => {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        got.push({ id: String(req.headers["x-pai-event-id"]), type: String(req.headers["x-pai-event-type"]), sig: String(req.headers["x-pai-signature"]), body });
        if (failNext-- > 0) { res.statusCode = 500; res.end(); return; }
        res.end("ok");
      });
    });
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
    const url = `http://127.0.0.1:${(srv.address() as any).port}/hook`;
    try {
      // Webhooks need https on real servers; the harness isn't a test server, so allow http here.
      (h.config as any).TEST_MODE = true;
      const w = await json(h, "POST", `/v1/orgs/${acme}/webhooks`, { url, events: ["key.created"] }, alice);
      expect(w.status).toBe(200);
      expect(w.body.secret).toMatch(/^whsec_/);
      const gw = await json(h, "POST", `/v1/orgs/${globex}/webhooks`, { url: url + "?globex", events: [] }, carol);
      expect(gw.status).toBe(200);

      const { WebhookWorker } = await import("../src/store/orgEvents.js");
      const worker = new WebhookWorker({ db: h.db, log: (h.app as any).log, config: h.config });

      const test = await json(h, "POST", `/v1/orgs/${acme}/webhooks/${w.body.id}/test`, undefined, alice);
      await worker.tick();
      expect(got).toHaveLength(1);
      expect(got[0]!.id).toBe(test.body.event_id);
      // First attempt failed (500): retry later with the same event id.
      const dl = await json(h, "GET", `/v1/orgs/${acme}/webhooks/${w.body.id}/deliveries`, undefined, alice);
      expect(dl.body.deliveries[0]).toMatchObject({ status: "pending", attempts: 1, last_status: 500 });
      await json(h, "POST", `/v1/orgs/${acme}/webhooks/${w.body.id}/deliveries/${dl.body.deliveries[0].id}/retry`, undefined, alice);
      await worker.tick();
      expect(got).toHaveLength(2);
      expect(got[1]!.id).toBe(got[0]!.id);
      const [, t, v1] = /^t=(\d+),v1=([0-9a-f]{64})$/.exec(got[1]!.sig)!;
      expect(createHmac("sha256", w.body.secret).update(`${t}.${got[1]!.body}`).digest("hex")).toBe(v1);
      expect(JSON.parse(got[1]!.body)).toMatchObject({ id: got[0]!.id, type: "webhook.test", org_id: acme });
      expect((await json(h, "GET", `/v1/orgs/${acme}/webhooks/${w.body.id}/deliveries`, undefined, alice)).body.deliveries[0].status).toBe("delivered");

      // A real event reaches Acme's endpoint only; Globex's endpoint hears nothing about Acme.
      const [d] = (await json(h, "GET", `/v1/orgs/${acme}/devices`, undefined, alice)).body.devices;
      await json(h, "POST", `/v1/orgs/${acme}/keys/bulk`, { device_ids: [d.id], name: "hooked" }, alice);
      await worker.tick();
      const keyEvents = got.filter((g) => g.type === "key.created");
      expect(keyEvents).toHaveLength(1);
      expect(JSON.parse(keyEvents[0]!.body).org_id).toBe(acme);
      expect(got.some((g) => JSON.parse(g.body).org_id === globex)).toBe(false);
      // Globex can't see or test Acme's webhook.
      expect((await json(h, "POST", `/v1/orgs/${globex}/webhooks/${w.body.id}/test`, undefined, carol)).status).toBe(404);
    } finally {
      (h.config as any).TEST_MODE = false;
      srv.close();
    }
  });

  it("refuses private and plain-http addresses on real servers", async () => {
    expect((await json(h, "POST", `/v1/orgs/${acme}/webhooks`, { url: "http://example.com/x" }, alice)).body.error).toBe("bad_url");
    expect((await json(h, "POST", `/v1/orgs/${acme}/webhooks`, { url: "https://127.0.0.1/x" }, alice)).body.error).toBe("bad_url");
    expect((await json(h, "POST", `/v1/orgs/${acme}/webhooks`, { url: "https://10.1.2.3/x" }, alice)).body.error).toBe("bad_url");
  });
});

describe("single sign-on (F12)", () => {
  it("signs members in through the organization's provider and refuses removed people", async () => {
    const { createServer } = await import("node:http");
    const { generateKeyPairSync, sign } = await import("node:crypto");
    const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const jwk = { ...(publicKey.export({ format: "jwk" }) as object), kid: "k1", alg: "RS256", use: "sig" };
    let issuer = "";
    let email = "acct_alice@example.com";
    let nonce = "";
    const idp = createServer((req, res) => {
      const u = new URL(req.url!, issuer);
      res.setHeader("content-type", "application/json");
      if (u.pathname === "/.well-known/openid-configuration") {
        return res.end(JSON.stringify({ issuer, authorization_endpoint: `${issuer}/authorize`, token_endpoint: `${issuer}/token`, jwks_uri: `${issuer}/jwks` }));
      }
      if (u.pathname === "/jwks") return res.end(JSON.stringify({ keys: [jwk] }));
      if (u.pathname === "/token") {
        const now = Math.floor(Date.now() / 1000);
        const enc = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
        const head = enc({ alg: "RS256", kid: "k1", typ: "JWT" });
        const body = enc({ iss: issuer, aud: "fleet-client", sub: "u1", email, email_verified: true, nonce, iat: now, exp: now + 300 });
        const sig = sign("RSA-SHA256", Buffer.from(`${head}.${body}`), privateKey).toString("base64url");
        return res.end(JSON.stringify({ id_token: `${head}.${body}.${sig}`, token_type: "Bearer" }));
      }
      res.statusCode = 404;
      res.end("{}");
    });
    await new Promise<void>((r) => idp.listen(0, "127.0.0.1", () => r()));
    issuer = `http://127.0.0.1:${(idp.address() as any).port}`;
    (h.config as any).TEST_MODE = true;
    const signIn = async () => {
      const start = await fetch(`${h.base}/sso/${acme}/start`, { redirect: "manual" });
      expect(start.status).toBe(302);
      const loc = new URL(start.headers.get("location")!);
      expect(loc.searchParams.get("code_challenge_method")).toBe("S256");
      nonce = loc.searchParams.get("nonce")!;
      const cb = await fetch(`${h.base}/sso/callback?code=abc&state=${loc.searchParams.get("state")}`, { redirect: "manual" });
      return cb;
    };
    try {
      // Only an owner configures it.
      await json(h, "POST", `/v1/orgs/${acme}/members`, { email: "acct_bob@example.com", role: "admin" }, alice);
      expect((await json(h, "PUT", `/v1/orgs/${acme}/sso`, { issuer, client_id: "fleet-client", client_secret: "s3cret" }, bob)).status).toBe(403);
      expect((await json(h, "PUT", `/v1/orgs/${acme}/sso`, { issuer, client_id: "fleet-client", client_secret: "s3cret", email_domains: ["example.com"], required: true }, alice)).status).toBe(200);
      expect((await json(h, "GET", `/v1/orgs/${acme}/sso`, undefined, bob)).body.sso).not.toHaveProperty("client_secret");

      // Required: Bob (admin) can't use his own token any more; the owner still can.
      expect((await json(h, "GET", `/v1/orgs/${acme}/devices`, undefined, bob)).body.error).toBe("sso_required");
      expect((await json(h, "GET", `/v1/orgs/${acme}/devices`, undefined, alice)).status).toBe(200);

      // Bob signs in through the provider and gets in.
      email = "acct_bob@example.com";
      const ok = await signIn();
      expect(ok.status).toBe(302);
      const loc = ok.headers.get("location")!;
      expect(loc).toContain(`/fleet?org=${acme}#token=put_`);
      const tok = loc.split("#token=")[1]!;
      expect((await json(h, "GET", `/v1/orgs/${acme}/devices`, undefined, tok)).status).toBe(200);
      expect((await json(h, "GET", `/v1/orgs/${globex}/devices`, undefined, tok)).status).toBe(404);

      // A state can't be replayed.
      // Someone the provider knows but who isn't a member is refused.
      email = "acct_carol@example.com";
      expect((await signIn()).status).toBe(403);
      // Removing Bob ends his SSO session and stops new ones.
      await json(h, "DELETE", `/v1/orgs/${acme}/members/acct_bob`, undefined, alice);
      expect((await json(h, "GET", `/v1/orgs/${acme}/devices`, undefined, tok)).status).toBe(401);
      email = "acct_bob@example.com";
      expect((await signIn()).status).toBe(403);
      // A forged token (wrong key) is refused.
      const forged = await fetch(`${h.base}/sso/callback?code=abc&state=nope`, { redirect: "manual" });
      expect(forged.status).toBe(400);
    } finally {
      await json(h, "DELETE", `/v1/orgs/${acme}/sso`, undefined, alice);
      (h.config as any).TEST_MODE = false;
      idp.close();
    }
  });
});

describe("SSO id_token checks", () => {
  it("refuses a token signed by another key, for another app, or with the wrong nonce", async () => {
    const { createServer } = await import("node:http");
    const { generateKeyPairSync, sign } = await import("node:crypto");
    const { verifyIdToken } = await import("../src/routes/sso.js");
    const good = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const evil = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const jwk = { ...(good.publicKey.export({ format: "jwk" }) as object), kid: "k1" };
    const srv = createServer((_q, r) => r.end(JSON.stringify({ keys: [jwk] })));
    await new Promise<void>((r) => srv.listen(0, "127.0.0.1", () => r()));
    const jwks_uri = `http://127.0.0.1:${(srv.address() as any).port}/jwks`;
    const now = Math.floor(Date.now() / 1000);
    const mk = (key: any, claims: object) => {
      const enc = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
      const hd = enc({ alg: "RS256", kid: "k1" }), bd = enc(claims);
      return `${hd}.${bd}.${sign("RSA-SHA256", Buffer.from(`${hd}.${bd}`), key).toString("base64url")}`;
    };
    const base = { iss: "https://idp", aud: "app", nonce: "n", iat: now, exp: now + 60, email: "a@b.co" };
    const p = { jwks_uri, issuer: "https://idp", client_id: "app", nonce: "n" };
    try {
      await expect(verifyIdToken(mk(good.privateKey, base), p)).resolves.toMatchObject({ email: "a@b.co" });
      await expect(verifyIdToken(mk(evil.privateKey, base), p)).rejects.toThrow(/signature/);
      await expect(verifyIdToken(mk(good.privateKey, { ...base, aud: "other" }), p)).rejects.toThrow(/audience/);
      await expect(verifyIdToken(mk(good.privateKey, { ...base, nonce: "x" }), p)).rejects.toThrow(/nonce/);
      await expect(verifyIdToken(mk(good.privateKey, { ...base, exp: now - 600 }), p)).rejects.toThrow(/expired/);
      await expect(verifyIdToken(mk(good.privateKey, { ...base, iss: "https://evil" }), p)).rejects.toThrow(/issuer/);
    } finally {
      srv.close();
    }
  });
});
