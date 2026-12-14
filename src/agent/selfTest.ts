/**
 * "Check AI models" on the test page: sends each role's models a tiny request (with a small
 * picture for the roles that look at the screen, and a tool for the actors) and reports which
 * work and the exact error for those that don't. Not charged to anyone.
 */
import { CheapInferenceProvider } from "./providers/cheapInference.js";
import type { Router } from "./router.js";
import type { Part, Role } from "./types.js";

// A 16x16 grey PNG.
const PIXEL =
  "iVBORw0KGgoAAAANSUhEUgAAABAAAAAQCAIAAACQkWg2AAAAGUlEQVR4nGNoaGhgIA0wjmoY1TCqYfhqAAC8TiAB4PU5WQAAAABJRU5ErkJggg==";

export interface ModelCheck {
  role: Role;
  provider: string;
  model: string;
  ok: boolean;
  ms: number;
  error?: string;
  sample?: string;
}

const ROLES: Role[] = ["classifier", "planner", "actor_easy", "actor", "checker", "summarizer"];
const SEES: Set<Role> = new Set(["planner", "actor_easy", "actor", "checker"]);

export async function checkModels(router: Router, perRole = 2): Promise<{ list: Record<string, unknown>; checks: ModelCheck[] }> {
  const ci = router.providers.cheapinference;
  let list: Record<string, unknown> = { configured: Boolean(ci) };
  if (ci instanceof CheapInferenceProvider) {
    await ci.refresh(true).catch(() => {});
    list = { configured: true, models: ci.modelIds.length, error: ci.lastListError, sample: ci.modelIds.slice(0, 60) };
  }
  const seen = new Set<string>();
  const jobs: Promise<ModelCheck>[] = [];
  for (const role of ROLES) {
    for (const { choice, provider } of router.choices(role).slice(0, perRole)) {
      const key = `${role}|${choice.provider}|${choice.model}`;
      if (seen.has(key)) continue;
      seen.add(key);
      jobs.push(
        (async (): Promise<ModelCheck> => {
          const started = Date.now();
          const base = { role, provider: choice.provider, model: choice.model };
          try {
            const signal = AbortSignal.timeout(60_000);
            if (role === "actor" || role === "actor_easy") {
              const s = provider.actor(choice, "You test tools. Call the tool `ping` once.", [
                { name: "ping", description: "Answers pong.", input_schema: { type: "object", properties: {} } },
              ], signal);
              const t = await s.next({ user: [{ type: "text", text: "Here is a screen. Call ping." }, { type: "image", mime: "image/png", data: PIXEL }] });
              return { ...base, ok: true, ms: Date.now() - started, sample: t.calls.length ? `called ${t.calls[0]!.name}` : `answered: ${t.text.slice(0, 60)}` };
            }
            const user: Part[] = [{ type: "text", text: 'Reply with JSON only: {"ok": true}' }];
            if (SEES.has(role)) user.push({ type: "image", mime: "image/png", data: PIXEL });
            const r = await provider.once(choice, "You answer test requests.", user, 300, signal);
            return { ...base, ok: !r.refused, ms: Date.now() - started, sample: r.text.slice(0, 80), ...(r.refused ? { error: "declined" } : {}) };
          } catch (e) {
            const err = e as Error & { status?: number; error?: unknown };
            const detail = err.error ? ` ${JSON.stringify(err.error).slice(0, 300)}` : "";
            return { ...base, ok: false, ms: Date.now() - started, error: `${err.status ? `${err.status} ` : ""}${err.message}${detail}`.slice(0, 500) };
          }
        })(),
      );
    }
  }
  return { list, checks: await Promise.all(jobs) };
}
