/** Live Talk sessions held by this server copy, and the one-time tickets that open their sockets. */
import type WebSocket from "ws";
import type { Ctx } from "../context.js";
import type { AgentService } from "../agent/runner.js";
import type { Router } from "../agent/router.js";
import type { Computer } from "../agent/computer.js";
import { randomString } from "../util/crypto.js";
import { createTalk } from "./store.js";
import { TalkSession, type LegRole } from "./session.js";

const TICKET_TTL_MS = 60_000;

export class TalkService {
  private sessions = new Map<string, TalkSession>();
  private tickets = new Map<string, { session_id: string; role: LegRole; exp: number }>();

  constructor(
    private ctx: Ctx,
    readonly router: Router,
    private agent?: AgentService,
    private makeComputer?: (accountId: string, deviceId: string) => Computer,
  ) {}

  get available(): boolean {
    return Boolean(this.ctx.config.GEMINI_API_KEY);
  }

  get liveCount(): number {
    return this.sessions.size;
  }

  get wsUrl(): string {
    return `${this.ctx.config.PUBLIC_API_URL.replace(/^http/, "ws").replace(/\/$/, "")}/v1/talk/ws`;
  }

  /** Starts a session for a computer; any session it already had ends. */
  /** `appTalkOff`: the PC said its Talk mode is off, so its app won't join a phone's session. */
  async create(p: { account_id: string; device_id: string; origin: "app" | "remote"; appTalkOff?: boolean }): Promise<{ session: TalkSession; ticket: string; computerTicket?: string }> {
    for (const s of this.sessions.values()) if (s.row.device_id === p.device_id) await s.end("replaced", "A new Talk session started for this computer.");
    const row = await createTalk(this.ctx.db, { account_id: p.account_id, device_id: p.device_id, origin: p.origin, model: this.ctx.config.GEMINI_LIVE_MODEL });
    const session = new TalkSession(
      { ctx: this.ctx, router: this.router, agent: this.agent, makeComputer: this.makeComputer, onEnd: (s) => this.sessions.delete(s.id) },
      row,
    );
    this.sessions.set(session.id, session);
    // Nobody connected: drop it.
    setTimeout(() => {
      if (session.state === "waiting") void session.end("never_connected");
    }, TICKET_TTL_MS + 5000).unref?.();
    const ticket = this.issue(session.id, p.origin === "app" ? "both" : "voice");
    // A PC whose Talk mode is off would turn the join down: go straight to the MCP path.
    if (p.origin === "remote" && p.appTalkOff) session.noAppJoin();
    const computerTicket = p.origin === "remote" && !p.appTalkOff ? this.issue(session.id, "computer") : undefined;
    return { session, ticket, computerTicket };
  }

  private issue(sessionId: string, role: LegRole): string {
    const t = `tkt_${randomString(40)}`;
    this.tickets.set(t, { session_id: sessionId, role, exp: Date.now() + TICKET_TTL_MS });
    for (const [k, v] of this.tickets) if (v.exp < Date.now()) this.tickets.delete(k);
    return t;
  }

  /** A new voice ticket for a phone that lost its connection to a live session, or null. */
  resume(session: TalkSession): string | null {
    if (!session.releasePhone()) return null;
    return this.issue(session.id, "voice");
  }

  /** Uses up a ticket. */
  redeem(ticket: string): { session: TalkSession; role: LegRole } | null {
    const t = this.tickets.get(ticket);
    if (!t) return null;
    this.tickets.delete(ticket);
    if (t.exp < Date.now()) return null;
    const session = this.sessions.get(t.session_id);
    return session && session.state !== "ended" ? { session, role: t.role } : null;
  }

  attach(ws: WebSocket, session: TalkSession, role: LegRole) {
    session.attach(ws, role);
  }

  get(id: string) {
    return this.sessions.get(id);
  }

  async stopAll(reason: string) {
    await Promise.all([...this.sessions.values()].map((s) => s.end(reason)));
  }
}
