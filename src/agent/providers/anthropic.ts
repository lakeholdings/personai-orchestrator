/**
 * Anthropic models through the official SDK. Conversations are append-only (the response's
 * content goes back unchanged), so thinking blocks and prompt caching keep working.
 * Server-side fallbacks are on: if a model declines, the API reruns the turn on a suitable model.
 */
import Anthropic from "@anthropic-ai/sdk";
import type { ActorSession, ActorTurn, ModelChoice, Part, Provider, ToolDef, ToolResult, Usage } from "../types.js";

type Block = Anthropic.Beta.BetaContentBlockParam;
type Msg = Anthropic.Beta.BetaMessageParam;

const FALLBACK_MODELS = /^claude-(opus-5-5|opus-5|sonnet-5-5|fable-5-[12])$/;

const toBlocks = (parts: Part[]): Block[] =>
  parts.map((p) =>
    p.type === "text"
      ? { type: "text", text: p.text }
      : { type: "image", source: { type: "base64", media_type: p.mime as "image/png", data: p.data } },
  );

const usageOf = (u: Anthropic.Beta.BetaUsage): Usage => ({
  input: u.input_tokens ?? 0,
  output: u.output_tokens ?? 0,
  cache_read: u.cache_read_input_tokens ?? 0,
  cache_write: u.cache_creation_input_tokens ?? 0,
});

export interface AnthropicOptions {
  /** Another Anthropic-compatible endpoint (e.g. CheaperInference). */
  baseURL?: string;
  /** Extra body fields, e.g. {zdr: true}. */
  extraBody?: Record<string, unknown>;
  /** Anthropic's own server-side refusal fallbacks (direct API only). */
  serverFallbacks?: boolean;
}

export class AnthropicProvider implements Provider {
  readonly name: Provider["name"] = "anthropic";
  private client: Anthropic;
  private opts: AnthropicOptions;

  constructor(apiKey: string, client?: Anthropic, opts: AnthropicOptions = {}) {
    this.opts = { serverFallbacks: true, ...opts };
    this.client = client ?? new Anthropic({ apiKey, maxRetries: 2, timeout: 5 * 60_000, ...(opts.baseURL ? { baseURL: opts.baseURL } : {}) });
  }

  /** Models that refused our optional settings once: sent without them from then on. */
  private plain = new Set<string>();

  private async create(choice: ModelChoice, body: { system: string; messages: Msg[]; tools?: Anthropic.Beta.BetaTool[]; max_tokens: number }, signal?: AbortSignal) {
    const send = (extras: boolean) =>
      this.client.beta.messages.create(
        {
          model: choice.model,
          max_tokens: body.max_tokens,
          system: body.system,
          messages: body.messages,
          ...(body.tools?.length ? { tools: body.tools } : {}),
          ...(extras
            ? {
                cache_control: { type: "ephemeral" },
                output_config: { effort: choice.effort ?? "medium" },
                // Server-side fallbacks exist for these models only (Haiku has none).
                ...(this.opts.serverFallbacks && FALLBACK_MODELS.test(choice.model) ? { betas: ["server-side-fallback-2026-07-01"], fallbacks: "default" } : {}),
              }
            : {}),
          ...this.opts.extraBody,
        } as Anthropic.Beta.MessageCreateParamsNonStreaming,
        { signal },
      );
    if (this.plain.has(choice.model)) return send(false);
    try {
      return await send(true);
    } catch (e) {
      // A compatible endpoint (or an older model) may not take caching/effort settings: retry plain.
      if ((e as { status?: number }).status !== 400) throw e;
      const r = await send(false);
      this.plain.add(choice.model);
      return r;
    }
  }

  async once(choice: ModelChoice, system: string, user: Part[], maxTokens: number, signal?: AbortSignal) {
    const r = await this.create(choice, { system, messages: [{ role: "user", content: toBlocks(user) }], max_tokens: maxTokens }, signal);
    const text = r.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n");
    return { text, usage: usageOf(r.usage), refused: r.stop_reason === "refusal", served: r.model };
  }

  actor(choice: ModelChoice, system: string, tools: ToolDef[], signal?: AbortSignal): ActorSession {
    const messages: Msg[] = [];
    const defs: Anthropic.Beta.BetaTool[] = tools.map((t) => ({
      name: t.name,
      description: t.description,
      input_schema: t.input_schema as Anthropic.Beta.BetaTool.InputSchema,
    }));
    const create = this.create.bind(this);
    return {
      choice,
      async next(input): Promise<ActorTurn> {
        const content: Block[] = [];
        for (const r of input.results ?? []) {
          content.push({
            type: "tool_result",
            tool_use_id: r.id,
            is_error: r.is_error ?? false,
            content: toBlocks(r.parts.length ? r.parts : [{ type: "text", text: "(no output)" }]) as Anthropic.Beta.BetaToolResultBlockParam["content"],
          });
        }
        content.push(...toBlocks(input.user ?? []));
        messages.push({ role: "user", content });
        const r = await create(choice, { system, messages, tools: defs, max_tokens: 16_000 }, signal);
        // Append the response unchanged: thinking blocks and fallback markers must go back as-is.
        messages.push({ role: "assistant", content: r.content as unknown as Block[] });
        const calls = r.content.flatMap((b) =>
          b.type === "tool_use" ? [{ id: b.id, name: b.name, args: (b.input ?? {}) as Record<string, unknown> }] : [],
        );
        const text = r.content.flatMap((b) => (b.type === "text" ? [b.text] : [])).join("\n");
        return { text, calls, usage: usageOf(r.usage), ended: calls.length === 0, refused: r.stop_reason === "refusal", served: r.model };
      },
    };
  }
}
