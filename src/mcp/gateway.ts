/**
 * The public MCP endpoint AI services call (api-contracts.md §4): MCP Streamable HTTP,
 * one JSON-RPC message per POST, `Authorization: Bearer pai_…`. Every call is checked,
 * rate limited and metered here, then relayed to the computer, which checks it again.
 */
import { chargeMcpAction } from "../billing.js";
import { refusal, type Moderator } from "../moderation/policy.js";
import { recent } from "./recent.js";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { bearer, type Ctx } from "../context.js";
import { getAccount } from "../store/accounts.js";
import { deviceById } from "../store/devices.js";
import { checkKey, noteKeyUse, type KeyAuth } from "../store/keys.js";
import { newId } from "../util/crypto.js";
import type { SessionInfo } from "../relay/bus.js";
import type { UsageEvent } from "../metering/meter.js";
import { getProfile, profileText } from "../store/profiles.js";

type Rpc = { jsonrpc?: string; id?: string | number | null; method?: string; params?: Record<string, unknown> };

const SSE_HEARTBEAT_MS = 15_000;

const rpcError = (id: unknown, code: number, message: string) => ({ jsonrpc: "2.0", id: id ?? null, error: { code, message } });

export async function mcpRoutes(app: FastifyInstance, ctx: Ctx, moderator?: Moderator) {
  app.get("/mcp", async (_req, reply) => reply.code(405).header("allow", "POST, DELETE").send("Use POST for MCP requests."));

  app.delete("/mcp", async (req, reply) => {
    const key = await authKey(ctx, req, reply);
    if (!key) return reply;
    const sid = req.headers["mcp-session-id"];
    if (typeof sid !== "string") return reply.code(400).send("Mcp-Session-Id is required");
    const s = await ctx.hub.getSession(sid);
    if (!s || s.key_id !== key.key_id) return reply.code(404).send("unknown session");
    await ctx.hub.endSession(sid, "client_closed", { tellDevice: true });
    return reply.code(204).send();
  });

  app.post("/mcp", { bodyLimit: 32 * 1024 * 1024 }, async (req, reply) => {
    const started = Date.now();
    const key = await authKey(ctx, req, reply);
    if (!key) return reply;

    const wait = await ctx.limiter.take(`key:${key.key_id}`, ctx.config.RATE_LIMIT_PER_KEY_PER_MIN);
    if (wait) recent.add({ key_id: key.key_id, method: "rate_limited", status: 429, ms: 0 });
    if (wait) return reply.code(429).header("retry-after", wait).send(rpcError(null, -32000, "Too many requests for this key. Slow down."));

    const account = await getAccount(ctx.db, key.account_id);
    if (!account || account.status !== "active") {
      return reply.code(403).send(rpcError(null, -32000, "This person.ai account is not active."));
    }

    const msg = req.body as Rpc | unknown[] | null;
    if (!msg || typeof msg !== "object" || Array.isArray(msg)) {
      return reply.code(400).send(rpcError(null, -32600, "Send one JSON-RPC message per request (no batches)."));
    }
    const rpc = msg as Rpc;
    const isRequest = rpc.id !== undefined && rpc.id !== null && typeof rpc.method === "string";
    const isInit = rpc.method === "initialize";
    const clientName = String((rpc.params?.clientInfo as { name?: unknown } | undefined)?.name ?? "unknown").slice(0, 100);
    const bytesIn = req.rawBody ? Buffer.byteLength(req.rawBody) : 0;
    const usage = (e: Partial<UsageEvent>, extra?: { reason?: string | null }) => {
      ctx.meter.record({
        account_id: key.account_id, device_id: key.device_id, key_id: key.key_id, kind: "mcp_request",
        client: session?.client_name ?? clientName, reason: extra?.reason ?? null, session: sessionKind, ...e,
      });
      recent.add({
        key_id: key.key_id, method: rpc.method === "tools/call" ? `tools/call ${String(rpc.params?.name ?? "")}` : String(rpc.method ?? "?"),
        outcome: e.outcome ?? null, ms: e.duration_ms ?? Date.now() - started, bytes_out: e.bytes_out ?? 0, client: session?.client_name ?? clientName,
        sse: useSseFlag, reason: extra?.reason ?? null, session: sessionKind,
      });
    };
    let useSseFlag = false;
    let sessionKind: string = "new";

    // ---- which session
    let session: SessionInfo | null = null;
    let sessionRestored = false;
    const sidHeader = req.headers["mcp-session-id"];
    if (typeof sidHeader === "string" && !isInit) {
      session = await ctx.hub.getSession(sidHeader);
      if (session && session.key_id !== key.key_id) {
        return reply.code(404).send(rpcError(rpc.id, -32001, "Session not found. Start a new session with initialize."));
      }
      if (!session) {
        // The session was lost (server restart or redeploy). Many AI apps don't start over on a
        // 404, so the session is rebuilt under the same id: it only ever belonged to this key.
        if (!/^ses_[A-Za-z0-9]{10,40}$/.test(sidHeader) || ctx.hub.wasClosed(sidHeader)) {
          return reply.code(404).send(rpcError(rpc.id, -32001, "Session not found. Start a new session with initialize."));
        }
        if (!(await ctx.hub.isOnline(key.device_id))) {
          // Falls through to the offline answer below.
        } else {
          const restored = await restoreSession(ctx, req, key, sidHeader, clientName);
          if (!restored) return reply.code(404).send(rpcError(rpc.id, -32001, "Session not found. Start a new session with initialize."));
          session = restored;
          sessionRestored = true;
          recent.add({ key_id: key.key_id, method: "session_restored", status: 200, ms: Date.now() - started, client: clientName });
        }
      }
    }

    if (!session && key.allowed_clients.length && !key.allowed_clients.some((c) => c.toLowerCase() === clientName.toLowerCase())) {
      return reply.code(403).send(rpcError(rpc.id, -32000, `This key only works in: ${key.allowed_clients.join(", ")}.`));
    }

    // ---- computer offline
    if (!(await ctx.hub.isOnline(key.device_id))) {
      const offline = await offlineAnswer(ctx, key.device_id, rpc);
      usage({ tool: toolName(rpc), outcome: "offline", bytes_in: bytesIn, duration_ms: Date.now() - started });
      if (offline) {
        return reply.header("mcp-session-id", session?.session_id ?? (typeof sidHeader === "string" ? sidHeader : "ses_offline")).send(offline);
      }
      return reply.code(503).send("computer is offline");
    }

    // Some AI apps don't send Mcp-Session-Id back. Opening a new session on the computer for each
    // of their calls is slow and loses its window anchor, so a call without the header (other than
    // initialize) continues the key's latest live session.
    let sessKind: "existing" | "implicit" | "new" = session ? "existing" : "new";
    if (!session && !isInit && typeof sidHeader !== "string") {
      const last = lastSessionByKey.get(key.key_id);
      const s = last ? await ctx.hub.getSession(last) : null;
      if (s && s.key_id === key.key_id) {
        session = s;
        sessKind = "implicit";
      }
    }

    // ---- open a new session
    if (!session) {
      session = { session_id: newId("ses", 20), device_id: key.device_id, key_id: key.key_id, account_id: key.account_id, client_name: clientName };
      const ip = req.ip ?? "";
      await ctx.hub.openSession(
        session,
        { name: clientName, version: (rpc.params?.clientInfo as { version?: string } | undefined)?.version ?? null, ip, user_agent: req.headers["user-agent"] ?? null },
        key.sha256,
      );
      const isNewClient = await noteKeyUse(ctx.db, key.key_id, clientName, ip);
      if (isNewClient) {
        void ctx.replit
          .sendEvents([{ id: newId("evt"), type: "new_ai_client", account_id: key.account_id, at: new Date().toISOString(), data: { key_id: key.key_id, device_id: key.device_id, client: clientName } }])
          .catch(() => {});
      }
      ctx.meter.record({ account_id: key.account_id, device_id: key.device_id, key_id: key.key_id, kind: "mcp_session", client: clientName });
    } else {
      void ctx.db.query("update api_keys set last_used_at = now() where id = $1", [key.key_id]).catch(() => {});
    }
    reply.header("mcp-session-id", session.session_id);
    lastSessionByKey.set(key.key_id, session.session_id);
    if (lastSessionByKey.size > 20_000) lastSessionByKey.delete(lastSessionByKey.keys().next().value!);
    sessionKind = sessionRestored ? "restored" : sessKind;

    // ---- notifications and responses: fire and forget
    if (!isRequest) {
      await ctx.hub.notify(session, rpc);
      recent.add({ key_id: key.key_id, method: String(rpc.method ?? "reply"), status: 202, ms: Date.now() - started, client: session.client_name });
      return reply.code(202).send();
    }

    // An outside AI starting a task says in words what it will do: that is screened like any
    // other plain-language request. Its raw clicks and keys are not (docs/moderation.md).
    const started_ = taskStartText(rpc);
    if (moderator && started_) {
      const v = await moderator.check(started_);
      if (!v.allow) {
        usage({ tool: "pai_task", outcome: "refused", bytes_in: bytesIn, duration_ms: Date.now() - started }, { reason: `moderation:${v.category}` });
        recent.add({ key_id: key.key_id, method: "tools/call pai_task (refused)", status: 200, ms: Date.now() - started, client: session.client_name });
        return reply.send({ jsonrpc: "2.0", id: rpc.id, result: { content: [{ type: "text", text: refusal(v) }], isError: true } });
      }
    }

    // MCP billing: free actions first, then credits (outside AIs only; our own agent doesn't come through here).
    if (rpc.method === "tools/call") {
      const paid = await chargeMcpAction(ctx, key.account_id);
      if (!paid.ok) {
        usage({ tool: toolName(rpc), outcome: "refused", duration_ms: Date.now() - started }, { reason: "out_of_credits" });
        return reply.code(402).send(rpcError(rpc.id, -32002, paid.message));
      }
    }

    const useSse = rpc.method === "tools/call" && acceptsSse(req);
    useSseFlag = useSse;
    if (useSse) return streamReply(ctx, req, reply, session, rpc, started, bytesIn, usage);

    const r = await ctx.hub.request(session, rpc as { id: unknown }, ctx.config.MCP_REPLY_TIMEOUT_S * 1000);
    if (isInit && r.kind === "reply") await addStandingInstructions(ctx, key.device_id, r.payload);
    return finish(reply, rpc, r, started, bytesIn, usage);
  });
}

/** Outside AIs get the person's standing instructions and memory for this computer too. */
async function addStandingInstructions(ctx: Ctx, deviceId: string, payload: unknown): Promise<void> {
  const result = (payload as { result?: { instructions?: unknown } } | null)?.result;
  if (!result || typeof result !== "object") return;
  const standing = profileText(await getProfile(ctx.db, deviceId).catch(() => ({ instructions: "", memories: [], updated_at: null })));
  if (!standing) return;
  const own = typeof result.instructions === "string" ? result.instructions : "";
  result.instructions = `${own}\n\n${standing}`.trim();
}

/** Rebuilds a lost session under its old id: opens it on the computer and re-runs the handshake. */
async function restoreSession(ctx: Ctx, req: FastifyRequest, key: KeyAuth, sessionId: string, clientName: string): Promise<SessionInfo | null> {
  const s: SessionInfo = { session_id: sessionId, device_id: key.device_id, key_id: key.key_id, account_id: key.account_id, client_name: clientName };
  const opened = await ctx.hub.openSession(
    s, { name: clientName, version: null, ip: req.ip ?? "", user_agent: req.headers["user-agent"] ?? null }, key.sha256,
  );
  if (!opened) return null;
  const init = await ctx.hub.request(s, {
    jsonrpc: "2.0", id: `pai-restore-${Date.now()}`, method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: clientName, version: "restored" } },
  } as { id: unknown }, 30_000);
  if (init.kind !== "reply") return null;
  await ctx.hub.notify(s, { jsonrpc: "2.0", method: "notifications/initialized" });
  return s;
}

/** The latest session each key used (this server copy), for apps that don't send Mcp-Session-Id. */
const lastSessionByKey = new Map<string, string>();

/** 401 challenge that points AI apps at the sign-in metadata (MCP authorization, RFC 9728). */
const challenge = (ctx: Ctx) =>
  `Bearer realm="person.ai", resource_metadata="${ctx.config.PUBLIC_API_URL.replace(/\/$/, "")}/.well-known/oauth-protected-resource"`;

async function authKey(ctx: Ctx, req: FastifyRequest, reply: FastifyReply): Promise<KeyAuth | null> {
  const presented = bearer(req.headers.authorization);
  if (!presented) {
    reply.code(401).header("www-authenticate", challenge(ctx)).send("missing key");
    return null;
  }
  const c = await checkKey(ctx.db, presented);
  if (!c.ok) {
    reply.code(401).header("www-authenticate", challenge(ctx)).send(c.reason === "unknown" ? "unknown key" : `key ${c.reason}`);
    return null;
  }
  return c.key;
}

const toolName = (rpc: Rpc) => (rpc.method === "tools/call" ? String(rpc.params?.name ?? "") : rpc.method ?? null);

function acceptsSse(req: FastifyRequest): boolean {
  const a = String(req.headers.accept ?? "");
  return a.includes("text/event-stream");
}

function outcomeOf(payload: unknown): UsageEvent["outcome"] {
  const p = payload as { error?: unknown; result?: { isError?: boolean } } | null;
  if (p?.error) return "error";
  if (p?.result?.isError) return "refused";
  return "ok";
}

/**
 * Why a call failed, for diagnostics: the refusal code the computer puts in its message
 * ("(reason: busy)") or the JSON-RPC error message. Never the screen contents or arguments.
 */
export function failureReason(r: Awaited<ReturnType<Ctx["hub"]["request"]>>): string | null {
  if (r.kind === "timeout") return "timeout";
  if (r.kind === "closed") return `closed: ${r.reason}`;
  const p = r.payload as { error?: { message?: string; code?: number }; result?: { isError?: boolean; content?: { type: string; text?: string }[] } } | null;
  if (p?.error) return `rpc ${p.error.code ?? ""} ${String(p.error.message ?? "").slice(0, 160)}`.trim();
  if (!p?.result?.isError) return null;
  const text = (p.result.content ?? []).flatMap((c) => (c.type === "text" && c.text ? [c.text] : [])).join(" ");
  const code = /\(reason: ([a-z0-9_]+)\)/i.exec(text)?.[1];
  if (code) return code;
  // person.ai's own refusals start with "person.ai:"; keep their first sentence only.
  const own = /^person\.ai: ([^.\n]{0,160})/.exec(text)?.[1];
  return own ? own : "tool error";
}

function meterReply(
  rpc: Rpc, r: Awaited<ReturnType<Ctx["hub"]["request"]>>, started: number, bytesIn: number, bytesOut: number,
  usage: (e: Partial<UsageEvent>, extra?: { reason?: string | null }) => void,
) {
  const outcome: UsageEvent["outcome"] = r.kind === "reply" ? outcomeOf(r.payload) : r.kind === "timeout" ? "timeout" : "closed";
  usage({
    kind: rpc.method === "tools/call" ? "tool_call" : "mcp_request",
    tool: toolName(rpc), outcome, bytes_in: bytesIn, bytes_out: bytesOut, duration_ms: Date.now() - started,
  }, { reason: failureReason(r) });
}

function finish(
  reply: FastifyReply, rpc: Rpc, r: Awaited<ReturnType<Ctx["hub"]["request"]>>, started: number, bytesIn: number,
  usage: (e: Partial<UsageEvent>, extra?: { reason?: string | null }) => void,
) {
  if (r.kind === "reply") {
    const body = JSON.stringify(r.payload);
    meterReply(rpc, r, started, bytesIn, Buffer.byteLength(body), usage);
    return reply.header("content-type", "application/json").send(body);
  }
  meterReply(rpc, r, started, bytesIn, 0, usage);
  if (r.kind === "timeout") return reply.code(504).send("the computer did not answer");
  if (r.reason === "computer_offline") return reply.code(503).send("computer is offline");
  return reply.send(rpcError(rpc.id, -32001, `closed by the computer: ${r.reason}`));
}

/** Answers over SSE with heartbeats, so long tool calls survive proxies that cut idle HTTP. */
async function streamReply(
  ctx: Ctx, req: FastifyRequest, reply: FastifyReply, session: SessionInfo, rpc: Rpc, started: number, bytesIn: number,
  usage: (e: Partial<UsageEvent>, extra?: { reason?: string | null }) => void,
) {
  reply.hijack();
  const res = reply.raw;
  res.writeHead(200, {
    "content-type": "text/event-stream",
    "cache-control": "no-cache, no-transform",
    "x-accel-buffering": "no",
    connection: "keep-alive",
    "mcp-session-id": session.session_id,
  });
  res.write(": person.ai\n\n");
  const beat = setInterval(() => res.write(": keep-alive\n\n"), SSE_HEARTBEAT_MS);
  req.raw.on("close", () => clearInterval(beat));
  try {
    const r = await ctx.hub.request(session, rpc as { id: unknown }, ctx.config.MCP_REPLY_TIMEOUT_S * 1000);
    const payload =
      r.kind === "reply" ? r.payload
      : r.kind === "timeout" ? rpcError(rpc.id, -32001, "the computer did not answer in time")
      : rpcError(rpc.id, -32001, r.reason === "computer_offline" ? "computer is offline" : `closed by the computer: ${r.reason}`);
    const body = JSON.stringify(payload);
    meterReply(rpc, r, started, bytesIn, Buffer.byteLength(body), usage);
    res.write(`event: message\ndata: ${body}\n\n`);
  } finally {
    clearInterval(beat);
    res.end();
  }
}

/**
 * While the computer is offline, `pai_jobs` list and get are answered from the last list it
 * sent (api-contracts.md §11). Everything else gets a 503.
 */
async function offlineAnswer(ctx: Ctx, deviceId: string, rpc: Rpc): Promise<unknown | null> {
  if (rpc.method !== "tools/call" || rpc.params?.name !== "pai_jobs") return null;
  const d = await deviceById(ctx.db, deviceId);
  if (!d) return null;
  const args = (rpc.params?.arguments ?? {}) as { op?: string; job_id?: string };
  const jobs = (d.last_jobs?.jobs ?? []) as { id?: string }[];
  const asOf = d.jobs_as_of?.toISOString() ?? null;
  const note =
    "The computer is offline, so this is the last status it sent. If it is still on, it keeps watching; news reaches the owner when it reconnects.";
  const text = (t: string, isError = false) => ({
    jsonrpc: "2.0", id: rpc.id ?? null, result: { content: [{ type: "text", text: t }], ...(isError ? { isError: true } : {}) },
  });
  switch (args.op) {
    case "list":
      return text(JSON.stringify({ jobs, computer_offline: true, as_of: asOf, note }));
    case "get": {
      const j = jobs.find((x) => x.id === args.job_id);
      if (!j) return text("person.ai: The computer is offline, and the last list it sent has no job with that job_id.", true);
      return text(JSON.stringify({ job: j, computer_offline: true, as_of: asOf, note }));
    }
    default:
      return text("person.ai: The computer is offline. Until it's back, only op=list and op=get work (from the last status it sent).", true);
  }
}

/** The words of an outside AI's pai_task start (title and plan), or null for any other call. */
export function taskStartText(rpc: Rpc): string | null {
  if (rpc.method !== "tools/call" || rpc.params?.name !== "pai_task") return null;
  const a = (rpc.params?.arguments ?? {}) as { op?: unknown; title?: unknown; plan?: unknown };
  if ((a.op ?? "status") !== "start") return null;
  const plan = Array.isArray(a.plan) ? a.plan.filter((x) => typeof x === "string").join("; ") : "";
  const text = [typeof a.title === "string" ? a.title : "", plan].filter(Boolean).join(": ");
  return text.trim() || null;
}
