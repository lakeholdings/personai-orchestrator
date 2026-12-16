/** Calls from the orchestrator to the Replit backend's internal API (signed). */
import { randomUUID } from "node:crypto";
import { signHeaders, splitSecrets } from "../util/signing.js";

export interface ReplitEvent {
  id: string;
  type:
    | "device_linked"
    | "device_offline"
    | "new_ai_client"
    | "usage_80_percent"
    | "usage_allowance_used"
    | "daily_cap_reached"
    | "byok_key_failed"
    | "account_flagged"
    | "job_news"
    | "credits_low";
  account_id: string;
  at: string;
  data: Record<string, unknown>;
}

export interface ReplitClient {
  billingPortal(accountId: string, returnUrl: string): Promise<{ url: string; expires_at: string | null }>;
  sendEvents(events: ReplitEvent[]): Promise<void>;
}

export class ReplitUnavailable extends Error {}

export class HttpReplitClient implements ReplitClient {
  private secret: string;
  constructor(private baseUrl: string, secrets: string, private timeoutMs = 10_000) {
    const s = splitSecrets(secrets)[0];
    if (!s) throw new Error("no orch→replit secret");
    this.secret = s;
  }

  private async call<T>(method: string, path: string, body?: unknown): Promise<T> {
    const raw = body === undefined ? "" : JSON.stringify(body);
    const url = new URL(`/internal/v1${path}`, this.baseUrl);
    const res = await fetch(url, {
      method,
      headers: {
        "content-type": "application/json",
        "X-PAI-Idempotency-Key": randomUUID(),
        ...signHeaders(this.secret, method, url.pathname + url.search, raw),
      },
      body: raw || undefined,
      signal: AbortSignal.timeout(this.timeoutMs),
    }).catch((e: Error) => {
      throw new ReplitUnavailable(e.message);
    });
    if (!res.ok) throw new ReplitUnavailable(`replit answered ${res.status}`);
    return (await res.json()) as T;
  }

  billingPortal(accountId: string, returnUrl: string) {
    return this.call<{ url: string; expires_at: string | null }>(
      "POST",
      `/accounts/${encodeURIComponent(accountId)}/billing-portal`,
      { return_url: returnUrl },
    );
  }

  async sendEvents(events: ReplitEvent[]) {
    if (events.length) await this.call("POST", "/events", { events });
  }
}

/** Used when no Replit URL is configured (development, tests): portal fails clearly, events are dropped. */
export class NoReplitClient implements ReplitClient {
  sent: ReplitEvent[] = [];
  async billingPortal(): Promise<never> {
    throw new ReplitUnavailable("billing is not connected on this server");
  }
  async sendEvents(events: ReplitEvent[]) {
    this.sent.push(...events);
  }
}
