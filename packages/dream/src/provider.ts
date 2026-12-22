/**
 * Model provider (external API). Nothing here depends on Workers AI. Model output is advisory only:
 * it must never be copied into served claim data (claims are closed, typed objects).
 */

export interface ModelProvider {
  complete(req: { system: string; prompt: string; maxTokens?: number }): Promise<string>;
}

/** Generic JSON-over-HTTP provider: POST { system, prompt, max_tokens } -> { text }. */
export function createHttpModelProvider(opts: { url: string; apiKey?: string; fetch?: typeof fetch }): ModelProvider {
  const f = opts.fetch ?? fetch;
  return {
    async complete(req) {
      const res = await f(opts.url, {
        method: "POST",
        headers: { "content-type": "application/json", ...(opts.apiKey ? { authorization: `Bearer ${opts.apiKey}` } : {}) },
        body: JSON.stringify({ system: req.system, prompt: req.prompt, max_tokens: req.maxTokens ?? 512 }),
      });
      if (!res.ok) throw new Error(`model provider returned ${res.status}`);
      const j = (await res.json()) as { text?: unknown };
      if (typeof j.text !== "string") throw new Error("model provider returned no text");
      return j.text;
    },
  };
}
