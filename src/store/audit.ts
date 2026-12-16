/**
 * Audit export for one tenant: every action, who did it and how it ended, over a date range.
 * Sources, all filtered by the tenant's account id:
 *   - org      : the organization's own log (members, keys, enrollment, approvals, tasks)
 *   - server   : each AI tool call the MCP gateway carried (usage ledger)
 *   - pc       : the PC's evidence log summary, for PCs whose owner turned activity upload on
 *                (sensitive-work mode never uploads, so it never appears here)
 * Never prompts, typed text, commands, transcripts or pictures.
 */
import type { Db } from "../db/pool.js";

export interface AuditRow {
  at: string;
  source: "org" | "server" | "pc";
  type: string;
  actor: string | null;
  actor_name: string | null;
  device_id: string | null;
  device_name: string | null;
  tool: string | null;
  outcome: string | null;
  reason: string | null;
  client: string | null;
  detail: Record<string, unknown> | null;
}

const LIMIT = 200_000;

export async function auditRows(db: Db, accountId: string, from: Date, to: Date): Promise<AuditRow[]> {
  const args = [accountId, from, to];
  const devices = new Map(
    (await db.query<{ id: string; name: string }>("select id, name from devices where account_id = $1", [accountId])).rows.map((d) => [d.id, d.name]),
  );
  const keys = new Map(
    (await db.query<{ id: string; name: string }>("select id, name from api_keys where account_id = $1", [accountId])).rows.map((k) => [k.id, k.name]),
  );
  const people = new Map(
    (await db.query<{ id: string; email: string }>(
      `select a.id, a.email from accounts a where a.id in (select account_id from org_members where org_id = $1)
          or a.id in (select actor from org_audit where org_id = $1)`,
      [accountId],
    )).rows.map((p) => [p.id, p.email]),
  );
  const nameOf = (actor: string | null) => (actor ? people.get(actor) ?? keys.get(actor) ?? null : null);

  const org = await db.query<{ at: Date; type: string; actor: string | null; device_id: string | null; data: Record<string, unknown> }>(
    `select at, type, actor, device_id, data from org_audit where org_id = $1 and at >= $2 and at < $3 order by at limit ${LIMIT}`,
    args,
  );
  const server = await db.query<{ at: Date; device_id: string | null; key_id: string | null; tool: string | null; outcome: string | null; reason: string | null; client: string | null; duration_ms: number | null }>(
    `select at, device_id, key_id, tool, outcome, reason, client, duration_ms from usage_events
      where account_id = $1 and kind = 'tool_call' and at >= $2 and at < $3 order by at limit ${LIMIT}`,
    args,
  );
  const pc = await db.query<{ at: Date; device_id: string; key_id: string | null; tool: string; outcome: string; reason: string | null; client: string | null; duration_ms: number | null }>(
    `select a.at, a.device_id, a.key_id, a.tool, a.outcome, a.reason, a.client, a.duration_ms
       from activity a join devices d on d.id = a.device_id
      where d.account_id = $1 and a.at >= $2 and a.at < $3 order by a.at limit ${LIMIT}`,
    args,
  );

  const out: AuditRow[] = [];
  for (const e of org.rows) {
    out.push({
      at: e.at.toISOString(), source: "org", type: e.type, actor: e.actor, actor_name: nameOf(e.actor),
      device_id: e.device_id, device_name: e.device_id ? devices.get(e.device_id) ?? null : null,
      tool: null, outcome: (e.data.decision as string | undefined) ?? (e.data.status as string | undefined) ?? null, reason: null,
      client: (e.data.client as string | undefined) ?? null, detail: e.data,
    });
  }
  for (const [source, rows] of [["server", server.rows], ["pc", pc.rows]] as const) {
    for (const c of rows) {
      out.push({
        at: c.at.toISOString(), source, type: "tool_call", actor: c.key_id, actor_name: nameOf(c.key_id),
        device_id: c.device_id, device_name: c.device_id ? devices.get(c.device_id) ?? null : null,
        tool: c.tool, outcome: c.outcome, reason: c.reason, client: c.client,
        detail: c.duration_ms != null ? { duration_ms: c.duration_ms } : null,
      });
    }
  }
  out.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
  return out;
}

const COLS: (keyof AuditRow)[] = ["at", "source", "type", "actor", "actor_name", "device_id", "device_name", "tool", "outcome", "reason", "client", "detail"];

export function auditCsv(rows: AuditRow[]): string {
  const cell = (v: unknown) => {
    if (v == null) return "";
    let s = typeof v === "string" ? v : JSON.stringify(v);
    // Spreadsheet formula injection: a leading = + - @ is shown as text.
    if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return [COLS.join(","), ...rows.map((r) => COLS.map((c) => cell(r[c])).join(","))].join("\n") + "\n";
}
