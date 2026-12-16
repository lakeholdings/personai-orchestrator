/**
 * One Talk mode session: the person's voice and screen go live to Gemini, Gemini's tool calls run on
 * the computer, risky steps are checked by the careful model first, long jobs are handed to the
 * hosted agent, and live minutes are metered.
 */
import { Moderator, refusal, type Verdict } from "../moderation/policy.js";
import WebSocket from "ws";
import type { Ctx } from "../context.js";
import { Computer, imagesOf, textOf } from "../agent/computer.js";
import { parseJson, type AgentService } from "../agent/runner.js";
import type { Router } from "../agent/router.js";
import { checkCreditsLow, taskSlotProblem } from "../billing.js";
import { createTask, creditBalance, getTask } from "../agent/store.js";
import type { Part } from "../agent/types.js";
import { randomString } from "../util/crypto.js";
import { findLiveModel, GeminiLive, type LiveFunction } from "./gemini.js";
import { ActionDecl, BIN, ClientMsg, DEFAULT_ACTIONS, speedProfile, type ServerMsg, type Speed } from "./protocol.js";
import { addMemory, forgetMemory, getProfile, profileText } from "../store/profiles.js";
import { liveSystem, TALK_CHECK_SYSTEM } from "./prompts.js";
import {
  chargeTalkModel, endTalk, recordTalkUsage, rms, setTalkComputer, speechSecondsThisMonth, talkEvent, type TalkRow,
} from "./store.js";

export type LegRole = "both" | "voice" | "computer";

/** One participant's socket. */
class Leg {
  constructor(readonly ws: WebSocket, readonly role: LegRole) {}
  send(m: ServerMsg | Record<string, unknown>) {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(m));
  }
  sendBinary(tag: number, buf: Buffer) {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(Buffer.concat([Buffer.from([tag]), buf]));
  }
  close(code = 1000, reason = "") {
    if (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING) this.ws.close(code, reason.slice(0, 120));
  }
}

interface Outcome {
  ok: boolean;
  status: string;
  text?: string;
  image?: { mime: string; data: Buffer };
}

interface ComputerSide {
  kind: "app" | "mcp";
  actions: ActionDecl[];
  run(id: string, name: string, args: Record<string, unknown>, countdownS: number | undefined): Promise<Outcome>;
  overlay(op: string, args: Record<string, unknown>): void;
  cancel(id: string): void;
  close(): Promise<void>;
}

/** The desktop app's own Talk socket: actions run inside the app, with no MCP hop. */
class AppComputer implements ComputerSide {
  kind = "app" as const;
  private pending = new Map<string, { resolve: (o: Outcome) => void; timer: NodeJS.Timeout }>();
  constructor(private leg: Leg, readonly actions: ActionDecl[]) {}

  run(id: string, name: string, args: Record<string, unknown>, countdownS: number | undefined): Promise<Outcome> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        resolve({ ok: false, status: "failed", text: "The computer did not finish the action in time." });
      }, countdownS ? 300_000 : 60_000);
      this.pending.set(id, { resolve, timer });
      const caption = typeof args.caption === "string" ? args.caption : undefined;
      this.leg.send({ type: "action", id, name, args, ...(caption ? { caption } : {}), ...(countdownS ? { countdown_s: countdownS } : {}) });
    });
  }

  result(m: Extract<ClientMsg, { type: "action_result" }>) {
    const p = this.pending.get(m.id);
    if (!p) return;
    clearTimeout(p.timer);
    this.pending.delete(m.id);
    p.resolve({
      ok: m.ok,
      status: m.status ?? (m.ok ? "done" : "failed"),
      text: m.text,
      ...(m.image ? { image: { mime: m.image_mime ?? "image/jpeg", data: Buffer.from(m.image, "base64") } } : {}),
    });
  }

  overlay(op: string, args: Record<string, unknown>) {
    this.leg.send({ type: "overlay", op, args });
  }

  cancel(id: string) {
    this.leg.send({ type: "cancel_action", id });
    this.result({ type: "action_result", id, ok: false, status: "cancelled", text: "Cancelled." });
  }

  async close() {
    for (const id of [...this.pending.keys()]) this.result({ type: "action_result", id, ok: false, status: "cancelled", text: "The session ended." });
  }
}

const RISKY_NAME = /(send|email|post|pay|delete|publish|submit|purchase|checkout)/i;
const RISKY_TARGET = /\b(send|send now|post|reply all|pay|pay now|buy|buy now|purchase|checkout|check out|place (your )?order|confirm (order|payment|purchase)|delete|delete forever|remove permanently|empty (trash|recycle bin)|discard|publish|submit|transfer|wire)\b/i;
/** Apps where Enter (or Ctrl+Enter) sends what is in the box. */
const SEND_ON_ENTER = /\b(slack|teams|outlook|gmail|mail|thunderbird|whatsapp|telegram|signal|discord|messenger|messages|imessage|skype|zoom|google chat|chat|linkedin|x\.com|twitter)\b/i;
const MAX_STEPS = 10;

/**
 * A computer whose app can't join a live session yet: driven through its MCP tools, the same path
 * outside AIs use, with a fresh screenshot after each step and every few seconds.
 */
class McpComputer implements ComputerSide {
  kind = "mcp" as const;
  actions: ActionDecl[] = [];
  constructor(readonly computer: Computer) {}

  async open() {
    await this.computer.open();
    this.actions = this.computer.tools.map((t) => ({
      name: t.name.replace(/[^a-zA-Z0-9_]/g, "_").slice(0, 64),
      description: t.description.slice(0, 2000),
      parameters: t.input_schema,
      kind: /screenshot|zoom|see\b/i.test(t.name) ? ("capture" as const) : ("act" as const),
      risky: RISKY_NAME.test(t.name),
    }));
    // Cards show on the person's phone (this path has no overlay on the PC).
    for (const d of DEFAULT_ACTIONS.filter((x) => x.name === "show_card")) {
      if (!this.actions.some((x) => x.name === d.name)) this.actions.push(d);
    }
  }

  get screenshotTool(): string | undefined {
    return this.computer.tools.find((t) => /screenshot/i.test(t.name))?.name;
  }

  async run(_id: string, name: string, args: Record<string, unknown>): Promise<Outcome> {
    const { effect: _effect, caption: _caption, ...rest } = args;
    const r = await this.computer.call(name, rest, 120_000);
    const img = imagesOf(r.parts)[0];
    return {
      ok: !r.is_error,
      status: r.is_error ? "failed" : "done",
      text: textOf(r.parts).slice(0, 8000),
      ...(img ? { image: { mime: img.mime, data: Buffer.from(img.data, "base64") } } : {}),
    };
  }

  overlay() {}
  cancel() {}
  async close() {
    await this.computer.close();
  }
}

/** Gemini accepts an OpenAPI subset: keep only what it understands. */
export function liveSchema(s: unknown): Record<string, unknown> {
  if (!s || typeof s !== "object") return { type: "OBJECT", properties: {} };
  const src = s as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  let type = src.type;
  if (Array.isArray(type)) type = type.find((t) => t !== "null") ?? "string";
  if (typeof type === "string") out.type = type.toUpperCase();
  if (typeof src.description === "string") out.description = src.description.slice(0, 1000);
  if (Array.isArray(src.enum)) out.enum = src.enum.map(String);
  if (src.properties && typeof src.properties === "object") {
    out.properties = Object.fromEntries(Object.entries(src.properties as Record<string, unknown>).map(([k, v]) => [k, liveSchema(v)]));
    if (!out.type) out.type = "OBJECT";
  }
  if (Array.isArray(src.required)) out.required = src.required.filter((r) => typeof r === "string");
  if (src.items) out.items = liveSchema(src.items);
  if (out.type === "ARRAY" && !out.items) out.items = { type: "STRING" };
  if (!out.type) out.type = "STRING";
  return out;
}

const EFFECT = {
  type: "string",
  enum: ["none", "send", "post", "pay", "submit", "delete"],
  description: "What this step does beyond the screen. Anything but none is checked first and gets a short countdown.",
};
const CAPTION = { type: "string", description: "A few words for the cursor label, e.g. \"Opening Mail\"." };

const SERVER_TOOLS: LiveFunction[] = [
  { name: "get_ui_tree", description: "The accessibility tree of the focused window: element names, roles and positions, for exact clicks.", parameters: { type: "OBJECT", properties: {} } },
  {
    name: "hand_off_task",
    description: "Hand a long or multi-app job to the careful assistant, which keeps working on the computer while you keep talking. Describe the goal fully, including anything the person said that matters.",
    parameters: { type: "OBJECT", properties: { goal: { type: "STRING" } }, required: ["goal"] },
  },
  { name: "task_status", description: "Where the handed-off task is.", parameters: { type: "OBJECT", properties: {} } },
  { name: "cancel_task", description: "Stop the handed-off task.", parameters: { type: "OBJECT", properties: {} } },
  {
    name: "set_session_rule",
    description: "Remember a rule the person set for the rest of this session, e.g. when=\"I snap my fingers\" then=\"press send in the open email\". Shown on screen; still checked before anything is sent.",
    parameters: { type: "OBJECT", properties: { when: { type: "STRING" }, then: { type: "STRING" } }, required: ["when", "then"] },
  },
  { name: "clear_session_rules", description: "Forget all session rules.", parameters: { type: "OBJECT", properties: {} } },
  { name: "end_session", description: "End Talk mode when the person says they are done.", parameters: { type: "OBJECT", properties: {} } },
  {
    name: "remember",
    description: "Save one short fact for next time on this computer, only when the person asks you to remember something (\"remember that my manager is Dana\", \"always use Outlook\").",
    parameters: { type: "OBJECT", properties: { fact: { type: "STRING", description: "one short sentence" } }, required: ["fact"] },
  },
  {
    name: "forget",
    description: "Forget saved facts that contain these words, when the person asks you to forget something.",
    parameters: { type: "OBJECT", properties: { about: { type: "STRING" } }, required: ["about"] },
  },
];

/** do_steps: several computer actions in one call, run in order, stopping at the first that fails. */
const DO_STEPS: LiveFunction = {
  name: "do_steps",
  description: `Run up to ${MAX_STEPS} computer actions in a row without waiting to look at the screen in between, e.g. press_keys ctrl+k, type_text "Dana", press_keys enter. Stops at the first step that fails or is stopped. Sends and deletes inside still get checked and counted down. Use it whenever you already know the next steps.`,
  parameters: {
    type: "OBJECT",
    properties: {
      steps: {
        type: "ARRAY",
        items: {
          type: "OBJECT",
          properties: {
            action: { type: "STRING", description: "the action's name, e.g. click, type_text, press_keys, scroll, open_app" },
            element: { type: "STRING" }, x: { type: "NUMBER" }, y: { type: "NUMBER" }, text: { type: "STRING" }, keys: { type: "STRING" },
            target: { type: "STRING" }, direction: { type: "STRING" }, amount: { type: "NUMBER" }, button: { type: "STRING" }, double: { type: "BOOLEAN" },
            effect: liveSchema(EFFECT), caption: { type: "STRING" },
            wait_ms: { type: "NUMBER", description: "pause after this step, 0 to 3000 (for a page or menu to open)" },
            args_json: { type: "STRING", description: "other arguments as JSON, for actions with different ones" },
          },
          required: ["action"],
        },
      },
    },
    required: ["steps"],
  },
};

/** Said during a countdown, these stop the step (the app also stops it on mouse, keyboard, Esc or its Stop button). */
const STOP_WORDS = /\b(stop|cancel|wait|hold on|don'?t|do not|no+)\b/i;

export interface TalkDeps {
  ctx: Ctx;
  router: Router;
  agent?: AgentService;
  /** Tests: stand-in for the MCP path. */
  makeComputer?: (accountId: string, deviceId: string) => Computer;
  onEnd: (s: TalkSession) => void;
}

export class TalkSession {
  readonly id: string;
  private voice?: Leg;
  private compLeg?: Leg;
  private computer?: ComputerSide;
  private gemini?: GeminiLive;
  state: "waiting" | "starting" | "live" | "ended" = "waiting";
  private spoken = false;
  private manualActivity = false;
  private timezone?: string;
  private joinWaiter?: () => void;
  private latestFrame?: { mime: string; data: Buffer };
  private lastFrameAt = 0;
  private lastCameraAt = 0;
  private uiTree?: { window?: string; tree: unknown };
  private youBuf = "";
  private aiBuf = "";
  /** The moderation verdict on what the person last said or typed; actions wait for it. */
  private modGate: Promise<Verdict> | null = null;
  /** Risky steps counting down right now: saying "stop" cancels them. */
  private counting = new Set<string>();
  /** The wait for the PC's app is over (it's driven through MCP); a late join is refused. */
  private joinClosed = false;
  /** The PC's app won't join (its Talk mode is off): no wait before the MCP path. */
  private skipJoin = false;
  /** Why a phone's session drives the PC through MCP instead of its app (shown on the phone). */
  private mcpReason: "talk_off" | "no_join" | null = null;
  private moderator?: Moderator;
  private timings = { run: [] as number[], check: [] as number[] };
  /** The phone lost its connection; the session waits this long for it to come back. */
  private phoneAway?: NodeJS.Timeout;
  /** Tap approvals still waiting, so a phone that reconnects sees them again. */
  private confirms = new Map<string, Record<string, unknown>>();
  private recent: string[] = [];
  private rules: { id: string; when: string; then: string }[] = [];
  private taskId?: string;
  private taskGoal = "";
  private taskWatch?: NodeJS.Timeout;
  private meterTimer?: NodeJS.Timeout;
  private shotTimer?: NodeJS.Timeout;
  private acting = 0;
  private speech = 0;
  private billed = 0;
  private usedBefore = 0;
  private tick = 0;
  private tokens: Record<string, number> = {};
  private costUsd = 0;
  private startedAt = Date.now();
  private paused = false;
  private model: string;
  private micRate = 16000;
  private micChannels = 1;
  private speed: Speed = "normal";
  private view = false;
  private tapApprove = false;
  private lastViewAt = 0;
  private lastWindow = "";
  private standing = "";
  private pcNotes = "";
  private memories = 0;
  private hasInstructions = false;
  private approvals = new Map<string, (ok: boolean) => void>();

  constructor(private deps: TalkDeps, readonly row: TalkRow) {
    this.id = row.id;
    this.model = deps.ctx.config.GEMINI_LIVE_MODEL;
  }

  private get cfg() {
    return this.deps.ctx.config;
  }

  private legs(): Leg[] {
    return [...new Set([this.voice, this.compLeg].filter((l): l is Leg => !!l))];
  }

  private broadcast(m: ServerMsg | Record<string, unknown>) {
    for (const l of this.legs()) l.send(m);
  }

  private log(kind: string, data: Record<string, unknown> = {}) {
    void talkEvent(this.deps.ctx.db, this.id, kind, data).catch(() => {});
  }

  /** A participant connected with a ticket. */
  attach(ws: WebSocket, role: LegRole): void {
    const leg = new Leg(ws, role);
    if (this.state === "ended") return leg.close(4000, "ended");
    if ((role !== "computer" && this.voice) || (role !== "voice" && this.compLeg)) return leg.close(4001, "already connected");
    // Once the server has started driving the PC through MCP, a late app is turned away, so no
    // step can run on both paths.
    if (role === "computer" && ((this.state !== "waiting" && this.state !== "starting") || this.joinClosed)) return leg.close(4002, "not needed");
    if (role !== "computer") this.voice = leg;
    if (role !== "voice") this.compLeg = leg;
    let helloSeen = false;
    const helloTimer = setTimeout(() => {
      if (!helloSeen) leg.close(4003, "no hello");
    }, 15_000);

    ws.on("message", (data, isBinary) => {
      try {
        if (isBinary) return this.onBinary(leg, data as Buffer);
        let raw: unknown;
        try {
          raw = JSON.parse(data.toString());
        } catch {
          return leg.send({ type: "error", code: "bad_message", message: "Not JSON." });
        }
        const p = ClientMsg.safeParse(raw);
        if (!p.success) {
          const issue = p.error.issues[0];
          const where = issue ? `${(raw as { type?: unknown })?.type ?? "?"}.${issue.path.join(".")}: ${issue.message}` : "bad message";
          this.log("bad_message", { detail: where.slice(0, 300) });
          this.deps.ctx.log.warn({ talk: this.id, detail: where }, "talk: bad client message");
          return leg.send({ type: "error", code: "bad_message", message: where });
        }
        if (p.data.type === "hello") {
          if (helloSeen) return;
          helloSeen = true;
          clearTimeout(helloTimer);
          return void this.onHello(leg, p.data).catch((e) => this.end("error", (e as Error).message));
        }
        if (!helloSeen) return leg.send({ type: "error", code: "hello_first", message: "Send hello first." });
        this.onMessage(leg, p.data);
      } catch (e) {
        this.deps.ctx.log.error({ talk: this.id, err: (e as Error).message }, "talk message failed");
      }
    });
    ws.on("close", () => {
      clearTimeout(helloTimer);
      if (this.state === "ended") return;
      if (leg === this.voice) {
        // A phone's connection drops (lock screen, Wi-Fi to cellular): wait for it to come back.
        if (this.state === "live" && this.row.origin === "remote" && leg.role === "voice") this.phoneLost();
        else void this.end("closed");
      } else if (leg === this.compLeg) {
        this.compLeg = undefined;
        // Waiting for this app's hello: stop waiting, the MCP path takes over.
        if (!this.computer) this.joinWaiter?.();
        if (this.state === "live" && this.computer?.kind === "app") void this.end("computer_left", "The computer disconnected.");
      }
    });
  }

  private async onHello(leg: Leg, h: Extract<ClientMsg, { type: "hello" }>) {
    this.log("hello", { role: leg.role, app_version: h.app_version ?? null, actions: h.actions?.length ?? 0 });
    if (leg.role === "voice" && this.state === "live") return this.phoneBack(leg, h);
    if (leg.role !== "computer") {
      this.spoken = h.spoken_replies ?? false;
      this.manualActivity = h.input === "push_to_talk" || h.input === "push-to-talk";
      this.micRate = h.mic_rate ?? 16000;
      this.micChannels = h.mic_channels ?? 1;
      this.timezone = h.timezone;
      this.speed = h.speed ?? "normal";
      const remoteVoice = this.row.origin === "remote" && leg.role === "voice";
      this.view = remoteVoice && (h.view ?? true);
      this.tapApprove = remoteVoice && (h.tap_approve ?? true);
    }
    if (leg.role !== "voice") {
      const notes = (h as { notes?: unknown }).notes;
      if (typeof notes === "string") this.pcNotes = notes.trim().slice(0, 2000);
      const actions: ActionDecl[] = [];
      const dropped: string[] = [];
      for (const raw of h.actions ?? []) {
        const a = ActionDecl.safeParse(raw);
        if (a.success && !actions.some((x) => x.name === a.data.name)) actions.push(a.data);
        else dropped.push(`${String((raw as { name?: unknown })?.name ?? "?")}: ${a.success ? "duplicate" : a.error.issues[0]?.message}`);
      }
      if (dropped.length) {
        this.log("actions_dropped", { dropped: dropped.slice(0, 20) });
        leg.send({ type: "error", code: "bad_action", message: `Ignored actions: ${dropped.join("; ").slice(0, 500)}` });
      }
      if (this.computer || this.joinClosed) return leg.close(4002, "not needed");
      this.computer = new AppComputer(leg, actions.length ? actions : DEFAULT_ACTIONS);
      this.joinWaiter?.();
    }
    if (leg.role === "computer") return; // the voice side starts the session
    await this.start();
  }

  noAppJoin(): void {
    this.skipJoin = true;
  }

  private async waitForComputer(): Promise<void> {
    if (this.computer) return;
    if (this.skipJoin) {
      this.joinClosed = true;
      this.mcpReason = "talk_off";
      return this.useMcp();
    }
    const wait = (ms: number) =>
      new Promise<void>((resolve) => {
        const t = setTimeout(resolve, ms);
        this.joinWaiter = () => {
          clearTimeout(t);
          resolve();
        };
      });
    await wait(this.cfg.TALK_JOIN_WAIT_MS);
    // The app has connected but is still starting (its hello comes once its engine is up): give
    // it longer instead of falling back to the slower MCP path. If its socket closes, or says no
    // hello within 15 s and is closed for it, the wait ends there.
    if (!this.computer && this.compLeg) {
      this.log("join_slow", { waited_ms: this.cfg.TALK_JOIN_WAIT_MS });
      await wait(this.cfg.TALK_JOIN_HELLO_WAIT_MS);
    }
    this.joinWaiter = undefined;
    if (this.computer) return;
    this.joinClosed = true;
    this.mcpReason = "no_join";
    return this.useMcp();
  }

  /** Drive the computer through its MCP tools: its app isn't joining. */
  private async useMcp(): Promise<void> {
    const c = new McpComputer(this.deps.makeComputer?.(this.row.account_id, this.row.device_id) ?? new Computer(this.deps.ctx, this.row.account_id, this.row.device_id));
    await c.open();
    this.computer = c;
  }

  private async start() {
    this.state = "starting";
    try {
      await this.waitForComputer();
    } catch (e) {
      return this.end("computer_unavailable", `Couldn't reach the computer: ${(e as Error).message}`);
    }
    if ((this.state as string) === "ended") return;
    const computer = this.computer!;
    await setTalkComputer(this.deps.ctx.db, this.id, computer.kind);
    this.usedBefore = await speechSecondsThisMonth(this.deps.ctx.db, this.row.account_id);
    const profile = await getProfile(this.deps.ctx.db, this.row.device_id).catch(() => null);
    this.standing = [
      this.pcNotes ? `The owner's notes about this computer:\n${this.pcNotes}` : "",
      profile ? profileText(profile) : "",
    ].filter(Boolean).join("\n\n");
    this.memories = profile?.memories.length ?? 0;
    this.hasInstructions = Boolean(profile?.instructions.trim());

    const functions: LiveFunction[] = [
      ...computer.actions.map((a) => {
        const params = liveSchema(a.parameters);
        if (a.kind === "act") {
          params.properties = { ...((params.properties as Record<string, unknown>) ?? {}), effect: liveSchema(EFFECT), caption: liveSchema(CAPTION) };
        }
        return { name: a.name, description: a.description, parameters: params };
      }),
      ...SERVER_TOOLS.filter((t) => (t.name === "get_ui_tree" ? computer.kind === "app" : true)),
      ...(computer.actions.some((a) => a.kind === "act") ? [DO_STEPS] : []),
    ];
    const g = new GeminiLive(
      this.cfg.GEMINI_API_KEY ?? "",
      {
        model: this.model,
        system: liveSystem({
          spoken: this.spoken, computer: computer.kind, remote: this.row.origin === "remote", timezone: this.timezone,
          now: new Date().toISOString(), countdown: this.countdownS, speed: this.speed, standing: this.standing, tapApprove: this.tapApprove,
        }),
        functions,
        spoken: this.spoken,
        voice: this.cfg.GEMINI_LIVE_VOICE || undefined,
        manualActivity: this.manualActivity,
      },
      this.cfg.GEMINI_LIVE_URL || undefined,
    );
    this.gemini = g;
    g.on("audio", (pcm) => this.spoken && this.voice?.sendBinary(BIN.SPEECH, pcm));
    g.on("input_transcript", (text, final) => {
      if (this.counting.size && STOP_WORDS.test(text)) {
        for (const id of [...this.counting]) this.computer?.cancel(id);
        this.log("countdown_cancelled", { by: "voice", steps: this.counting.size });
      }
      if (final) {
        this.youBuf += text;
        this.screen(this.youBuf);
      }
      this.broadcast({ type: "transcript", who: "you", text, final });
    });
    g.on("output_transcript", (text) => {
      this.aiBuf += text;
      this.broadcast({ type: "transcript", who: "ai", text, final: true });
    });
    g.on("interrupted", () => this.broadcast({ type: "interrupted" }));
    g.on("turn_complete", () => this.flushTranscript());
    g.on("tool_call", (calls) => void this.onToolCalls(calls));
    g.on("tool_cancel", (ids) => ids.forEach((id) => this.computer?.cancel(id)));
    g.on("usage", (u) => {
      this.tokens.prompt = (this.tokens.prompt ?? 0) + u.prompt;
      this.tokens.response = (this.tokens.response ?? 0) + u.response;
      for (const [k, v] of Object.entries(u.byModality)) this.tokens[`in_${k.toLowerCase()}`] = (this.tokens[`in_${k.toLowerCase()}`] ?? 0) + v;
      const price = parsePrice(this.cfg.GEMINI_LIVE_PRICES_JSON);
      this.costUsd += (u.prompt * price.input + u.response * price.output) / 1_000_000;
    });
    g.on("closed", (why) => void this.end("ai_disconnected", `The live AI connection ended (${why}).`));
    this.log("ai_connecting", { model: this.model });
    try {
      await g.connect();
    } catch (e) {
      const first = (e as Error).message;
      // The configured model may not exist for this key: find one that does live sessions.
      const alt = await findLiveModel(this.cfg.GEMINI_API_KEY ?? "", this.model, this.cfg.GEMINI_LIVE_URL ? null : this.deps.ctx.log).catch(() => null);
      if (!alt || (this.state as string) === "ended") {
        this.deps.ctx.log.warn({ talk: this.id, err: first }, "talk: Gemini Live refused the session");
        return this.end("ai_unavailable", first);
      }
      this.log("ai_model_switched", { from: this.model, to: alt, error: first.slice(0, 300) });
      this.deps.ctx.log.warn({ talk: this.id, from: this.model, to: alt, err: first }, "talk: switching Gemini Live model");
      this.model = alt;
      g.setModel(alt);
      try {
        await g.connect();
      } catch (e2) {
        this.deps.ctx.log.warn({ talk: this.id, err: (e2 as Error).message }, "talk: Gemini Live refused the session");
        return this.end("ai_unavailable", `${first} / ${alt}: ${(e2 as Error).message}`);
      }
    }
    if ((this.state as string) === "ended") return g.close();
    this.state = "live";
    this.startedAt = Date.now();
    const free = this.freeLeft();
    const credits = await creditBalance(this.deps.ctx.db, this.row.account_id);
    for (const l of this.legs()) l.send(this.readyFor(l, credits));
    this.log("started", { computer: computer.kind, origin: this.row.origin, model: this.model, speed: this.speed, tap_approve: this.tapApprove, ...(this.mcpReason ? { mcp_reason: this.mcpReason } : {}) });
    this.meterTimer = setInterval(() => void this.meter(), 10_000);
    if (computer instanceof McpComputer && computer.screenshotTool) this.shotTimer = setInterval(() => void this.mcpScreenshot(), 3000);
    if (computer instanceof McpComputer) void this.mcpScreenshot();
  }

  private readyFor(l: Leg, credits: number, resumed = false): Record<string, unknown> {
    return {
      type: "ready", session_id: this.id, role: l.role, model: this.model, computer: this.computer?.kind ?? "waiting",
      credits: Math.floor(credits * 100) / 100, free_seconds_left: Math.floor(this.freeLeft()), spoken_replies: this.spoken,
      speed: this.speed, frame_ms: speedProfile(this.speed, this.cfg.TALK_COUNTDOWN_S).frameMs, tap_approve: this.tapApprove && l.role === "voice",
      profile: { instructions: this.hasInstructions, memories: this.memories },
      ...(resumed ? { resumed: true } : {}),
      ...(this.mcpReason && l.role === "voice" ? { mcp_reason: this.mcpReason } : {}),
    };
  }

  /** The phone's connection dropped mid-session. */
  private phoneLost() {
    this.voice = undefined;
    this.log("phone_away", {});
    this.gemini?.sendNote("[The person's phone lost its connection for a moment (locked screen or a network change). Carry on with what they asked; risky steps wait for their tap when it's back. Don't talk to them until then.]", false);
    clearTimeout(this.phoneAway);
    this.phoneAway = setTimeout(() => {
      if (!this.voice && this.state === "live") void this.end("phone_gone", "The phone didn't come back.");
    }, this.cfg.TALK_RESUME_GRACE_S * 1000);
  }

  /** The phone came back with a resume ticket: same session, same AI, same pending approvals. */
  private async phoneBack(leg: Leg, h: Extract<ClientMsg, { type: "hello" }>) {
    clearTimeout(this.phoneAway);
    this.phoneAway = undefined;
    this.micRate = h.mic_rate ?? this.micRate;
    this.micChannels = h.mic_channels ?? this.micChannels;
    this.log("phone_back", {});
    const credits = await creditBalance(this.deps.ctx.db, this.row.account_id).catch(() => 0);
    leg.send(this.readyFor(leg, credits, true));
    if (this.rules.length) leg.send({ type: "rules", rules: this.rules });
    for (const c of this.confirms.values()) leg.send(c);
    if (this.latestFrame) this.sendView(this.latestFrame.data);
    this.gemini?.sendNote("[The person's phone is back.]", false);
  }

  /**
   * A phone asks to resume: it has a new connection, so any voice socket still open here is stale
   * (a dropped network often leaves it half-open). Remote sessions only.
   */
  releasePhone(): boolean {
    if (this.state !== "live" || this.row.origin !== "remote") return false;
    if (this.voice && this.voice !== this.compLeg) {
      const old = this.voice;
      this.phoneLost();
      old.close(4005, "replaced by a new connection");
    } else if (!this.voice && !this.phoneAway) this.phoneLost();
    return true;
  }

  private onBinary(leg: Leg, buf: Buffer) {
    if (this.state !== "live" || buf.length < 2) return;
    const tag = buf[0];
    const body = buf.subarray(1);
    const now = Date.now();
    if (tag === BIN.MIC && leg.role !== "computer") {
      // Keep listening while the person uses the mouse or keyboard: only actions wait.
      const pcm = this.micRate === 16000 && this.micChannels === 1 ? body : toMono16k(body, this.micRate, this.micChannels);
      if (!pcm.length) return;
      this.gemini?.sendAudio(pcm);
      if (rms(pcm) > 0.015) this.speech += pcm.length / 32_000;
    } else if (tag === BIN.SCREEN && leg.role !== "voice") {
      this.latestFrame = { mime: "image/jpeg", data: body };
      this.sendView(body);
      if (now - this.lastFrameAt < speedProfile(this.speed, 0).frameMs) return;
      this.lastFrameAt = now;
      this.gemini?.sendFrame(body);
    } else if (tag === BIN.CAMERA && leg.role !== "computer") {
      // Only the person's own side sends a camera. A PC that joined a session started from a
      // phone has nobody in front of its camera who chose to be seen, so its frames are dropped.
      if (now - this.lastCameraAt < 900) return;
      this.lastCameraAt = now;
      this.gemini?.sendFrame(body);
    }
  }

  private onMessage(leg: Leg, m: ClientMsg) {
    switch (m.type) {
      case "ping":
        return leg.send({ type: "pong" });
      case "stop":
        return void this.end("stopped_by_person");
      case "text":
        this.recent.push(`Person (typed): ${m.text}`);
        this.log("you", { text: m.text, typed: true });
        this.screen(m.text);
        return this.gemini?.sendText(m.text);
      case "activity":
        // Push-to-talk marks belong to the side that is heard, and only when it asked for them:
        // Gemini refuses activityStart while it detects speech by itself, which would break the
        // phone's session if someone pressed the hotkey at a joined PC.
        if (leg.role === "computer" || !this.manualActivity) return;
        return this.gemini?.activity(m.state);
      case "ui_tree":
        if (leg.role !== "voice") {
          this.uiTree = { window: m.window, tree: m.tree };
          if (m.window) this.lastWindow = m.window;
        }
        return;
      case "action_result":
        if (this.computer instanceof AppComputer && leg.role !== "voice") this.computer.result(m);
        return;
      case "cancel_action":
        if (this.approvals.has(m.id)) return this.approvals.get(m.id)!(false);
        return this.computer?.cancel(m.id);
      case "approve_action":
        if (leg.role === "computer") return;
        return this.approvals.get(m.id)?.(true);
      case "view":
        if (leg.role === "voice") this.view = m.on && this.row.origin === "remote";
        return;
      case "point": {
        if (leg.role === "computer") return;
        const where = `[The person tapped the screen at x=${Math.round(m.x)}, y=${Math.round(m.y)} (pixels of the latest frame)${m.note ? `: ${m.note}` : ""}. That's what they mean by "this" or "here".]`;
        this.recent.push(where);
        this.log("point", { x: Math.round(m.x), y: Math.round(m.y) });
        this.computer?.overlay("annotate", { shape: "circle", x: m.x - 30, y: m.y - 30, width: 60, height: 60, label: "" });
        return this.gemini?.sendNote(where, false);
      }
      case "paused":
        // The person is using the mouse or keyboard right now (sent per burst of input, cleared
        // shortly after). Listening and video carry on; only actions wait.
        if (leg.role === "voice") return;
        this.paused = m.paused;
        if (this.row.origin === "remote" && this.voice && this.voice !== leg) this.voice.send({ type: "paused", paused: m.paused });
        return;
      case "hello":
        return;
    }
  }

  private flushTranscript() {
    if (this.youBuf.trim()) {
      this.recent.push(`Person: ${this.youBuf.trim()}`);
      this.log("you", { text: this.youBuf.trim() });
    }
    if (this.aiBuf.trim()) {
      this.recent.push(`Assistant: ${this.aiBuf.trim()}`);
      this.log("ai", { text: this.aiBuf.trim() });
    }
    this.youBuf = "";
    this.aiBuf = "";
    if (this.recent.length > 40) this.recent.splice(0, this.recent.length - 40);
  }

  private async onToolCalls(calls: { id: string; name: string; args: Record<string, unknown> }[]) {
    for (const c of calls) {
      if (this.state !== "live") return;
      let response: Record<string, unknown>;
      try {
        response = await this.handleCall(c);
      } catch (e) {
        response = { ok: false, error: (e as Error).message };
      }
      if (this.state !== "live") return;
      this.gemini?.toolResponse([{ id: c.id, name: c.name, response }]);
    }
  }

  /**
   * Moderation (docs/moderation.md): screen what the person just said or typed. Actions wait for
   * the verdict, so a refused request never reaches the PC; the refusal holds until they ask
   * for something else.
   */
  private screen(text: string) {
    this.moderator ??= this.deps.agent?.moderator ?? new Moderator(this.deps.router, this.deps.ctx.log);
    const p: Promise<Verdict> = this.moderator.check(text).then((v) => {
      if (!v.allow && this.modGate === p && this.state === "live") {
        const body = refusal(v);
        this.log("moderation", { category: v.category, reason: v.reason ?? null });
        this.computer?.overlay("show_card", { title: "person.ai can't do that", body });
        if (this.row.origin === "remote" && this.voice && this.voice !== this.compLeg) this.voice.send({ type: "overlay", op: "show_card", args: { title: "person.ai can't do that", body } });
        this.gemini?.sendNote(`[person.ai policy: ${body} Tell the person that in one short sentence and take no action for this request.]`, true);
      }
      return v;
    });
    this.modGate = p;
  }

  private async screened(): Promise<Record<string, unknown> | null> {
    const v = await this.modGate;
    return v && !v.allow ? { ok: false, refused: true, error: refusal(v) } : null;
  }

  private async handleCall(c: { id: string; name: string; args: Record<string, unknown> }): Promise<Record<string, unknown>> {
    const acts = ["hand_off_task", "do_steps", "remember"].includes(c.name) || this.computer?.actions.find((a) => a.name === c.name)?.kind === "act";
    if (acts) {
      const no = await this.screened();
      if (no) return no;
    }
    switch (c.name) {
      case "get_ui_tree": {
        if (!this.uiTree) return { ok: false, error: "No accessibility snapshot yet." };
        const json = JSON.stringify(this.uiTree.tree);
        return { ok: true, window: this.uiTree.window ?? null, tree: json.length > 40_000 ? `${json.slice(0, 40_000)}...(cut)` : json };
      }
      case "hand_off_task":
        return this.handOff(String(c.args.goal ?? ""));
      case "task_status": {
        if (!this.taskId) return { ok: true, task: null };
        const t = await getTask(this.deps.ctx.db, this.taskId);
        return { ok: true, task: t ? { goal: this.taskGoal, status: t.status, summary: t.summary, error: t.error, steps: t.steps } : null };
      }
      case "cancel_task":
        if (!this.taskId || !this.deps.agent) return { ok: false, error: "No task is running." };
        return { ok: this.deps.agent.cancel(this.taskId) };
      case "set_session_rule": {
        const rule = { id: `rule_${randomString(6)}`, when: String(c.args.when ?? "").slice(0, 200), then: String(c.args.then ?? "").slice(0, 300) };
        if (!rule.when || !rule.then) return { ok: false, error: "A rule needs when and then." };
        this.rules.push(rule);
        this.recent.push(`(Session rule set: when ${rule.when}, ${rule.then})`);
        this.broadcast({ type: "rules", rules: this.rules });
        this.log("rule", rule);
        return { ok: true, rules: this.rules.length };
      }
      case "clear_session_rules":
        this.rules = [];
        this.broadcast({ type: "rules", rules: [] });
        this.log("rule_cleared");
        return { ok: true };
      case "end_session":
        setTimeout(() => void this.end("ended_by_ai"), 1500);
        return { ok: true };
      case "remember": {
        const m = await addMemory(this.deps.ctx.db, this.row.account_id, this.row.device_id, String(c.args.fact ?? ""), "talk");
        if (!m) return { ok: false, error: "Say what to remember." };
        this.memories = (await getProfile(this.deps.ctx.db, this.row.device_id)).memories.length;
        this.log("memory", { op: "saved", text: m.text });
        this.broadcast({ type: "memory", op: "saved", text: m.text, count: this.memories });
        return { ok: true, saved: m.text, note: "Saved for every AI on this computer. The person can see or reset memories in Settings." };
      }
      case "forget": {
        const about = String(c.args.about ?? "");
        const n = await forgetMemory(this.deps.ctx.db, this.row.device_id, { match: about });
        this.memories = (await getProfile(this.deps.ctx.db, this.row.device_id)).memories.length;
        this.log("memory", { op: "forgotten", text: about.slice(0, 200), deleted: n });
        if (n) this.broadcast({ type: "memory", op: "forgotten", text: about.slice(0, 200), count: this.memories });
        return { ok: true, deleted: n };
      }
      case "do_steps":
        return this.doSteps(c.id, c.args.steps);
    }
    const computer = this.computer!;
    const decl = computer.actions.find((a) => a.name === c.name);
    if (!decl) return { ok: false, error: `Unknown action ${c.name}.` };
    if (decl.kind === "overlay") {
      computer.overlay(c.name, c.args);
      if (this.row.origin === "remote" && this.voice && this.voice !== this.compLeg) this.voice.send({ type: "overlay", op: c.name, args: c.args });
      if (c.name === "show_card") this.log("card", { title: c.args.title ?? null, body: String(c.args.body ?? "").slice(0, 2000) });
      return { ok: true };
    }
    if (this.paused) return { ok: false, status: "paused", error: "The person is using the mouse or keyboard right now. Wait a moment, then try again if they still want it." };
    if (this.taskId && decl.kind === "act" && !(await this.taskDone())) {
      return { ok: false, error: "A handed-off task is still running on this computer. Ask the person if they want to cancel it first." };
    }
    // Names like send_chat or pai_email count as sends even when the app didn't mark them.
    const enterSends = sendsOnEnter(c.name, c.args, this.lastWindow);
    const risky = decl.risky || RISKY_NAME.test(c.name) || (typeof c.args.effect === "string" && c.args.effect !== "none") || riskyTarget(c.args) || enterSends;
    let tapped = false;
    if (risky) {
      const args = enterSends && (!c.args.effect || c.args.effect === "none") ? { ...c.args, effect: "send", window: this.lastWindow } : c.args;
      this.broadcast({ type: "check", id: c.id, state: "checking", action: describe(c.name, args) });
      const c0 = Date.now();
      const v = await this.check(c.name, args);
      const checkMs = Date.now() - c0;
      this.timings.check.push(checkMs);
      this.broadcast({ type: "check", id: c.id, state: v.approve ? "approved" : "blocked", action: describe(c.name, args), reason: v.reason });
      this.log("check", { action: describe(c.name, args), approve: v.approve, reason: v.reason, ms: checkMs });
      if (!v.approve) return { ok: false, blocked: true, reason: v.reason };
      // Tap approval is on for remote phone sessions; while the phone is away the step waits for it.
      if (this.tapApprove) {
        const w0 = Date.now();
        const ok = await this.askTap(c.id, c.name, args, v.reason);
        this.log("tap", { action: describe(c.name, args), approved: ok, ms: Date.now() - w0 });
        if (!ok) return { ok: false, status: "cancelled", error: "The person didn't approve it on their phone." };
        tapped = true;
      }
    }
    this.acting++;
    let out: Outcome;
    const r0 = Date.now();
    try {
      out = await this.withCountdown(c.id, c.name, c.args, risky, tapped);
    } finally {
      this.acting--;
    }
    // How long the step itself took on the PC (countdowns included), for the replay and speed numbers.
    const runMs = Date.now() - r0;
    if (out.ok && !risky) this.timings.run.push(runMs);
    this.log("action", { name: c.name, summary: describe(c.name, c.args), ok: out.ok, status: out.status, ms: runMs });
    if (out.image) {
      this.gemini?.sendFrame(out.image.data, out.image.mime);
      if (decl.kind !== "capture") {
        this.latestFrame = out.image;
        this.sendView(out.image.data);
      }
    }
    if (computer.kind === "mcp" && decl.kind === "act") void this.mcpScreenshot();
    return { ok: out.ok, status: out.status, ...(out.text ? { result: out.text.slice(0, 6000) } : {}) };
  }

  /** The app counts down itself; through MCP the server waits and the phone/browser can cancel. */
  private async withCountdown(id: string, name: string, args: Record<string, unknown>, risky: boolean, tapped = false): Promise<Outcome> {
    const computer = this.computer!;
    // After a tap on the phone, the MCP path runs at once; the app still counts down for anyone at the PC.
    const secs = risky && !(tapped && computer.kind === "mcp") ? this.countdownS : 0;
    if (!secs) return computer.run(id, name, args, undefined);
    this.counting.add(id);
    try {
      return await this.countdownThenRun(computer, id, name, args, secs);
    } finally {
      this.counting.delete(id);
    }
  }

  private async countdownThenRun(computer: NonNullable<TalkSession["computer"]>, id: string, name: string, args: Record<string, unknown>, secs: number): Promise<Outcome> {
    if (computer.kind === "app") return computer.run(id, name, args, secs);
    let cancelled = false;
    const prev = computer.cancel.bind(computer);
    computer.cancel = (cid: string) => {
      if (cid === id) cancelled = true;
      else prev(cid);
    };
    this.broadcast({ type: "countdown", id, action: describe(name, args), seconds: secs });
    const deadline = Date.now() + secs * 1000;
    while (Date.now() < deadline && !cancelled && !this.paused && this.state === "live") await sleep(100);
    computer.cancel = prev;
    if (cancelled || this.paused) return { ok: false, status: "cancelled", text: "The person stopped it." };
    if (this.state !== "live") return { ok: false, status: "cancelled", text: "The session ended." };
    return computer.run(id, name, args, undefined);
  }

  /** The careful model approves or blocks a send, post, payment or delete. */
  private async check(name: string, args: Record<string, unknown>): Promise<{ approve: boolean; reason: string }> {
    const router = this.deps.router;
    await router.prepare();
    const choices = router.choices("checker").sort((a, b) => Number(b.choice.provider === "anthropic") - Number(a.choice.provider === "anthropic"));
    if (!choices.length) return { approve: false, reason: "No checker is set up, so this step can't be confirmed." };
    this.flushTranscript();
    const parts: Part[] = [
      {
        type: "text",
        text: `What was said recently:\n${this.recent.slice(-14).join("\n") || "(nothing yet)"}\n\nSession rules: ${
          this.rules.map((r) => `when ${r.when}, ${r.then}`).join("; ") || "none"
        }\n\nAction about to run: ${name} ${JSON.stringify(args).slice(0, 2000)}`,
      },
    ];
    if (this.latestFrame) parts.push({ type: "image", mime: this.latestFrame.mime, data: this.latestFrame.data.toString("base64") });
    else parts.push({ type: "text", text: "(No screenshot is available.)" });
    const errors: string[] = [];
    for (const { choice, provider } of choices.slice(0, 3)) {
      try {
        const r = await provider.once({ ...choice, effort: "low" }, TALK_CHECK_SYSTEM, parts, 400, AbortSignal.timeout(25_000));
        const usd = router.cost(choice, r.usage);
        const credits = Math.round(usd * this.cfg.CREDIT_MARKUP * 100 * 10_000) / 10_000;
        await chargeTalkModel(this.deps.ctx.db, this.row, { credits, cost_usd: usd, model: choice.model });
        void checkCreditsLow(this.deps.ctx, this.row.account_id).catch(() => {});
        if (r.refused) {
          errors.push(`${choice.model}: declined`);
          continue;
        }
        const v = parseJson<{ approve?: boolean; reason?: string }>(r.text);
        if (v && typeof v.approve === "boolean") return { approve: v.approve, reason: String(v.reason ?? "").slice(0, 300) || (v.approve ? "Looks right." : "Not approved.") };
        errors.push(`${choice.model}: unreadable answer`);
      } catch (e) {
        errors.push(`${choice.model}: ${(e as Error).message}`);
      }
    }
    this.deps.ctx.log.warn({ talk: this.id, errors }, "talk check failed");
    return { approve: false, reason: "The safety check couldn't run, so this step was not done." };
  }

  private get countdownS(): number {
    return speedProfile(this.speed, this.cfg.TALK_COUNTDOWN_S).countdown;
  }

  /** The PC's screen (JPEG, or PNG on the MCP path) to the phone or browser, at most about twice a second. */
  private sendView(jpeg: Buffer) {
    if (!this.view || !this.voice || this.voice === this.compLeg) return;
    const now = Date.now();
    if (now - this.lastViewAt < 450) return;
    this.lastViewAt = now;
    this.voice.sendBinary(BIN.SCREEN_VIEW, jpeg);
  }

  /** Remote sessions: after the check, a risky step waits for the person's tap on their phone. */
  private askTap(id: string, name: string, args: Record<string, unknown>, reason: string): Promise<boolean> {
    const timeout = TAP_TIMEOUT_S;
    const confirm = { type: "confirm", id, action: describe(name, args), title: plainAction(name, args), effect: String(args.effect ?? "send"), reason, timeout_s: timeout };
    this.confirms.set(id, confirm);
    this.voice?.send(confirm);
    return new Promise((resolve) => {
      const t = setTimeout(() => done(false), timeout * 1000);
      const done = (ok: boolean) => {
        clearTimeout(t);
        this.confirms.delete(id);
        if (!this.approvals.delete(id)) return;
        this.voice?.send({ type: "check", id, state: ok ? "approved" : "blocked", action: describe(name, args), reason: ok ? "You approved it." : "Not approved on the phone." });
        resolve(ok);
      };
      this.approvals.set(id, done);
    });
  }

  /** Several computer actions in a row; stops at the first one that doesn't finish. */
  private async doSteps(id: string, raw: unknown): Promise<Record<string, unknown>> {
    if (!Array.isArray(raw) || !raw.length) return { ok: false, error: "do_steps needs steps." };
    const steps = raw.slice(0, MAX_STEPS);
    const results: Record<string, unknown>[] = [];
    const t0 = Date.now();
    for (let i = 0; i < steps.length; i++) {
      if (this.state !== "live") break;
      const s = (steps[i] ?? {}) as Record<string, unknown>;
      const name = String(s.action ?? "");
      const decl = this.computer?.actions.find((a) => a.name === name);
      if (!decl || name === "do_steps") {
        results.push({ step: i + 1, action: name, ok: false, error: `Unknown action ${name}.` });
        break;
      }
      const args = stepArgs(s);
      const r = await this.handleCall({ id: `${id}.${i + 1}`, name, args });
      results.push({ step: i + 1, action: name, ...r });
      if (!r.ok) break;
      const wait = Math.max(0, Math.min(3000, Number(s.wait_ms ?? 0) || 0));
      if (i < steps.length - 1) await sleep(wait || 120);
    }
    const ok = results.length === steps.length && results.every((r) => r.ok);
    this.log("steps", { count: steps.length, done: results.filter((r) => r.ok).length, ms: Date.now() - t0 });
    return { ok, done: results.filter((r) => r.ok).length, of: steps.length, results, ...(raw.length > MAX_STEPS ? { note: `Only the first ${MAX_STEPS} steps ran.` } : {}) };
  }

  private async taskDone(): Promise<boolean> {
    if (!this.taskId) return true;
    const t = await getTask(this.deps.ctx.db, this.taskId);
    return !t || ["done", "failed", "cancelled"].includes(t.status);
  }

  private async handOff(goal: string): Promise<Record<string, unknown>> {
    const agent = this.deps.agent;
    if (goal.trim().length < 3) return { ok: false, error: "Describe the goal." };
    if (!agent) return { ok: false, error: "The careful assistant isn't available on this server." };
    await agent.router.prepare();
    if (!agent.router.ready) return { ok: false, error: "The careful assistant has no AI models set up yet." };
    if (!(await this.taskDone())) return { ok: false, error: "A task is already running. Check task_status or cancel it." };
    const slot = await taskSlotProblem(this.deps.ctx.db, this.row.account_id, this.row.device_id);
    if (slot) return { ok: false, error: slot };
    if (!(await this.deps.ctx.hub.isOnline(this.row.device_id))) return { ok: false, error: "The computer is offline." };
    const task = await createTask(this.deps.ctx.db, { account_id: this.row.account_id, device_id: this.row.device_id, prompt: goal.slice(0, 4000) });
    this.taskId = task.id;
    this.taskGoal = goal.slice(0, 300);
    void agent.start(task);
    this.log("hand_off", { task_id: task.id, goal: this.taskGoal });
    this.broadcast({ type: "task", task_id: task.id, status: "running", note: this.taskGoal });
    let last = "running";
    this.taskWatch = setInterval(async () => {
      const t = await getTask(this.deps.ctx.db, task.id).catch(() => null);
      if (!t || this.state !== "live") return;
      if (t.status !== last) {
        last = t.status;
        this.broadcast({ type: "task", task_id: t.id, status: t.status, note: t.summary ?? t.error ?? undefined });
      }
      if (["done", "failed", "cancelled"].includes(t.status)) {
        clearInterval(this.taskWatch);
        this.taskWatch = undefined;
        this.log("task_finished", { task_id: t.id, status: t.status });
        this.gemini?.sendNote(
          `[The handed-off task "${this.taskGoal}" ${t.status === "done" ? "is done" : t.status === "cancelled" ? "was cancelled" : "stopped"}. ${
            (t.summary ?? t.error ?? "").slice(0, 600)
          } Tell the person in one or two sentences.]`,
          true,
        );
      }
    }, 2000);
    return { ok: true, task_id: task.id, note: "The careful assistant is on it. Keep talking with the person; you'll be told when it finishes." };
  }

  private async mcpScreenshot() {
    const c = this.computer;
    if (!(c instanceof McpComputer) || !c.screenshotTool || this.state !== "live" || this.acting > 0 || this.paused) return;
    if (this.taskId && !(await this.taskDone())) return;
    if (Date.now() - this.lastFrameAt < 2500) return;
    this.lastFrameAt = Date.now();
    const r = await c.computer.call(c.screenshotTool, {}, 30_000).catch(() => null);
    const img = r ? imagesOf(r.parts)[0] : undefined;
    if (!img || this.state !== "live") return;
    const data = Buffer.from(img.data, "base64");
    this.latestFrame = { mime: img.mime, data };
    this.gemini?.sendFrame(data, img.mime);
    this.sendView(data);
  }

  private freeLeft(): number {
    return Math.max(0, this.cfg.TALK_FREE_MINUTES_PER_MONTH * 60 - this.usedBefore - this.speech);
  }

  /** Saves usage, charges speech past the free minutes, and stops when money or time runs out. */
  private async meter(final = false) {
    const freeAtStart = Math.max(0, this.cfg.TALK_FREE_MINUTES_PER_MONTH * 60 - this.usedBefore);
    const billable = Math.max(0, this.speech - freeAtStart);
    const add = Math.max(0, billable - this.billed);
    const credits = Math.round((add / 60) * this.cfg.TALK_CREDITS_PER_MINUTE * 10_000) / 10_000;
    this.billed += add;
    this.tick++;
    await recordTalkUsage(this.deps.ctx.db, this.row, {
      speech_seconds: Math.round(this.speech * 100) / 100, billed_seconds: Math.round(this.billed * 100) / 100,
      tokens: this.tokens, cost_usd: this.costUsd, credits, ref: `talk:${this.id}:m${this.tick}`, model: this.model,
    }).catch((e) => this.deps.ctx.log.error({ talk: this.id, err: (e as Error).message }, "talk metering failed"));
    if (credits > 0) void checkCreditsLow(this.deps.ctx, this.row.account_id).catch(() => {});
    if (final) return;
    const free = this.freeLeft();
    this.broadcast({ type: "usage", speech_seconds: Math.round(this.speech), credits_used: Math.round(this.billed / 60 * this.cfg.TALK_CREDITS_PER_MINUTE * 100) / 100, free_seconds_left: Math.floor(free) });
    if (free <= 0 && (await creditBalance(this.deps.ctx.db, this.row.account_id)) <= 0) {
      return this.end("out_of_credits", "You're out of free Talk minutes and credits. Add credits to keep talking.");
    }
    if (Date.now() - this.startedAt > this.cfg.TALK_MAX_MINUTES * 60_000) return this.end("time_limit", "Talk sessions end after a while. Start a new one to keep going.");
  }

  async end(reason: string, message?: string): Promise<void> {
    if (this.state === "ended") return;
    const wasLive = this.state === "live";
    this.state = "ended";
    clearTimeout(this.phoneAway);
    this.joinWaiter?.();
    for (const done of this.approvals.values()) done(false);
    clearInterval(this.meterTimer);
    clearInterval(this.shotTimer);
    clearInterval(this.taskWatch);
    this.gemini?.close();
    this.flushTranscript();
    if (wasLive) await this.meter(true);
    await this.computer?.close().catch(() => {});
    const speed = speedSummary(this.timings, this.computer?.kind ?? null, this.speed);
    if (speed) this.log("speed", speed);
    this.log("ended", { reason, ...(message ? { message: message.slice(0, 500) } : {}) });
    if (!["stopped_by_person", "closed", "ended_by_ai", "replaced"].includes(reason)) {
      this.deps.ctx.log.warn({ talk: this.id, reason, message }, "talk session ended");
    }
    await endTalk(this.deps.ctx.db, this.id, reason).catch(() => {});
    for (const l of this.legs()) {
      l.send({ type: "ended", reason, ...(message ? { message } : {}) });
      l.close(1000, reason);
    }
    this.deps.onEnd(this);
  }
}

/**
 * Speed of a session, for the replay and diagnostics: how long plain steps took on the PC
 * (risky steps wait for checks, taps and countdowns, so they are counted apart) and how long
 * the careful checks took.
 */
export function speedSummary(t: { run: number[]; check: number[] }, computer: string | null, speed: string): Record<string, unknown> | null {
  if (!t.run.length && !t.check.length) return null;
  const pct = (xs: number[], p: number) => {
    if (!xs.length) return null;
    const a = [...xs].sort((x, y) => x - y);
    return a[Math.min(a.length - 1, Math.floor((p / 100) * a.length))]!;
  };
  return {
    computer, speed,
    steps: t.run.length, step_median_ms: pct(t.run, 50), step_p90_ms: pct(t.run, 90),
    checks: t.check.length, check_median_ms: pct(t.check, 50),
  };
}

/** 16-bit PCM at any rate and channel count to 16 kHz mono (channel average, linear interpolation). */
export function toMono16k(buf: Buffer, rate: number, channels: number): Buffer {
  const frames = Math.floor(buf.length / (2 * channels));
  if (!frames) return Buffer.alloc(0);
  const mono = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    let sum = 0;
    for (let c = 0; c < channels; c++) sum += buf.readInt16LE((i * channels + c) * 2);
    mono[i] = sum / channels;
  }
  const outLen = Math.floor((frames * 16000) / rate);
  const out = Buffer.alloc(outLen * 2);
  const step = rate / 16000;
  for (let j = 0; j < outLen; j++) {
    const pos = j * step;
    const i0 = Math.floor(pos);
    const i1 = Math.min(frames - 1, i0 + 1);
    const v = mono[i0]! + (mono[i1]! - mono[i0]!) * (pos - i0);
    out.writeInt16LE(Math.max(-32768, Math.min(32767, Math.round(v))), j * 2);
  }
  return out;
}

function riskyTarget(args: Record<string, unknown>): boolean {
  for (const k of ["element", "target", "label", "button_name", "name"]) {
    const v = args[k];
    if (typeof v === "string" && RISKY_TARGET.test(v)) return true;
  }
  return false;
}

const TAP_TIMEOUT_S = 90;

/** Pressing Enter (or Ctrl+Enter) in a chat or mail app sends what's in the box. */
export function sendsOnEnter(name: string, args: Record<string, unknown>, window: string): boolean {
  if (!/key|press/i.test(name)) return false;
  const keys = String(args.keys ?? args.key ?? args.text ?? "").toLowerCase().replace(/\s+/g, "");
  if (!/(^|\+)(enter|return)$/.test(keys) || /shift\+/.test(keys)) return false;
  const where = `${window} ${String(args.window ?? "")} ${String(args.target ?? "")}`;
  return SEND_ON_ENTER.test(where);
}

/** One do_steps entry to an action's arguments. */
export function stepArgs(s: Record<string, unknown>): Record<string, unknown> {
  let extra: Record<string, unknown> = {};
  if (typeof s.args_json === "string" && s.args_json.trim()) {
    try {
      const v = JSON.parse(s.args_json);
      if (v && typeof v === "object" && !Array.isArray(v)) extra = v as Record<string, unknown>;
    } catch {
      /* ignored: the flat fields still apply */
    }
  }
  const out: Record<string, unknown> = { ...extra };
  for (const [k, v] of Object.entries(s)) {
    if (["action", "args_json", "wait_ms"].includes(k) || v === undefined || v === null || v === "") continue;
    out[k] = v;
  }
  return out;
}

/** The step in plain words, for the phone's Approve card. */
export function plainAction(name: string, args: Record<string, unknown>): string {
  const q = (v: unknown) => `"${String(v).slice(0, 160)}"`;
  const where = args.window ? ` in ${String(args.window).slice(0, 80)}` : args.target ? ` on ${String(args.target).slice(0, 80)}` : "";
  switch (name) {
    case "click":
      return args.element ? `Click ${q(args.element)}${where}` : `Click at ${Math.round(Number(args.x))}, ${Math.round(Number(args.y))}${where}`;
    case "press_keys":
      return `Press ${String(args.keys ?? "").replace(/\+/g, " + ")}${where}`;
    case "type_text":
      return `Type ${q(args.text ?? "")}${where}`;
    case "send_chat":
      return `Send ${q(args.text ?? "")}${args.to ? ` to ${String(args.to).slice(0, 80)}` : ""}${args.window ? ` in ${String(args.window).slice(0, 80)}` : ""}`;
    default: {
      const { caption: _c, effect: _e, ...rest } = args;
      const bits = Object.entries(rest).filter(([, v]) => typeof v === "string" || typeof v === "number").map(([k, v]) => `${k} ${q(v)}`).slice(0, 4);
      return `${name.replace(/^(pai|ghost)_/, "").replace(/_/g, " ")}${bits.length ? `: ${bits.join(", ")}` : ""}`;
    }
  }
}

function describe(name: string, args: Record<string, unknown>): string {
  const { caption: _c, ...rest } = args;
  const s = JSON.stringify(rest);
  return `${name} ${s.length > 200 ? `${s.slice(0, 200)}...` : s}`;
}

function parsePrice(json: string): { input: number; output: number } {
  try {
    const p = JSON.parse(json) as { input?: number; output?: number };
    return { input: Number(p.input ?? 3), output: Number(p.output ?? 12) };
  } catch {
    return { input: 3, output: 12 };
  }
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
