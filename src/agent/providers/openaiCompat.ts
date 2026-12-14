/**
 * OpenAI models, and Gemini through Google's OpenAI-compatible endpoint, with Chat Completions
 * and function tools. Pictures can't go in a tool message there, so a screenshot from a tool
 * result follows as a user message right after it.
 */
import OpenAI from "openai";
import type { ActorSession, ActorTurn, ModelChoice, Part, Provider, ProviderName, ToolDef, Usage } from "../types.js";

type Msg = OpenAI.Chat.Completions.ChatCompletionMessageParam;
type UserPart = OpenAI.Chat.Completions.ChatCompletionContentPart;

const GEMINI_BASE = "https://generativelanguage.googleapis.com/v1beta/openai/";

const userParts = (parts: Part[]): UserPart[] =>
  parts.map((p) =>
    p.type === "text" ? { type: "text", text: p.text } : { type: "image_url", image_url: { url: `data:${p.mime};base64,${p.data}` } },
  );

const usageOf = (u: OpenAI.Completions.CompletionUsage | undefined): Usage => {
  const cached = u?.prompt_tokens_details?.cached_tokens ?? 0;
  return { input: Math.max(0, (u?.prompt_tokens ?? 0) - cached), output: u?.completion_tokens ?? 0, cache_read: cached, cache_write: 0 };
};

const effortOf = (choice: ModelChoice) => choice.effort ?? "medium";

export class OpenAICompatProvider implements Provider {
  private client: OpenAI;

  constructor(
    readonly name: ProviderName,
    apiKey: string,
    client?: OpenAI,
    private opts: { baseURL?: string; extraBody?: Record<string, unknown> } = {},
  ) {
    const baseURL = opts.baseURL ?? (name === "gemini" ? GEMINI_BASE : undefined);
    this.client = client ?? new OpenAI({ apiKey, maxRetries: 2, timeout: 5 * 60_000, ...(baseURL ? { baseURL } : {}) });
  }

  /** Models that refused reasoning_effort once: sent without it from then on. */
  private plain = new Set<string>();

  private async create(choice: ModelChoice, messages: Msg[], tools: OpenAI.Chat.Completions.ChatCompletionTool[] | undefined, maxTokens: number, signal?: AbortSignal) {
    const send = (extras: boolean) =>
      this.client.chat.completions.create(
        {
          model: choice.model,
          messages,
          max_completion_tokens: maxTokens,
          ...(extras ? { reasoning_effort: effortOf(choice) } : {}),
          ...(tools?.length ? { tools } : {}),
          ...this.opts.extraBody,
        } as OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming,
        { signal },
      );
    if (this.plain.has(choice.model)) return send(false);
    try {
      return await send(true);
    } catch (e) {
      if ((e as { status?: number }).status !== 400) throw e;
      const r = await send(false);
      this.plain.add(choice.model);
      return r;
    }
  }

  async once(choice: ModelChoice, system: string, user: Part[], maxTokens: number, signal?: AbortSignal) {
    const r = await this.create(choice, [{ role: "system", content: system }, { role: "user", content: userParts(user) }], undefined, maxTokens, signal);
    const m = r.choices[0]?.message;
    return { text: m?.content ?? "", usage: usageOf(r.usage), refused: Boolean(m?.refusal), served: r.model };
  }

  actor(choice: ModelChoice, system: string, tools: ToolDef[], signal?: AbortSignal): ActorSession {
    const messages: Msg[] = [{ role: "system", content: system }];
    const defs: OpenAI.Chat.Completions.ChatCompletionTool[] = tools.map((t) => ({
      type: "function",
      function: { name: t.name, description: t.description, parameters: t.input_schema },
    }));
    const create = this.create.bind(this);
    return {
      choice,
      async next(input): Promise<ActorTurn> {
        const pictures: Part[] = [];
        for (const r of input.results ?? []) {
          const text = r.parts.flatMap((p) => (p.type === "text" ? [p.text] : [])).join("\n");
          const imgs = r.parts.filter((p) => p.type === "image");
          messages.push({
            role: "tool",
            tool_call_id: r.id,
            content: (r.is_error ? "ERROR: " : "") + (text || "(no text)") + (imgs.length ? `\n(${imgs.length} picture(s) follow in the next message)` : ""),
          });
          pictures.push(...imgs);
        }
        const extra = [...pictures, ...(input.user ?? [])];
        if (extra.length) messages.push({ role: "user", content: userParts(extra) });
        const r = await create(choice, messages, defs, 16_000, signal);
        const m = r.choices[0]?.message;
        messages.push({ role: "assistant", content: m?.content ?? "", ...(m?.tool_calls?.length ? { tool_calls: m.tool_calls } : {}) } as Msg);
        const calls = (m?.tool_calls ?? []).flatMap((c) => {
          if (c.type !== "function") return [];
          let args: Record<string, unknown> = {};
          try { args = JSON.parse(c.function.arguments || "{}"); } catch { args = { _unparsed: c.function.arguments }; }
          return [{ id: c.id, name: c.function.name, args }];
        });
        return { text: m?.content ?? "", calls, usage: usageOf(r.usage), ended: calls.length === 0, refused: Boolean(m?.refusal), served: r.model };
      },
    };
  }
}
