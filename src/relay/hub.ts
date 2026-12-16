/**
 * The relay hub: holds this copy's computer sockets, routes MCP traffic to them, and
 * routes their answers back to whichever copy is waiting (see bus.ts).
 */
import type { WebSocket } from "ws";
import type { FastifyBaseLogger } from "fastify";
import type { Db } from "../db/pool.js";
import { RelayIn, type RelayOut } from "../contracts.js";
import { nowIso } from "../util/crypto.js";
import { recordJobs, recordStatus, touchDevice, type DeviceRow } from "../store/devices.js";
import { ALL, type Bus, type BusMsg, type SessionInfo } from "./bus.js";

const OWNER_TTL_S = 60;
const OWNER_REFRESH_MS = 20_000;
const PING_EVERY_MS = 25_000;
/** An MCP session lives this long after its last use. */
export const SESSION_TTL_S = 24 * 3600;

export type Reply =
  | { kind: "reply"; payload: unknown }
  | { kind: "closed"; reason: string }
  | { kind: "timeout" };

interface Local {
  ws: WebSocket;
  device: DeviceRow;
  alive: boolean;
}

interface Waiter {
  resolve: (r: Reply) => void;
  timer: NodeJS.Timeout;
}

export interface HubEvents {
  /** The PC sent news for the owner's phone (a long job ended, etc). */
  onJobEvent?(device: DeviceRow, event: unknown): void;
}

export class RelayHub {
  private locals = new Map<string, Local>();
  private waiters = new Map<string, Waiter>();
  /** Sessions ended on purpose lately, so the gateway doesn't rebuild them (id -> time). */
  private closed = new Map<string, number>();

  /** True if the session was ended on purpose (not just lost in a restart) in the last day. */
  wasClosed(sessionId: string): boolean {
    const t = this.closed.get(sessionId);
    return t !== undefined && Date.now() - t < 86_400_000;
  }

  private noteClosed(sessionId: string) {
    this.closed.set(sessionId, Date.now());
    if (this.closed.size > 10_000) {
      for (const [k, t] of this.closed) if (Date.now() - t > 86_400_000 || this.closed.size > 8_000) this.closed.delete(k);
    }
  }
  private timers: NodeJS.Timeout[] = [];

  constructor(
    private db: Db,
    private bus: Bus,
    readonly instance: string,
    private log: FastifyBaseLogger,
    private events: HubEvents = {},
  ) {}

  async start(): Promise<void> {
    await this.bus.subscribe(this.instance, (m) => void this.onBus(m));
    this.timers.push(
      setInterval(() => void this.refreshOwnership(), OWNER_REFRESH_MS).unref(),
      setInterval(() => this.pingAll(), PING_EVERY_MS).unref(),
    );
  }

  async stop(): Promise<void> {
    for (const t of this.timers) clearInterval(t);
    for (const [id, l] of this.locals) {
      // 1012 = service restart: the app reconnects, possibly to another copy.
      l.ws.close(1012, "restarting");
      await this.bus.clearDeviceOwner(id, this.instance).catch(() => {});
    }
    this.locals.clear();
    for (const w of this.waiters.values()) {
      clearTimeout(w.timer);
      w.resolve({ kind: "closed", reason: "relay_restarting" });
    }
    this.waiters.clear();
  }

  get connectedCount(): number {
    return this.locals.size;
  }

  async isOnline(deviceId: string): Promise<boolean> {
    return this.locals.has(deviceId) || (await this.bus.getDeviceOwner(deviceId)) !== null;
  }

  // ---------------------------------------------------------------- computer sockets

  async attach(ws: WebSocket, device: DeviceRow): Promise<void> {
    const id = device.id;
    const previous = this.locals.get(id);
    if (previous) previous.ws.close(4001, "replaced by a newer connection");
    const otherOwner = await this.bus.getDeviceOwner(id);
    if (otherOwner && otherOwner !== this.instance) {
      await this.bus.publish(otherOwner, { kind: "kick", device_id: id, new_owner: this.instance });
    }
    const local: Local = { ws, device, alive: true };
    this.locals.set(id, local);
    await this.bus.setDeviceOwner(id, this.instance, OWNER_TTL_S);
    void touchDevice(this.db, id).catch(() => {});

    ws.on("pong", () => (local.alive = true));
    ws.on("message", (data, isBinary) => {
      if (isBinary) return;
      local.alive = true;
      void this.onDeviceFrame(device, data.toString()).catch((e) =>
        this.log.warn({ err: e, device_id: id }, "relay frame handling failed"),
      );
    });
    ws.on("close", () => {
      if (this.locals.get(id) === local) {
        this.locals.delete(id);
        void this.bus.clearDeviceOwner(id, this.instance).catch(() => {});
        this.log.info({ device_id: id }, "computer disconnected");
      }
      // Waiters are left alone: the computer keeps sessions for 10 minutes and sends buffered
      // answers after it reconnects; each waiter still ends at its own timeout.
    });
    ws.on("error", () => {});
    this.sendLocal(id, { type: "hello", device_id: id, server_time: nowIso() });
    this.log.info({ device_id: id }, "computer connected");
  }

  private sendLocal(deviceId: string, frame: RelayOut): boolean {
    const l = this.locals.get(deviceId);
    if (!l || l.ws.readyState !== l.ws.OPEN) return false;
    l.ws.send(JSON.stringify(frame));
    return true;
  }

  /** Sends a frame to a computer wherever its socket is. False if it isn't connected. */
  async sendToDevice(deviceId: string, frame: RelayOut): Promise<boolean> {
    if (this.sendLocal(deviceId, frame)) return true;
    const owner = await this.bus.getDeviceOwner(deviceId);
    if (!owner || owner === this.instance) return false;
    await this.bus.publish(owner, { kind: "to_device", device_id: deviceId, frame });
    return true;
  }

  private async onDeviceFrame(device: DeviceRow, raw: string): Promise<void> {
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      return;
    }
    const parsed = RelayIn.safeParse(json);
    if (!parsed.success) return; // unknown or newer frame type
    const f = parsed.data;
    switch (f.type) {
      case "mcp_message":
        await this.onDeviceMessage(device, f.session_id, f.payload);
        break;
      case "mcp_close":
        await this.endSession(f.session_id, f.reason ?? "closed_by_computer", { tellDevice: false, deviceId: device.id });
        break;
      case "sessions_alive": {
        const alive = new Set(f.session_ids);
        for (const sid of await this.bus.sessionsForDevice(device.id)) {
          if (!alive.has(sid)) await this.endSession(sid, "computer_restarted", { tellDevice: false, deviceId: device.id });
        }
        break;
      }
      case "status":
        await recordStatus(this.db, device.id, {
          paused: f.paused, user_active: f.user_active, sessions: f.sessions,
          app_version: f.app_version, privacy_screen: f.privacy_screen, talk: f.talk, at: nowIso(),
        });
        break;
      case "jobs":
        await recordJobs(this.db, device.id, f.jobs);
        if (f.event) this.events.onJobEvent?.(device, f.event);
        break;
      case "ping":
        this.sendLocal(device.id, { type: "pong" });
        break;
      case "pong":
        break;
    }
  }

  private async onDeviceMessage(device: DeviceRow, sessionId: string, payload: unknown): Promise<void> {
    const s = await this.bus.getSession(sessionId);
    if (!s || s.device_id !== device.id) return; // not this computer's session
    const id = (payload as { id?: unknown } | null)?.id;
    const isResponse = payload && typeof payload === "object" && id !== undefined && id !== null &&
      !("method" in (payload as object));
    if (!isResponse) return; // server-initiated requests/notifications need a client stream (not offered yet)
    const rpcId = JSON.stringify(id);
    if (this.resolveLocal(sessionId, rpcId, { kind: "reply", payload })) {
      await this.bus.takeWaiter(sessionId, rpcId);
      return;
    }
    const waitingCopy = await this.bus.takeWaiter(sessionId, rpcId);
    if (waitingCopy) await this.bus.publish(waitingCopy, { kind: "reply", session_id: sessionId, rpc_id: rpcId, payload });
  }

  // ---------------------------------------------------------------- MCP sessions

  async openSession(s: SessionInfo, client: { name: string; version?: string | null; ip?: string | null; user_agent?: string | null }, keySha256: string): Promise<boolean> {
    await this.bus.putSession(s, SESSION_TTL_S);
    return this.sendToDevice(s.device_id, {
      type: "mcp_open", session_id: s.session_id, key_id: s.key_id, key_sha256: keySha256, client,
    });
  }

  getSession(id: string): Promise<SessionInfo | null> {
    return this.bus.getSession(id);
  }

  sessionsForDevice(deviceId: string): Promise<string[]> {
    return this.bus.sessionsForDevice(deviceId);
  }

  /**
   * Forwards one JSON-RPC request to the computer and waits for the answer with the same id.
   * The waiter is registered before sending, so an instant answer can't be missed.
   */
  async request(s: SessionInfo, payload: { id: unknown }, timeoutMs: number): Promise<Reply> {
    const rpcId = JSON.stringify(payload.id);
    const key = `${s.session_id}\n${rpcId}`;
    const reply = new Promise<Reply>((resolve) => {
      const timer = setTimeout(() => {
        this.waiters.delete(key);
        void this.bus.takeWaiter(s.session_id, rpcId);
        resolve({ kind: "timeout" });
      }, timeoutMs);
      timer.unref();
      this.waiters.get(key)?.resolve({ kind: "closed", reason: "duplicate_request_id" });
      this.waiters.set(key, { resolve, timer });
    });
    await this.bus.putWaiter(s.session_id, rpcId, this.instance, Math.ceil(timeoutMs / 1000) + 5);
    await this.bus.touchSession(s.session_id, SESSION_TTL_S);
    const sent = await this.sendToDevice(s.device_id, { type: "mcp_message", session_id: s.session_id, payload });
    if (!sent) {
      this.resolveLocal(s.session_id, rpcId, { kind: "closed", reason: "computer_offline" });
    }
    return reply;
  }

  /** Forwards a notification (no answer expected). */
  async notify(s: SessionInfo, payload: unknown): Promise<boolean> {
    await this.bus.touchSession(s.session_id, SESSION_TTL_S);
    return this.sendToDevice(s.device_id, { type: "mcp_message", session_id: s.session_id, payload });
  }

  /** Ends a session everywhere: waiting requests fail with -32001. */
  async endSession(sessionId: string, reason: string, opts: { tellDevice: boolean; deviceId?: string }): Promise<void> {
    const s = await this.bus.deleteSession(sessionId);
    if (opts.tellDevice && s) {
      await this.sendToDevice(s.device_id, { type: "mcp_close", session_id: sessionId, reason });
    }
    await this.bus.publish(ALL, { kind: "session_closed", session_id: sessionId, reason });
  }

  private resolveLocal(sessionId: string, rpcId: string, r: Reply): boolean {
    const key = `${sessionId}\n${rpcId}`;
    const w = this.waiters.get(key);
    if (!w) return false;
    clearTimeout(w.timer);
    this.waiters.delete(key);
    w.resolve(r);
    return true;
  }

  /**
   * Sends a frame to every connected computer on every copy, each at a random moment within
   * spreadMs, so thousands of PCs don't all call back at once (used for "a new version is out").
   */
  async broadcast(frame: RelayOut, spreadMs = 60_000): Promise<void> {
    await this.bus.publish(ALL, { kind: "broadcast", frame, spread_ms: spreadMs });
  }

  private async onBus(m: BusMsg): Promise<void> {
    switch (m.kind) {
      case "broadcast":
        for (const id of this.locals.keys()) {
          const delay = m.spread_ms > 0 ? Math.floor(Math.random() * m.spread_ms) : 0;
          if (delay === 0) this.sendLocal(id, m.frame);
          else setTimeout(() => this.sendLocal(id, m.frame), delay).unref();
        }
        break;
      case "to_device":
        this.sendLocal(m.device_id, m.frame);
        break;
      case "reply":
        this.resolveLocal(m.session_id, m.rpc_id, { kind: "reply", payload: m.payload });
        break;
      case "session_closed":
        this.noteClosed(m.session_id);
        for (const key of [...this.waiters.keys()]) {
          if (key.startsWith(`${m.session_id}\n`)) {
            this.resolveLocal(m.session_id, key.slice(m.session_id.length + 1), { kind: "closed", reason: m.reason });
          }
        }
        break;
      case "kick":
        if (m.new_owner !== this.instance) {
          const l = this.locals.get(m.device_id);
          if (l) {
            this.locals.delete(m.device_id);
            l.ws.close(4001, "replaced by a newer connection");
          }
        }
        break;
    }
  }

  private async refreshOwnership(): Promise<void> {
    for (const id of this.locals.keys()) {
      await this.bus.setDeviceOwner(id, this.instance, OWNER_TTL_S).catch(() => {});
    }
  }

  private pingAll(): void {
    for (const [id, l] of this.locals) {
      if (!l.alive) {
        // No pong or frame for a whole interval: the connection is dead.
        l.ws.terminate();
        this.locals.delete(id);
        void this.bus.clearDeviceOwner(id, this.instance).catch(() => {});
        continue;
      }
      l.alive = false;
      try {
        l.ws.ping();
      } catch {
        /* closed */
      }
    }
  }
}
