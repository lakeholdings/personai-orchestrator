/**
 * Shared state between orchestrator copies: which copy holds each computer's socket,
 * which MCP sessions exist, which copy is waiting for which answer, and a message channel
 * per copy. One process uses LocalBus; several copies share Redis (RedisBus).
 */
import { Redis } from "ioredis";
import type { RelayOut } from "../contracts.js";

export interface SessionInfo {
  session_id: string;
  device_id: string;
  key_id: string;
  account_id: string;
  client_name: string;
}

export type BusMsg =
  /** Deliver a frame to a computer whose socket this copy holds. */
  | { kind: "to_device"; device_id: string; frame: RelayOut }
  /** A computer's answer for a request this copy is waiting on. */
  | { kind: "reply"; session_id: string; rpc_id: string; payload: unknown }
  /** A session ended: fail anything still waiting on it. Sent to every copy. */
  | { kind: "session_closed"; session_id: string; reason: string }
  /** Another copy took over this computer's socket: drop ours. */
  | { kind: "kick"; device_id: string; new_owner: string }
  /** Send a frame to every connected computer, spread over spread_ms. Sent to every copy. */
  | { kind: "broadcast"; frame: RelayOut; spread_ms: number };

export const ALL = "*";

export interface Bus {
  setDeviceOwner(deviceId: string, instance: string, ttlS: number): Promise<void>;
  /** Clears the owner only if it is still `instance` (a newer connection elsewhere wins). */
  clearDeviceOwner(deviceId: string, instance: string): Promise<void>;
  getDeviceOwner(deviceId: string): Promise<string | null>;

  putSession(s: SessionInfo, ttlS: number): Promise<void>;
  getSession(sessionId: string): Promise<SessionInfo | null>;
  touchSession(sessionId: string, ttlS: number): Promise<void>;
  deleteSession(sessionId: string): Promise<SessionInfo | null>;
  sessionsForDevice(deviceId: string): Promise<string[]>;

  putWaiter(sessionId: string, rpcId: string, instance: string, ttlS: number): Promise<void>;
  takeWaiter(sessionId: string, rpcId: string): Promise<string | null>;

  publish(instance: string, msg: BusMsg): Promise<void>;
  subscribe(instance: string, handler: (msg: BusMsg) => void): Promise<void>;
  close(): Promise<void>;
}

// ---------------------------------------------------------------- in-memory (one copy)

interface Expiring<T> {
  v: T;
  until: number;
}

export class LocalBus implements Bus {
  private owners = new Map<string, Expiring<string>>();
  private sessions = new Map<string, Expiring<SessionInfo>>();
  private waiters = new Map<string, Expiring<string>>();
  private handlers = new Map<string, (m: BusMsg) => void>();

  private live<T>(m: Map<string, Expiring<T>>, k: string): T | null {
    const e = m.get(k);
    if (!e) return null;
    if (e.until < Date.now()) {
      m.delete(k);
      return null;
    }
    return e.v;
  }

  async setDeviceOwner(d: string, i: string, ttl: number) {
    this.owners.set(d, { v: i, until: Date.now() + ttl * 1000 });
  }
  async clearDeviceOwner(d: string, i: string) {
    if (this.live(this.owners, d) === i) this.owners.delete(d);
  }
  async getDeviceOwner(d: string) {
    return this.live(this.owners, d);
  }
  async putSession(s: SessionInfo, ttl: number) {
    this.sessions.set(s.session_id, { v: s, until: Date.now() + ttl * 1000 });
  }
  async getSession(id: string) {
    return this.live(this.sessions, id);
  }
  async touchSession(id: string, ttl: number) {
    const s = this.live(this.sessions, id);
    if (s) this.sessions.set(id, { v: s, until: Date.now() + ttl * 1000 });
  }
  async deleteSession(id: string) {
    const s = this.live(this.sessions, id);
    this.sessions.delete(id);
    return s;
  }
  async sessionsForDevice(d: string) {
    return [...this.sessions.keys()].filter((k) => this.live(this.sessions, k)?.device_id === d);
  }
  async putWaiter(s: string, r: string, i: string, ttl: number) {
    this.waiters.set(`${s}\n${r}`, { v: i, until: Date.now() + ttl * 1000 });
  }
  async takeWaiter(s: string, r: string) {
    const k = `${s}\n${r}`;
    const v = this.live(this.waiters, k);
    this.waiters.delete(k);
    return v;
  }
  async publish(instance: string, msg: BusMsg) {
    const targets = instance === ALL ? [...this.handlers.values()] : [this.handlers.get(instance)];
    // Deliver asynchronously, like a real channel.
    for (const h of targets) if (h) queueMicrotask(() => h(msg));
  }
  async subscribe(instance: string, handler: (m: BusMsg) => void) {
    this.handlers.set(instance, handler);
  }
  async close() {
    this.handlers.clear();
  }
}

// ---------------------------------------------------------------- Redis (several copies)

const K = {
  owner: (d: string) => `pai:dev:${d}:owner`,
  session: (s: string) => `pai:ses:${s}`,
  devSessions: (d: string) => `pai:dev:${d}:sessions`,
  waiter: (s: string, r: string) => `pai:wait:${s}:${r}`,
  chan: (i: string) => `pai:bus:${i}`,
  all: "pai:bus:*all",
};

const CLEAR_IF_OWNER = `if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end`;

export class RedisBus implements Bus {
  private sub: Redis;
  constructor(private r: Redis) {
    this.sub = r.duplicate();
  }

  static connect(url: string): RedisBus {
    return new RedisBus(new Redis(url, { maxRetriesPerRequest: 3, enableAutoPipelining: true }));
  }

  async setDeviceOwner(d: string, i: string, ttl: number) {
    await this.r.set(K.owner(d), i, "EX", ttl);
  }
  async clearDeviceOwner(d: string, i: string) {
    await this.r.eval(CLEAR_IF_OWNER, 1, K.owner(d), i);
  }
  async getDeviceOwner(d: string) {
    return this.r.get(K.owner(d));
  }
  async putSession(s: SessionInfo, ttl: number) {
    await this.r
      .multi()
      .set(K.session(s.session_id), JSON.stringify(s), "EX", ttl)
      .sadd(K.devSessions(s.device_id), s.session_id)
      .expire(K.devSessions(s.device_id), 7 * 24 * 3600)
      .exec();
  }
  async getSession(id: string) {
    const v = await this.r.get(K.session(id));
    return v ? (JSON.parse(v) as SessionInfo) : null;
  }
  async touchSession(id: string, ttl: number) {
    await this.r.expire(K.session(id), ttl);
  }
  async deleteSession(id: string) {
    const s = await this.getSession(id);
    await this.r.del(K.session(id));
    if (s) await this.r.srem(K.devSessions(s.device_id), id);
    return s;
  }
  async sessionsForDevice(d: string) {
    const ids = await this.r.smembers(K.devSessions(d));
    if (!ids.length) return [];
    const exists = await Promise.all(ids.map((id) => this.r.exists(K.session(id))));
    const dead = ids.filter((_, i) => !exists[i]);
    if (dead.length) await this.r.srem(K.devSessions(d), ...dead);
    return ids.filter((_, i) => exists[i]);
  }
  async putWaiter(s: string, r: string, i: string, ttl: number) {
    await this.r.set(K.waiter(s, r), i, "EX", ttl);
  }
  async takeWaiter(s: string, r: string) {
    return this.r.getdel(K.waiter(s, r));
  }
  async publish(instance: string, msg: BusMsg) {
    await this.r.publish(instance === ALL ? K.all : K.chan(instance), JSON.stringify(msg));
  }
  async subscribe(instance: string, handler: (m: BusMsg) => void) {
    this.sub.on("message", (_ch: string, raw: string) => {
      try {
        handler(JSON.parse(raw) as BusMsg);
      } catch {
        /* ignore malformed */
      }
    });
    await this.sub.subscribe(K.chan(instance), K.all);
  }
  async close() {
    this.sub.disconnect();
    this.r.disconnect();
  }
}
