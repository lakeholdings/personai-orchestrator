import pino from "pino";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { internal, json, linkComputer, seedAccount, startHarness, type Harness } from "./helpers.js";
import { checkCreditsLow, taskSlotProblem } from "../src/billing.js";
import { creditBalance, createTask, getTask } from "../src/agent/store.js";
import type { Ctx } from "../src/context.js";

let h: Harness;
let ctx: Ctx;
beforeAll(async () => {
  h = await startHarness();
  ctx = { config: h.config, db: h.db, hub: h.hub, meter: h.meter, replit: h.replit, log: pino({ level: "silent" }) } as unknown as Ctx;
});
afterAll(async () => h.close());

const credit = (id: string, body: Record<string, unknown>) => internal(h, "POST", `/internal/v1/accounts/${id}/credits`, body);
const spend = (id: string, credits: number) =>
  h.db.query(`insert into credit_ledger (account_id, credits, kind, ref) values ($1, $2, 'model_use', $3)`, [id, -credits, `t:${Math.random()}`]);

describe("freemium credits from the website", () => {
  it("posts a purchase once, even when the webhook repeats", async () => {
    await seedAccount(h, "acct_buy");
    const a = await credit("acct_buy", { credit_id: "cs_test_1", amount_cents: 1000, reason: "purchase" });
    expect(a.status).toBe(200);
    expect(a.body).toMatchObject({ ok: true, applied: true, balance_cents: 1000 });
    const again = await credit("acct_buy", { credit_id: "cs_test_1", amount_cents: 1000, reason: "purchase" });
    expect(again.body).toMatchObject({ applied: false, balance_cents: 1000 });
    // The same id under another reason still counts once.
    expect((await credit("acct_buy", { credit_id: "cs_test_1", amount_cents: 1000, reason: "auto_topup" })).body.applied).toBe(false);
  });

  it("grants the welcome bonus once and refunds as a negative credit", async () => {
    await seedAccount(h, "acct_welcome");
    expect((await credit("acct_welcome", { credit_id: "welcome_acct_welcome", amount_cents: 500, reason: "welcome" })).body.balance_cents).toBe(500);
    expect((await credit("acct_welcome", { credit_id: "welcome_acct_welcome", amount_cents: 500, reason: "welcome" })).body.balance_cents).toBe(500);
    await credit("acct_welcome", { credit_id: "cs_2", amount_cents: 2600, reason: "purchase" });
    const r = await credit("acct_welcome", { credit_id: "re_2", amount_cents: -2600, reason: "refund" });
    expect(r.body.balance_cents).toBe(500);
  });

  it("refuses bad credits and unknown accounts", async () => {
    await seedAccount(h, "acct_bad");
    expect((await credit("acct_bad", { credit_id: "x", amount_cents: -5, reason: "purchase" })).status).toBe(400);
    expect((await credit("acct_bad", { credit_id: "x", amount_cents: 5, reason: "refund" })).status).toBe(400);
    expect((await credit("acct_bad", { credit_id: "x", amount_cents: 5, reason: "free_money" })).status).toBe(400);
    expect((await credit("acct_nobody", { credit_id: "x", amount_cents: 5, reason: "goodwill" })).status).toBe(404);
  });
});

describe("free tier", () => {
  it("lets a new account with no plan link one computer, not two", async () => {
    await internal(h, "PUT", "/internal/v1/accounts/acct_free", { email: "free@example.com" });
    const tok = (await internal(h, "POST", "/internal/v1/user-tokens", { account_id: "acct_free", session_id: "s_free" })).body.token;
    const acct = await internal(h, "GET", "/internal/v1/accounts/acct_free");
    expect(acct.body.subscription).toMatchObject({ status: "active", plan: "free", computers_allowed: 1 });
    await linkComputer(h, tok, "First PC");
    const start = await json(h, "POST", "/v1/devices/link/start", { device_name: "D2", os: "windows", os_version: "x", app_version: "0.1.0" });
    const second = await json(h, "POST", `/v1/link/${start.body.user_code}/approve`, { name: "Second" }, tok);
    expect(second.status).not.toBe(200);
  });

  it("stores Plus entitlements with tasks at once and auto-refill", async () => {
    await seedAccount(h, "acct_plus");
    const r = await internal(h, "PUT", "/internal/v1/accounts/acct_plus/entitlements", {
      source_event_at: new Date(Date.now() + 1000).toISOString(), plan: "plus", status: "active", computers_allowed: 10,
      concurrent_tasks: 3, auto_refill: { enabled: true, amount_cents: 1000, when_below_credits: 200, monthly_cap_cents: 5000 },
    });
    expect(r.body.applied).toBe(true);
    const row = await h.db.query(`select concurrent_tasks, auto_refill from entitlements where account_id = 'acct_plus'`);
    expect(row.rows[0]).toMatchObject({ concurrent_tasks: 3, auto_refill: { enabled: true, monthly_cap_cents: 5000 } });
  });
});

describe("tasks at once", () => {
  it("free: one task across the account; Plus: three, still one per computer", async () => {
    const tok = await seedAccount(h, "acct_conc", 4);
    const pcs = [];
    for (let i = 0; i < 4; i++) pcs.push((await linkComputer(h, tok, `PC ${i}`)).deviceId);
    await h.db.query(`update entitlements set concurrent_tasks = 1 where account_id = 'acct_conc'`);
    await createTask(h.db, { account_id: "acct_conc", device_id: pcs[0]!, prompt: "a" });
    expect(await taskSlotProblem(h.db, "acct_conc", pcs[0]!)).toMatch(/already running/);
    expect(await taskSlotProblem(h.db, "acct_conc", pcs[1]!)).toMatch(/one task at a time/);
    await h.db.query(`update entitlements set concurrent_tasks = 3 where account_id = 'acct_conc'`);
    expect(await taskSlotProblem(h.db, "acct_conc", pcs[1]!)).toBeNull();
    await createTask(h.db, { account_id: "acct_conc", device_id: pcs[1]!, prompt: "b" });
    await createTask(h.db, { account_id: "acct_conc", device_id: pcs[2]!, prompt: "c" });
    expect(await taskSlotProblem(h.db, "acct_conc", pcs[3]!)).toMatch(/3 tasks at a time/);
  });
});

describe("credits_low", () => {
  it("tells the website once when the balance drops under 200, again after a refill", async () => {
    await seedAccount(h, "acct_low");
    await h.db.query(`update entitlements set auto_refill = '{"enabled":true,"amount_cents":1000,"when_below_credits":200}' where account_id = 'acct_low'`);
    await credit("acct_low", { credit_id: "cs_low", amount_cents: 250, reason: "purchase" });
    const sent = () => h.replit.sent.filter((e) => e.type === "credits_low" && e.account_id === "acct_low");
    expect(await checkCreditsLow(ctx, "acct_low")).toBe(false);
    await spend("acct_low", 100);
    expect(await checkCreditsLow(ctx, "acct_low")).toBe(true);
    expect(await checkCreditsLow(ctx, "acct_low")).toBe(false);
    expect(sent()).toHaveLength(1);
    expect(sent()[0]!.data).toMatchObject({ balance_cents: 150, auto_refill: true, topup_cents: 1000 });
    await credit("acct_low", { credit_id: "pi_refill_1", amount_cents: 1000, reason: "auto_topup" });
    expect(await creditBalance(h.db, "acct_low")).toBe(1150);
    await spend("acct_low", 1000);
    expect(await checkCreditsLow(ctx, "acct_low")).toBe(true);
    expect(sent()).toHaveLength(2);
  });
});

describe("restart safety", () => {
  it("fails tasks no server is keeping alive, and leaves live ones alone", async () => {
    const tok = await seedAccount(h, "acct_sweep", 2);
    const a = (await linkComputer(h, tok, "A")).deviceId;
    const b = (await linkComputer(h, tok, "B")).deviceId;
    const stale = await createTask(h.db, { account_id: "acct_sweep", device_id: a, prompt: "old" });
    const fresh = await createTask(h.db, { account_id: "acct_sweep", device_id: b, prompt: "new" });
    await h.db.query(`update agent_tasks set status = 'running', updated_at = now() - interval '10 minutes' where id = $1`, [stale.id]);
    await h.db.query(`update agent_tasks set status = 'running' where id = $1`, [fresh.id]);
    expect(await h.agent.sweep(180)).toBe(1);
    expect((await getTask(h.db, stale.id))!.status).toBe("failed");
    expect((await getTask(h.db, fresh.id))!.status).toBe("running");
    await h.db.query(`update entitlements set concurrent_tasks = 3 where account_id = 'acct_sweep'`);
    // The computer is free for a new task.
    expect(await taskSlotProblem(h.db, "acct_sweep", a)).toBeNull();
  });
});
