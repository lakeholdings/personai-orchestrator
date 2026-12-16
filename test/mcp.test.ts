import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { FakePc, json, linkComputer, mcp, seedAccount, sleep, startHarness, waitFor, type Harness } from "./helpers.js";

let h: Harness;
let user: string;
let deviceToken: string;
let key: string;
let keyId: string;
let pc: FakePc;

const init = { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", clientInfo: { name: "Claude", version: "1.0" }, capabilities: {} } };

beforeAll(async () => {
  h = await startHarness({ env: { RATE_LIMIT_PER_KEY_PER_MIN: "1000" } });
  user = await seedAccount(h, "acct_mcp", 5);
  ({ deviceToken } = await linkComputer(h, user));
  const k = await json(h, "POST", "/v1/device/keys", { name: "Claude" }, deviceToken);
  key = k.body.key;
  keyId = k.body.record.id;
});
afterAll(async () => {
  await pc?.close();
  await h.close();
});
beforeEach(async () => {
  await pc?.close();
  pc = await new FakePc(h.wsBase, deviceToken).connect();
});

describe("MCP gateway", () => {
  it("opens a session, forwards traffic and returns the computer's answers", async () => {
    pc.answer = (_s, msg) => {
      if (msg.method === "initialize") return { jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18", instructions: "briefing", serverInfo: { name: "person.ai" } } };
      if (msg.method === "tools/call") return { jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: `did ${msg.params.name}` }] } };
      return null;
    };
    const r = await mcp(h, key, init);
    expect(r.status).toBe(200);
    expect(r.session).toMatch(/^ses_/);
    expect(r.body.result.instructions).toBe("briefing");

    const open = await pc.next("mcp_open");
    expect(open).toMatchObject({ session_id: r.session, key_id: keyId, client: { name: "Claude", version: "1.0" } });
    expect(open.key_sha256).toMatch(/^[0-9a-f]{64}$/);

    const n = await mcp(h, key, { jsonrpc: "2.0", method: "notifications/initialized" }, r.session!);
    expect(n.status).toBe(202);

    const call = await mcp(h, key, { jsonrpc: "2.0", id: "a-7", method: "tools/call", params: { name: "ghost_click", arguments: {} } }, r.session!, "application/json");
    expect(call.body).toEqual({ jsonrpc: "2.0", id: "a-7", result: { content: [{ type: "text", text: "did ghost_click" }] } });

    // Metered.
    await h.meter.flush();
    const rows = await h.db.query("select kind, tool, outcome from usage_events where key_id = $1 order by id", [keyId]);
    expect(rows.rows).toEqual(
      expect.arrayContaining([
        { kind: "mcp_session", tool: null, outcome: null },
        { kind: "tool_call", tool: "ghost_click", outcome: "ok" },
      ]),
    );
    const k = await json(h, "GET", "/v1/keys", undefined, user);
    expect(k.body.keys.find((x: any) => x.id === keyId).last_used_at).toBeTruthy();
  });

  it("streams long tool calls as SSE with the answer at the end", async () => {
    pc.answer = (_s, msg) => (msg.method === "initialize" ? { jsonrpc: "2.0", id: msg.id, result: {} } : null);
    const s = (await mcp(h, key, init)).session!;
    pc.answer = (sid, msg) => {
      setTimeout(() => pc.send({ type: "mcp_message", session_id: sid, payload: { jsonrpc: "2.0", id: msg.id, result: { content: [], isError: true } } }), 200);
      return null;
    };
    const r = await mcp(h, key, { jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "ghost_type" } }, s, "application/json, text/event-stream");
    expect(r.type).toContain("text/event-stream");
    expect(r.text).toContain('event: message\ndata: {"jsonrpc":"2.0","id":9');
    await h.meter.flush();
    const row = await h.db.query("select outcome from usage_events where tool = 'ghost_type'");
    expect(row.rows[0].outcome).toBe("refused");
  });

  it("refuses missing, unknown and revoked keys with 401", async () => {
    expect((await fetch(`${h.base}/mcp`, { method: "POST", body: "{}" })).status).toBe(401);
    expect((await mcp(h, "pai_" + "x".repeat(40), init)).status).toBe(401);
    const k = await json(h, "POST", "/v1/device/keys", { name: "temp" }, deviceToken);
    pc.answer = (_s, msg) => ({ jsonrpc: "2.0", id: msg.id, result: {} });
    const s = (await mcp(h, k.body.key, init)).session!;
    await json(h, "DELETE", `/v1/keys/${k.body.record.id}`, undefined, user);
    const close = await pc.next("mcp_close");
    expect(close).toMatchObject({ session_id: s, reason: "key_revoked" });
    const r = await mcp(h, k.body.key, { jsonrpc: "2.0", id: 2, method: "tools/list" }, s);
    expect(r.status).toBe(401);
    expect(r.text).toBe("key revoked");
  });

  it("honours allowed_clients", async () => {
    const k = await json(h, "POST", "/v1/device/keys", { name: "muse only", allowed_clients: ["Muse"] }, deviceToken);
    expect((await mcp(h, k.body.key, init)).status).toBe(403);
    pc.answer = (_s, msg) => ({ jsonrpc: "2.0", id: msg.id, result: {} });
    expect((await mcp(h, k.body.key, { ...init, params: { ...init.params, clientInfo: { name: "muse" } } })).status).toBe(200);
  });

  it("answers 404 for an unknown session and 400 for batches", async () => {
    expect((await mcp(h, key, { jsonrpc: "2.0", id: 3, method: "tools/list" }, "ses_nope")).status).toBe(404);
    expect((await mcp(h, key, [init])).status).toBe(400);
  });

  it("rebuilds a session lost in a server restart instead of failing the AI app", async () => {
    const seen: string[] = [];
    pc.answer = (_s, msg) => {
      seen.push(msg.method);
      if (msg.method === "initialize") return { jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18", serverInfo: { name: "person.ai" } } };
      if (msg.method === "tools/list") return { jsonrpc: "2.0", id: msg.id, result: { tools: [] } };
      return null;
    };
    const lost = "ses_" + "A".repeat(20);
    const r = await mcp(h, key, { jsonrpc: "2.0", id: 9, method: "tools/list" }, lost);
    expect(r.status).toBe(200);
    expect(r.session).toBe(lost);
    expect(r.body.result.tools).toEqual([]);
    expect((await pc.next("mcp_open")).session_id).toBe(lost);
    expect(seen.slice(0, 3)).toEqual(["initialize", "notifications/initialized", "tools/list"]);
  });

  it("keeps one session for apps that don't send the session id back", async () => {
    pc.answer = (_s, msg) => ({ jsonrpc: "2.0", id: msg.id, result: { ok: msg.method } });
    const first = await mcp(h, key, init);
    await pc.next("mcp_open");
    const a = await mcp(h, key, { jsonrpc: "2.0", id: 21, method: "tools/list" });
    const b = await mcp(h, key, { jsonrpc: "2.0", id: 22, method: "tools/call", params: { name: "ghost_screenshot", arguments: {} } }, undefined, "application/json");
    expect(a.session).toBe(first.session);
    expect(b.session).toBe(first.session);
    expect(b.body.result).toEqual({ ok: "tools/call" });
    // No second session was opened on the computer.
    await new Promise((r) => setTimeout(r, 100));
    expect(pc.frames.filter((f) => f.type === "mcp_open" && !f.__taken)).toHaveLength(0);
  });

  it("fails waiting requests with -32001 when the computer closes the session", async () => {
    pc.answer = (_s, msg) => (msg.method === "initialize" ? { jsonrpc: "2.0", id: msg.id, result: {} } : null);
    const s = (await mcp(h, key, init)).session!;
    pc.answer = (sid) => {
      setTimeout(() => pc.send({ type: "mcp_close", session_id: sid, reason: "paused" }), 50);
      return null;
    };
    const r = await mcp(h, key, { jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "x" } }, s, "application/json");
    expect(r.body).toEqual({ jsonrpc: "2.0", id: 4, error: { code: -32001, message: "closed by the computer: paused" } });
    // The session is gone afterwards.
    expect((await mcp(h, key, { jsonrpc: "2.0", id: 5, method: "tools/list" }, s)).status).toBe(404);
  });

  it("closes sessions the computer no longer holds after it reconnects", async () => {
    pc.answer = (_s, msg) => ({ jsonrpc: "2.0", id: msg.id, result: {} });
    const keep = (await mcp(h, key, init)).session!;
    const drop = (await mcp(h, key, init)).session!;
    await pc.close();
    pc = await new FakePc(h.wsBase, deviceToken).connect();
    pc.answer = (_s, msg) => ({ jsonrpc: "2.0", id: msg.id, result: { ok: true } });
    pc.send({ type: "sessions_alive", session_ids: [keep] });
    await waitFor(async () => (await mcp(h, key, { jsonrpc: "2.0", id: 6, method: "ping" }, drop)).status === 404);
    expect((await mcp(h, key, { jsonrpc: "2.0", id: 7, method: "ping" }, keep)).body.result).toEqual({ ok: true });
  });

  it("keeps a request waiting through a short drop and delivers the buffered answer", async () => {
    pc.answer = (_s, msg) => (msg.method === "initialize" ? { jsonrpc: "2.0", id: msg.id, result: {} } : null);
    const s = (await mcp(h, key, init)).session!;
    let pending: any = null;
    pc.answer = (_sid, msg) => {
      pending = msg;
      return null;
    };
    const req = mcp(h, key, { jsonrpc: "2.0", id: 8, method: "tools/call", params: { name: "slow" } }, s, "application/json");
    await waitFor(() => pending !== null);
    await pc.close();
    await sleep(100);
    pc = await new FakePc(h.wsBase, deviceToken).connect();
    pc.send({ type: "sessions_alive", session_ids: [s] });
    pc.send({ type: "mcp_message", session_id: s, payload: { jsonrpc: "2.0", id: 8, result: { late: true } } });
    expect((await req).body.result).toEqual({ late: true });
  });

  it("answers 503 when the computer is offline, except pai_jobs from the last list", async () => {
    pc.send({ type: "jobs", jobs: [{ id: "job_1", title: "Render", state: "watching" }] });
    await waitFor(async () => (await h.db.query("select last_jobs from devices where last_jobs is not null")).rowCount === 1);
    await pc.close();
    await waitFor(async () => !(await h.hub.isOnline((await h.db.query("select id from devices where last_jobs is not null")).rows[0].id)));
    expect((await mcp(h, key, init)).status).toBe(503);
    const list = await mcp(h, key, { jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "pai_jobs", arguments: { op: "list" } } });
    expect(list.status).toBe(200);
    const payload = JSON.parse(list.body.result.content[0].text);
    expect(payload).toMatchObject({ computer_offline: true, jobs: [{ id: "job_1" }] });
    const get = await mcp(h, key, { jsonrpc: "2.0", id: 11, method: "tools/call", params: { name: "pai_jobs", arguments: { op: "get", job_id: "nope" } } });
    expect(get.body.result.isError).toBe(true);
    pc = await new FakePc(h.wsBase, deviceToken).connect();
  });

  it("times out with 504 when the computer never answers", async () => {
    pc.answer = (_s, msg) => (msg.method === "initialize" ? { jsonrpc: "2.0", id: msg.id, result: {} } : null);
    const s = (await mcp(h, key, init)).session!;
    pc.answer = () => null;
    const r = await mcp(h, key, { jsonrpc: "2.0", id: 12, method: "tools/list" }, s, "application/json");
    expect(r.status).toBe(504);
  }, 15_000);

  it("ends a session on DELETE and tells the computer", async () => {
    pc.answer = (_s, msg) => ({ jsonrpc: "2.0", id: msg.id, result: {} });
    const s = (await mcp(h, key, init)).session!;
    const del = await fetch(`${h.base}/mcp`, { method: "DELETE", headers: { authorization: `Bearer ${key}`, "mcp-session-id": s } });
    expect(del.status).toBe(204);
    expect((await pc.next("mcp_close")).reason).toBe("client_closed");
  });

  it("records status frames for the website", async () => {
    pc.send({ type: "status", paused: true, user_active: false, sessions: 2, app_version: "0.2.0", privacy_screen: true });
    await waitFor(async () => {
      const d = await json(h, "GET", "/v1/devices", undefined, user);
      return d.body.devices.some((x: any) => x.status?.paused === true && x.online);
    });
    // The reported version replaces the one from linking (automatic updates show up).
    const d = await json(h, "GET", "/v1/devices", undefined, user);
    expect(d.body.devices[0].app_version).toBe("0.2.0");
  });

  it("rate limits a key", async () => {
    const h2 = await startHarness({ db: h.db, env: { RATE_LIMIT_PER_KEY_PER_MIN: "2" } });
    try {
      const codes = [];
      for (let i = 0; i < 3; i++) codes.push((await mcp(h2, key, { jsonrpc: "2.0", id: i, method: "ping" }, "ses_x")).status);
      expect(codes[2]).toBe(429);
    } finally {
      await h2.close();
    }
  });
});

describe("Standing instructions and memory", () => {
  it("the person and the app edit them; outside AIs get them in initialize", async () => {
    const devs = await json(h, "GET", "/v1/devices", undefined, user);
    const id = devs.body.devices[0].id;
    expect((await json(h, "GET", `/v1/devices/${id}/profile`, undefined, user)).body).toMatchObject({ instructions: "", memories: [] });
    expect((await json(h, "PUT", `/v1/devices/${id}/instructions`, { instructions: "Use Outlook, not Gmail." }, user)).status).toBe(200);
    // The app reads and writes its own as "me".
    const m = await json(h, "POST", "/v1/devices/me/memories", { text: "My manager is Dana." }, deviceToken);
    expect(m.status).toBe(201);
    expect((await json(h, "POST", "/v1/devices/me/memories", { text: "my manager is dana." }, deviceToken)).body.memory.id).toBe(m.body.memory.id);
    const p = await json(h, "GET", "/v1/devices/me/profile", undefined, deviceToken);
    expect(p.body).toMatchObject({ instructions: "Use Outlook, not Gmail.", memories: [{ text: "My manager is Dana.", source: "person" }] });
    // Someone else can't.
    const other = await seedAccount(h, "acct_mcp_other", 1);
    expect((await json(h, "GET", `/v1/devices/${id}/profile`, undefined, other)).status).toBe(404);
    expect((await json(h, "GET", `/v1/devices/${id}/profile`)).status).toBe(404);

    pc.answer = (_s, msg) => (msg.method === "initialize" ? { jsonrpc: "2.0", id: msg.id, result: { protocolVersion: "2025-06-18", instructions: "briefing" } } : null);
    const r = await mcp(h, key, init);
    expect(r.body.result.instructions).toMatch(/^briefing\n\nStanding instructions[^]*Use Outlook, not Gmail\.[^]*- My manager is Dana\./);

    expect((await json(h, "DELETE", `/v1/devices/${id}/memories/${m.body.memory.id}`, undefined, user)).status).toBe(200);
    await json(h, "POST", `/v1/devices/${id}/memories`, { text: "Prefers dark mode" }, user);
    expect((await json(h, "DELETE", `/v1/devices/${id}/memories`, undefined, user)).body).toMatchObject({ ok: true, deleted: 1 });
    expect((await json(h, "GET", `/v1/devices/${id}/profile`, undefined, user)).body.memories).toEqual([]);
    await json(h, "PUT", `/v1/devices/${id}/instructions`, { instructions: "" }, user);
  });
});

describe("Phone remote and replay pages", () => {
  it("serve the pages, manifest and icon", async () => {
    for (const [path, type] of [["/remote", "text/html"], ["/replay", "text/html"], ["/remote/manifest.webmanifest", "application/manifest+json"], ["/remote/icon.svg", "image/svg+xml"]]) {
      const r = await fetch(`${h.base}${path}`);
      expect(r.status).toBe(200);
      expect(r.headers.get("content-type")).toContain(type);
    }
  });
});
