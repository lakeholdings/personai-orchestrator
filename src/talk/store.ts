/** Talk sessions, their text log, and charging for live minutes and checks. */
import type { Db } from "../db/pool.js";
import { newId } from "../util/crypto.js";

export interface TalkRow {
  id: string;
  account_id: string;
  device_id: string;
  origin: "app" | "remote";
  computer: "app" | "mcp" | null;
  model: string;
  status: "live" | "ended";
  speech_seconds: string;
  billed_seconds: string;
  credits_used: string;
  tokens: Record<string, number>;
  cost_usd: string;
  end_reason: string | null;
  started_at: Date;
  ended_at: Date | null;
}

export async function createTalk(db: Db, p: { account_id: string; device_id: string; origin: "app" | "remote"; model: string }): Promise<TalkRow> {
  const r = await db.query<TalkRow>(
    `insert into talk_sessions (id, account_id, device_id, origin, model) values ($1,$2,$3,$4,$5) returning *`,
    [newId("tlk", 18), p.account_id, p.device_id, p.origin, p.model],
  );
  return r.rows[0]!;
}

export async function getTalk(db: Db, id: string): Promise<TalkRow | null> {
  return (await db.query<TalkRow>(`select * from talk_sessions where id = $1`, [id])).rows[0] ?? null;
}

export async function listTalks(db: Db, accountId: string, limit = 20): Promise<TalkRow[]> {
  return (await db.query<TalkRow>(`select * from talk_sessions where account_id = $1 order by started_at desc limit $2`, [accountId, limit])).rows;
}

/** Only text: what was said and done. Never audio, frames or pictures. */
export async function talkEvent(db: Db, sessionId: string, kind: string, data: Record<string, unknown> = {}): Promise<void> {
  await db.query(`insert into talk_events (session_id, kind, data) values ($1,$2,$3)`, [sessionId, kind, JSON.stringify(data)]);
}

export async function talkEvents(db: Db, sessionId: string, afterId = 0) {
  const r = await db.query<{ id: string; kind: string; data: Record<string, unknown>; at: Date }>(
    `select id, kind, data, at from talk_events where session_id = $1 and id > $2 order by id limit 500`,
    [sessionId, afterId],
  );
  return r.rows.map((e) => ({ id: Number(e.id), kind: e.kind, at: new Date(e.at).toISOString(), ...e.data }));
}

/** Speech seconds this account has used in the current calendar month (UTC). */
export async function speechSecondsThisMonth(db: Db, accountId: string): Promise<number> {
  const r = await db.query<{ s: string | null }>(
    `select sum(speech_seconds) as s from talk_sessions where account_id = $1 and started_at >= date_trunc('month', now() at time zone 'utc')`,
    [accountId],
  );
  return Number(r.rows[0]?.s ?? 0);
}

/** Saves the running totals; charges `credits` (if any) in the same go. */
export async function recordTalkUsage(
  db: Db,
  t: { id: string; account_id: string },
  p: { speech_seconds: number; billed_seconds: number; tokens: Record<string, number>; cost_usd: number; credits: number; ref: string; model?: string },
): Promise<void> {
  if (p.credits > 0) {
    await db.query(
      `insert into credit_ledger (account_id, credits, kind, ref, cost_usd, model) values ($1,$2,'model_use',$3,$4,$5)
       on conflict (account_id, kind, ref) do nothing`,
      [t.account_id, -p.credits, p.ref, null, p.model ?? "talk"],
    );
  }
  await db.query(
    `update talk_sessions set speech_seconds = $2, billed_seconds = $3, tokens = $4, cost_usd = $5, credits_used = credits_used + $6 where id = $1`,
    [t.id, p.speech_seconds, p.billed_seconds, JSON.stringify(p.tokens), p.cost_usd, p.credits],
  );
}

/** Charges one model call made for the session (a check, a plan). */
export async function chargeTalkModel(
  db: Db,
  t: { id: string; account_id: string },
  p: { credits: number; cost_usd: number; model: string },
): Promise<void> {
  await db.query(
    `insert into credit_ledger (account_id, credits, kind, ref, cost_usd, model) values ($1,$2,'model_use',$3,$4,$5)`,
    [t.account_id, -p.credits, `talk:${t.id}:${newId("c", 10)}`, p.cost_usd, p.model],
  );
  await db.query(`update talk_sessions set credits_used = credits_used + $2 where id = $1`, [t.id, p.credits]);
}

export async function endTalk(db: Db, id: string, reason: string): Promise<void> {
  await db.query(`update talk_sessions set status = 'ended', end_reason = $2, ended_at = now() where id = $1 and status = 'live'`, [id, reason]);
}

export async function setTalkComputer(db: Db, id: string, computer: "app" | "mcp"): Promise<void> {
  await db.query(`update talk_sessions set computer = $2 where id = $1`, [id, computer]);
}

/** Sessions left "live" by a restart. */
export async function endOrphanTalks(db: Db): Promise<number> {
  const r = await db.query(`update talk_sessions set status = 'ended', end_reason = 'server_restart', ended_at = now() where status = 'live'`);
  return r.rowCount ?? 0;
}

/** Root-mean-square loudness of 16-bit PCM, 0..1. */
export function rms(pcm: Buffer): number {
  const n = Math.floor(pcm.length / 2);
  if (!n) return 0;
  let sum = 0;
  for (let i = 0; i < n; i++) {
    const v = pcm.readInt16LE(i * 2) / 32768;
    sum += v * v;
  }
  return Math.sqrt(sum / n);
}
