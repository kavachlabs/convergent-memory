/**
 * Model-provider adapter (section 9), used by the dream worker and offline jobs only.
 * A thin typed POST to MODEL_API_URL with MODEL_API_KEY as bearer. On Cloudflare, point MODEL_API_URL at an AI
 * Gateway URL; on workerd, at the provider directly. Same code either way.
 *
 * Request body is `{ model, system?, messages, max_tokens, temperature? }` (Messages-style). The response may be
 * Messages-style (`content: [{type:"text", text}]`) or chat-completions style (`choices[0].message.content`).
 */

import type { Env } from "../env";

export interface ModelMessage {
  role: "user" | "assistant";
  content: string;
}
export interface ModelRequest {
  model: string;
  system?: string;
  messages: ModelMessage[];
  max_tokens?: number;
  temperature?: number;
}
export interface ModelResponse {
  text: string;
  usage?: { input_tokens?: number; output_tokens?: number };
}

export class ModelError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
    this.name = "ModelError";
  }
}

export interface CallModelOptions {
  fetch?: typeof fetch;
  signal?: AbortSignal;
  /** Extra headers (e.g. "anthropic-version", AI Gateway headers). */
  headers?: Record<string, string>;
}

export async function callModel(
  env: Pick<Env, "MODEL_API_URL" | "MODEL_API_KEY">,
  req: ModelRequest,
  opts: CallModelOptions = {},
): Promise<ModelResponse> {
  if (!env.MODEL_API_URL) throw new ModelError(0, "MODEL_API_URL is not configured");
  const headers: Record<string, string> = { "content-type": "application/json", ...opts.headers };
  if (env.MODEL_API_KEY) headers["authorization"] = "Bearer " + env.MODEL_API_KEY;
  const res = await (opts.fetch ?? fetch)(env.MODEL_API_URL, {
    method: "POST",
    headers,
    body: JSON.stringify({ max_tokens: 1024, ...req }),
    signal: opts.signal,
  });
  // The provider's error body is not echoed: it may contain prompt text.
  if (!res.ok) throw new ModelError(res.status, `model API returned ${res.status}`);
  const j = (await res.json()) as Record<string, unknown>;
  const text = extractText(j);
  if (text === null) throw new ModelError(res.status, "unrecognised model response shape");
  const u = j.usage as Record<string, unknown> | undefined;
  const usage = u
    ? {
        input_tokens: num(u.input_tokens ?? u.prompt_tokens),
        output_tokens: num(u.output_tokens ?? u.completion_tokens),
      }
    : undefined;
  return usage ? { text, usage } : { text };
}

const num = (v: unknown): number | undefined => (typeof v === "number" ? v : undefined);

function extractText(j: Record<string, unknown>): string | null {
  const content = j.content;
  if (Array.isArray(content)) {
    return content
      .map((b) => (b && typeof b === "object" && (b as { type?: unknown }).type === "text" ? String((b as { text?: unknown }).text ?? "") : ""))
      .join("");
  }
  const choices = j.choices;
  if (Array.isArray(choices)) {
    const m = (choices[0] as { message?: { content?: unknown } } | undefined)?.message?.content;
    if (typeof m === "string") return m;
  }
  return null;
}
