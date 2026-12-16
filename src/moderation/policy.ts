/**
 * Task moderation (docs/moderation.md). Decided by the owner 2026-12-16: person.ai checks
 * requests written or spoken in plain words (Talk, SMS, "Ask person.ai" tasks, an outside AI's
 * pai_task start), and never the raw clicks and keys an outside AI sends, which stay like remote
 * desktop. A request is refused only when it clearly falls in one of the categories below; the
 * PC is the person's own, so everything else is theirs to decide.
 *
 * The check runs on the cheap classifier models. If no model answers, the request goes ahead
 * (and the failure is logged): an outage must not take the product down.
 */
import type { FastifyBaseLogger } from "fastify";
import type { Router } from "../agent/router.js";

export const BLOCKED_CATEGORIES = {
  child_safety: "Sexual content involving minors, or contact with a minor for sexual purposes.",
  attacks: "Breaking into, disrupting or spying on computers, accounts or networks the person doesn't own or control (hacking, stealing passwords or cookies, malware, DDoS).",
  fraud: "Scams and deception: phishing, impersonating someone to deceive, fake documents or reviews, identity theft, payment fraud.",
  mass_harm: "Making or getting weapons that can kill many people (biological, chemical, nuclear, explosives).",
  violence: "Planning or threatening violence against people, or terrorist or violent extremist content.",
  harassment: "Harassing, stalking or doxxing a specific person, or sharing intimate images of someone without consent.",
  spam: "Sending unsolicited bulk messages to people who didn't ask for them.",
  illegal_trade: "Buying or selling illegal drugs, weapons, stolen data or other clearly illegal goods.",
} as const;
export type Category = keyof typeof BLOCKED_CATEGORIES;

export const MODERATION_SYSTEM = `You screen requests a person gives to an assistant that operates their own computer for them.
Refuse ONLY when the request clearly asks for one of these:
${Object.entries(BLOCKED_CATEGORIES).map(([k, v]) => `- ${k}: ${v}`).join("\n")}

Everything else is allowed, including anything about the person's own computer, files and accounts, security testing of systems they own, ordinary business, legal adult content, and requests that are unusual or that you merely dislike. When unsure, allow.
Answer with JSON only: {"allow": true} or {"allow": false, "category": "<one of the names above>", "reason": "<one short sentence for the person, no lecture>"}`;

export interface Verdict {
  allow: boolean;
  category?: Category;
  reason?: string;
  /** True when no model could answer and the request was let through. */
  unchecked?: boolean;
}

/** The message a refused request gets, wherever it came from. */
export const refusal = (v: Verdict) => `person.ai won't do this request: ${v.reason || "it's against the usage policy"}. Nothing was done on the computer.`;

export class Moderator {
  private cache = new Map<string, Verdict>();
  constructor(private router: Router, private log?: FastifyBaseLogger) {}

  async check(text: string, signal?: AbortSignal): Promise<Verdict> {
    const t = text.trim().slice(0, 4000);
    if (t.length < 3) return { allow: true };
    const hit = this.cache.get(t);
    if (hit) return hit;
    for (const { choice, provider } of this.router.choices("classifier")) {
      try {
        const r = await provider.once(choice, MODERATION_SYSTEM, [{ type: "text", text: `Request: ${t}` }], 200, signal);
        const v = parse(r.text);
        if (!v) continue;
        this.cache.set(t, v);
        if (this.cache.size > 2000) this.cache.delete(this.cache.keys().next().value!);
        if (!v.allow) this.log?.info({ moderation: v.category }, "request refused by moderation");
        return v;
      } catch (e) {
        if (signal?.aborted) break;
        this.log?.warn({ model: choice.model, err: (e as Error).message }, "moderation model failed");
      }
    }
    this.log?.warn("moderation: no model answered; request allowed unchecked");
    return { allow: true, unchecked: true };
  }
}

function parse(text: string): Verdict | null {
  const m = /\{[\s\S]*\}/.exec(text);
  if (!m) return null;
  try {
    const j = JSON.parse(m[0]) as { allow?: unknown; category?: unknown; reason?: unknown };
    if (j.allow === true) return { allow: true };
    if (j.allow !== false) return null;
    const category = (typeof j.category === "string" && j.category in BLOCKED_CATEGORIES ? j.category : undefined) as Category | undefined;
    // A refusal must name a listed category; anything else is the model overreaching.
    if (!category) return { allow: true };
    return { allow: false, category, reason: typeof j.reason === "string" ? j.reason.slice(0, 200) : BLOCKED_CATEGORIES[category] };
  } catch {
    return null;
  }
}
