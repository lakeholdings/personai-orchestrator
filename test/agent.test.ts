import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { FakePc, json, linkComputer, seedAccount, startHarness, waitFor, type Harness } from "./helpers.js";
import { AgentService, looksRisky, parseJson } from "../src/agent/runner.js";
import { costUsd, Router } from "../src/agent/router.js";
import { creditBalance, grantCredits } from "../src/agent/store.js";
import { AnthropicProvider } from "../src/agent/providers/anthropic.js";
import { OpenAICompatProvider } from "../src/agent/providers/openaiCompat.js";
import { CheapInferenceProvider } from "../src/agent/providers/cheapInference.js";
import { CLASSIFIER_SYSTEM, FINAL_CHECK_SYSTEM, PLANNER_SYSTEM, SUMMARY_SYSTEM, TARGET_CHECK_SYSTEM } from "../src/agent/prompts.js";
import type { ActorSession, ActorTurn, ModelChoice, Part, Provider, ProviderName, ToolDef, Usage } from "../src/agent/types.js";

const USAGE: Usage = { input: 10_000, output: 1_000, cache_read: 0, cache_write: 0 };
type Script = (turn: number, input: { results?: { id: string; parts: Part[]; is_error?: boolean }[]; user?: Part[] }) => ActorTurn | Error;

/** A model provider that plays a script instead of calling an API. */
class FakeProvider implements Provider {
  actorInputs: { results?: { id: string; parts: Part[]; is_error?: boolean }[]; user?: Part[] }[] = [];
  onceCalls: string[] = [];
  actorModels: string[] = [];
  /** Script used for cheap "easy" models, when set. */
  easyScript: Script | null = null;
  constructor(readonly name: ProviderName, public script: Script, public onceFail = false) {}

  async once(_c: ModelChoice, system: string, user: Part[]) {
    if (this.onceFail) throw new Error("provider down");
    const text = user.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("\n");
    if (system === CLASSIFIER_SYSTEM) {
      this.onceCalls.push("classify");
      return { text: JSON.stringify({ difficulty: /^Task: easy:/.test(text) ? "easy" : "hard", reason: "test" }), usage: USAGE };
    }
    if (system === PLANNER_SYSTEM) {
      this.onceCalls.push("plan");
      return { text: JSON.stringify({ title: "Send late note", steps: ["open Slack", "go to #design-team", "send"], targets: [{ what: "Slack channel", must_be: "#design-team" }], success_criteria: ["message visible in #design-team"], question_for_person: null }), usage: USAGE };
    }
    if (system === TARGET_CHECK_SYSTEM) {
      this.onceCalls.push("check");
      const ok = /Target as the assistant sees it: #design-team/.test(text);
      return { text: JSON.stringify({ approve: ok, reason: ok ? "right channel" : "this is #general, not #design-team", fix: ok ? null : "open #design-team" }), usage: USAGE };
    }
    if (system === FINAL_CHECK_SYSTEM) {
      this.onceCalls.push("final");
      return { text: '{"done": true, "reason": "message is visible"}', usage: USAGE };
    }
    if (system === SUMMARY_SYSTEM) {
      this.onceCalls.push("summary");
      return { text: "I sent your note in #design-team.", usage: USAGE };
    }
    throw new Error("unexpected system prompt");
  }

  actor(choice: ModelChoice, _system: string, _tools: ToolDef[]): ActorSession {
    let turn = 0;
    const script = this.easyScript && /flash|luna|glm/.test(choice.model) ? this.easyScript : this.script;
    return {
      choice,
      next: async (input) => {
        this.actorInputs.push(input);
        this.actorModels.push(choice.model);
        const r = script(turn++, input);
        if (r instanceof Error) throw r;
        return r;
      },
    };
  }
}

const call = (id: string, name: string, args: Record<string, unknown> = {}): ActorTurn => ({ text: "", calls: [{ id, name, args }], usage: USAGE, ended: false });

/** The Slack test: tries to send without a check, gets the wrong chat refused, then the right one approved. */
const slackScript: Script = (turn) =>
  [
    call("a", "ghost_key", { key: "enter" }),
    call("b", "check_before_acting", { action: "press Enter to send", target: "#general" }),
    call("c", "ghost_click", { x: 10, y: 20 }),
    call("d", "check_before_acting", { action: "press Enter to send", target: "#design-team" }),
    call("e", "ghost_key", { key: "enter" }),
    call("f", "done", { summary: "Sent the note in #design-team." }),
  ][turn] ?? new Error("script over");

let h: Harness;
let user: string;
let deviceId: string;
let deviceToken: string;
let pc: FakePc;
let anthropic: FakeProvider;
let openai: FakeProvider;
const pcCalls: string[] = [];

beforeAll(async () => {
  anthropic = new FakeProvider("cheapinference", slackScript);
  openai = new FakeProvider("anthropic", slackScript);
  h = await startHarness({
    agent: (ctx) =>
      new AgentService(ctx, new Router({ cheapinference: anthropic, anthropic: openai }), { maxSteps: 20, maxCreditsPerTask: 300, markup: 2, askTimeoutS: 5, maxRequestBytes: 3_200_000 }),
  });
  user = await seedAccount(h, "acct_agent", 5);
  ({ deviceToken, deviceId } = await linkComputer(h, user));
});
afterAll(async () => {
  await pc?.close();
  await h.close();
});
beforeEach(async () => {
  await pc?.close();
  pcCalls.length = 0;
  pc = await new FakePc(h.wsBase, deviceToken).connect();
  pc.answer = (_s, msg) => {
    if (msg.method === "initialize") return { jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18", instructions: "Windows 11 PC.", serverInfo: { name: "person.ai" } } };
    if (msg.method === "tools/list") {
      return { jsonrpc: "2.0", id: msg.id, result: { tools: ["ghost_screenshot", "ghost_click", "ghost_key", "pai_task"].map((name) => ({ name, description: name, inputSchema: { type: "object" } })) } };
    }
    if (msg.method === "tools/call") {
      const name = msg.params.name as string;
      pcCalls.push(name === "pai_task" ? `pai_task:${msg.params.arguments.op}` : name);
      if (name === "ghost_screenshot") return { jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "image", data: "iVBORw0KGgo=", mimeType: "image/png" }] } };
      if (name === "pai_task") return { jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: JSON.stringify({ task_id: "pct_1", state: "running" }) }] } };
      return { jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: `did ${name}` }] } };
    }
    return null;
  };
});

let topUps = 0;
async function runTask(prompt: string) {
  if ((await creditBalance(h.db, "acct_agent")) > 0) await grantCredits(h.db, "acct_agent", 200, "grant", `top-up-${topUps++}`);
  const r = await json(h, "POST", "/v1/tasks", { device_id: deviceId, prompt }, user);
  expect(r.status).toBe(202);
  const id = r.body.id as string;
  let task: any;
  await waitFor(async () => {
    task = (await json(h, "GET", `/v1/tasks/${id}`, undefined, user)).body;
    return !["queued", "running", "waiting_for_you"].includes(task.task.status);
  }, 8000);
  return task as { task: any; events: { kind: string; data: any }[] };
}

describe("hosted agent", () => {
  it("won't start without credits", async () => {
    const r = await json(h, "POST", "/v1/tasks", { device_id: deviceId, prompt: "do a thing" }, user);
    expect(r.status).toBe(402);
  });

  it("plans, holds a send until the checker confirms the right chat, then finishes and charges credits", async () => {
    await grantCredits(h.db, "acct_agent", 500, "grant", "welcome");
    const before = (await creditBalance(h.db, "acct_agent")) + 200; // runTask tops up 200
    const t = await runTask("Send 'running late' in the #design-team Slack channel");
    expect(t.task.status).toBe("done");
    expect(t.task.summary).toBe("I sent your note in #design-team.");

    // Enter was held the first time, the wrong chat was refused, the right one approved.
    const steps = t.events.filter((e) => e.kind === "step").map((e) => `${e.data.tool}:${e.data.outcome}`);
    expect(steps).toEqual(["ghost_key:held_for_check", "ghost_click:ok", "ghost_key:ok"]);
    const checks = t.events.filter((e) => e.kind === "check").map((e) => [e.data.kind, e.data.approved]);
    expect(checks).toEqual([["target", false], ["target", true], ["final", true]]);
    // Enter reached the computer exactly once, inside a person.ai task.
    expect(pcCalls.filter((c) => c === "ghost_key")).toHaveLength(1);
    expect(pcCalls).toContain("pai_task:start");
    expect(pcCalls.at(-1)).toBe("pai_task:finish");

    // Charged: classify + plan + 6 actor turns + 2 target checks + final check + summary.
    const models = t.events.filter((e) => e.kind === "model");
    expect(models).toHaveLength(12);
    expect(t.events.find((e) => e.kind === "classified")?.data.difficulty).toBe("hard");
    expect(models.filter((e) => e.data.role === "actor").every((e) => e.data.model === "claude-sonnet-5.5")).toBe(true);
    const balance = await creditBalance(h.db, "acct_agent");
    expect(balance).toBeLessThan(before);
    expect(t.task.credits_used).toBeCloseTo(before - balance, 2);
    expect((await json(h, "GET", "/v1/credits", undefined, user)).body.balance).toBeCloseTo(balance, 1);
  });

  it("does easy tasks on a cheap model and hands over to a stronger one after two failed steps", async () => {
    anthropic.actorModels = [];
    anthropic.easyScript = (turn) => call(`x${turn}`, "ghost_key", { key: "enter" }); // keeps getting held
    const t = await runTask("easy: send 'hi' in #design-team");
    anthropic.easyScript = null;
    expect(t.task.status).toBe("done");
    expect(t.events.find((e) => e.kind === "classified")?.data.difficulty).toBe("easy");
    expect(t.events.find((e) => e.kind === "escalated")?.data.reason).toBe("two steps in a row failed");
    expect(anthropic.actorModels.slice(0, 2)).toEqual(["gemini-3.8-flash", "gemini-3.8-flash"]);
    expect(anthropic.actorModels.at(-1)).toBe("claude-sonnet-5.5");
    // The planner and checkers stayed on the strong model.
    const roles = t.events.filter((e) => e.kind === "model").map((e) => `${e.data.role}:${e.data.model}`);
    expect(roles).toContain("planner:claude-opus-5.5");
    expect(roles).toContain("checker:claude-opus-5.5");
    expect(roles).toContain("actor_easy:gemini-3.8-flash");
  });

  it("an easy task hands over as soon as a checker says no", async () => {
    anthropic.actorModels = [];
    anthropic.easyScript = (turn) => [call("w1", "check_before_acting", { action: "press Enter to send", target: "#general" })][turn] ?? new Error("over");
    const t = await runTask("easy: send 'hi' in #design-team");
    anthropic.easyScript = null;
    expect(t.task.status).toBe("done");
    expect(t.events.find((e) => e.kind === "escalated")?.data.reason).toBe("a checker turned down its step");
    expect(anthropic.actorModels[0]).toBe("gemini-3.8-flash");
    expect(anthropic.actorModels[1]).toBe("claude-sonnet-5.5");
  });

  it("runs a send in the same turn as its check only when the check approves", async () => {
    const saved = anthropic.script;
    const multi = (id: string, calls: [string, Record<string, unknown>][]): ActorTurn => ({ text: "", calls: calls.map(([name, args], i) => ({ id: `${id}${i}`, name, args })), usage: USAGE, ended: false });
    anthropic.script = (turn) =>
      [
        multi("a", [["check_before_acting", { action: "press Enter to send", target: "#general" }], ["ghost_key", { key: "enter" }]]),
        multi("b", [["check_before_acting", { action: "press Enter to send", target: "#design-team" }], ["ghost_key", { key: "enter" }]]),
        call("c", "done", { summary: "Sent." }),
      ][turn] ?? new Error("script over");
    const t = await runTask("Send 'running late' in the #design-team Slack channel");
    anthropic.script = saved;
    expect(t.task.status).toBe("done");
    // The wrong chat was refused and its Enter skipped; the right one's Enter ran in the same turn.
    expect(pcCalls.filter((c) => c === "ghost_key")).toHaveLength(1);
    const steps = t.events.filter((e) => e.kind === "step").map((e) => `${e.data.tool}:${e.data.outcome}`);
    expect(steps).toEqual(["ghost_key:ok"]);
  });

  it("moves to the next provider when one fails", async () => {
    anthropic.script = () => new Error("overloaded");
    anthropic.onceFail = true;
    openai.actorInputs = [];
    const t = await runTask("Send 'running late' in the #design-team Slack channel");
    expect(t.task.status).toBe("done");
    expect(t.events.some((e) => e.kind === "model_error" && e.data.model === "claude-opus-5.5")).toBe(true);
    expect(t.events.some((e) => e.kind === "model" && e.data.model === "claude-sonnet-5-5")).toBe(true);
    expect(openai.actorInputs.length).toBeGreaterThan(0);
    anthropic.script = slackScript;
    anthropic.onceFail = false;
  });

  it("starts the conversation over from a recap before it gets too big for the provider", async () => {
    const limits = (h.agent as any).limits;
    limits.maxRequestBytes = 20;
    anthropic.actorInputs = [];
    let n = 0;
    anthropic.script = (_turn, input) => slackScript(n++, input); // keeps its place across restarts
    const t = await runTask("Send 'running late' in the #design-team Slack channel");
    limits.maxRequestBytes = 3_200_000;
    anthropic.script = slackScript;
    expect(t.task.status).toBe("done");
    expect(t.events.filter((e) => e.kind === "recap").length).toBeGreaterThan(0);
    // Each restart opens with the task, the progress notes and the latest screen.
    const restarts = anthropic.actorInputs.filter((i) => i.user?.some((p) => p.type === "text" && p.text.startsWith("Progress so far")));
    expect(restarts.length).toBeGreaterThan(0);
  });

  it("starts over once on the same model when the provider rejects the conversation (400)", async () => {
    anthropic.actorModels = [];
    let failed = false;
    anthropic.script = (turn, input) => {
      if (turn === 2 && !failed) {
        failed = true;
        return Object.assign(new Error("messages: tool_result without tool_use"), { status: 400 });
      }
      return slackScript(turn, input);
    };
    const t = await runTask("Send 'running late' in the #design-team Slack channel");
    anthropic.script = slackScript;
    expect(t.task.status).toBe("done");
    expect(t.events.some((e) => e.kind === "recap" && e.data.reason === "the model rejected the conversation")).toBe(true);
    expect(new Set(anthropic.actorModels)).toEqual(new Set(["claude-sonnet-5.5"]));
  });

  it("one task per computer, and cancel stops it", async () => {
    await grantCredits(h.db, "acct_agent", 200, "grant", "top-up-cancel");
    anthropic.script = (turn) => (turn < 50 ? call(`s${turn}`, "ghost_screenshot") : new Error("x"));
    const r = await json(h, "POST", "/v1/tasks", { device_id: deviceId, prompt: "keep looking" }, user);
    expect(r.status).toBe(202);
    expect((await json(h, "POST", "/v1/tasks", { device_id: deviceId, prompt: "another" }, user)).status).toBe(409);
    await json(h, "POST", `/v1/tasks/${r.body.id}/cancel`, undefined, user);
    await waitFor(async () => (await json(h, "GET", `/v1/tasks/${r.body.id}`, undefined, user)).body.task.status === "cancelled", 5000);
    anthropic.script = slackScript;
  });
});

describe("agent helpers", () => {
  it("prices model calls and spots risky actions", () => {
    expect(costUsd("claude-opus-5-5", { input: 1_000_000, output: 100_000, cache_read: 0, cache_write: 0 }, new Router({}).prices)).toBeCloseTo(6, 5);
    expect(looksRisky("ghost_key", { key: "Enter" })).toBe(true);
    expect(looksRisky("ghost_click", { x: 1, y: 2 })).toBe(false);
    expect(looksRisky("ghost_click", { element: "Send" })).toBe(true);
    expect(looksRisky("pai_email", { op: "draft" })).toBe(false);
    expect(looksRisky("pai_email", { op: "send" })).toBe(true);
    expect(parseJson<{ a: number }>('Sure: {"a": 1} done')).toEqual({ a: 1 });
  });

  it("talks to Anthropic append-only, with screenshots in tool results", async () => {
    const sent: any[] = [];
    const fake = { beta: { messages: { create: async (body: any) => {
      sent.push(structuredClone(body));
      return sent.length === 1
        ? { content: [{ type: "thinking", thinking: "", signature: "sig" }, { type: "tool_use", id: "tu1", name: "ghost_screenshot", input: {} }], stop_reason: "tool_use", usage: { input_tokens: 5, output_tokens: 2 } }
        : { content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 9, output_tokens: 1, cache_read_input_tokens: 4 } };
    } } } };
    const p = new AnthropicProvider("k", fake as any);
    const s = p.actor({ provider: "anthropic", model: "claude-sonnet-5-5", effort: "medium" }, "sys", [{ name: "ghost_screenshot", description: "d", input_schema: { type: "object" } }]);
    const t1 = await s.next({ user: [{ type: "text", text: "go" }] });
    expect(t1.calls).toEqual([{ id: "tu1", name: "ghost_screenshot", args: {} }]);
    const t2 = await s.next({ results: [{ id: "tu1", parts: [{ type: "image", mime: "image/png", data: "AAA" }] }] });
    expect(t2).toMatchObject({ ended: true, usage: { input: 9, cache_read: 4 } });
    expect(sent[1].messages.slice(0, 2)).toEqual(sent[0].messages.concat([{ role: "assistant", content: [{ type: "thinking", thinking: "", signature: "sig" }, { type: "tool_use", id: "tu1", name: "ghost_screenshot", input: {} }] }]));
    expect(sent[1].messages[2].content[0]).toMatchObject({ type: "tool_result", tool_use_id: "tu1", content: [{ type: "image", source: { type: "base64", data: "AAA" } }] });
    expect(sent[0]).toMatchObject({ model: "claude-sonnet-5-5", fallbacks: "default", output_config: { effort: "medium" }, cache_control: { type: "ephemeral" } });
    expect(sent[0].thinking).toBeUndefined();
    expect(sent[0].tool_choice).toBeUndefined();
  });

  it("talks to OpenAI-style APIs with pictures after the tool message", async () => {
    const sent: any[] = [];
    const fake = { chat: { completions: { create: async (body: any) => {
      sent.push(structuredClone(body));
      return sent.length === 1
        ? { choices: [{ message: { content: null, tool_calls: [{ id: "c1", type: "function", function: { name: "ghost_screenshot", arguments: "{}" } }] } }], usage: { prompt_tokens: 5, completion_tokens: 1 } }
        : { choices: [{ message: { content: "ok" } }], usage: { prompt_tokens: 8, completion_tokens: 1, prompt_tokens_details: { cached_tokens: 3 } } };
    } } } };
    const p = new OpenAICompatProvider("gemini", "k", fake as any);
    const s = p.actor({ provider: "gemini", model: "gemini-3.8-flash" }, "sys", [{ name: "ghost_screenshot", description: "d", input_schema: { type: "object" } }]);
    await s.next({ user: [{ type: "text", text: "go" }] });
    const t2 = await s.next({ results: [{ id: "c1", parts: [{ type: "image", mime: "image/png", data: "AAA" }] }] });
    expect(t2.usage).toMatchObject({ input: 5, cache_read: 3 });
    const msgs = sent[1].messages;
    expect(msgs.at(-2)).toMatchObject({ role: "tool", tool_call_id: "c1" });
    expect(msgs.at(-1)).toMatchObject({ role: "user", content: [{ type: "image_url", image_url: { url: "data:image/png;base64,AAA" } }] });
  });

  it("CheaperInference: zero retention on every request, Claude via Messages, others via Chat, skips unlisted models", async () => {
    const sentA: any[] = [];
    const sentO: any[] = [];
    const claude = new AnthropicProvider("k", { beta: { messages: { create: async (b: any) => (sentA.push(b), { content: [{ type: "text", text: "a" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } }) } } } as any,
      { baseURL: "https://x", extraBody: { zdr: true }, serverFallbacks: false });
    const other = new OpenAICompatProvider("cheapinference", "k", { chat: { completions: { create: async (b: any) => (sentO.push(b), { choices: [{ message: { content: "o" } }], usage: { prompt_tokens: 1, completion_tokens: 1 } }) } } } as any,
      { extraBody: { zdr: true } });
    const fetchImpl = (async (url: string) => {
      expect(url).toBe("https://api.cheaperinference.com/v1/models?zdr=true");
      return new Response(JSON.stringify({ data: [{ id: "claude-sonnet-5.5", pricing: { prompt: "0.0000013", completion: "0.0000065" } }, { id: "gpt-5.6-luna" }] }));
    }) as typeof fetch;
    const ci = new CheapInferenceProvider("ci_live_x", undefined, fetchImpl, { claude, other });
    const r = new Router({ cheapinference: ci });
    expect(r.choices("actor").length).toBe(4); // list not loaded yet: all CheaperInference choices
    await r.prepare();
    expect(r.choices("actor").map((c) => c.choice.model)).toEqual(["claude-sonnet-5.5"]);
    expect(r.choices("summarizer").map((c) => c.choice.model)).toEqual(["gpt-5.6-luna", "claude-sonnet-5.5"]);
    expect(r.ready).toBe(true);
    await ci.once({ provider: "cheapinference", model: "claude-sonnet-5.5" }, "s", [{ type: "text", text: "hi" }], 100);
    await ci.once({ provider: "cheapinference", model: "gpt-5.6-luna" }, "s", [{ type: "text", text: "hi" }], 100);
    expect(sentA[0]).toMatchObject({ model: "claude-sonnet-5.5", zdr: true });
    expect(sentA[0].fallbacks).toBeUndefined();
    expect(sentO[0]).toMatchObject({ model: "gpt-5.6-luna", zdr: true });
    // Its catalog price wins: $1.30 / $6.50 per million.
    expect(r.cost({ provider: "cheapinference", model: "claude-sonnet-5.5" }, { input: 1_000_000, output: 1_000_000, cache_read: 0, cache_write: 0 })).toBeCloseTo(7.8, 5);
    // A model it doesn't price is charged at list price (never under).
    expect(r.cost({ provider: "cheapinference", model: "gpt-5.6-luna" }, { input: 1_000_000, output: 0, cache_read: 0, cache_write: 0 })).toBeCloseTo(0.2, 5);
  });

  it("retries without optional settings when a compatible endpoint refuses them", async () => {
    const sent: any[] = [];
    const fake = { beta: { messages: { create: async (b: any) => {
      sent.push(b);
      if (b.output_config) throw Object.assign(new Error("unknown field output_config"), { status: 400 });
      return { content: [{ type: "text", text: "ok" }], stop_reason: "end_turn", usage: { input_tokens: 1, output_tokens: 1 } };
    } } } };
    const p = new AnthropicProvider("k", fake as any, { serverFallbacks: false, extraBody: { zdr: true } });
    const c = { provider: "cheapinference" as const, model: "claude-sonnet-5.5" };
    expect((await p.once(c, "s", [{ type: "text", text: "x" }], 10)).text).toBe("ok");
    expect((await p.once(c, "s", [{ type: "text", text: "x" }], 10)).text).toBe("ok");
    expect(sent.map((b) => Boolean(b.output_config))).toEqual([true, false, false]);
    expect(sent.every((b) => b.zdr === true)).toBe(true);
  });
});
