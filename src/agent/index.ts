/** Builds the hosted agent from settings: one provider per API key that is set. */
import type { Ctx } from "../context.js";
import { AnthropicProvider } from "./providers/anthropic.js";
import { OpenAICompatProvider } from "./providers/openaiCompat.js";
import { CheapInferenceProvider } from "./providers/cheapInference.js";
import { parsePrices, parseRoutes, Router } from "./router.js";
import { AgentService } from "./runner.js";
import type { Provider, ProviderName } from "./types.js";

export function routerFromConfig(config: Ctx["config"]): Router {
  const providers: Partial<Record<ProviderName, Provider>> = {};
  if (config.CHEAP_INFERENCE) providers.cheapinference = new CheapInferenceProvider(config.CHEAP_INFERENCE, config.CHEAP_INFERENCE_BASE_URL);
  if (config.ANTHROPIC_API_KEY) providers.anthropic = new AnthropicProvider(config.ANTHROPIC_API_KEY);
  // Direct OpenAI must go through a fixed-IP proxy, which this server doesn't have: only via AGENT_MODELS_JSON.
  if (config.OPENAI_API_KEY) providers.openai = new OpenAICompatProvider("openai", config.OPENAI_API_KEY);
  if (config.GEMINI_API_KEY) providers.gemini = new OpenAICompatProvider("gemini", config.GEMINI_API_KEY);
  return new Router(providers, parseRoutes(config.AGENT_MODELS_JSON), parsePrices(config.AGENT_PRICES_JSON));
}

export function agentFromConfig(ctx: Ctx, router: Router = routerFromConfig(ctx.config)): AgentService {
  return new AgentService(ctx, router, {
    maxSteps: ctx.config.AGENT_MAX_STEPS,
    maxCreditsPerTask: ctx.config.AGENT_MAX_CREDITS_PER_TASK,
    markup: ctx.config.CREDIT_MARKUP,
    askTimeoutS: ctx.config.AGENT_ASK_TIMEOUT_S,
    maxRequestBytes: ctx.config.AGENT_MAX_REQUEST_BYTES,
  });
}
