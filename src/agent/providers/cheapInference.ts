/**
 * CheaperInference (cheaperinference.com): one key, many models, below list price. It's the
 * first choice for every role. Every request asks for zero data retention (`zdr: true`), since
 * screenshots of the person's computer go through it.
 *
 * Claude models go through its Anthropic-compatible Messages endpoint (keeps thinking blocks,
 * pictures in tool results and prompt caching as Anthropic does them); everything else through
 * its OpenAI-compatible Chat Completions endpoint.
 *
 * Which models exist (with zero retention) is read from GET /v1/models?zdr=true and refreshed
 * every hour; the router skips models that aren't in that list.
 */
import type { ActorSession, ModelChoice, Part, Provider, ToolDef } from "../types.js";
import { AnthropicProvider } from "./anthropic.js";
import { OpenAICompatProvider } from "./openaiCompat.js";

export const CI_BASE = "https://api.cheaperinference.com";
const REFRESH_MS = 60 * 60_000;

export interface CiModelInfo {
  id: string;
  /** US dollars per million tokens, when the catalog says. */
  input?: number;
  output?: number;
}

export class CheapInferenceProvider implements Provider {
  readonly name = "cheapinference" as const;
  private claude: AnthropicProvider;
  private other: OpenAICompatProvider;
  private models: Map<string, CiModelInfo> | null = null;
  private fetchedAt = 0;
  private loading: Promise<void> | null = null;
  /** Why the last model-list read failed, for the test page. */
  lastListError: string | null = null;

  constructor(
    private apiKey: string,
    private base = CI_BASE,
    private fetchImpl: typeof fetch = fetch,
    inner?: { claude?: AnthropicProvider; other?: OpenAICompatProvider },
  ) {
    const extraBody = { zdr: true };
    this.claude = inner?.claude ?? new AnthropicProvider(apiKey, undefined, { baseURL: base, extraBody, serverFallbacks: false });
    this.other = inner?.other ?? new OpenAICompatProvider("cheapinference", apiKey, undefined, { baseURL: `${base}/v1`, extraBody });
  }

  private pick(model: string): Provider {
    return model.startsWith("claude-") ? this.claude : this.other;
  }

  once(choice: ModelChoice, system: string, user: Part[], maxTokens: number, signal?: AbortSignal) {
    return this.pick(choice.model).once(choice, system, user, maxTokens, signal);
  }

  actor(choice: ModelChoice, system: string, tools: ToolDef[], signal?: AbortSignal): ActorSession {
    return this.pick(choice.model).actor(choice, system, tools, signal);
  }

  /** Reads the model list (zero-retention models only). Failures keep the last list. */
  async refresh(force = false): Promise<void> {
    if (!force && this.models && Date.now() - this.fetchedAt < REFRESH_MS) return;
    this.loading ??= (async () => {
      try {
        const r = await this.fetchImpl(`${this.base}/v1/models?zdr=true`, { headers: { authorization: `Bearer ${this.apiKey}` } });
        if (!r.ok) throw new Error(`models list answered ${r.status}`);
        const body = (await r.json()) as { data?: Record<string, unknown>[] };
        const map = new Map<string, CiModelInfo>();
        for (const m of body.data ?? []) {
          if (typeof m.id !== "string") continue;
          map.set(m.id, { id: m.id, ...priceOf(m) });
        }
        if (map.size) {
          this.models = map;
          this.fetchedAt = Date.now();
          this.lastListError = null;
        } else {
          this.lastListError = "the model list was empty";
        }
      } catch (e) {
        this.lastListError = (e as Error).message;
        throw e;
      } finally {
        this.loading = null;
      }
    })();
    return this.loading;
  }

  /** null = not known yet (the router then tries the model anyway). */
  has(model: string): boolean | null {
    return this.models ? this.models.has(model) : null;
  }

  info(model: string): CiModelInfo | undefined {
    return this.models?.get(model);
  }

  get modelIds(): string[] {
    return [...(this.models?.keys() ?? [])];
  }
}

/** Prices from a catalog entry, if it has any we recognise (per token or per million). */
function priceOf(m: Record<string, unknown>): { input?: number; output?: number } {
  const p = (m.pricing ?? m.price ?? null) as Record<string, unknown> | null;
  if (!p) return {};
  const num = (v: unknown) => (typeof v === "number" ? v : typeof v === "string" && v.trim() !== "" ? Number(v) : NaN);
  const perM = (keys: string[], perTokenKeys: string[]) => {
    for (const k of keys) if (Number.isFinite(num(p[k]))) return num(p[k]);
    for (const k of perTokenKeys) if (Number.isFinite(num(p[k]))) return num(p[k]) * 1_000_000;
    return undefined;
  };
  const input = perM(["input_per_million", "input_per_1m", "input"], ["prompt", "input_per_token"]);
  const output = perM(["output_per_million", "output_per_1m", "output"], ["completion", "output_per_token"]);
  // A per-token figure read as per-million would be absurdly small; refuse anything below $0.001/M.
  return {
    ...(input !== undefined && input >= 0.001 ? { input } : {}),
    ...(output !== undefined && output >= 0.001 ? { output } : {}),
  };
}
