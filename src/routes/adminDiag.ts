/**
 * Diagnostics for the people building person.ai: recent MCP calls (with refusal reasons),
 * relay connections, hosted-agent tasks and their steps, model errors and pending approvals.
 * `GET /admin/diagnostics` with `Authorization: Bearer <ADMIN_DIAG_TOKEN>`. Off unless the
 * token is set. Names, timings, sizes and reasons only: never screenshots, arguments or keys.
 */
import { talkEvents } from "../talk/store.js";
import type { FastifyInstance } from "fastify";
import { bearer, type Ctx } from "../context.js";
import { diag } from "../diag.js";
import { recent } from "../mcp/recent.js";
import { safeEqualHex, sha256Hex } from "../util/crypto.js";
import type { AgentService } from "../agent/runner.js";
import { CheapInferenceProvider } from "../agent/providers/cheapInference.js";
import { eventsFor, toWireTask, type TaskRow } from "../agent/store.js";
import { routingStatsFor } from "../agent/learning.js";

const startedAt = new Date();

export async function adminDiagRoutes(app: FastifyInstance, ctx: Ctx, agent?: AgentService) {
  const token = ctx.config.ADMIN_DIAG_TOKEN;
  if (!token) return;
  const want = sha256Hex(token);

  /** Adaptive routing: per kind of task, the configured first actor model vs the learned one, with the evidence. */
  app.get("/admin/routing", async (req, reply) => {
    const limited = await ctx.limiter.take(`admindiag:${req.ip}`, 60);
    if (limited) return reply.code(429).send({ error: "rate_limited" });
    const given = bearer(req.headers.authorization);
    if (!given || !safeEqualHex(sha256Hex(given), want)) return reply.code(401).send({ error: "unauthorized" });
    const configured = {
      actor_easy: (agent?.router.choices("actor_easy") ?? []).map((c) => c.choice.model),
      actor: (agent?.router.choices("actor") ?? []).map((c) => c.choice.model),
    };
    return await routingStatsFor(ctx.db, ctx.config).report(configured);
  });

  app.get<{ Querystring: { tasks?: string; calls?: string; usage?: string; hours?: string } }>("/admin/diagnostics", async (req, reply) => {
    const limited = await ctx.limiter.take(`admindiag:${req.ip}`, 60);
    if (limited) return reply.code(429).send({ error: "rate_limited" });
    const given = bearer(req.headers.authorization);
    if (!given || !safeEqualHex(sha256Hex(given), want)) return reply.code(401).send({ error: "unauthorized" });

    const nTasks = Math.min(30, Number(req.query.tasks ?? 8) || 8);
    const nCalls = Math.min(200, Number(req.query.calls ?? 120) || 120);
    const nUsage = Math.min(2000, Number(req.query.usage ?? 300) || 300);
    const hours = Math.min(24 * 14, Number(req.query.hours ?? 24) || 24);

    const keys = await ctx.db.query<{ id: string; name: string; device_id: string }>(`select id, name, device_id from api_keys`);
    const keyInfo = new Map(keys.rows.map((k) => [k.id, k]));
    const devices = await ctx.db.query<{ id: string; name: string; app_version: string | null; last_seen_at: Date | null }>(
      `select id, name, app_version, last_seen_at from devices order by last_seen_at desc nulls last limit 20`,
    );
    const tasks = (await ctx.db.query<TaskRow>(`select * from agent_tasks order by created_at desc limit $1`, [nTasks])).rows;
    const ci = agent?.router.providers.cheapinference;

    return reply.header("cache-control", "no-store").send({
      server: {
        instance: ctx.hub.instance,
        started_at: startedAt.toISOString(),
        commit: process.env.RENDER_GIT_COMMIT ?? null,
        computers_connected: ctx.hub.connectedCount,
        now: new Date().toISOString(),
      },
      devices: await Promise.all(
        devices.rows.map(async (d) => ({
          id: d.id, name: d.name, app_version: d.app_version, last_seen_at: d.last_seen_at?.toISOString() ?? null,
          online: await ctx.hub.isOnline(d.id),
        })),
      ),
      relay: diag.snapshot(),
      mcp_calls: recent.forKeys(null, nCalls).map((c) => ({
        ...c, key_name: keyInfo.get(c.key_id)?.name ?? null, device_id: keyInfo.get(c.key_id)?.device_id ?? null,
      })),
      agent: agent
        ? {
            ready: agent.router.ready,
            models: Object.fromEntries(
              (["classifier", "planner", "actor_easy", "actor", "checker", "summarizer"] as const).map((r) => [r, agent.router.choices(r).map((c) => `${c.choice.provider}:${c.choice.model}`)]),
            ),
            cheapinference: ci instanceof CheapInferenceProvider ? { models: ci.modelIds.length, list_error: ci.lastListError } : null,
          }
        : null,
      tasks: await Promise.all(tasks.map(async (t) => ({ ...toWireTask(t), events: (await eventsFor(ctx.db, t.id)).slice(-150) }))),
      // Kept in the database, so calls from before a restart or redeploy show up here too
      // (mcp_calls above is in memory). Names, outcomes and timings only.
      usage_events: (
        await ctx.db.query<{ at: Date; kind: string; tool: string | null; outcome: string | null; duration_ms: number | null; bytes_in: number; bytes_out: number; client: string | null; reason: string | null; session: string | null; key_id: string | null; device_id: string | null }>(
          `select at, kind, tool, outcome, duration_ms, bytes_in, bytes_out, client, reason, session, key_id, device_id from usage_events
            where at > now() - make_interval(hours => $2::int) order by id desc limit $1`,
          [nUsage, hours],
        ).catch(() => ({ rows: [] }))
      ).rows.map((u) => ({ ...u, at: u.at instanceof Date ? u.at.toISOString() : u.at, key_name: u.key_id ? keyInfo.get(u.key_id)?.name ?? null : null })),
      talk: {
        gemini_key_set: Boolean(ctx.config.GEMINI_API_KEY),
        anthropic_key_set: Boolean(ctx.config.ANTHROPIC_API_KEY),
        model: ctx.config.GEMINI_LIVE_MODEL,
        sessions: await Promise.all(
          (await ctx.db.query<{ id: string }>(`select id from talk_sessions order by started_at desc limit 8`).catch(() => ({ rows: [] as { id: string }[] }))).rows.map(async (r) => ({
            ...(await ctx.db.query(`select id, device_id, origin, computer, model, status, speech_seconds, credits_used, tokens, end_reason, started_at, ended_at from talk_sessions where id = $1`, [r.id])).rows[0],
            events: (await talkEvents(ctx.db, r.id)).slice(-80),
          })),
        ),
      },
      approvals: (
        await ctx.db.query<{ id: string; kind: string; category: string | null; state: string; created_at: Date; client: string | null }>(
          `select id, kind, category, state, created_at, client from approvals order by created_at desc limit 20`,
        ).catch(() => ({ rows: [] }))
      ).rows,
    });
  });
}
