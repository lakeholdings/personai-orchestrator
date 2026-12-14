/**
 * The model router: which model plays each role, in order of preference, and what each costs.
 * The first choice whose provider has a key is used; on an error the next one is tried.
 * Everything can be changed without a code change through AGENT_MODELS_JSON / AGENT_PRICES_JSON.
 */
import type { ModelChoice, Provider, ProviderName, Role, Usage } from "./types.js";

export const DEFAULT_ROUTES: Record<Role, ModelChoice[]> = {
  // Plans once per task and judges risky steps: the strongest models, medium effort.
  planner: [
    { provider: "anthropic", model: "claude-opus-5-5", effort: "medium" },
    { provider: "openai", model: "gpt-6.2-sol", effort: "medium" },
    { provider: "gemini", model: "gemini-3.8-flash", effort: "medium" },
  ],
  // Acts step by step with a picture each turn: most of the tokens, so a mid-price model.
  actor: [
    { provider: "anthropic", model: "claude-sonnet-5-5", effort: "medium" },
    { provider: "openai", model: "gpt-6.2-sol", effort: "medium" },
    { provider: "gemini", model: "gemini-3.8-flash", effort: "medium" },
  ],
  // Confirms the target before anything is sent or paid, and that the task really got done.
  checker: [
    { provider: "anthropic", model: "claude-opus-5-5", effort: "medium" },
    { provider: "openai", model: "gpt-6.2-sol", effort: "medium" },
    { provider: "gemini", model: "gemini-3.8-flash", effort: "medium" },
  ],
  // Writes the short note for the person: the cheapest models.
  summarizer: [
    { provider: "anthropic", model: "claude-haiku-5-5", effort: "low" },
    { provider: "openai", model: "gpt-6-luna", effort: "low" },
    { provider: "gemini", model: "gemini-3.5-flash-lite", effort: "low" },
  ],
};

/** US dollars per million tokens. Cache writes cost 1.25x input unless listed. */
export interface Price { input: number; output: number; cache_read?: number; cache_write?: number }

export const DEFAULT_PRICES: Record<string, Price> = {
  "claude-opus-5-5": { input: 4, output: 20, cache_read: 0.2 },
  "claude-sonnet-5-5": { input: 2, output: 10, cache_read: 0.1 },
  "claude-haiku-5-5": { input: 0.1, output: 0.5, cache_read: 0.01 },
  "gpt-6.2-sol": { input: 2, output: 10, cache_read: 0.2 },
  "gpt-6.1-terra": { input: 0.5, output: 2.5, cache_read: 0.05 },
  "gpt-6-luna": { input: 0.05, output: 0.25, cache_read: 0.005 },
  // Not confirmed from Google's price page (blocked from the build machine): set AGENT_PRICES_JSON.
  "gemini-3.8-flash": { input: 0.5, output: 3, cache_read: 0.05 },
  "gemini-3.5-flash-lite": { input: 0.1, output: 0.4, cache_read: 0.01 },
};

/** Unknown models are priced like the most expensive one, so a missing price never undercharges. */
const FALLBACK_PRICE: Price = { input: 10, output: 50, cache_read: 1 };

export function costUsd(model: string, u: Usage, prices: Record<string, Price>): number {
  const p = prices[model] ?? FALLBACK_PRICE;
  return (
    (u.input * p.input + u.output * p.output + u.cache_read * (p.cache_read ?? p.input * 0.1) + u.cache_write * (p.cache_write ?? p.input * 1.25)) /
    1_000_000
  );
}

export class Router {
  constructor(
    readonly providers: Partial<Record<ProviderName, Provider>>,
    readonly routes: Record<Role, ModelChoice[]> = DEFAULT_ROUTES,
    readonly prices: Record<string, Price> = DEFAULT_PRICES,
  ) {}

  /** The choices for a role whose provider is set up, best first. */
  choices(role: Role): { choice: ModelChoice; provider: Provider }[] {
    return this.routes[role].flatMap((choice) => {
      const provider = this.providers[choice.provider];
      return provider ? [{ choice, provider }] : [];
    });
  }

  get ready(): boolean {
    return (["planner", "actor", "checker", "summarizer"] as Role[]).every((r) => this.choices(r).length > 0);
  }
}

export function parseRoutes(json: string | undefined): Record<Role, ModelChoice[]> {
  if (!json) return DEFAULT_ROUTES;
  const r = JSON.parse(json) as Partial<Record<Role, ModelChoice[]>>;
  return { ...DEFAULT_ROUTES, ...r };
}

export function parsePrices(json: string | undefined): Record<string, Price> {
  if (!json) return DEFAULT_PRICES;
  return { ...DEFAULT_PRICES, ...(JSON.parse(json) as Record<string, Price>) };
}
