/** Tasks, their event log, and the credit ledger. */
import type { Db } from "../db/pool.js";
import { newId } from "../util/crypto.js";

export type TaskStatus = "queued" | "running" | "waiting_for_you" | "done" | "failed" | "cancelled";

export interface TaskRow {
  id: string;
  account_id: string;
  device_id: string;
  prompt: string;
  status: TaskStatus;
  plan: unknown;
  summary: string | null;
  error: string | null;
  credits_used: string;
  steps: number;
  pc_task_id: string | null;
  created_at: Date;
  updated_at: Date;
  finished_at: Date | null;
}

const iso = (d: Date | string | null) => (d == null ? null : new Date(d).toISOString());

export const toWireTask = (t: TaskRow) => ({
  id: t.id,
  device_id: t.device_id,
  prompt: t.prompt,
  status: t.status,
  plan: t.plan,
  summary: t.summary,
  error: t.error,
  credits_used: Number(t.credits_used),
  steps: t.steps,
  created_at: iso(t.created_at),
  updated_at: iso(t.updated_at),
  finished_at: iso(t.finished_at),
});

export async function createTask(db: Db, p: { account_id: string; device_id: string; prompt: string }): Promise<TaskRow> {
  const r = await db.query<TaskRow>(
    `insert into agent_tasks (id, account_id, device_id, prompt, status) values ($1,$2,$3,$4,'queued') returning *`,
    [newId("tsk", 16), p.account_id, p.device_id, p.prompt],
  );
  return r.rows[0]!;
}

export async function getTask(db: Db, id: string): Promise<TaskRow | null> {
  return (await db.query<TaskRow>(`select * from agent_tasks where id = $1`, [id])).rows[0] ?? null;
}

export async function listTasks(db: Db, accountId: string, limit = 30): Promise<TaskRow[]> {
  return (await db.query<TaskRow>(`select * from agent_tasks where account_id = $1 order by created_at desc limit $2`, [accountId, limit])).rows;
}

export async function updateTask(
  db: Db,
  id: string,
  p: Partial<Pick<TaskRow, "status" | "summary" | "error" | "steps" | "pc_task_id">> & { plan?: unknown; finished?: boolean },
): Promise<void> {
  const sets: string[] = ["updated_at = now()"];
  const vals: unknown[] = [id];
  for (const k of ["status", "summary", "error", "steps", "pc_task_id"] as const) {
    if (p[k] !== undefined) {
      vals.push(p[k]);
      sets.push(`${k} = $${vals.length}`);
    }
  }
  if (p.plan !== undefined) {
    vals.push(JSON.stringify(p.plan));
    sets.push(`plan = $${vals.length}::jsonb`);
  }
  if (p.finished) sets.push("finished_at = now()");
  await db.query(`update agent_tasks set ${sets.join(", ")} where id = $1`, vals);
}

export async function addEvent(db: Db, taskId: string, kind: string, data: Record<string, unknown> = {}): Promise<void> {
  await db.query(`insert into agent_task_events (task_id, kind, data) values ($1,$2,$3::jsonb)`, [taskId, kind, JSON.stringify(data)]);
}

export async function eventsFor(db: Db, taskId: string, afterId = 0) {
  const r = await db.query<{ id: string; at: Date; kind: string; data: Record<string, unknown> }>(
    `select id, at, kind, data from agent_task_events where task_id = $1 and id > $2 order by id limit 500`,
    [taskId, afterId],
  );
  return r.rows.map((e) => ({ id: Number(e.id), at: iso(e.at), kind: e.kind, data: e.data }));
}

/** Tasks left running by a previous copy of the server can't continue: mark them failed. */
export async function failOrphans(db: Db): Promise<number> {
  const r = await db.query(
    `update agent_tasks set status = 'failed', error = 'The server restarted during this task.', updated_at = now(), finished_at = now()
      where status in ('queued','running','waiting_for_you')`,
  );
  return r.rowCount ?? 0;
}

// ---- credits

export async function creditBalance(db: Db, accountId: string): Promise<number> {
  const r = await db.query<{ b: string | null }>(`select sum(credits) as b from credit_ledger where account_id = $1`, [accountId]);
  return Number(r.rows[0]?.b ?? 0);
}

/** Adds credits once per (kind, ref): repeating a grant with the same ref does nothing. */
export async function grantCredits(
  db: Db,
  accountId: string,
  credits: number,
  kind: "grant" | "purchase" | "refund" | "adjustment",
  ref: string,
): Promise<boolean> {
  const r = await db.query(
    `insert into credit_ledger (account_id, credits, kind, ref) values ($1,$2,$3,$4) on conflict (account_id, kind, ref) do nothing`,
    [accountId, credits, kind, ref],
  );
  return (r.rowCount ?? 0) > 0;
}

/** Charges one model call to the task. */
export async function chargeModelUse(
  db: Db,
  p: { account_id: string; task_id: string; credits: number; cost_usd: number; model: string },
): Promise<void> {
  await db.query(
    `insert into credit_ledger (account_id, credits, kind, ref, cost_usd, model) values ($1,$2,'model_use',$3,$4,$5)`,
    [p.account_id, -p.credits, `${p.task_id}:${newId("c", 10)}`, p.cost_usd, p.model],
  );
  await db.query(`update agent_tasks set credits_used = credits_used + $2, updated_at = now() where id = $1`, [p.task_id, p.credits]);
}
