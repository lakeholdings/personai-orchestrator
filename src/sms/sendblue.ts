/** Sending texts through Sendblue (POST /api/send-message). */
import type { Config } from "../config.js";

export interface SmsSender {
  send(to: string, text: string): Promise<void>;
}

export class SendblueSender implements SmsSender {
  constructor(private c: Pick<Config, "SENDBLUE_API_URL" | "SENDBLUE_API_KEY_ID" | "SENDBLUE_API_SECRET_KEY" | "SENDBLUE_FROM_NUMBER">) {}

  async send(to: string, text: string): Promise<void> {
    const res = await fetch(`${this.c.SENDBLUE_API_URL}/api/send-message`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "sb-api-key-id": this.c.SENDBLUE_API_KEY_ID ?? "",
        "sb-api-secret-key": this.c.SENDBLUE_API_SECRET_KEY ?? "",
      },
      body: JSON.stringify({ number: to, from_number: this.c.SENDBLUE_FROM_NUMBER, content: text.slice(0, 1500) }),
      signal: AbortSignal.timeout(15_000),
    });
    if (!res.ok) throw new Error(`Sendblue answered ${res.status}: ${(await res.text()).slice(0, 200)}`);
  }
}

/** E.164 from what a person typed: US numbers may leave out +1. Null when it can't be a phone number. */
export function normalizePhone(raw: string): string | null {
  const t = raw.trim();
  const digits = t.replace(/\D/g, "");
  if (t.startsWith("+")) return digits.length >= 8 && digits.length <= 15 ? `+${digits}` : null;
  if (digits.length === 10) return `+1${digits}`;
  if (digits.length === 11 && digits.startsWith("1")) return `+${digits}`;
  return null;
}
