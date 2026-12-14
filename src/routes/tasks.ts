/**
 * Tasks for the hosted agent (signed-in person, user token): ask the assistant to do something on
 * one of your computers, watch it step by step, cancel it, see your credit balance.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { bearer, type Ctx } from "../context.js";
import { deviceById } from "../store/devices.js";
import { checkUserToken } from "../store/userTokens.js";
import type { AgentService } from "../agent/runner.js";
import { addEvent, createTask, creditBalance, eventsFor, getTask, listTasks, toWireTask, updateTask } from "../agent/store.js";

const NewTask = z.object({
  device_id: z.string().min(1),
  prompt: z.string().trim().min(3).max(4000),
});

export async function taskRoutes(app: FastifyInstance, ctx: Ctx, agent: AgentService) {
  const auth = async (req: FastifyRequest, reply: FastifyReply) => {
    const t = bearer(req.headers.authorization);
    const u = t ? await checkUserToken(ctx.db, t) : null;
    if (!u) return reply.code(401).send({ error: "unauthorized", message: "Sign in again." });
    req.user = u;
  };

  app.register(async (r) => {
    r.addHook("preHandler", auth);

    r.get("/v1/credits", async (req) => ({ balance: Math.floor((await creditBalance(ctx.db, req.user!.account_id)) * 100) / 100 }));

    r.get("/v1/agent", async () => (await agent.router.prepare(), {
      ready: agent.router.ready,
      roles: Object.fromEntries(
        (["classifier", "planner", "actor_easy", "actor", "checker", "summarizer"] as const).map((role) => [role, agent.router.choices(role).map((c) => c.choice.model)]),
      ),
    }));

    r.post("/v1/tasks", async (req, reply) => {
      const b = NewTask.safeParse(req.body);
      if (!b.success) return reply.code(400).send({ error: "bad_request", message: b.error.issues[0]?.message });
      const d = await deviceById(ctx.db, b.data.device_id);
      if (!d || d.account_id !== req.user!.account_id) return reply.code(404).send({ error: "not_found", message: "No such computer." });
      await agent.router.prepare();
      if (!agent.router.ready) {
        return reply.code(503).send({ error: "agent_not_ready", message: "The assistant has no AI model keys set up yet." });
      }
      if ((await creditBalance(ctx.db, req.user!.account_id)) <= 0) {
        return reply.code(402).send({ error: "out_of_credits", message: "Add credits to run a task." });
      }
      const busy = await ctx.db.query(
        `select 1 from agent_tasks where device_id = $1 and status in ('queued','running','waiting_for_you') limit 1`, [d.id],
      );
      if (busy.rows.length) return reply.code(409).send({ error: "busy", message: "That computer is already running a task. Wait for it or cancel it." });
      if (!(await ctx.hub.isOnline(d.id))) return reply.code(409).send({ error: "offline", message: "That computer is offline." });
      const task = await createTask(ctx.db, { account_id: req.user!.account_id, device_id: d.id, prompt: b.data.prompt });
      void agent.start(task);
      return reply.code(202).send(toWireTask(task));
    });

    r.get<{ Querystring: { limit?: string } }>("/v1/tasks", async (req) => ({
      tasks: (await listTasks(ctx.db, req.user!.account_id, Math.min(100, Number(req.query.limit ?? 30) || 30))).map(toWireTask),
    }));

    r.get<{ Params: { id: string }; Querystring: { after?: string } }>("/v1/tasks/:id", async (req, reply) => {
      const t = await getTask(ctx.db, req.params.id);
      if (!t || t.account_id !== req.user!.account_id) return reply.code(404).send({ error: "not_found" });
      return { task: toWireTask(t), events: await eventsFor(ctx.db, t.id, Number(req.query.after ?? 0) || 0) };
    });

    r.post<{ Params: { id: string } }>("/v1/tasks/:id/cancel", async (req, reply) => {
      const t = await getTask(ctx.db, req.params.id);
      if (!t || t.account_id !== req.user!.account_id) return reply.code(404).send({ error: "not_found" });
      if (!["queued", "running", "waiting_for_you"].includes(t.status)) return { task: toWireTask(t) };
      if (!agent.cancel(t.id)) {
        // Not running on this copy (e.g. after a restart): just close it.
        await updateTask(ctx.db, t.id, { status: "cancelled", error: "Cancelled by the person.", finished: true });
        await addEvent(ctx.db, t.id, "finished", { status: "cancelled" });
      }
      return { task: toWireTask((await getTask(ctx.db, t.id))!) };
    });
  });
}
