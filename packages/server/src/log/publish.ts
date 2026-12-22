/**
 * External root publication (spec section 7: "external root publication"). The Log DO hands every signed tree head
 * to a publisher; this one POSTs it as JSON to a configured URL (a transparency witness, an archive, a webhook that
 * commits to git). Configure with LOG_PUBLISH_URL (+ LOG_PUBLISH_TOKEN). The pull-based alternative (cron fetches
 * GET /v1/log/head and commits it to a git repo / static site) needs no config here: see deploy/README.
 */

import type { TreeHead } from "@cm/shared";

export interface HttpRootPublisherOptions {
  url: string;
  token?: string;
  fetch?: typeof fetch;
  timeoutMs?: number;
}

/** POST {tree_size, root, at, log_key, sig}; throws on a network error or a non-2xx answer. */
export function createHttpRootPublisher(opts: HttpRootPublisherOptions) {
  return async (head: TreeHead): Promise<void> => {
    const res = await (opts.fetch ?? fetch)(opts.url, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "idempotency-key": `sth-${head.tree_size}-${head.root.slice(0, 16)}`,
        ...(opts.token ? { authorization: `Bearer ${opts.token}` } : {}),
      },
      body: JSON.stringify(head),
      signal: AbortSignal.timeout(opts.timeoutMs ?? 15_000),
    });
    await res.body?.cancel();
    if (!res.ok) throw new Error(`root publisher returned ${res.status}`);
  };
}
