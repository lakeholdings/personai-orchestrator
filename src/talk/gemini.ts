/**
 * Gemini Live (BidiGenerateContent over WebSocket), called directly with GEMINI_API_KEY.
 * One instance = one live conversation. Audio and frames go up as they arrive; audio, transcripts
 * and tool calls come back. When Google asks us to move (goAway) or the socket drops, it reconnects
 * with the last session-resumption handle so the conversation carries on.
 */
import { EventEmitter } from "node:events";
import WebSocket from "ws";

export interface LiveFunction {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface LiveSetup {
  model: string;
  system: string;
  functions: LiveFunction[];
  /** "AUDIO" gives spoken replies (plus transcripts); text cards are always tool calls. */
  spoken: boolean;
  voice?: string;
  /** Push-to-talk: the client marks speech with activity start/end instead of automatic detection. */
  manualActivity: boolean;
}

export interface LiveUsage {
  prompt: number;
  response: number;
  total: number;
  /** Prompt tokens by modality (AUDIO, IMAGE, TEXT...), for measuring cost per minute. */
  byModality: Record<string, number>;
}

export interface LiveEvents {
  ready: [];
  audio: [pcm24k: Buffer];
  input_transcript: [text: string, final: boolean];
  output_transcript: [text: string];
  tool_call: [calls: { id: string; name: string; args: Record<string, unknown> }[]];
  tool_cancel: [ids: string[]];
  interrupted: [];
  turn_complete: [];
  usage: [u: LiveUsage];
  closed: [reason: string];
}

const DEFAULT_URL = "wss://generativelanguage.googleapis.com/ws/google.ai.generativelanguage.v1beta.GenerativeService.BidiGenerateContent";

let discovered: { model: string; at: number } | null = null;

/**
 * Asks Google which models this key can use for live sessions (bidiGenerateContent) and picks
 * one, preferring names with "live". Cached for an hour.
 */
export async function findLiveModel(apiKey: string, notThis: string, log: { warn: (o: object, m: string) => void } | null): Promise<string | null> {
  if (!log) return null; // tests point at a fake server: nothing to discover
  if (discovered && Date.now() - discovered.at < 3600_000 && discovered.model !== notThis) return discovered.model;
  const names: string[] = [];
  let page = "";
  for (let i = 0; i < 5; i++) {
    const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models?pageSize=200${page ? `&pageToken=${page}` : ""}`, {
      headers: { "x-goog-api-key": apiKey },
      signal: AbortSignal.timeout(10_000),
    });
    if (!r.ok) {
      log.warn({ status: r.status }, "talk: couldn't list Gemini models");
      return null;
    }
    const j = (await r.json()) as { models?: { name: string; supportedGenerationMethods?: string[] }[]; nextPageToken?: string };
    for (const m of j.models ?? []) if (m.supportedGenerationMethods?.includes("bidiGenerateContent")) names.push(m.name.replace(/^models\//, ""));
    if (!j.nextPageToken) break;
    page = encodeURIComponent(j.nextPageToken);
  }
  const want = notThis.replace(/^models\//, "");
  const candidates = names.filter((n) => n !== want);
  const score = (n: string) => (/live/.test(n) ? 4 : 0) + (/native-audio|audio/.test(n) ? 2 : 0) + (/preview|exp/.test(n) ? 0 : 1);
  candidates.sort((a, b) => score(b) - score(a) || b.localeCompare(a, undefined, { numeric: true }));
  log.warn({ live_models: names.slice(0, 20) }, "talk: Gemini live models for this key");
  const pick = candidates[0] ?? null;
  if (pick) discovered = { model: pick, at: Date.now() };
  return pick;
}

export class GeminiLive extends EventEmitter<LiveEvents> {
  private ws: WebSocket | null = null;
  private handle: string | null = null;
  private closedByUs = false;
  private reconnects = 0;
  private ready = false;
  private queue: string[] = [];

  constructor(
    private apiKey: string,
    private setup: LiveSetup,
    private url = DEFAULT_URL,
  ) {
    super();
  }

  setModel(model: string) {
    this.setup = { ...this.setup, model };
  }

  /** Opens the connection and waits for setupComplete. */
  async connect(): Promise<void> {
    await new Promise<void>((resolve, reject) => {
      const sep = this.url.includes("?") ? "&" : "?";
      const ws = new WebSocket(`${this.url}${sep}key=${encodeURIComponent(this.apiKey)}`);
      this.ws = ws;
      this.ready = false;
      const timer = setTimeout(() => {
        reject(new Error("Gemini Live did not answer in time"));
        ws.terminate();
      }, 15_000);
      ws.on("open", () => ws.send(JSON.stringify({ setup: this.setupMessage() })));
      ws.on("message", (data) => {
        let m: Record<string, unknown>;
        try {
          m = JSON.parse(data.toString()) as Record<string, unknown>;
        } catch {
          return;
        }
        if ("setupComplete" in m && !this.ready) {
          clearTimeout(timer);
          this.ready = true;
          for (const q of this.queue.splice(0)) ws.send(q);
          this.emit("ready");
          resolve();
          return;
        }
        this.onMessage(m);
      });
      ws.on("error", (err) => {
        clearTimeout(timer);
        if (!this.ready) reject(new Error(`Gemini Live connection failed: ${err.message}`));
      });
      ws.on("close", (code, reason) => {
        clearTimeout(timer);
        if (this.ws !== ws) return;
        this.ws = null;
        const wasReady = this.ready;
        this.ready = false;
        if (!wasReady) {
          reject(new Error(`Gemini Live refused the session (${code}${reason.length ? `: ${reason.toString().slice(0, 200)}` : ""})`));
          return;
        }
        if (this.closedByUs) return this.emit("closed", "ended");
        void this.resume(`closed ${code}`);
      });
    });
  }

  private setupMessage() {
    const s = this.setup;
    return {
      model: s.model.startsWith("models/") ? s.model : `models/${s.model}`,
      generationConfig: {
        responseModalities: ["AUDIO"],
        ...(s.voice ? { speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: s.voice } } } } : {}),
      },
      systemInstruction: { parts: [{ text: s.system }] },
      tools: [{ functionDeclarations: s.functions }],
      realtimeInputConfig: s.manualActivity ? { automaticActivityDetection: { disabled: true } } : {},
      inputAudioTranscription: {},
      outputAudioTranscription: {},
      // Long sessions: Google drops the oldest turns instead of ending the session, and we can
      // reconnect into the same conversation.
      contextWindowCompression: { slidingWindow: {} },
      sessionResumption: this.handle ? { handle: this.handle } : {},
    };
  }

  /** Reconnects into the same conversation after goAway or a dropped socket. */
  private async resume(why: string): Promise<void> {
    if (this.closedByUs) return;
    if (!this.handle || this.reconnects >= 5) return void this.emit("closed", `lost (${why})`);
    this.reconnects++;
    const old = this.ws;
    this.ws = null;
    old?.removeAllListeners("close");
    old?.close();
    try {
      await this.connect();
    } catch (e) {
      this.emit("closed", `lost (${(e as Error).message})`);
    }
  }

  private onMessage(m: Record<string, unknown>): void {
    const usage = m.usageMetadata as Record<string, unknown> | undefined;
    if (usage) {
      const byModality: Record<string, number> = {};
      for (const d of (usage.promptTokensDetails as { modality?: string; tokenCount?: number }[] | undefined) ?? []) {
        if (d.modality) byModality[d.modality] = (byModality[d.modality] ?? 0) + (d.tokenCount ?? 0);
      }
      this.emit("usage", {
        prompt: Number(usage.promptTokenCount ?? 0),
        response: Number(usage.responseTokenCount ?? 0),
        total: Number(usage.totalTokenCount ?? 0),
        byModality,
      });
    }
    const sc = m.serverContent as Record<string, unknown> | undefined;
    if (sc) {
      const turn = sc.modelTurn as { parts?: { inlineData?: { data?: string; mimeType?: string } }[] } | undefined;
      for (const p of turn?.parts ?? []) {
        if (p.inlineData?.data && (p.inlineData.mimeType ?? "audio").startsWith("audio")) {
          this.emit("audio", Buffer.from(p.inlineData.data, "base64"));
        }
      }
      const it = sc.inputTranscription as { text?: string } | undefined;
      if (it?.text) this.emit("input_transcript", it.text, true);
      const iit = sc.interimInputTranscription as { text?: string } | undefined;
      if (iit?.text) this.emit("input_transcript", iit.text, false);
      const ot = sc.outputTranscription as { text?: string } | undefined;
      if (ot?.text) this.emit("output_transcript", ot.text);
      if (sc.interrupted) this.emit("interrupted");
      if (sc.turnComplete) this.emit("turn_complete");
    }
    const tc = m.toolCall as { functionCalls?: { id?: string; name?: string; args?: Record<string, unknown> }[] } | undefined;
    if (tc?.functionCalls?.length) {
      this.emit(
        "tool_call",
        tc.functionCalls.map((c, i) => ({ id: c.id ?? `call_${Date.now()}_${i}`, name: c.name ?? "", args: c.args ?? {} })),
      );
    }
    const cancel = m.toolCallCancellation as { ids?: string[] } | undefined;
    if (cancel?.ids?.length) this.emit("tool_cancel", cancel.ids);
    const upd = m.sessionResumptionUpdate as { newHandle?: string; resumable?: boolean } | undefined;
    if (upd?.resumable && upd.newHandle) this.handle = upd.newHandle;
    if (m.goAway) void this.resume("goAway");
  }

  private send(msg: unknown): void {
    const s = JSON.stringify(msg);
    if (this.ws && this.ready && this.ws.readyState === WebSocket.OPEN) this.ws.send(s);
    else if (this.queue.length < 50) this.queue.push(s);
  }

  /** 16-bit little-endian mono PCM at 16 kHz. */
  sendAudio(pcm16k: Buffer): void {
    if (!this.ready) return; // audio from while reconnecting is dropped, not queued
    this.send({ realtimeInput: { audio: { data: pcm16k.toString("base64"), mimeType: "audio/pcm;rate=16000" } } });
  }

  sendFrame(jpeg: Buffer, mime = "image/jpeg"): void {
    if (!this.ready) return;
    this.send({ realtimeInput: { video: { data: jpeg.toString("base64"), mimeType: mime } } });
  }

  /** Something the person typed: a turn of its own. */
  sendText(text: string): void {
    this.send({ realtimeInput: { text } });
  }

  /** A note from the system (a task finished, a step was blocked): added to the conversation. */
  sendNote(text: string, respond: boolean): void {
    this.send({ clientContent: { turns: [{ role: "user", parts: [{ text }] }], turnComplete: respond } });
  }

  activity(kind: "start" | "end"): void {
    this.send({ realtimeInput: kind === "start" ? { activityStart: {} } : { activityEnd: {} } });
  }

  audioStreamEnd(): void {
    this.send({ realtimeInput: { audioStreamEnd: true } });
  }

  toolResponse(responses: { id: string; name: string; response: Record<string, unknown> }[]): void {
    this.send({ toolResponse: { functionResponses: responses } });
  }

  close(): void {
    this.closedByUs = true;
    this.ws?.close();
    this.ws = null;
  }
}
