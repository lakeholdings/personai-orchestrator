import { randomUUID } from "node:crypto";
import WebSocket, { WebSocketServer } from "ws";
import type { FastifyInstance } from "fastify";
import { loadConfig, type Config } from "../src/config.js";
import { openDb, migrate, type Db } from "../src/db/pool.js";
import { LocalBus, type Bus } from "../src/relay/bus.js";
import { RelayHub } from "../src/relay/hub.js";
import { Meter } from "../src/metering/meter.js";
import { MemoryRateLimiter, type RateLimiter } from "../src/metering/rateLimit.js";
import { NoReplitClient } from "../src/replit/client.js";
import { buildApp } from "../src/server.js";
import type { SmsService } from "../src/sms/service.js";
import type { SmsSender } from "../src/sms/sendblue.js";
import type { AgentService } from "../src/agent/runner.js";
import type { TalkService } from "../src/talk/service.js";
import type { Ctx } from "../src/context.js";
import { signHeaders } from "../src/util/signing.js";
import pino from "pino";

export const DB_URL = process.env.TEST_DATABASE_URL ?? "postgres://pai:pai@localhost:5432/pai_test";
export const REDIS_URL = process.env.TEST_REDIS_URL ?? "redis://localhost:6379/15";
export const SECRET = "test-secret-replit-to-orch-0123456789abcdef";

export async function freshDb(): Promise<Db> {
  const db = await openDb(DB_URL);
  await db.query("drop schema if exists public cascade; create schema public;");
  await migrate(db);
  return db;
}

export interface Harness {
  app: FastifyInstance;
  db: Db;
  hub: RelayHub;
  meter: Meter;
  replit: NoReplitClient;
  base: string;
  wsBase: string;
  config: Config;
  agent: AgentService;
  talk: TalkService;
  sms: SmsService;
  close(): Promise<void>;
}

export async function startHarness(opts: { db?: Db; bus?: Bus; limiter?: RateLimiter; env?: Record<string, string>; instance?: string; agent?: (ctx: Ctx) => AgentService; smsSender?: SmsSender } = {}): Promise<Harness> {
  const db = opts.db ?? (await freshDb());
  const config = loadConfig({
    NODE_ENV: "test",
    DATABASE_URL: DB_URL,
    INTERNAL_SECRET_REPLIT_TO_ORCH: SECRET,
    MCP_REPLY_TIMEOUT_S: "5",
    INSTANCE_ID: opts.instance ?? `test_${randomUUID().slice(0, 8)}`,
    ...opts.env,
  });
  const log = pino({ level: "silent" });
  const bus = opts.bus ?? new LocalBus();
  const hub = new RelayHub(db, bus, config.INSTANCE_ID, log);
  const meter = new Meter(db, log, 500, 50);
  const replit = new NoReplitClient();
  const { app, agent, talk, sms } = await buildApp({ config, db, hub, meter, limiter: opts.limiter ?? new MemoryRateLimiter(), replit }, { agent: opts.agent, smsSender: opts.smsSender });
  await hub.start();
  meter.start();
  await app.listen({ port: 0, host: "127.0.0.1" });
  const addr = app.server.address() as { port: number };
  const base = `http://127.0.0.1:${addr.port}`;
  return {
    app, db, hub, meter, replit, base, wsBase: `ws://127.0.0.1:${addr.port}`, config, agent, talk, sms,
    async close() {
      await app.close();
      await hub.stop();
      await meter.stop();
      if (!opts.db) await db.end();
    },
  };
}

/** Signed internal API call, as Replit would make it. */
export async function internal(h: Harness, method: string, path: string, body?: unknown, extra: Record<string, string> = {}) {
  const raw = body === undefined ? "" : JSON.stringify(body);
  const res = await fetch(h.base + path, {
    method,
    headers: {
      ...(raw ? { "content-type": "application/json" } : {}),
      "x-pai-idempotency-key": randomUUID(),
      ...signHeaders(SECRET, method, path, raw),
      ...extra,
    },
    body: raw || undefined,
  });
  const text = await res.text();
  return { status: res.status, body: text ? JSON.parse(text) : null, headers: res.headers };
}

export async function json(h: Harness, method: string, path: string, body?: unknown, token?: string) {
  const res = await fetch(h.base + path, {
    method,
    headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let parsed: any = text;
  try {
    parsed = text ? JSON.parse(text) : null;
  } catch {
    /* plain text */
  }
  return { status: res.status, body: parsed, headers: res.headers };
}

export const ACCOUNT = "acct_test1";

/** Creates an account with an active plan and returns a user token for it. */
export async function seedAccount(h: Harness, id = ACCOUNT, computers = 2): Promise<string> {
  expectOk(await internal(h, "PUT", `/internal/v1/accounts/${id}`, { email: `${id}@example.com`, display_name: "Test Person", stripe_customer_id: "cus_1" }));
  expectOk(
    await internal(h, "PUT", `/internal/v1/accounts/${id}/entitlements`, {
      source_event_at: new Date().toISOString(), plan: "personal_monthly", status: "active",
      current_period_end: new Date(Date.now() + 30 * 86400_000).toISOString(), computers_allowed: computers,
    }),
  );
  const t = await internal(h, "POST", "/internal/v1/user-tokens", { account_id: id, session_id: `sess_${id}` });
  expectOk(t);
  return t.body.token as string;
}

function expectOk(r: { status: number; body: unknown }) {
  if (r.status >= 300) throw new Error(`expected 2xx, got ${r.status}: ${JSON.stringify(r.body)}`);
}

/** Links a computer through the real flow and returns its device token and id. */
export async function linkComputer(h: Harness, userToken: string, name = "Office PC") {
  const start = await json(h, "POST", "/v1/devices/link/start", { device_name: "DESKTOP-1", os: "windows", os_version: "Windows_NT", app_version: "0.1.0" });
  const approve = await json(h, "POST", `/v1/link/${start.body.user_code}/approve`, { name }, userToken);
  if (approve.status !== 200) throw new Error(`approve failed: ${approve.status} ${JSON.stringify(approve.body)}`);
  const poll = await json(h, "POST", "/v1/devices/link/poll", { poll_token: start.body.poll_token });
  if (poll.body.status !== "linked") throw new Error(`poll: ${JSON.stringify(poll.body)}`);
  return { deviceId: poll.body.device_id as string, deviceToken: poll.body.device_token as string };
}

/** A pretend desktop app: dials the relay and answers MCP traffic with a handler. */
export class FakePc {
  ws!: WebSocket;
  frames: any[] = [];
  private listeners: ((f: any) => void)[] = [];
  answer: (sessionId: string, msg: any) => any | null = (_s, msg) => ({ jsonrpc: "2.0", id: msg.id, result: { echo: msg.method } });

  constructor(private url: string, private token: string) {}

  async connect(path = "/device"): Promise<this> {
    this.ws = new WebSocket(this.url + path, { headers: { authorization: `Bearer ${this.token}` } });
    this.ws.on("message", (d) => {
      const f = JSON.parse(d.toString());
      this.frames.push(f);
      if (f.type === "mcp_message") {
        const out = this.answer(f.session_id, f.payload);
        if (out) this.send({ type: "mcp_message", session_id: f.session_id, payload: out });
      }
      for (const l of this.listeners) l(f);
    });
    await new Promise<void>((resolve, reject) => {
      this.ws.once("error", reject);
      this.ws.once("unexpected-response", (_req, res) => reject(new Error(`relay answered ${res.statusCode}`)));
      this.next("hello").then(() => resolve(), reject);
    });
    return this;
  }

  send(f: unknown) {
    this.ws.send(JSON.stringify(f));
  }

  next(type: string, timeoutMs = 3000): Promise<any> {
    const seen = this.frames.find((f) => f.type === type && !f.__taken);
    if (seen) {
      seen.__taken = true;
      return Promise.resolve(seen);
    }
    return new Promise((resolve, reject) => {
      // A wait that timed out stops listening, so it can't take a later frame from the next wait.
      const t = setTimeout(() => {
        this.listeners = this.listeners.filter((x) => x !== l);
        reject(new Error(`no ${type} frame`));
      }, timeoutMs);
      const l = (f: any) => {
        if (f.type === type && !f.__taken) {
          f.__taken = true;
          clearTimeout(t);
          this.listeners = this.listeners.filter((x) => x !== l);
          resolve(f);
        }
      };
      this.listeners.push(l);
    });
  }

  async close() {
    if (this.ws.readyState === WebSocket.OPEN) {
      const closed = new Promise((r) => this.ws.once("close", r));
      this.ws.close();
      await closed;
    }
  }
}

export async function mcp(h: Harness, key: string, msg: unknown, session?: string, accept = "application/json, text/event-stream") {
  const res = await fetch(`${h.base}/mcp`, {
    method: "POST",
    headers: {
      authorization: `Bearer ${key}`,
      "content-type": "application/json",
      accept,
      ...(session ? { "mcp-session-id": session } : {}),
    },
    body: JSON.stringify(msg),
  });
  const text = await res.text();
  let body: any = text;
  try {
    body = text ? JSON.parse(text) : null;
  } catch {
    /* text */
  }
  return { status: res.status, body, text, session: res.headers.get("mcp-session-id"), type: res.headers.get("content-type") };
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function waitFor(fn: () => Promise<boolean> | boolean, timeoutMs = 3000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    if (await fn()) return;
    await sleep(25);
  }
  throw new Error("condition not met in time");
}

/** Stands in for Gemini Live: records what the server sends and lets a test push messages back. */
export class FakeLive {
  wss!: WebSocketServer;
  url = "";
  setups: any[] = [];
  received: any[] = [];
  sockets: WebSocket[] = [];
  async start() {
    this.wss = new WebSocketServer({ port: 0, host: "127.0.0.1" });
    await new Promise((r) => this.wss.once("listening", r));
    this.url = `ws://127.0.0.1:${(this.wss.address() as { port: number }).port}/live`;
    this.wss.on("connection", (ws, req) => {
      if (!/key=gem-test/.test(req.url ?? "")) return ws.close(1008, "bad key");
      this.sockets.push(ws);
      ws.on("message", (d) => {
        const m = JSON.parse(d.toString());
        if (m.setup) {
          this.setups.push(m.setup);
          ws.send(JSON.stringify({ setupComplete: {} }));
          ws.send(JSON.stringify({ sessionResumptionUpdate: { newHandle: `h${this.setups.length}`, resumable: true } }));
        } else this.received.push(m);
      });
    });
  }
  get ws() {
    return this.sockets[this.sockets.length - 1]!;
  }
  push(m: unknown) {
    this.ws.send(JSON.stringify(m));
  }
  toolCall(id: string, name: string, args: Record<string, unknown>) {
    this.push({ toolCall: { functionCalls: [{ id, name, args }] } });
  }
  async response(id: string): Promise<any> {
    let r: any;
    await waitFor(async () => {
      r = this.received.flatMap((m) => m.toolResponse?.functionResponses ?? []).find((f: any) => f.id === id);
      return !!r;
    }, 8000);
    return r.response;
  }
}
