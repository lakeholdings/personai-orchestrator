/**
 * Talk mode (docs/talk-mode.md). Start a live voice + screen session, then open its WebSocket with
 * the one-time ticket (browsers can't send headers on a WebSocket, so the ticket rides in the URL).
 *  - The desktop app starts a session for itself with its device token.
 *  - A phone or browser starts one for any of the account's computers with a user token; the
 *    computer is asked to join, or is driven through MCP if its app can't.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { bearer, type Ctx } from "../context.js";
import { deviceById, deviceByToken } from "../store/devices.js";
import { getAccount } from "../store/accounts.js";
import { checkUserToken } from "../store/userTokens.js";
import { creditBalance } from "../agent/store.js";
import type { TalkService } from "../talk/service.js";
import { getTalk, listTalks, speechSecondsThisMonth, talkEvents, type TalkRow } from "../talk/store.js";

const Start = z.object({ device_id: z.string().min(1).optional() });

type Who = { account_id: string; device_id?: string };

const wire = (t: TalkRow) => ({
  id: t.id,
  device_id: t.device_id,
  origin: t.origin,
  computer: t.computer,
  model: t.model,
  status: t.status,
  speech_seconds: Number(t.speech_seconds),
  credits_used: Number(t.credits_used),
  end_reason: t.end_reason,
  started_at: new Date(t.started_at).toISOString(),
  ended_at: t.ended_at ? new Date(t.ended_at).toISOString() : null,
});

export async function talkRoutes(app: FastifyInstance, ctx: Ctx, talk: TalkService) {
  /** A computer's own token, or a signed-in person's token. */
  const who = async (req: FastifyRequest): Promise<Who | null> => {
    const t = bearer(req.headers.authorization);
    if (!t) return null;
    const u = await checkUserToken(ctx.db, t);
    if (u) return { account_id: u.account_id };
    const d = await deviceByToken(ctx.db, t);
    if (!d) return null;
    const a = await getAccount(ctx.db, d.account_id);
    return a && a.status !== "deleted" ? { account_id: d.account_id, device_id: d.id } : null;
  };
  const auth = async (req: FastifyRequest, reply: FastifyReply) => {
    const w = await who(req);
    if (!w) return reply.code(401).send({ error: "unauthorized", message: "Sign in again." });
    (req as FastifyRequest & { who?: Who }).who = w;
  };
  const whoOf = (req: FastifyRequest) => (req as FastifyRequest & { who?: Who }).who!;

  const allowance = async (accountId: string) => {
    const used = await speechSecondsThisMonth(ctx.db, accountId);
    return {
      free_seconds_left: Math.max(0, Math.floor(ctx.config.TALK_FREE_MINUTES_PER_MONTH * 60 - used)),
      credits: Math.floor((await creditBalance(ctx.db, accountId)) * 100) / 100,
      credits_per_minute: ctx.config.TALK_CREDITS_PER_MINUTE,
    };
  };

  app.register(async (r) => {
    r.addHook("preHandler", auth);

    r.get("/v1/talk", async (req) => ({
      available: talk.available,
      model: ctx.config.GEMINI_LIVE_MODEL,
      countdown_s: ctx.config.TALK_COUNTDOWN_S,
      ...(await allowance(whoOf(req).account_id)),
    }));

    r.post("/v1/talk/sessions", async (req, reply) => {
      const w = whoOf(req);
      const b = Start.safeParse(req.body ?? {});
      if (!b.success) return reply.code(400).send({ error: "bad_request", message: b.error.issues[0]?.message });
      if (!talk.available) return reply.code(503).send({ error: "talk_not_ready", message: "Talk mode isn't set up on this server yet." });
      const limited = await ctx.limiter.take(`talk:${w.account_id}`, 20);
      if (limited) return reply.code(429).send({ error: "rate_limited", message: "Too many sessions started. Wait a minute." });
      let deviceId = w.device_id;
      let origin: "app" | "remote" = "app";
      let appTalkOff = false;
      if (!deviceId) {
        const d = b.data.device_id ? await deviceById(ctx.db, b.data.device_id) : null;
        if (!d || d.account_id !== w.account_id) return reply.code(404).send({ error: "not_found", message: "No such computer." });
        deviceId = d.id;
        origin = "remote";
        if (!(await ctx.hub.isOnline(d.id))) return reply.code(409).send({ error: "offline", message: "That computer is offline." });
        // Apps from 0.1.6 say whether their Talk mode is on; off means the app won't join.
        appTalkOff = d.last_status?.talk === false;
      } else if (b.data.device_id && b.data.device_id !== deviceId) {
        return reply.code(403).send({ error: "forbidden", message: "A computer can only start Talk for itself." });
      }
      const a = await allowance(w.account_id);
      if (a.free_seconds_left <= 0 && a.credits <= 0) {
        return reply.code(402).send({ error: "out_of_credits", message: "You're out of free Talk minutes. Add credits to keep talking." });
      }
      const { session, ticket, computerTicket } = await talk.create({ account_id: w.account_id, device_id: deviceId, origin, appTalkOff });
      if (computerTicket) {
        await ctx.hub.sendToDevice(deviceId, { type: "talk_join", session_id: session.id, ticket: computerTicket, ws_url: talk.wsUrl, origin: "remote" });
      }
      return reply.code(201).send({ session_id: session.id, ticket, ws_url: `${talk.wsUrl}?ticket=${ticket}`, expires_in: 60, origin, ...a });
    });

    r.get<{ Querystring: { limit?: string } }>("/v1/talk/sessions", async (req) => {
      const w = whoOf(req);
      const rows = await listTalks(ctx.db, w.account_id, Math.min(100, Number(req.query.limit ?? 20) || 20));
      return { sessions: rows.filter((t) => !w.device_id || t.device_id === w.device_id).map(wire) };
    });

    /** The text log: what was said and done. Audio and frames are never kept. */
    r.get<{ Params: { id: string }; Querystring: { after?: string } }>("/v1/talk/sessions/:id", async (req, reply) => {
      const w = whoOf(req);
      const t = await getTalk(ctx.db, req.params.id);
      if (!t || t.account_id !== w.account_id || (w.device_id && t.device_id !== w.device_id)) return reply.code(404).send({ error: "not_found" });
      return { session: wire(t), events: await talkEvents(ctx.db, t.id, Number(req.query.after ?? 0) || 0) };
    });

    /** A phone whose connection dropped gets back into its live session (TALK_RESUME_GRACE_S). */
    r.post<{ Params: { id: string } }>("/v1/talk/sessions/:id/resume", async (req, reply) => {
      const w = whoOf(req);
      const s = talk.get(req.params.id);
      if (w.device_id || !s || s.row.account_id !== w.account_id) return reply.code(404).send({ error: "not_found", message: "That session ended. Start again." });
      const ticket = talk.resume(s);
      if (!ticket) return reply.code(409).send({ error: "ended", message: "That session ended. Start again." });
      return { session_id: s.id, ticket, ws_url: `${talk.wsUrl}?ticket=${ticket}` };
    });

    r.post<{ Params: { id: string } }>("/v1/talk/sessions/:id/stop", async (req, reply) => {
      const w = whoOf(req);
      const t = await getTalk(ctx.db, req.params.id);
      if (!t || t.account_id !== w.account_id || (w.device_id && t.device_id !== w.device_id)) return reply.code(404).send({ error: "not_found" });
      await talk.get(t.id)?.end("stopped_by_person");
      return { ok: true };
    });
  });

  app.get<{ Querystring: { ticket?: string } }>(
    "/v1/talk/ws",
    {
      websocket: true,
      preValidation: async (req, reply) => {
        const r = talk.redeem(String(req.query.ticket ?? ""));
        if (!r) return reply.code(401).send({ error: "unauthorized", message: "This Talk link expired. Start again." });
        (req as FastifyRequest & { talk?: typeof r }).talk = r;
      },
    },
    (socket, req) => {
      const r = (req as FastifyRequest & { talk?: NonNullable<ReturnType<TalkService["redeem"]>> }).talk!;
      talk.attach(socket, r.session, r.role);
    },
  );
}
