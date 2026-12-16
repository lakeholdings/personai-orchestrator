/**
 * Starting a hosted-agent task for a person, shared by every entry point that takes a request in
 * plain words (the website and phone at /v1/tasks, SMS). The same checks run everywhere.
 */
import type { Ctx } from "../context.js";
import type { DeviceRow } from "../store/devices.js";
import type { AgentService } from "./runner.js";
import { createTask, creditBalance, type TaskRow } from "./store.js";

export type StartResult =
  | { ok: true; task: TaskRow; done: Promise<void> }
  | { ok: false; status: number; error: string; message: string };

export async function startTaskFor(ctx: Ctx, agent: AgentService, accountId: string, d: DeviceRow, prompt: string): Promise<StartResult> {
  await agent.router.prepare();
  if (!agent.router.ready) return { ok: false, status: 503, error: "agent_not_ready", message: "The assistant has no AI model keys set up yet." };
  if ((await creditBalance(ctx.db, accountId)) <= 0) return { ok: false, status: 402, error: "out_of_credits", message: "Add credits to run a task." };
  const busy = await ctx.db.query(`select 1 from agent_tasks where device_id = $1 and status in ('queued','running','waiting_for_you') limit 1`, [d.id]);
  if (busy.rows.length) return { ok: false, status: 409, error: "busy", message: "That computer is already running a task. Wait for it or cancel it." };
  if (!(await ctx.hub.isOnline(d.id))) return { ok: false, status: 409, error: "offline", message: "That computer is offline." };
  const task = await createTask(ctx.db, { account_id: accountId, device_id: d.id, prompt });
  return { ok: true, task, done: agent.start(task) };
}
