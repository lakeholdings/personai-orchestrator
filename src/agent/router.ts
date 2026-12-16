/**
 * The model router: which model plays each role, in order of preference, and what each costs.
 * The first choice whose provider has a key is used; on an error the next one is tried.
 * Everything can be changed without a code change through AGENT_MODELS_JSON / AGENT_PRICES_JSON.
 */
import { CheapInferenceProvider } from "./providers/cheapInference.js";
import type { ModelChoice, Provider, ProviderName, Role, Usage } from "./types.js";
import { AnthropicProvider } from "./providers/anthropic.js";
import { OpenAICompatProvider } from "./providers/openaiCompat.js";
import type { UsableKey } from "../store/byok.js";

/**
 * A provider on an organization's own key (BYOK). Direct to the provider only, never through a
 * reseller; OpenAI is told not to store the conversation, and Anthropic's own fallbacks are off so
 * every call stays on the model the organization chose.
 */
export function byokProvider(k: UsableKey): Provider {
  if (k.provider === "anthropic") return new AnthropicProvider(k.key, undefined, { serverFallbacks: false });
  if (k.provider === "openai") return new OpenAICompatProvider("openai", k.key, undefined, { extraBody: { store: false } });
  return new OpenAICompatProvider("gemini", k.key);
}

const CI = "cheapinference" as const;

/**
 * CheaperInference first for every role (cheapest, zero retention), several models deep, because
 * the router skips any it doesn't list. Direct Anthropic is the last resort if its key is set.
 * Direct OpenAI is left out: it has to go through a fixed-IP proxy, which the server doesn't have.
 */
export const DEFAULT_ROUTES: Record<Role, ModelChoice[]> = {
  // Rates each task easy or hard from its wording: text only, so the cheapest models.
  classifier: [
    { provider: CI, model: "gpt-5.6-luna", effort: "low" },
    { provider: CI, model: "deepseek-v4.1-flash", effort: "low" },
    { provider: CI, model: "claude-haiku-5.5", effort: "low" },
    { provider: "anthropic", model: "claude-haiku-5-5", effort: "low" },
  ],
  // Plans once per task: the strongest models, medium effort.
  planner: [
    { provider: CI, model: "claude-opus-5.5", effort: "low" },
    { provider: CI, model: "claude-sonnet-5.5", effort: "low" },
    { provider: CI, model: "claude-opus-4.8", effort: "low" },
    { provider: CI, model: "gpt-5.6-sol", effort: "low" },
    { provider: "anthropic", model: "claude-opus-5-5", effort: "low" },
  ],
  // Acts on easy tasks: cheap models that can see screenshots (about a tenth of Sonnet's price).
  // Two failed steps or a checker rejection moves the task up to "actor".
  actor_easy: [
    { provider: CI, model: "gemini-3.8-flash", effort: "low" },
    { provider: CI, model: "glm-5.3-flash", effort: "low" },
    { provider: CI, model: "gpt-5.6-luna", effort: "low" },
    { provider: CI, model: "deepseek-v4.1-flash", effort: "low" },
  ],
  // Acts on hard tasks, and takes over easy ones that stall: a mid-price model that sees.
  actor: [
    { provider: CI, model: "claude-sonnet-5.5", effort: "low" },
    { provider: CI, model: "claude-sonnet-5", effort: "low" },
    { provider: CI, model: "gemini-3.8-flash", effort: "low" },
    { provider: CI, model: "gpt-5.6-terra", effort: "low" },
    { provider: "anthropic", model: "claude-sonnet-5-5", effort: "low" },
  ],
  // Confirms the target before anything is sent, and that the task really got done.
  checker: [
    { provider: CI, model: "claude-opus-5.5", effort: "low" },
    { provider: CI, model: "claude-sonnet-5.5", effort: "low" },
    { provider: CI, model: "claude-opus-4.8", effort: "low" },
    { provider: CI, model: "gpt-5.6-sol", effort: "low" },
    { provider: "anthropic", model: "claude-opus-5-5", effort: "low" },
  ],
  // Writes the short note for the person: the cheapest models.
  summarizer: [
    { provider: CI, model: "claude-haiku-5.5", effort: "low" },
    { provider: CI, model: "gpt-5.6-luna", effort: "low" },
    { provider: CI, model: "deepseek-v4.1-flash", effort: "low" },
    { provider: CI, model: "claude-sonnet-5.5", effort: "low" },
    { provider: "anthropic", model: "claude-haiku-5-5", effort: "low" },
  ],
};

/** US dollars per million tokens. Cache writes cost 1.25x input unless listed. */
export interface Price { input: number; output: number; cache_read?: number; cache_write?: number }

// List prices; CheaperInference charges at or below list, so this never undercharges. Its own
// catalog prices are used instead when its model list includes them.
export const DEFAULT_PRICES: Record<string, Price> = {
  "claude-fable-5-2": { input: 8, output: 40, cache_read: 0.2 },
  "claude-opus-5": { input: 5, output: 25, cache_read: 0.5 },
  "claude-opus-4-8": { input: 5, output: 25, cache_read: 0.5 },
  "claude-sonnet-5": { input: 2, output: 10, cache_read: 0.2 },
  "gpt-5.6-sol": { input: 4, output: 20, cache_read: 0.4 },
  "gpt-5.6-terra": { input: 2, output: 12, cache_read: 0.2 },
  "gpt-5.6-luna": { input: 0.2, output: 1.2, cache_read: 0.02 },
  "deepseek-v4.1-flash": { input: 0.15, output: 0.6, cache_read: 0.015 },
  "glm-5.3-flash": { input: 0.15, output: 0.5, cache_read: 0.015 },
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

/** "claude-sonnet-5.5" (CheaperInference) and "claude-sonnet-5-5" (Anthropic) are the same model. */
const priceKey = (model: string) => (model.startsWith("claude-") ? model.replace(/\./g, "-") : model);

export function costUsd(model: string, u: Usage, prices: Record<string, Price>): number {
  const p = prices[model] ?? prices[priceKey(model)] ?? FALLBACK_PRICE;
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

  /** Builds the provider for an organization's own key (tests swap in a fake). */
  byokProvider: (k: UsableKey) => Provider = byokProvider;

  /** The choices for a role whose provider is set up (and lists the model, if it says), best first. */
  choices(role: Role): { choice: ModelChoice; provider: Provider }[] {
    return this.routes[role].flatMap((choice) => {
      const provider = this.providers[choice.provider];
      if (!provider) return [];
      const ci = provider instanceof CheapInferenceProvider ? provider : null;
      if (ci && ci.has(choice.model) === false) return [];
      return [{ choice, provider }];
    });
  }

  /** Price of a model: CheaperInference's catalog price if it has one, else the table. */
  cost(choice: ModelChoice, u: Usage): number {
    const provider = this.providers[choice.provider];
    const info = provider instanceof CheapInferenceProvider ? provider.info(choice.model) : undefined;
    if (info?.input !== undefined && info.output !== undefined) {
      const table = this.prices[choice.model] ?? this.prices[priceKey(choice.model)];
      const ratio = table ? info.input / table.input : 1;
      const p: Price = { input: info.input, output: info.output, cache_read: table?.cache_read !== undefined ? table.cache_read * ratio : undefined };
      return costUsd(choice.model, u, { [choice.model]: p });
    }
    return costUsd(choice.model, u, this.prices);
  }

  /** Loads CheaperInference's model list (best effort) before a task. */
  async prepare(): Promise<void> {
    const ci = this.providers.cheapinference;
    if (ci instanceof CheapInferenceProvider) await ci.refresh().catch(() => {});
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
