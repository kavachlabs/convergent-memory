/**
 * GitHub App client for docs PRs. Deliberately has NO merge operation: a human always approves.
 * `fetch` is injectable; `getToken` returns an installation token scoped to the docs repo only.
 */

export interface GitHubApp {
  /** Read a file. Null if it does not exist. */
  getFile(a: { repo: string; path: string; ref: string }): Promise<{ content: string; sha: string } | null>;
  /** Create `branch` from the head of `base`. created=false if it already existed. */
  createBranch(a: { repo: string; base: string; branch: string }): Promise<{ created: boolean }>;
  /** Create or update a file on `branch`. */
  commitFile(a: { repo: string; branch: string; path: string; content: string; message: string }): Promise<{ commit_sha: string }>;
  openPullRequest(a: {
    repo: string;
    base: string;
    head: string;
    title: string;
    body: string;
  }): Promise<{ number: number; url: string }>;
}

export class GitHubError extends Error {
  constructor(
    readonly status: number,
    readonly op: string,
  ) {
    super(`GitHub ${op} failed with ${status}`);
    this.name = "GitHubError";
  }
}

export interface GitHubAppOptions {
  getToken: () => Promise<string> | string;
  fetch?: typeof fetch;
  apiBase?: string;
}

const b64 = (s: string): string => {
  const bytes = new TextEncoder().encode(s);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
};
const unb64 = (s: string): string => {
  const bin = atob(s.replace(/\s/g, ""));
  return new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0)));
};
const encPath = (p: string): string => p.split("/").map(encodeURIComponent).join("/");

export function createGitHubApp(opts: GitHubAppOptions): GitHubApp {
  const f = opts.fetch ?? fetch;
  const base = opts.apiBase ?? "https://api.github.com";
  async function call(method: string, path: string, op: string, body?: unknown, okStatuses: number[] = []): Promise<{ status: number; json: any }> {
    const res = await f(base + path, {
      method,
      headers: {
        authorization: `Bearer ${await opts.getToken()}`,
        accept: "application/vnd.github+json",
        "x-github-api-version": "2022-11-28",
        "user-agent": "convergent-memory-dream",
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    if (!res.ok && !okStatuses.includes(res.status)) throw new GitHubError(res.status, op);
    let json: unknown = null;
    try {
      json = await res.json();
    } catch {
      /* empty body */
    }
    return { status: res.status, json };
  }

  return {
    async getFile({ repo, path, ref }) {
      const r = await call("GET", `/repos/${repo}/contents/${encPath(path)}?ref=${encodeURIComponent(ref)}`, "getFile", undefined, [404]);
      if (r.status === 404) return null;
      return { content: unb64(String(r.json.content ?? "")), sha: String(r.json.sha) };
    },
    async createBranch({ repo, base: baseBranch, branch }) {
      const ref = await call("GET", `/repos/${repo}/git/ref/heads/${encPath(baseBranch)}`, "getRef");
      const r = await call("POST", `/repos/${repo}/git/refs`, "createBranch", { ref: `refs/heads/${branch}`, sha: ref.json.object.sha }, [422]);
      return { created: r.status !== 422 };
    },
    async commitFile({ repo, branch, path, content, message }) {
      const existing = await this.getFile({ repo, path, ref: branch });
      const r = await call("PUT", `/repos/${repo}/contents/${encPath(path)}`, "commitFile", {
        message,
        content: b64(content),
        branch,
        ...(existing ? { sha: existing.sha } : {}),
      });
      return { commit_sha: String(r.json.commit.sha) };
    },
    async openPullRequest({ repo, base: baseBranch, head, title, body }) {
      const r = await call("POST", `/repos/${repo}/pulls`, "openPullRequest", { title, head, base: baseBranch, body, maintainer_can_modify: false });
      return { number: Number(r.json.number), url: String(r.json.html_url) };
    },
  };
}
