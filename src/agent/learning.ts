/**
 * Adaptive routing: which actor model to try first for a kind of task, learned from how past
 * tasks of that kind ended. The configured order (router.ts) stays the default; a different model
 * goes first only when there is enough evidence that it does better.
 *
 * Evidence: hosted-agent tasks of the last 90 days that ended done or failed (not cancelled or cut
 * short by a restart), grouped by kind of task, tier (actor_easy / actor) and the model that acted
 * first. A task that had to be handed to a stronger model counts as a failure for the cheap one.
 *
 * Rule: a model is "measured" with at least ADAPTIVE_ROUTING_MIN_TASKS tasks. The default (first
 * configured) model keeps its place unless it is measured AND a measured alternative's lower 90%
 * Wilson bound on success beats the default's observed success rate. Among alternatives that do,
 * the one with the best lower bound goes first (ties: fewer credits per task). Everything else
 * keeps its configured order behind it.
 */
import type { Db } from "../db/pool.js";
import type { ModelChoice, Provider } from "./types.js";

export type Tier = "actor_easy" | "actor";
export const TASK_TYPES = ["browser", "email", "chat", "documents", "spreadsheet", "files", "settings", "install", "other"] as const;
export type TaskType = (typeof TASK_TYPES)[number];

export function taskType(v: unknown): TaskType {
  return (TASK_TYPES as readonly string[]).includes(String(v)) ? (v as TaskType) : "other";
}

export interface ModelStat {
  tier: Tier;
  task_type: string;
  model: string;
  tasks: number;
  succeeded: number;
  avg_credits: number;
}

/** Lower bound of the Wilson score interval (z = 1.645, about 90% one-sided 95%). */
export function wilsonLower(successes: number, n: number, z = 1.645): number {
  if (n === 0) return 0;
  const p = successes / n;
  const z2 = z * z;
  return (p + z2 / (2 * n) - z * Math.sqrt((p * (1 - p) + z2 / (4 * n)) / n)) / (1 + z2 / n);
}

/** Pure decision: the model that should go first, or null to keep the configured order. */
export function pickFirst(models: string[], stats: ModelStat[], minTasks: number): { model: string; why: string } | null {
  if (models.length < 2) return null;
  const by = new Map(stats.map((s) => [s.model, s]));
  const def = by.get(models[0]!);
  if (!def || def.tasks < minTasks) return null; // too little evidence about the default
  const defRate = def.succeeded / def.tasks;
  let best: { model: string; lb: number; credits: number } | null = null;
  for (const m of models.slice(1)) {
    const s = by.get(m);
    if (!s || s.tasks < minTasks) continue;
    const lb = wilsonLower(s.succeeded, s.tasks);
    if (lb <= defRate) continue;
    if (!best || lb > best.lb + 1e-9 || (Math.abs(lb - best.lb) < 1e-9 && s.avg_credits < best.credits)) best = { model: m, lb, credits: s.avg_credits };
  }
  if (!best) return null;
  return { model: best.model, why: `${best.model} succeeded more often (lower bound ${(best.lb * 100).toFixed(0)}%) than ${models[0]} (${(defRate * 100).toFixed(0)}% of ${def.tasks})` };
}

export class RoutingStats {
  private stats: ModelStat[] = [];
  private loadedAt = 0;
  private loading: Promise<void> | null = null;

  constructor(private db: Db, private minTasks: number, private enabled: boolean, private ttlMs = 10 * 60_000) {}

  async refresh(force = false): Promise<void> {
    if (!this.enabled) return;
    if (!force && Date.now() - this.loadedAt < this.ttlMs) return;
    this.loading ??= (async () => {
      try {
        const r = await this.db.query<{ tier: Tier; task_type: string; model: string; tasks: string; succeeded: string; avg_credits: string }>(
          `select case when difficulty = 'easy' then 'actor_easy' else 'actor' end as tier, task_type, actor_model as model,
                  count(*) as tasks,
                  count(*) filter (where status = 'done' and not (difficulty = 'easy' and escalated)) as succeeded,
                  coalesce(avg(credits_used), 0) as avg_credits
             from agent_tasks
            where actor_model is not null and task_type is not null and status in ('done','failed')
              and coalesce(error, '') not ilike '%restart%' and created_at > now() - interval '90 days'
            group by 1, 2, 3`,
        );
        this.stats = r.rows.map((x) => ({ ...x, tasks: Number(x.tasks), succeeded: Number(x.succeeded), avg_credits: Number(x.avg_credits) }));
        this.loadedAt = Date.now();
      } catch {
        /* keep what we had; the configured order still works */
      } finally {
        this.loading = null;
      }
    })();
    await this.loading;
  }

  /** The configured choices, with a better-measured model moved to the front when there is one. */
  async order<T extends { choice: ModelChoice; provider: Provider }>(tier: Tier, type: string, choices: T[]): Promise<{ choices: T[]; learned: { model: string; why: string } | null }> {
    if (!this.enabled || choices.length < 2) return { choices, learned: null };
    await this.refresh();
    const stats = this.stats.filter((s) => s.tier === tier && s.task_type === type);
    const pick = pickFirst(choices.map((c) => c.choice.model), stats, this.minTasks);
    if (!pick) return { choices, learned: null };
    const i = choices.findIndex((c) => c.choice.model === pick.model);
    return { choices: [choices[i]!, ...choices.filter((_, j) => j !== i)], learned: pick };
  }

  /** For diagnostics: the evidence and, per kind of task and tier, what goes first. */
  async report(configured: Record<Tier, string[]>) {
    await this.refresh(true);
    const out: { tier: Tier; task_type: string; configured_first: string | undefined; learned_first: string | null; why: string | null; evidence: ModelStat[] }[] = [];
    for (const tier of ["actor_easy", "actor"] as Tier[]) {
      for (const type of TASK_TYPES) {
        const evidence = this.stats.filter((s) => s.tier === tier && s.task_type === type);
        if (!evidence.length) continue;
        const pick = pickFirst(configured[tier], evidence, this.minTasks);
        out.push({ tier, task_type: type, configured_first: configured[tier][0], learned_first: pick?.model ?? null, why: pick?.why ?? null, evidence });
      }
    }
    return { enabled: this.enabled, min_tasks: this.minTasks, routes: out };
  }
}

const shared = new WeakMap<object, RoutingStats>();
/** One set of statistics per database (shared by every task on this server copy). */
export function routingStatsFor(db: Db, cfg: { ADAPTIVE_ROUTING: boolean; ADAPTIVE_ROUTING_MIN_TASKS: number }): RoutingStats {
  let s = shared.get(db);
  if (!s) {
    s = new RoutingStats(db, cfg.ADAPTIVE_ROUTING_MIN_TASKS, cfg.ADAPTIVE_ROUTING);
    shared.set(db, s);
  }
  return s;
}
