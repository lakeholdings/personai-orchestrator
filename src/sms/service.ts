/**
 * SMS requests (docs/sms.md). A person texts person.ai's Sendblue number from a phone they confirmed
 * on their account; the request runs on one of their PCs through the hosted agent, under the same
 * rules as any other request (credits, one task per PC, the owner's approvals), and the result is
 * texted back. Texts from numbers nobody confirmed start nothing and get no answer.
 */
import type { Ctx } from "../context.js";
import type { AgentService } from "../agent/runner.js";
import { startTaskFor } from "../agent/startTask.js";
import { getTask, updateTask, addEvent } from "../agent/store.js";
import { devicesForAccount, type DeviceRow } from "../store/devices.js";
import { randomString, sha256Hex, safeEqualHex } from "../util/crypto.js";
import type { SmsSender } from "./sendblue.js";

export interface SenderRow {
  phone: string;
  account_id: string;
  verified_at: Date | null;
  code_sha256: string | null;
  code_expires_at: Date | null;
  attempts: number;
  device_id: string | null;
  pending_prompt: string | null;
}

/** The parts of Sendblue's receive webhook we use. */
export interface Inbound {
  message_handle?: string;
  from_number?: string;
  number?: string;
  content?: string;
  is_outbound?: boolean;
  group_id?: string | null;
}

const CODE_TTL_S = 10 * 60;
const MAX_CODE_TRIES = 5;

export const HELP_TEXT =
  "person.ai: text what you want done on your PC, like \"open Calculator\". " +
  "\"pcs\" lists your computers, \"use 2\" picks one, \"Office PC: ...\" sends one request to a named PC, " +
  "\"status\" shows the current task and \"cancel\" stops it.";

export class SmsService {
  constructor(private ctx: Ctx, private agent: AgentService, private sender: SmsSender) {}

  get available() {
    const c = this.ctx.config;
    return Boolean(c.SENDBLUE_API_KEY_ID && c.SENDBLUE_API_SECRET_KEY && c.SENDBLUE_FROM_NUMBER && c.SENDBLUE_WEBHOOK_SECRET);
  }

  async senders(accountId: string): Promise<SenderRow[]> {
    return (await this.ctx.db.query<SenderRow>(`select * from sms_senders where account_id = $1 order by created_at`, [accountId])).rows;
  }

  /** The owner adds a phone: we text it a 6-digit code. */
  async startVerify(accountId: string, phone: string): Promise<"sent" | "taken" | "rate_limited"> {
    const other = await this.ctx.db.query<SenderRow>(`select * from sms_senders where phone = $1`, [phone]);
    const row = other.rows[0];
    if (row && row.account_id !== accountId && row.verified_at) return "taken";
    if (await this.ctx.limiter.take(`smsverify:${phone}`, 3)) return "rate_limited";
    const code = randomString(6, "0123456789");
    await this.ctx.db.query(
      `insert into sms_senders (phone, account_id, code_sha256, code_expires_at, attempts)
       values ($1,$2,$3, now() + make_interval(secs => $4), 0)
       on conflict (phone) do update set account_id = excluded.account_id, verified_at = case when sms_senders.account_id = excluded.account_id then sms_senders.verified_at else null end,
         code_sha256 = excluded.code_sha256, code_expires_at = excluded.code_expires_at, attempts = 0`,
      [phone, accountId, sha256Hex(`sms|${phone}|${code}`), CODE_TTL_S],
    );
    await this.sender.send(phone, `Your person.ai code is ${code}. It confirms this phone can send requests to your PCs. If you didn't ask for it, ignore this text.`);
    return "sent";
  }

  async confirm(accountId: string, phone: string, code: string): Promise<"ok" | "wrong" | "expired"> {
    const r = await this.ctx.db.query<SenderRow>(`select * from sms_senders where phone = $1 and account_id = $2`, [phone, accountId]);
    const row = r.rows[0];
    if (!row?.code_sha256 || !row.code_expires_at || row.code_expires_at.getTime() < Date.now() || row.attempts >= MAX_CODE_TRIES) return "expired";
    await this.ctx.db.query(`update sms_senders set attempts = attempts + 1 where phone = $1`, [phone]);
    if (!safeEqualHex(sha256Hex(`sms|${phone}|${code.trim()}`), row.code_sha256)) return "wrong";
    await this.ctx.db.query(`update sms_senders set verified_at = now(), code_sha256 = null, code_expires_at = null where phone = $1`, [phone]);
    return "ok";
  }

  async remove(accountId: string, phone: string): Promise<boolean> {
    const r = await this.ctx.db.query(`delete from sms_senders where phone = $1 and account_id = $2`, [phone, accountId]);
    return (r.rowCount ?? 0) > 0;
  }

  /** One inbound text. Returns what happened, for tests and logs. */
  async handle(m: Inbound): Promise<string> {
    if (m.is_outbound || m.group_id) return "ignored";
    const from = m.from_number ?? m.number;
    const text = (m.content ?? "").trim();
    if (!from || !text) return "ignored";
    if (m.message_handle) {
      const r = await this.ctx.db.query(`insert into sms_inbound (message_handle) values ($1) on conflict do nothing`, [m.message_handle]);
      if ((r.rowCount ?? 0) === 0) return "duplicate";
    }
    const s = (await this.ctx.db.query<SenderRow>(`select * from sms_senders where phone = $1 and verified_at is not null`, [from])).rows[0];
    if (!s) {
      this.ctx.log.info({ sms: "unknown_sender" }, "SMS from a number nobody confirmed: ignored");
      return "unknown_sender";
    }
    if (await this.ctx.limiter.take(`smsin:${s.account_id}`, 30)) return "rate_limited";
    const reply = (t: string) => this.sender.send(from, t).catch((e) => this.ctx.log.warn({ err: (e as Error).message }, "SMS reply failed"));
    const pcs = await devicesForAccount(this.ctx.db, s.account_id);
    const lower = text.toLowerCase();

    if (/^(help|\?)$/.test(lower)) return void (await reply(HELP_TEXT)), "help";
    if (/^(pcs|computers|list)$/.test(lower)) return void (await reply(listText(pcs, s.device_id))), "list";
    const use = /^(?:use\s+)?(\d{1,2})$/.exec(lower) ?? /^use\s+(.+)$/.exec(lower);
    if (use) {
      const pick = pickDevice(pcs, use[1]!);
      if (!pick) return void (await reply(`I couldn't find that computer. ${listText(pcs, s.device_id)}`)), "use_unknown";
      await this.ctx.db.query(`update sms_senders set device_id = $2, pending_prompt = null where phone = $1`, [from, pick.id]);
      if (s.pending_prompt) return this.run(s, from, pick, s.pending_prompt, reply);
      return void (await reply(`Got it. Your texts now go to ${pick.name}.`)), "use";
    }
    if (lower === "status" || lower === "cancel") {
      const t = (await this.ctx.db.query<{ id: string; status: string; device_id: string }>(
        `select id, status, device_id from agent_tasks where account_id = $1 and status in ('queued','running','waiting_for_you') order by created_at desc limit 1`, [s.account_id],
      )).rows[0];
      if (!t) return void (await reply("Nothing is running right now.")), lower;
      const pc = pcs.find((d) => d.id === t.device_id)?.name ?? "your PC";
      if (lower === "status") return void (await reply(t.status === "waiting_for_you" ? `${pc} is waiting for you: open person.ai to answer.` : `${pc} is still working on it.`)), "status";
      if (!this.agent.cancel(t.id)) {
        await updateTask(this.ctx.db, t.id, { status: "cancelled", error: "Cancelled by the person.", finished: true });
        await addEvent(this.ctx.db, t.id, "finished", { status: "cancelled" });
      }
      return void (await reply(`Stopped the task on ${pc}.`)), "cancel";
    }

    // "Office PC: open Calculator" sends one request to a named PC.
    const named = /^([^:]{1,40}):\s*(.+)$/s.exec(text);
    const target = named ? pcs.find((d) => d.name.toLowerCase() === named[1]!.trim().toLowerCase()) : undefined;
    const prompt = target ? named![2]!.trim() : text;
    const device = target ?? pcs.find((d) => d.id === s.device_id) ?? (pcs.length === 1 ? pcs[0] : undefined);
    if (prompt.length < 3) return void (await reply(HELP_TEXT)), "help";
    if (!pcs.length) return void (await reply("You don't have a computer linked to person.ai yet.")), "no_pcs";
    if (!device) {
      await this.ctx.db.query(`update sms_senders set pending_prompt = $2 where phone = $1`, [from, prompt.slice(0, 4000)]);
      return void (await reply(`Which computer? ${listText(pcs, null)} Reply with its number.`)), "ask_pc";
    }
    return this.run(s, from, device, prompt, reply);
  }

  private async run(s: SenderRow, from: string, d: DeviceRow, prompt: string, reply: (t: string) => Promise<void>): Promise<string> {
    await this.ctx.db.query(`update sms_senders set pending_prompt = null where phone = $1`, [from]);
    const r = await startTaskFor(this.ctx, this.agent, s.account_id, d, prompt.slice(0, 4000));
    if (!r.ok) return void (await reply(`${d.name}: ${r.message}`)), r.error;
    await reply(`On it. Running on ${d.name}; I'll text you when it's done. If it needs your OK, person.ai will ask you in the app.`);
    void r.done.then(async () => {
      const t = await getTask(this.ctx.db, r.task.id);
      if (!t) return;
      const head = t.status === "done" ? "Done" : t.status === "cancelled" ? "Stopped" : "Didn't finish";
      await reply(`${head} on ${d.name}: ${(t.summary || t.error || t.status).slice(0, 1200)}`);
    });
    return "started";
  }
}

function listText(pcs: DeviceRow[], current: string | null): string {
  if (!pcs.length) return "No computers are linked.";
  return "Your computers: " + pcs.map((d, i) => `${i + 1}. ${d.name}${d.id === current ? " (current)" : ""}`).join(", ") + ".";
}

function pickDevice(pcs: DeviceRow[], what: string): DeviceRow | undefined {
  const n = Number(what);
  if (Number.isInteger(n) && n >= 1) return pcs[n - 1];
  return pcs.find((d) => d.name.toLowerCase() === what.trim().toLowerCase());
}
