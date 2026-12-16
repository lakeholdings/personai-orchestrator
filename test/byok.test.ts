/**
 * Enterprise BYOK (F15): organizations licensed for 50+ computers may store their own provider
 * keys. Those keys run the actor only; planning and checks stay on person.ai's keys. Keys are
 * sealed, never returned or logged, and a failing key falls back to person.ai's models.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { FakePc, internal, json, seedAccount, startHarness, waitFor, type Harness } from "./helpers.js";
import { AgentService } from "../src/agent/runner.js";
import { Router } from "../src/agent/router.js";
import { grantCredits } from "../src/agent/store.js";
import { CLASSIFIER_SYSTEM, FINAL_CHECK_SYSTEM, PLANNER_SYSTEM, SUMMARY_SYSTEM } from "../src/agent/prompts.js";
import { keyHint, scrub, seal, unseal, verifyProviderKey } from "../src/store/byok.js";
import type { ActorSession, ActorTurn, ModelChoice, Part, Provider, ProviderName, ToolDef, Usage } from "../src/agent/types.js";

const USAGE: Usage = { input: 10_000, output: 1_000, cache_read: 0, cache_write: 0 };
const ANTHROPIC_KEY = "sk-ant-api03-ORGKEY-abcdefghijklmnopqrstuvwxyz-WXYZ";
const done = (): ActorTurn => ({ text: "", calls: [{ id: "f", name: "done", args: { summary: "Opened the report." } }], usage: USAGE, ended: false });

/** Plays every role; the actor either finishes at once or fails like a provider that refuses the key. */
class Fake implements Provider {
  once: Provider["once"];
  actorModels: string[] = [];
  onceRoles: string[] = [];
  fail: Error | null = null;
  constructor(readonly name: ProviderName) {
    this.once = async (_c: ModelChoice, system: string) => {
      const role = system === CLASSIFIER_SYSTEM ? "classify" : system === PLANNER_SYSTEM ? "plan" : system === FINAL_CHECK_SYSTEM ? "final" : system === SUMMARY_SYSTEM ? "summary" : "other";
      this.onceRoles.push(role);
      const text =
        role === "classify" ? '{"difficulty":"hard","type":"documents","reason":"t"}'
        : role === "plan" ? '{"title":"Open report","steps":["open it"],"targets":[],"success_criteria":["report open"],"question_for_person":null}'
        : role === "final" ? '{"done": true, "reason": "open"}'
        : "Done.";
      return { text, usage: USAGE };
    };
  }
  actor(choice: ModelChoice, _s: string, _t: ToolDef[]): ActorSession {
    return {
      choice,
      next: async () => {
        this.actorModels.push(choice.model);
        if (this.fail) throw this.fail;
        return done();
      },
    };
  }
}

let h: Harness;
let alice: string;
let bob: string;
let carol: string;
let acme: string;
let orgToken: string;
let deviceId: string;
let pc: FakePc;
const ours = new Fake("cheapinference");
const theirs = new Fake("anthropic");
const built: string[] = [];

beforeAll(async () => {
  h = await startHarness({
    env: { ORG_DEFAULT_COMPUTERS: "10", BYOK_ENCRYPTION_KEY: "b".repeat(64), BYOK_VERIFY: "0" },
    agent: (ctx) => {
      const router = new Router({ cheapinference: ours });
      router.byokProvider = (k) => {
        built.push(`${k.provider}:${k.model}:${k.key === ANTHROPIC_KEY}`);
        return theirs;
      };
      return new AgentService(ctx, router, { maxSteps: 20, maxCreditsPerTask: 300, markup: 2, askTimeoutS: 5, maxRequestBytes: 3_200_000 });
    },
  });
  alice = await seedAccount(h, "acct_alice", 1);
  bob = await seedAccount(h, "acct_bob", 1);
  carol = await seedAccount(h, "acct_carol", 1);
  acme = (await json(h, "POST", "/v1/orgs", { name: "Acme" }, alice)).body.org.id;
  await json(h, "POST", "/v1/orgs", { name: "Globex" }, carol);
  expect((await json(h, "POST", `/v1/orgs/${acme}/members`, { account_id: "acct_bob", role: "member" }, alice)).status).toBe(200);
  orgToken = (await json(h, "POST", `/v1/orgs/${acme}/session`, undefined, alice)).body.token;
  const t = await json(h, "POST", `/v1/orgs/${acme}/enrollment-tokens`, { label: "byok" }, alice);
  const e = await json(h, "POST", "/v1/devices/enroll", { enrollment_token: t.body.token, machine_id: "machine-byok-1", device_name: "LAPTOP-1", os: "windows", os_version: "10", app_version: "0.1.6" });
  deviceId = e.body.device_id;
  pc = await new FakePc(h.wsBase, e.body.device_token).connect();
  pc.answer = (_s, msg) => {
    if (msg.method === "initialize") return { jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18", instructions: "PC.", serverInfo: { name: "person.ai" } } };
    if (msg.method === "tools/list") return { jsonrpc: "2.0", id: msg.id, result: { tools: ["ghost_screenshot", "ghost_click"].map((name) => ({ name, description: name, inputSchema: { type: "object" } })) } };
    if (msg.method === "tools/call") {
      if (msg.params.name === "ghost_screenshot") return { jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" }] } };
      return { jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "ok" }] } };
    }
    return null;
  };
  await grantCredits(h.db, acme, 1000, "grant", "byok-test");
});
afterAll(async () => {
  await pc?.close();
  await h.close();
});
beforeEach(() => {
  ours.actorModels = [];
  ours.onceRoles = [];
  theirs.actorModels = [];
  theirs.onceRoles = [];
  built.length = 0;
});

let stamp = Date.now();
const license = (computers: number) =>
  internal(h, "PUT", `/internal/v1/accounts/${acme}/entitlements`, {
    source_event_at: new Date((stamp += 1000)).toISOString(), plan: "enterprise", status: "active", computers_allowed: computers, concurrent_tasks: 5,
  });

async function runTask(prompt: string) {
  const r = await json(h, "POST", "/v1/tasks", { device_id: deviceId, prompt }, orgToken);
  expect(r.status).toBe(202);
  let task: any;
  await waitFor(async () => {
    task = (await json(h, "GET", `/v1/tasks/${r.body.id}`, undefined, orgToken)).body;
    return !["queued", "running", "waiting_for_you"].includes(task.task.status);
  }, 8000);
  return task as { task: any; events: { kind: string; data: any }[] };
}

describe("eligibility", () => {
  it("refuses an organization licensed for fewer than 50 computers", async () => {
    const g = await json(h, "GET", `/v1/orgs/${acme}/ai-keys`, undefined, alice);
    expect(g.body).toMatchObject({ eligible: false, computers_allowed: 10, min_computers: 50, configured: true, keys: [] });
    const p = await json(h, "PUT", `/v1/orgs/${acme}/ai-keys/anthropic`, { key: ANTHROPIC_KEY }, alice);
    expect(p.status).toBe(403);
    expect(p.body.error).toBe("not_eligible");
  });

  it("allows it once the organization is licensed for 50", async () => {
    expect((await license(50)).body.applied).toBe(true);
    expect((await json(h, "GET", `/v1/orgs/${acme}/ai-keys`, undefined, alice)).body.eligible).toBe(true);
  });
});

describe("keys", () => {
  it("stores a key sealed, shows only its last 4, and only to owners and admins", async () => {
    expect((await json(h, "PUT", `/v1/orgs/${acme}/ai-keys/mistral`, { key: ANTHROPIC_KEY }, alice)).status).toBe(404);
    expect((await json(h, "PUT", `/v1/orgs/${acme}/ai-keys/anthropic`, { key: "short" }, alice)).status).toBe(400);
    const p = await json(h, "PUT", `/v1/orgs/${acme}/ai-keys/anthropic`, { key: ANTHROPIC_KEY }, alice);
    expect(p.status).toBe(200);
    expect(p.body.key).toMatchObject({ provider: "anthropic", key_hint: "…WXYZ", model: "claude-sonnet-5-5", status: "unverified" });
    expect(JSON.stringify(p.body)).not.toContain("ORGKEY");
    const row = (await h.db.query("select key_sealed from org_provider_keys where account_id = $1", [acme])).rows[0];
    expect(row.key_sealed).toMatch(/^v1\./);
    expect(row.key_sealed).not.toContain("ORGKEY");
    // A member can't see or change keys; another tenant can't even see the organization.
    expect((await json(h, "GET", `/v1/orgs/${acme}/ai-keys`, undefined, bob)).status).toBe(403);
    expect((await json(h, "PUT", `/v1/orgs/${acme}/ai-keys/openai`, { key: ANTHROPIC_KEY }, bob)).status).toBe(403);
    expect((await json(h, "GET", `/v1/orgs/${acme}/ai-keys`, undefined, carol)).status).toBe(404);
    // The audit log records the change without the key.
    const audit = await json(h, "GET", `/v1/orgs/${acme}/audit`, undefined, alice);
    const set = audit.body.rows.find((r: any) => r.type === "ai_key.set");
    expect(set).toBeTruthy();
    expect(JSON.stringify(audit.body)).not.toContain("ORGKEY");
  });

  it("runs the actor on the organization's key and everything else on ours, with no credits for the actor", async () => {
    const t = await runTask("open the quarterly report");
    expect(t.task.status).toBe("done");
    expect(built).toEqual(["anthropic:claude-sonnet-5-5:true"]);
    expect(theirs.actorModels).toEqual(["claude-sonnet-5-5"]);
    expect(theirs.onceRoles).toEqual([]);
    expect(ours.actorModels).toEqual([]);
    expect(ours.onceRoles).toEqual(expect.arrayContaining(["classify", "plan", "final", "summary"]));
    const actorCharge = t.events.find((e) => e.kind === "model" && e.data.byok);
    expect(actorCharge?.data).toMatchObject({ model: "claude-sonnet-5-5", credits: 0, role: "actor" });
    expect(t.events.some((e) => e.kind === "byok")).toBe(true);
    const k = (await json(h, "GET", `/v1/orgs/${acme}/ai-keys`, undefined, alice)).body.keys[0];
    expect(k.status).toBe("active");
    expect(k.last_used_at).toBeTruthy();
  });

  it("falls back to our models when the provider refuses the key, without logging the key", async () => {
    theirs.fail = Object.assign(new Error(`401 invalid x-api-key ${ANTHROPIC_KEY}`), { status: 401 });
    try {
      const t = await runTask("open the quarterly report");
      expect(t.task.status).toBe("done");
      expect(theirs.actorModels).toEqual(["claude-sonnet-5-5"]);
      expect(ours.actorModels.length).toBeGreaterThan(0);
      expect(JSON.stringify(t.events)).not.toContain("ORGKEY");
      expect(t.events.find((e) => e.kind === "model_error")?.data).toMatchObject({ byok: true });
      const k = (await json(h, "GET", `/v1/orgs/${acme}/ai-keys`, undefined, alice)).body.keys[0];
      expect(k.status).toBe("rejected");
      expect(k.last_error).not.toContain("ORGKEY");
      const audit = await json(h, "GET", `/v1/orgs/${acme}/audit`, undefined, alice);
      expect(JSON.stringify(audit.body)).toContain("ai_key.failed");
    } finally {
      theirs.fail = null;
    }
    // A rejected key isn't tried again until it's replaced.
    built.length = 0;
    await runTask("open the quarterly report");
    expect(built).toEqual([]);
  });

  it("stops using keys when the organization drops below 50 computers, and removes them", async () => {
    expect((await json(h, "PUT", `/v1/orgs/${acme}/ai-keys/anthropic`, { key: ANTHROPIC_KEY, model: "claude-opus-5-5" }, alice)).body.key.model).toBe("claude-opus-5-5");
    await license(20);
    await runTask("open the quarterly report");
    expect(built).toEqual([]);
    expect((await json(h, "DELETE", `/v1/orgs/${acme}/ai-keys/anthropic`, undefined, alice)).status).toBe(200);
    expect((await json(h, "DELETE", `/v1/orgs/${acme}/ai-keys/anthropic`, undefined, alice)).status).toBe(404);
  });
});

describe("byok helpers", () => {
  it("seals to one account and provider", () => {
    const s = Buffer.alloc(32, 7);
    const sealed = seal(s, "org_a", "openai", "sk-secret-123456789");
    expect(unseal(s, "org_a", "openai", sealed)).toBe("sk-secret-123456789");
    expect(() => unseal(s, "org_b", "openai", sealed)).toThrow();
    expect(() => unseal(Buffer.alloc(32, 8), "org_a", "openai", sealed)).toThrow();
    expect(keyHint("abcdefgh1234")).toBe("…1234");
    expect(scrub(`bad key ${ANTHROPIC_KEY} and AIza${"x".repeat(30)}`, ANTHROPIC_KEY)).toBe("bad key [key] and [key]");
  });

  it("asks the provider whether a key works", async () => {
    const answer = (status: number) => (async () => new Response("{}", { status })) as unknown as typeof fetch;
    expect((await verifyProviderKey("openai", "sk-x", answer(200))).result).toBe("ok");
    expect((await verifyProviderKey("anthropic", "sk-x", answer(401))).result).toBe("bad");
    expect((await verifyProviderKey("gemini", "AIza", answer(503))).result).toBe("unknown");
    const down = (async () => { throw new Error("network down sk-x-secret-value-123"); }) as unknown as typeof fetch;
    const r = await verifyProviderKey("openai", "sk-x-secret-value-123", down);
    expect(r.result).toBe("unknown");
    expect(r.detail).not.toContain("secret-value");
  });
});
