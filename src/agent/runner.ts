/**
 * Runs one task: plan -> act step by step on the computer -> check -> summarize.
 *
 * - Every model call is priced and charged to the account in credits as it happens; the task
 *   stops when the balance or the task's own limit runs out.
 * - Anything that sends, posts, pays, deletes, publishes or submits is held until a checker model
 *   confirms the target on a fresh screenshot (the wrong-chat problem).
 * - "Done" is only accepted after a checker confirms it on a fresh screenshot.
 * - If a model provider fails, the role moves to the next provider in the router's list.
 */
import type { Ctx } from "../context.js";
import { routingStatsFor, taskType, type TaskType } from "./learning.js";
import { orgEvent } from "../store/orgEvents.js";
import { markKey, scrub, usableKeys } from "../store/byok.js";
import { notifyAccount } from "../push/notify.js";
import { Computer, imagesOf, textOf } from "./computer.js";
import { ACTOR_SYSTEM, CLASSIFIER_SYSTEM, FINAL_CHECK_SYSTEM, PLANNER_SYSTEM, SUMMARY_SYSTEM, TARGET_CHECK_SYSTEM } from "./prompts.js";
import type { Router } from "./router.js";
import { Moderator } from "../moderation/policy.js";
import { checkCreditsLow, expireAllMonthly } from "../billing.js";
import { addEvent, chargeModelUse, creditBalance, updateTask, type TaskRow, type TaskStatus } from "./store.js";
import type { ActorSession, ActorTurn, ModelChoice, Part, Provider, Role, ToolDef, ToolResult, Usage } from "./types.js";

export interface AgentLimits {
  maxSteps: number;
  maxCreditsPerTask: number;
  markup: number;
  askTimeoutS: number;
  /** Start the actor's conversation over (from a recap) before its pictures pass this many bytes. */
  maxRequestBytes: number;
}

export class StopTask extends Error {
  constructor(readonly status: TaskStatus, message: string) {
    super(message);
  }
}

interface Plan {
  title?: string;
  steps?: string[];
  targets?: { what: string; must_be: string }[];
  risky_actions?: string[];
  success_criteria?: string[];
  question_for_person?: string | null;
}

const RISKY_WORD = /\b(send|sent|post|pay|payment|purchase|buy|checkout|delete|remove|publish|submit|transfer|enter|return)\b/i;
const RISKY_TOOL = /(send|email|post|pay|delete|publish|submit)/i;
const HIDDEN_TOOLS = new Set(["pai_task"]);

/** An API error with its status and the provider's own message, short. */
export function errText(e: unknown): string {
  const err = e as Error & { status?: number; error?: unknown };
  const detail = err.error ? ` ${JSON.stringify(err.error).slice(0, 240)}` : "";
  return `${err.status ? `${err.status} ` : ""}${err.message ?? String(e)}${detail}`.slice(0, 400);
}

/** Pulls the first JSON object out of a model's answer. */
export function parseJson<T>(text: string): T | null {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    return JSON.parse(text.slice(start, end + 1)) as T;
  } catch {
    return null;
  }
}

/** Does this tool call look like it sends, pays, deletes, publishes or submits? */
export function looksRisky(name: string, args: Record<string, unknown>): boolean {
  if (RISKY_TOOL.test(name) && !/^(pai_email)$/.test(name)) return true;
  if (name === "pai_email") return /send/i.test(String(args.op ?? args.action ?? ""));
  return RISKY_WORD.test(JSON.stringify(args));
}

const VIRTUAL_TOOLS: ToolDef[] = [
  {
    name: "check_before_acting",
    description:
      "Call this right before anything that sends, posts, pays, deletes, publishes or submits (including pressing Enter to send). A checker looks at the screen and approves or says what to fix.",
    input_schema: {
      type: "object",
      properties: {
        action: { type: "string", description: "What you are about to do, e.g. 'press Enter to send the message'." },
        target: { type: "string", description: "The exact target as shown on screen, e.g. 'Slack channel #design-team'." },
      },
      required: ["action", "target"],
    },
  },
  {
    name: "ask_person",
    description: "Ask the person for something only they can do or decide (sign-in, captcha, admin prompt, a choice). Waits for them.",
    input_schema: {
      type: "object",
      properties: {
        reason: { type: "string", enum: ["admin", "login", "captcha", "decision", "other"] },
        message: { type: "string", description: "One or two sentences for the person." },
      },
      required: ["reason", "message"],
    },
  },
  {
    name: "done",
    description: "Call when the task is finished. A checker confirms it on screen.",
    input_schema: {
      type: "object",
      properties: { summary: { type: "string", description: "What you did and what the screen shows now." } },
      required: ["summary"],
    },
  },
];

export class TaskRun {
  private computer: Computer;
  private steps = 0;
  private spent = 0;
  private approvedUntilStep = -1;
  private plan: Plan = {};
  private difficulty: "easy" | "hard" = "hard";
  /** Kind of task (from the classifier) and the model that acted first, for adaptive routing. */
  private taskType: TaskType = "other";
  private actorModel: string | null = null;
  /** Failed steps in a row, and whether a checker said no, since the last success. */
  private failedInRow = 0;
  private checkerRejected = false;
  private pcTaskId: string | null = null;

  constructor(
    private ctx: Ctx,
    private router: Router,
    private limits: AgentLimits,
    private task: TaskRow,
    private signal: AbortSignal,
    computer?: Computer,
  ) {
    this.computer = computer ?? new Computer(ctx, task.account_id, task.device_id);
  }

  private event(kind: string, data: Record<string, unknown> = {}) {
    return addEvent(this.ctx.db, this.task.id, kind, data);
  }

  private checkAlive() {
    if (this.signal.aborted) throw new StopTask("cancelled", "Cancelled by the person.");
  }

  /** Notes when the provider answered with a different model than asked (e.g. a cheaper-model router). */
  private async noteServed(role: Role, choice: ModelChoice, served?: string) {
    if (!served) return;
    const norm = (m: string) => m.toLowerCase().replace(/[._]/g, "-").replace(/-\d{8}$/, "");
    if (norm(served).startsWith(norm(choice.model))) return;
    await this.event("model_swapped", { role, asked: choice.model, served: served.slice(0, 80) });
  }

  /** Prices a model call, charges it, and stops the task when money runs out. */
  private async charge(role: Role, choice: ModelChoice, usage: Usage, ms?: number) {
    if (choice.byok) {
      // The organization's own key: its provider bills it, so no credits for the model call.
      await this.event("model", { role, model: choice.model, byok: true, credits: 0, tokens_in: usage.input + usage.cache_read + usage.cache_write, tokens_out: usage.output, ...(ms !== undefined ? { ms } : {}) });
      return;
    }
    const usd = this.router.cost(choice, usage);
    const credits = Math.round(usd * this.limits.markup * 100 * 10_000) / 10_000;
    this.spent += credits;
    await chargeModelUse(this.ctx.db, { account_id: this.task.account_id, task_id: this.task.id, credits, cost_usd: usd, model: choice.model });
    void checkCreditsLow(this.ctx, this.task.account_id).catch(() => {});
    await this.event("model", { role, model: choice.model, credits, tokens_in: usage.input + usage.cache_read + usage.cache_write, tokens_out: usage.output, ...(ms !== undefined ? { ms } : {}) });
    if (this.spent >= this.limits.maxCreditsPerTask) {
      throw new StopTask("failed", `This task reached its limit of ${this.limits.maxCreditsPerTask} credits.`);
    }
  }

  private async ensureCredits() {
    if ((await creditBalance(this.ctx.db, this.task.account_id)) <= 0) {
      throw new StopTask("failed", "Out of credits. Add credits to keep going.");
    }
  }

  /** One-shot call for a role, trying each provider in turn. */
  private async once(role: Role, system: string, user: Part[], maxTokens: number): Promise<string> {
    await this.ensureCredits();
    const errors: string[] = [];
    for (const { choice, provider } of this.router.choices(role)) {
      this.checkAlive();
      try {
        const t = Date.now();
        const r = await provider.once(choice, system, user, maxTokens, this.signal);
        await this.charge(role, choice, r.usage, Date.now() - t);
        await this.noteServed(role, choice, r.served);
        if (r.refused) {
          errors.push(`${choice.model}: declined`);
          continue;
        }
        return r.text;
      } catch (e) {
        if (e instanceof StopTask) throw e;
        this.checkAlive();
        errors.push(`${choice.model}: ${errText(e)}`);
        await this.event("model_error", { role, model: choice.model, error: errText(e) });
      }
    }
    throw new StopTask("failed", `No AI model could do the ${role} step (${errors.join("; ").slice(0, 300)}).`);
  }

  private async classify(): Promise<"easy" | "hard"> {
    if (this.router.choices("classifier").length === 0 || this.router.choices("actor_easy").length === 0) {
      await this.event("classified", { difficulty: "hard", reason: "no cheap models available" });
      return "hard";
    }
    let v: { difficulty?: string; type?: string; reason?: string } | null = null;
    try {
      v = parseJson(await this.once("classifier", CLASSIFIER_SYSTEM, [{ type: "text", text: `Task: ${this.task.prompt}` }], 300));
    } catch (e) {
      if (e instanceof StopTask && e.status === "cancelled") throw e;
      if (e instanceof StopTask && /credits/.test(e.message)) throw e;
    }
    const d = v?.difficulty === "easy" ? "easy" : "hard";
    this.taskType = taskType(v?.type);
    await this.ctx.db.query("update agent_tasks set task_type = $2, difficulty = $3 where id = $1", [this.task.id, this.taskType, d]).catch(() => {});
    await this.event("classified", { difficulty: d, type: this.taskType, reason: String(v?.reason ?? "couldn't rate it, so treated as hard").slice(0, 120) });
    return d;
  }

  private async screenshot(): Promise<Part[]> {
    const tool = this.computer.tools.find((t) => t.name === "ghost_screenshot") ?? this.computer.tools.find((t) => /screenshot/i.test(t.name));
    if (!tool) return [{ type: "text", text: "(no screenshot tool on this computer)" }];
    const r = await this.computer.call(tool.name, {});
    return r.parts;
  }

  private async pcTask(args: Record<string, unknown>) {
    if (!this.computer.tools.some((t) => t.name === "pai_task")) return null;
    const r = await this.computer.call("pai_task", args);
    return parseJson<Record<string, unknown>>(textOf(r.parts));
  }

  async run(): Promise<void> {
    let status: TaskStatus = "failed";
    let error: string | null = null;
    let actorSummary = "";
    try {
      await updateTask(this.ctx.db, this.task.id, { status: "running" });
      await this.router.prepare();
      await this.event("started", {});
      await this.computer.open();
      await this.event("connected", { tools: this.computer.tools.length });

      // ---- easy or hard? (cheap, text only; anything unclear counts as hard)
      // ---- rate, look and plan at the same time (the rating doesn't change the plan)
      const t0 = Date.now();
      const [difficulty, { screen, planText }, started] = await Promise.all([
        this.classify(),
        (async () => {
          const screen = await this.screenshot();
          const planText = await this.once("planner", PLANNER_SYSTEM, [
            { type: "text", text: `Task from the person: ${this.task.prompt}` },
            { type: "text", text: `How this computer works (its briefing):\n${this.computer.instructions || "(none)"}` },
            { type: "text", text: `Tools: ${this.computer.tools.map((t) => t.name).join(", ")}` },
            { type: "text", text: "The screen now:" },
            ...imagesOf(screen),
          ], 4000);
          return { screen, planText };
        })(),
        this.pcTask({ op: "start", title: this.task.prompt.slice(0, 60) }),
      ]);
      this.difficulty = difficulty;
      this.plan = parseJson<Plan>(planText) ?? { title: this.task.prompt.slice(0, 60), steps: [planText.slice(0, 2000)] };
      await updateTask(this.ctx.db, this.task.id, { plan: this.plan });
      await this.event("plan", { title: this.plan.title, steps: this.plan.steps?.length ?? 0, ms: Date.now() - t0 });
      this.pcTaskId = (started?.task_id as string | undefined) ?? null;
      if (this.pcTaskId) await updateTask(this.ctx.db, this.task.id, { pc_task_id: this.pcTaskId });
      if (this.plan.question_for_person) {
        throw new StopTask("waiting_for_you", this.plan.question_for_person);
      }

      // ---- act
      actorSummary = await this.act(screen);
      status = "done";
    } catch (e) {
      if (e instanceof StopTask) {
        status = e.status;
        error = e.message;
      } else {
        status = "failed";
        error = (e as Error).message;
        this.ctx.log.warn({ task: this.task.id, err: (e as Error).message }, "agent task failed");
      }
    }

    if (this.pcTaskId) {
      await this.pcTask({ op: "finish", outcome: status === "done" ? "done" : "failed", summary: (actorSummary || error || "").slice(0, 500) }).catch(() => null);
    }
    await this.computer.close();

    // ---- summary for the person (cheap model; skipped if there's no money left)
    let summary = status === "done" ? actorSummary : error ?? "";
    try {
      if (!this.signal.aborted && (await creditBalance(this.ctx.db, this.task.account_id)) > 0 && this.spent < this.limits.maxCreditsPerTask) {
        summary = await this.once("summarizer", SUMMARY_SYSTEM, [
          { type: "text", text: `Task: ${this.task.prompt}\nOutcome: ${status}\nAssistant's notes: ${actorSummary || "(none)"}\nProblem: ${error ?? "(none)"}` },
        ], 600);
      }
    } catch {
      /* keep the plain summary */
    }
    await updateTask(this.ctx.db, this.task.id, { status, error, summary: summary.trim(), steps: this.steps, finished: status !== "waiting_for_you" });
    await this.event("finished", { status, credits: Math.round(this.spent * 100) / 100 });
    if (status !== "waiting_for_you") {
      void orgEvent(this.ctx, this.task.account_id, "task.finished", { device_id: this.task.device_id, data: { task_id: this.task.id, status, steps: this.steps, credits: Math.round(this.spent * 100) / 100 } });
      // Longer tasks tell the person's phone when they end (docs/push.md); short ones were watched.
      if (Date.now() - new Date(this.task.created_at).getTime() >= 20_000) {
        void notifyAccount(this.ctx, this.task.account_id, {
          title: status === "done" ? "Task done" : status === "cancelled" ? "Task stopped" : "Task didn't finish",
          body: (summary.trim() || this.task.prompt).slice(0, 300),
          url: `/replay?task=${this.task.id}`,
          tag: this.task.id,
        });
      }
    }
  }

  /** The organization's own provider keys as actor choices (enterprise BYOK), best first. */
  private async byokChoices(): Promise<{ choice: ModelChoice; provider: Provider; key: string }[]> {
    const keys = await usableKeys(this.ctx, this.task.account_id).catch(() => []);
    return keys.map((k) => ({ choice: { provider: k.provider, model: k.model, effort: "low" as const, byok: true }, provider: this.router.byokProvider(k), key: k.key }));
  }

  /** The actor loop. Returns the actor's summary once the checker agrees it's done. */
  private async act(firstScreen: Part[]): Promise<string> {
    const tools = [...this.computer.tools.filter((t) => !HIDDEN_TOOLS.has(t.name)), ...VIRTUAL_TOOLS];
    const system = `${ACTOR_SYSTEM}\n\nHow this computer works (its briefing):\n${this.computer.instructions || "(none)"}`;
    let tier: "easy" | "hard" = this.difficulty;
    let choices = this.router.choices(tier === "easy" ? "actor_easy" : "actor");
    // Adaptive routing: a model with a better record on this kind of task goes first.
    const learned = await routingStatsFor(this.ctx.db, this.ctx.config).order(tier === "easy" ? "actor_easy" : "actor", this.taskType, choices).catch(() => null);
    if (learned?.learned) {
      choices = learned.choices;
      await this.event("routed", { model: learned.learned.model, why: learned.learned.why });
    }
    // Enterprise BYOK: the organization's own keys act first, on every tier; ours stay behind them.
    const own = await this.byokChoices();
    if (own.length) {
      choices = [...own, ...choices];
      await this.event("byok", { providers: own.map((c) => c.choice.provider) });
    }
    const keyFor = new Map<string, string>(own.map((c) => [c.choice.provider, c.key]));
    let ci = 0;
    const failedOwn = new Set<string>();
    const usedOwn = new Set<string>();
    const freshRetries = new Map<number, boolean>();
    let session: ActorSession | null = null;
    let notes: string[] = [];
    const opening = (): Part[] => [
      { type: "text", text: `The task, from the person: ${this.task.prompt}` },
      { type: "text", text: `The plan:\n${JSON.stringify(this.plan, null, 1)}` },
      ...(notes.length ? [{ type: "text" as const, text: `Progress so far (from an earlier attempt):\n${notes.slice(-15).join("\n")}` }] : []),
      { type: "text", text: "The screen now:" },
      ...imagesOf(firstScreen),
    ];

    let pending: { results?: ToolResult[]; user?: Part[] } = { user: opening() };
    // Pictures already in this conversation. Some providers cap a request's size (CheaperInference:
    // 4.5 MB), so past the budget the conversation starts over from a recap and the latest screen.
    let sessionBytes = 0;
    const picBytes = (parts: Part[]) => parts.reduce((n, p) => n + (p.type === "image" ? p.data.length : p.type === "text" ? p.text.length : 0), 0);
    for (;;) {
      this.checkAlive();
      if (this.steps >= this.limits.maxSteps) throw new StopTask("failed", `Stopped after ${this.limits.maxSteps} steps without finishing.`);
      await this.ensureCredits();

      // Next model turn, moving to the next provider if this one fails.
      let turn: ActorTurn | null = null;
      while (!turn) {
        let c = choices[ci];
        if (!c && tier === "easy") {
          // No cheap model could go on: hand the task to the stronger ones.
          tier = "hard";
          choices = [...own.filter((o) => !failedOwn.has(o.choice.provider)), ...this.router.choices("actor")];
          ci = 0;
          c = choices[0];
          await this.ctx.db.query("update agent_tasks set escalated = true where id = $1", [this.task.id]).catch(() => {});
          await this.event("escalated", { reason: "the cheaper models failed" });
        }
        if (!c) throw new StopTask("failed", "No AI model could continue the task.");
        if (!session) sessionBytes = 0;
        session ??= c.provider.actor(c.choice, system, tools, this.signal);
        sessionBytes += picBytes([...(pending.user ?? []), ...(pending.results ?? []).flatMap((r) => r.parts)]);
        try {
          const t = Date.now();
          turn = await session.next(pending);
          await this.charge(tier === "easy" ? "actor_easy" : "actor", c.choice, turn.usage, Date.now() - t);
          if (!this.actorModel) {
            this.actorModel = c.choice.model;
            await this.ctx.db.query("update agent_tasks set actor_model = $2 where id = $1", [this.task.id, c.choice.model]).catch(() => {});
          }
          await this.noteServed(tier === "easy" ? "actor_easy" : "actor", c.choice, turn.served);
          if (c.choice.byok && !usedOwn.has(c.choice.provider)) {
            usedOwn.add(c.choice.provider);
            await markKey(this.ctx.db, this.task.account_id, c.choice.provider, { ok: true }).catch(() => {});
          }
          if (turn.refused) {
            await this.event("model_error", { role: "actor", model: c.choice.model, error: "declined" });
            turn = null;
            throw new Error("declined");
          }
        } catch (e) {
          if (e instanceof StopTask) throw e;
          this.checkAlive();
          const ownKey = c.choice.byok ? keyFor.get(c.choice.provider) : undefined;
          const error = ownKey ? scrub(errText(e), ownKey) : errText(e);
          await this.event("model_error", { role: "actor", model: c.choice.model, error, ...(c.choice.byok ? { byok: true } : {}) });
          if (c.choice.byok) {
            // The organization's key failed: say why (without the key) and carry on with ours.
            const status = (e as { status?: number }).status;
            const rejected = status === 401 || status === 403;
            failedOwn.add(c.choice.provider);
            await markKey(this.ctx.db, this.task.account_id, c.choice.provider, { ok: false, error, rejected }).catch(() => {});
            void orgEvent(this.ctx, this.task.account_id, "ai_key.failed", { data: { provider: c.choice.provider, task_id: this.task.id, status: status ?? null, rejected } });
          }
          // A conversation the provider mangled (trimmed or collapsed history) gets one fresh start
          // on the same model; a second failure moves to the next model.
          const status = (e as { status?: number }).status;
          if (status === 400 && freshRetries.get(ci) !== true && (session as unknown) !== null) {
            freshRetries.set(ci, true);
            await this.event("recap", { reason: "the model rejected the conversation" });
          } else {
            ci += 1;
          }
          session = null;
          firstScreen = await this.screenshot();
          pending = { user: opening() };
        }
      }

      if (turn.calls.length === 0) {
        pending = { user: [{ type: "text", text: "Keep going with the tools. Call done when the task is finished, or ask_person if you're stuck." }] };
        this.steps += 1;
        continue;
      }

      const results: ToolResult[] = [];
      let skipRest = false;
      for (const call of turn.calls) {
        this.checkAlive();
        if (skipRest) {
          // The check before these calls said no: they don't run (each still needs an answer).
          results.push({ id: call.id, parts: [{ type: "text", text: "Skipped: the check before this step was not approved." }], is_error: true });
          continue;
        }
        this.steps += 1;
        const res = await this.handle(call.name, call.args);
        if ("finished" in res) return res.finished;
        results.push({ id: call.id, parts: res.parts, is_error: res.is_error });
        if (res.is_error && (call.name === "check_before_acting" || call.name === "done")) skipRest = true;
        this.failedInRow = res.is_error ? this.failedInRow + 1 : 0;
        notes.push(`${this.steps}. ${call.name}${res.is_error ? " (failed)" : ""}: ${textOf(res.parts).slice(0, 120)}`);
      }
      await updateTask(this.ctx.db, this.task.id, { steps: this.steps });
      pending = { results };

      // A cheap model that keeps failing, or that a checker turned down, hands over to a stronger one.
      if (tier === "easy" && (this.failedInRow >= 2 || this.checkerRejected)) {
        const why = this.checkerRejected ? "a checker turned down its step" : "two steps in a row failed";
        tier = "hard";
        choices = [...own.filter((o) => !failedOwn.has(o.choice.provider)), ...this.router.choices("actor")];
        ci = 0;
        session = null;
        await this.ctx.db.query("update agent_tasks set escalated = true where id = $1", [this.task.id]).catch(() => {});
        const latest = imagesOf(results.flatMap((r) => r.parts));
        firstScreen = latest.length ? latest.slice(-1) : await this.screenshot();
        notes.push(`(handed over because ${why}; last result: ${textOf(results.flatMap((r) => r.parts)).slice(0, 200)})`);
        pending = { user: opening() };
        this.failedInRow = 0;
        this.checkerRejected = false;
        await this.event("escalated", { reason: why });
        continue;
      }
      const incoming = picBytes(results.flatMap((r) => r.parts));
      if (sessionBytes + incoming > this.limits.maxRequestBytes) {
        const latest = imagesOf(results.flatMap((r) => r.parts));
        firstScreen = latest.length ? latest.slice(-1) : await this.screenshot();
        notes.push(`(last step's result: ${textOf(results.flatMap((r) => r.parts)).slice(0, 200)})`);
        session = null;
        pending = { user: opening() };
        await this.event("recap", { reason: "conversation size" });
      }
    }
  }

  private async handle(name: string, args: Record<string, unknown>): Promise<{ parts: Part[]; is_error: boolean } | { finished: string }> {
    const started = Date.now();
    if (name === "check_before_acting") {
      const screen = await this.screenshot();
      const verdictText = await this.once("checker", TARGET_CHECK_SYSTEM, [
        { type: "text", text: `Task: ${this.task.prompt}\nPlan targets: ${JSON.stringify(this.plan.targets ?? [])}\nAbout to: ${String(args.action ?? "")}\nTarget as the assistant sees it: ${String(args.target ?? "")}` },
        { type: "text", text: "Screenshot taken just now:" },
        ...imagesOf(screen),
      ], 1500);
      const v = parseJson<{ approve?: boolean; reason?: string; fix?: string | null }>(verdictText) ?? { approve: false, reason: "The checker's answer couldn't be read." };
      await this.event("check", { ms: Date.now() - started, kind: "target", action: String(args.action ?? "").slice(0, 120), target: String(args.target ?? "").slice(0, 120), approved: Boolean(v.approve), reason: v.reason ?? "" });
      if (v.approve) {
        this.approvedUntilStep = this.steps + 2;
        return { parts: [{ type: "text", text: `Approved: ${v.reason ?? ""} Go ahead with exactly that action now.` }], is_error: false };
      }
      this.checkerRejected = true;
      return { parts: [{ type: "text", text: `Not approved: ${v.reason ?? ""}${v.fix ? ` Fix: ${v.fix}` : ""}` }, ...imagesOf(screen)], is_error: true };
    }

    if (name === "ask_person") {
      const message = String(args.message ?? "The assistant needs you.");
      const asked = await this.pcTask({ op: "ask", reason: String(args.reason ?? "other"), message });
      await this.event("ask", { reason: String(args.reason ?? "other"), message: message.slice(0, 300) });
      void notifyAccount(this.ctx, this.task.account_id, { title: "person.ai needs you", body: message.slice(0, 300), url: `/replay?task=${this.task.id}`, tag: this.task.id, urgency: "high" });
      if (!asked) throw new StopTask("waiting_for_you", message);
      await updateTask(this.ctx.db, this.task.id, { status: "waiting_for_you" });
      const deadline = Date.now() + this.limits.askTimeoutS * 1000;
      while (Date.now() < deadline) {
        this.checkAlive();
        const w = await this.pcTask({ op: "wait", timeout_s: Math.min(300, Math.ceil((deadline - Date.now()) / 1000)) });
        const state = String(w?.state ?? (w?.task as { state?: string } | undefined)?.state ?? "");
        if (state && state !== "waiting_for_you") {
          await updateTask(this.ctx.db, this.task.id, { status: "running" });
      await this.router.prepare();
          return { parts: [{ type: "text", text: "The person is done. Take a screenshot and carry on." }], is_error: false };
        }
      }
      throw new StopTask("waiting_for_you", `Waiting for you: ${message}`);
    }

    if (name === "done") {
      const summary = String(args.summary ?? "");
      const screen = await this.screenshot();
      const verdictText = await this.once("checker", FINAL_CHECK_SYSTEM, [
        { type: "text", text: `Task: ${this.task.prompt}\nSuccess criteria: ${JSON.stringify(this.plan.success_criteria ?? [])}\nAssistant's summary: ${summary}` },
        { type: "text", text: "Screenshot taken just now:" },
        ...imagesOf(screen),
      ], 1500);
      const v = parseJson<{ done?: boolean; reason?: string; next?: string | null }>(verdictText) ?? { done: false, reason: "The checker's answer couldn't be read." };
      await this.event("check", { ms: Date.now() - started, kind: "final", approved: Boolean(v.done), reason: v.reason ?? "" });
      if (v.done) return { finished: summary };
      this.checkerRejected = true;
      return { parts: [{ type: "text", text: `Not done yet: ${v.reason ?? ""}${v.next ? ` Still needed: ${v.next}` : ""}` }, ...imagesOf(screen)], is_error: true };
    }

    // A real tool on the computer. Risky ones need a fresh approval from the checker.
    if (looksRisky(name, args) && this.steps > this.approvedUntilStep) {
      await this.event("step", { tool: name, outcome: "held_for_check" });
      return {
        parts: [{ type: "text", text: "Held: this looks like it sends, posts, pays, deletes, publishes or submits. Call check_before_acting with the action and the exact target first." }],
        is_error: true,
      };
    }
    const r = await this.computer.call(name, args);
    if (looksRisky(name, args)) this.approvedUntilStep = -1;
    await this.event("step", { tool: name, outcome: r.is_error ? "error" : "ok", ms: Date.now() - started, note: r.is_error ? textOf(r.parts).slice(0, 200) : undefined });
    // Recorded on the computer in the background: the next step doesn't wait for it.
    if (this.pcTaskId) void this.pcTask({ op: "checkpoint", step: `${this.steps}: ${name}` }).catch(() => null);
    return r;
  }
}

/** Starts and tracks running tasks on this server copy. */
export class AgentService {
  private running = new Map<string, AbortController>();
  /** Screens plain-language requests before they reach a PC (docs/moderation.md). */
  readonly moderator: Moderator;

  constructor(
    private ctx: Ctx,
    readonly router: Router,
    private limits: AgentLimits,
    private makeComputer?: (task: TaskRow) => Computer,
  ) {
    this.moderator = new Moderator(router, ctx.log);
  }

  start(task: TaskRow): Promise<void> {
    const ac = new AbortController();
    this.running.set(task.id, ac);
    const run = new TaskRun(this.ctx, this.router, this.limits, task, ac.signal, this.makeComputer?.(task));
    return run
      .run()
      .catch((e) => this.ctx.log.error({ task: task.id, err: (e as Error).message }, "agent crashed"))
      .finally(() => this.running.delete(task.id));
  }

  cancel(taskId: string): boolean {
    const ac = this.running.get(taskId);
    if (!ac) return false;
    ac.abort();
    return true;
  }

  isRunning(taskId: string) {
    return this.running.has(taskId);
  }

  private timer?: NodeJS.Timeout;
  private lastExpiry = 0;

  /**
   * Restart safety with more than one server copy: each copy marks the tasks it is running as
   * alive every 30 s, and any copy fails tasks nobody has touched for `staleS` seconds (their
   * server stopped). A failed task is never re-run, so no step runs twice.
   */
  startHousekeeping(everyMs = 30_000, staleS = 180) {
    if (this.timer) return;
    const tick = async () => {
      const ids = [...this.running.keys()];
      if (ids.length) await this.ctx.db.query(`update agent_tasks set updated_at = now() where id = any($1::text[])`, [ids]);
      const n = await this.sweep(staleS);
      if (n) this.ctx.log.warn({ tasks: n }, "failed tasks whose server stopped");
      if (Date.now() - this.lastExpiry > 3600_000) {
        this.lastExpiry = Date.now();
        const e = await expireAllMonthly(this.ctx.db);
        if (e) this.ctx.log.info({ accounts: e }, "expired last month's free credits");
      }
    };
    this.timer = setInterval(() => void tick().catch((e) => this.ctx.log.error({ err: (e as Error).message }, "task housekeeping failed")), everyMs);
    this.timer.unref();
  }

  stopHousekeeping() {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Fails tasks that no server copy is keeping alive. Returns how many. */
  async sweep(staleS = 180): Promise<number> {
    const ids = [...this.running.keys()];
    const r = await this.ctx.db.query<{ id: string }>(
      `update agent_tasks set status = 'failed', error = 'The server restarted during this task. Nothing was repeated; check the computer and start it again if needed.',
              updated_at = now(), finished_at = now()
        where status in ('queued','running','waiting_for_you') and updated_at < now() - make_interval(secs => $1)
          and not (id = any($2::text[]))
        returning id`,
      [staleS, ids],
    );
    for (const row of r.rows) await addEvent(this.ctx.db, row.id, "finished", { status: "failed", reason: "server_restarted" }).catch(() => {});
    return r.rowCount ?? 0;
  }
}

export type { Provider };
