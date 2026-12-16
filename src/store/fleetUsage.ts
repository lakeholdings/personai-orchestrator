/**
 * Usage of one tenant (an organization's account, or any account) over a date range: MCP calls,
 * the hosted agent and Talk, each per computer, and a check that the credit totals match the
 * credit ledger. Everything is filtered by the tenant's account id and nothing else.
 */
import type { Db } from "../db/pool.js";

const num = (v: unknown) => Math.round(Number(v ?? 0) * 10_000) / 10_000;

export async function fleetUsage(db: Db, accountId: string, from: Date, to: Date) {
  const args = [accountId, from, to];

  const mcp = await db.query<{ device_id: string | null; calls: string; ok: string; refused: string; failed: string; bytes: string }>(
    `select device_id, count(*) as calls,
            count(*) filter (where outcome = 'ok') as ok,
            count(*) filter (where outcome = 'refused') as refused,
            count(*) filter (where outcome not in ('ok','refused')) as failed,
            coalesce(sum(bytes_in + bytes_out), 0) as bytes
       from usage_events where account_id = $1 and kind = 'tool_call' and at >= $2 and at < $3
      group by device_id`,
    args,
  );

  // Model use is charged in the credit ledger: hosted-agent refs are "<task id>:<n>", Talk refs "talk:<session>:<n>".
  const spend = await db.query<{ source: string; device_id: string | null; credits: string; cost_usd: string; entries: string }>(
    `select case when l.ref like 'talk:%' then 'talk' else 'hosted_agent' end as source,
            coalesce(t.device_id, s.device_id) as device_id,
            -sum(l.credits) as credits, coalesce(sum(l.cost_usd), 0) as cost_usd, count(*) as entries
       from credit_ledger l
       left join agent_tasks t on l.ref not like 'talk:%' and t.id = split_part(l.ref, ':', 1) and t.account_id = l.account_id
       left join talk_sessions s on l.ref like 'talk:%' and s.id = split_part(l.ref, ':', 2) and s.account_id = l.account_id
      where l.account_id = $1 and l.kind = 'model_use' and l.created_at >= $2 and l.created_at < $3
      group by 1, 2`,
    args,
  );

  const tasks = await db.query<{ device_id: string; n: string; done: string }>(
    `select device_id, count(*) as n, count(*) filter (where status = 'done') as done
       from agent_tasks where account_id = $1 and created_at >= $2 and created_at < $3 group by device_id`,
    args,
  );

  const talk = await db.query<{ device_id: string; n: string; speech: string; billed: string }>(
    `select device_id, count(*) as n, coalesce(sum(speech_seconds), 0) as speech, coalesce(sum(billed_seconds), 0) as billed
       from talk_sessions where account_id = $1 and started_at >= $2 and started_at < $3 group by device_id`,
    args,
  );

  const ledger = await db.query<{ kind: string; credits: string; entries: string }>(
    `select kind, sum(credits) as credits, count(*) as entries from credit_ledger
      where account_id = $1 and created_at >= $2 and created_at < $3 group by kind`,
    args,
  );
  const balance = await db.query<{ b: string }>("select coalesce(sum(credits), 0) as b from credit_ledger where account_id = $1", [accountId]);
  const names = await db.query<{ id: string; name: string }>("select id, name from devices where account_id = $1", [accountId]);
  const nameOf = new Map(names.rows.map((d) => [d.id, d.name]));

  type Row = { device_id: string | null; name: string | null; mcp_calls: number; agent_tasks: number; agent_credits: number; talk_sessions: number; talk_minutes: number; talk_credits: number };
  const per = new Map<string, Row>();
  const row = (id: string | null) => {
    const k = id ?? "";
    let r = per.get(k);
    if (!r) {
      r = { device_id: id, name: id ? nameOf.get(id) ?? null : null, mcp_calls: 0, agent_tasks: 0, agent_credits: 0, talk_sessions: 0, talk_minutes: 0, talk_credits: 0 };
      per.set(k, r);
    }
    return r;
  };
  for (const m of mcp.rows) row(m.device_id).mcp_calls += Number(m.calls);
  for (const t of tasks.rows) row(t.device_id).agent_tasks += Number(t.n);
  for (const t of talk.rows) {
    const r = row(t.device_id);
    r.talk_sessions += Number(t.n);
    r.talk_minutes = num(r.talk_minutes + Number(t.speech) / 60);
  }
  for (const s of spend.rows) {
    const r = row(s.device_id);
    if (s.source === "talk") r.talk_credits = num(r.talk_credits + Number(s.credits));
    else r.agent_credits = num(r.agent_credits + Number(s.credits));
  }

  const sum = <T>(rows: T[], f: (x: T) => number) => num(rows.reduce((a, x) => a + f(x), 0));
  const agentCredits = sum(spend.rows.filter((s) => s.source === "hosted_agent"), (s) => Number(s.credits));
  const talkCredits = sum(spend.rows.filter((s) => s.source === "talk"), (s) => Number(s.credits));
  const ledgerByKind = Object.fromEntries(ledger.rows.map((l) => [l.kind, { credits: num(l.credits), entries: Number(l.entries) }]));
  const ledgerModelUse = num(-(ledgerByKind.model_use?.credits ?? 0));

  return {
    account_id: accountId,
    from: from.toISOString(),
    to: to.toISOString(),
    mcp: {
      calls: sum(mcp.rows, (m) => Number(m.calls)),
      ok: sum(mcp.rows, (m) => Number(m.ok)),
      refused: sum(mcp.rows, (m) => Number(m.refused)),
      failed: sum(mcp.rows, (m) => Number(m.failed)),
      bytes: sum(mcp.rows, (m) => Number(m.bytes)),
    },
    hosted_agent: {
      tasks: sum(tasks.rows, (t) => Number(t.n)),
      tasks_done: sum(tasks.rows, (t) => Number(t.done)),
      credits: agentCredits,
      cost_usd: sum(spend.rows.filter((s) => s.source === "hosted_agent"), (s) => Number(s.cost_usd)),
    },
    talk: {
      sessions: sum(talk.rows, (t) => Number(t.n)),
      speech_minutes: num(sum(talk.rows, (t) => Number(t.speech)) / 60),
      billed_minutes: num(sum(talk.rows, (t) => Number(t.billed)) / 60),
      credits: talkCredits,
    },
    ledger: { by_kind: ledgerByKind, model_use_credits: ledgerModelUse, balance: num(balance.rows[0]?.b) },
    /** Hosted agent + Talk credits equal the ledger's model use for the same range. */
    reconciled: Math.abs(agentCredits + talkCredits - ledgerModelUse) < 0.001,
    devices: [...per.values()].sort((a, b) => (a.name ?? "").localeCompare(b.name ?? "")),
  };
}
