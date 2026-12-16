/** Adaptive routing (F16): learned model order per kind of task, defaults kept when evidence is sparse. */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { pickFirst, RoutingStats, wilsonLower, taskType, type ModelStat } from "../src/agent/learning.js";
import { freshDb } from "./helpers.js";
import type { Db } from "../src/db/pool.js";

const stat = (model: string, tasks: number, succeeded: number, avg_credits = 10): ModelStat => ({ tier: "actor_easy", task_type: "browser", model, tasks, succeeded, avg_credits });

describe("pickFirst", () => {
  it("keeps the configured order without enough evidence", () => {
    expect(pickFirst(["a", "b"], [], 20)).toBeNull();
    expect(pickFirst(["a", "b"], [stat("a", 5, 1), stat("b", 100, 99)], 20)).toBeNull(); // default unmeasured
    expect(pickFirst(["a", "b"], [stat("a", 50, 20), stat("b", 10, 10)], 20)).toBeNull(); // alternative unmeasured
  });
  it("moves a clearly better model first", () => {
    const p = pickFirst(["a", "b", "c"], [stat("a", 50, 25), stat("b", 60, 55), stat("c", 60, 50)], 20);
    expect(p?.model).toBe("b");
  });
  it("doesn't switch on a small edge", () => {
    expect(pickFirst(["a", "b"], [stat("a", 40, 30), stat("b", 40, 32)], 20)).toBeNull();
  });
  it("breaks ties on cost", () => {
    const p = pickFirst(["a", "b", "c"], [stat("a", 50, 10), stat("b", 50, 45, 30), stat("c", 50, 45, 5)], 20);
    expect(p?.model).toBe("c");
  });
  it("wilson bound and task types behave", () => {
    expect(wilsonLower(0, 0)).toBe(0);
    expect(wilsonLower(50, 50)).toBeLessThan(1);
    expect(wilsonLower(45, 50)).toBeGreaterThan(0.8);
    expect(taskType("email")).toBe("email");
    expect(taskType("hack")).toBe("other");
  });
});

describe("RoutingStats from finished tasks", () => {
  let db: Db;
  beforeAll(async () => {
    db = await freshDb();
    await db.query(`insert into accounts (id, email) values ('acct_r','r@x.co')`);
    await db.query(`insert into devices (id, account_id, name, token_sha256) values ('dev_r','acct_r','PC','x')`);
    let n = 0;
    const add = async (model: string, status: string, escalated: boolean, count: number, type = "browser", difficulty = "easy") => {
      for (let i = 0; i < count; i++) {
        await db.query(
          `insert into agent_tasks (id, account_id, device_id, prompt, status, task_type, difficulty, actor_model, escalated, credits_used)
           values ($1,'acct_r','dev_r','p',$2,$3,$4,$5,$6,5)`,
          [`task_r${n++}`, status, type, difficulty, model, escalated],
        );
      }
    };
    await add("cheap-a", "done", false, 10);
    await add("cheap-a", "done", true, 15); // finished, but only after a stronger model took over
    await add("cheap-a", "failed", false, 5);
    await add("cheap-b", "done", false, 28);
    await add("cheap-b", "failed", false, 2);
    await add("cheap-b", "cancelled", false, 20); // not evidence
    await add("cheap-b", "done", false, 30, "spreadsheet"); // other kind of task
  });
  afterAll(async () => db.end());

  const choices = (models: string[]) => models.map((m) => ({ choice: { provider: "cheapinference" as const, model: m }, provider: {} as any }));

  it("puts the model with the better record first for that kind of task only", async () => {
    const rs = new RoutingStats(db, 20, true);
    const browser = await rs.order("actor_easy", "browser", choices(["cheap-a", "cheap-b"]));
    expect(browser.choices.map((c) => c.choice.model)).toEqual(["cheap-b", "cheap-a"]);
    expect(browser.learned?.why).toMatch(/cheap-b/);
    // No evidence about the default for spreadsheets: configured order stays.
    const sheet = await rs.order("actor_easy", "spreadsheet", choices(["cheap-a", "cheap-b"]));
    expect(sheet.choices.map((c) => c.choice.model)).toEqual(["cheap-a", "cheap-b"]);
    // Hard tier has no evidence at all.
    expect((await rs.order("actor", "browser", choices(["cheap-a", "cheap-b"]))).learned).toBeNull();
    const rep = await rs.report({ actor_easy: ["cheap-a", "cheap-b"], actor: [] });
    expect(rep.routes.find((r) => r.task_type === "browser")).toMatchObject({ configured_first: "cheap-a", learned_first: "cheap-b" });
  });

  it("does nothing when turned off", async () => {
    const rs = new RoutingStats(db, 20, false);
    expect((await rs.order("actor_easy", "browser", choices(["cheap-a", "cheap-b"]))).learned).toBeNull();
  });
});
