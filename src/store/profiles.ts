/**
 * Standing instructions and memory for one computer.
 *
 * - Instructions are the person's own words ("use Outlook, not Gmail", "my manager is Dana").
 * - Memories are short facts an AI saved because the person asked it to remember them, or the
 *   person added themselves. The person can read every one, delete one, or reset them all.
 *
 * Both are given to every AI that works on the computer: Talk mode, the hosted agent, and outside
 * AIs over MCP (in the initialize instructions).
 */
import type { Db } from "../db/pool.js";
import { newId } from "../util/crypto.js";

export const MAX_INSTRUCTIONS = 4000;
export const MAX_MEMORY_TEXT = 300;
export const MAX_MEMORIES = 100;

export interface Memory {
  id: string;
  text: string;
  source: "talk" | "agent" | "person";
  created_at: string;
}

export interface Profile {
  instructions: string;
  memories: Memory[];
  updated_at: string | null;
}

export async function getProfile(db: Db, deviceId: string): Promise<Profile> {
  const p = (await db.query<{ instructions: string; updated_at: Date }>(`select instructions, updated_at from device_profiles where device_id = $1`, [deviceId])).rows[0];
  const m = await db.query<{ id: string; text: string; source: Memory["source"]; created_at: Date }>(
    `select id, text, source, created_at from device_memories where device_id = $1 order by created_at, id`, [deviceId],
  );
  return {
    instructions: p?.instructions ?? "",
    updated_at: p ? new Date(p.updated_at).toISOString() : null,
    memories: m.rows.map((r) => ({ id: r.id, text: r.text, source: r.source, created_at: new Date(r.created_at).toISOString() })),
  };
}

export async function setInstructions(db: Db, accountId: string, deviceId: string, text: string): Promise<void> {
  await db.query(
    `insert into device_profiles (device_id, account_id, instructions) values ($1,$2,$3)
     on conflict (device_id) do update set instructions = excluded.instructions, updated_at = now()`,
    [deviceId, accountId, text.trim().slice(0, MAX_INSTRUCTIONS)],
  );
}

/** Saves a fact. The same fact again is not saved twice; past the limit the oldest is dropped. */
export async function addMemory(db: Db, accountId: string, deviceId: string, text: string, source: Memory["source"]): Promise<Memory | null> {
  const t = text.replace(/\s+/g, " ").trim().slice(0, MAX_MEMORY_TEXT);
  if (t.length < 2) return null;
  const same = await db.query<{ id: string }>(`select id from device_memories where device_id = $1 and lower(text) = lower($2)`, [deviceId, t]);
  if (same.rows[0]) return (await getProfile(db, deviceId)).memories.find((m) => m.id === same.rows[0]!.id) ?? null;
  const r = await db.query<{ id: string; created_at: Date }>(
    `insert into device_memories (id, device_id, account_id, text, source) values ($1,$2,$3,$4,$5) returning id, created_at`,
    [newId("mem", 14), deviceId, accountId, t, source],
  );
  await db.query(
    `delete from device_memories where device_id = $1 and id not in (select id from device_memories where device_id = $1 order by created_at desc, id desc limit ${MAX_MEMORIES})`,
    [deviceId],
  );
  return { id: r.rows[0]!.id, text: t, source, created_at: new Date(r.rows[0]!.created_at).toISOString() };
}

/** Deletes one memory by id, or the memories whose text contains `match`. Returns how many. */
export async function forgetMemory(db: Db, deviceId: string, p: { id?: string; match?: string }): Promise<number> {
  if (p.id) return (await db.query(`delete from device_memories where device_id = $1 and id = $2`, [deviceId, p.id])).rowCount ?? 0;
  const m = (p.match ?? "").trim();
  if (m.length < 3) return 0;
  return (await db.query(`delete from device_memories where device_id = $1 and position(lower($2) in lower(text)) > 0`, [deviceId, m])).rowCount ?? 0;
}

export async function resetMemories(db: Db, deviceId: string): Promise<number> {
  return (await db.query(`delete from device_memories where device_id = $1`, [deviceId])).rowCount ?? 0;
}

/** The block every AI gets. Empty when there is nothing to say. */
export function profileText(p: Profile): string {
  const out: string[] = [];
  if (p.instructions.trim()) out.push(`Standing instructions from the person for this computer (follow them unless they say otherwise now):\n${p.instructions.trim()}`);
  if (p.memories.length) out.push(`Things the person asked you to remember:\n${p.memories.map((m) => `- ${m.text}`).join("\n")}`);
  return out.join("\n\n");
}
