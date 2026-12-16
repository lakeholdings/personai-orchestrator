/**
 * The hosted agent ("the brain"): shared types. A task is planned, acted out on the person's
 * computer through the same MCP path outside AIs use, checked, and summarized. Each of those
 * roles can run on a different model; the router picks one and falls back between providers.
 */

/** One piece of a message: text or a picture (screenshots from the computer). */
export type Part = { type: "text"; text: string } | { type: "image"; mime: string; data: string };

export type Role = "classifier" | "planner" | "actor_easy" | "actor" | "checker" | "summarizer";
export type Effort = "low" | "medium" | "high";
export type ProviderName = "cheapinference" | "anthropic" | "openai" | "gemini";

export interface ModelChoice {
  provider: ProviderName;
  model: string;
  effort?: Effort;
  /** The organization's own provider key (BYOK): the customer pays the provider, not credits. */
  byok?: boolean;
}

/** Tokens a model call used, by kind, for pricing. */
export interface Usage {
  input: number;
  output: number;
  cache_read: number;
  cache_write: number;
}

export interface ToolDef {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}

export interface ToolCall {
  id: string;
  name: string;
  args: Record<string, unknown>;
}

export interface ToolResult {
  id: string;
  parts: Part[];
  is_error?: boolean;
}

export interface ActorTurn {
  text: string;
  calls: ToolCall[];
  usage: Usage;
  /** The model stopped without asking for a tool (it should have called `done`). */
  ended: boolean;
  refused?: boolean;
  /** The model that actually answered, if the provider says (a router may swap models). */
  served?: string;
}

/** A multi-turn, tool-using conversation on one model. History is append-only. */
export interface ActorSession {
  readonly choice: ModelChoice;
  /** First turn: the task. Later turns: the results of the calls the model asked for, plus any note. */
  next(input: { results?: ToolResult[]; user?: Part[] }): Promise<ActorTurn>;
}

export interface Provider {
  readonly name: ProviderName;
  /** One request, no tools: planner, checker, summarizer. */
  once(choice: ModelChoice, system: string, user: Part[], maxTokens: number, signal?: AbortSignal): Promise<{ text: string; usage: Usage; refused?: boolean; served?: string }>;
  actor(choice: ModelChoice, system: string, tools: ToolDef[], signal?: AbortSignal): ActorSession;
}

export const NO_USAGE: Usage = { input: 0, output: 0, cache_read: 0, cache_write: 0 };
