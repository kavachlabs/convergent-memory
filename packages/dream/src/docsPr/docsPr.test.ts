import { describe, expect, it } from "vitest";
import { createGitHubApp, GitHubError, type GitHubApp } from "./github";
import { DocsPrError, SAFE_VALUE_RE, insertUnderHeading, noteFor, renderDocsPr, type DocsPrInput } from "./template";
import { buildDraftPrPreviews, openDocsPr, recordPrOutcome } from "./flow";
import { unifiedDiff } from "./diff";
import { MemoryGraphStore } from "../graph/memory";
import { ingestEvent } from "../graph/ingest";
import { nodeIds } from "../graph/types";
import { HEX_A, HEX_B, clmId, promotion } from "../testutil";

const DOC = "# API\n\nIntro.\n\n## Charge\n\nSend a POST.\n\n## Refund\n\nOther.\n";

const input = (o: Partial<DocsPrInput> = {}): DocsPrInput => ({
  repo: "acme/docs",
  base: "main",
  docs_path: "docs/api/charge.md",
  section_heading: "Charge",
  claim: {
    claim_id: clmId(1),
    room: "web:docs.acme.dev/api/charge",
    error_sig: HEX_A,
    section_hash: HEX_B,
    version_range: ">=5.0.0 <6",
    kind: "add_header",
    fix: { symbol: "POST /v2/charge", header: "X-Idempotency-Key", value_kind: "uuid" },
  },
  evidence: { orgs: 4, vendors: 2, versions: [">=5.0.0 <6"], before_status: 400, after_status: 200, log_index: 42 },
  current_content: DOC,
  ...o,
});

describe("renderDocsPr", () => {
  it("renders the fixed template with section diff and evidence", () => {
    const r = renderDocsPr(input());
    expect(r.new_content).toContain("## Charge\n\n> **Note:** `POST /v2/charge` requires the `X-Idempotency-Key` header (uuid).");
    expect(r.new_content).toContain("Send a POST.");
    expect(r.diff).toContain("+> **Note:**");
    expect(r.diff).toContain("@@");
    for (const needle of [
      "| Independent organisations | 4 |",
      "| Model vendors | 2 |",
      "| Versions | `>=5.0.0 <6` |",
      "| Status before the fix | 400 |",
      "| Status after the fix | 200 |",
      "| Transparency log index | 42 |",
      "never merged automatically",
      "Close without merging",
    ]) expect(r.body).toContain(needle);
    expect(r.branch).toMatch(/^cm\/docs-add-header-[a-z0-9]+$/);
  });

  it("covers every fix kind with a fixed sentence", () => {
    const s = (kind: string, fix: unknown) => noteFor(kind as never, fix as never);
    expect(s("rename_param", { symbol: "f", from: "a", to: "b" })).toBe("For `f`, the parameter `a` is now `b`.");
    expect(s("remove_param", { symbol: "f", param: "p" })).toBe("For `f`, the parameter `p` was removed.");
    expect(s("rename_import", { module: "m", from: "a", to: "b" })).toContain("import `b` instead of `a`");
    expect(s("move_import", { name: "X", from_module: "m1", to_module: "m2" })).toBe("Import `X` from `m2` instead of `m1`.");
    expect(s("rename_symbol", { from: "oldFn", to: "newFn" })).toBe("Use `newFn` instead of `oldFn`.");
    expect(s("change_default", { symbol: "f", option: "o", value: false })).toContain("`false`");
    expect(s("change_default", { symbol: "f", option: "o", value: "fast" })).toContain("`fast`");
    expect(s("min_version", { target: "runtime", name: "node", version: "20" })).toBe("Requires runtime `node` version `20` or later.");
    expect(s("config_key", { file: "a.toml", from: "x.y", to: "x.z" })).toContain("`a.toml`");
    expect(s("make_async", { symbol: "cookies", await_call: true })).toBe("Calls to `cookies` are now asynchronous and must be awaited.");
    expect(s("replace_chain", { from_symbol: "z.string.email", to_symbol: "z.email" })).toBe("Use `z.email` instead of `z.string.email`.");
    expect(s("move_response_field", { symbol: "client.responses.create", from_path: "choices.0.text", to_path: "output_text" })).toBe(
      "On `client.responses.create`, read `output_text` instead of `choices.0.text`.",
    );
  });

  it("refuses values that could inject markup, and bad inputs", () => {
    const bad = (fix: unknown) => () => noteFor("rename_param", fix as never);
    expect(bad({ symbol: "f`; rm -rf /", from: "a", to: "b" })).toThrow(DocsPrError);
    expect(bad({ symbol: "f\n# injected", from: "a", to: "b" })).toThrow(DocsPrError);
    expect(bad({ symbol: "", from: "a", to: "b" })).toThrow(DocsPrError);
    expect(() => renderDocsPr(input({ repo: "evil/../x" }))).toThrow(/repo/);
    expect(() => renderDocsPr(input({ docs_path: "../../etc/passwd" }))).toThrow(/path/);
    expect(() => renderDocsPr(input({ section_heading: "Nope" }))).toThrow(/heading/);
    expect(() => renderDocsPr(input({ evidence: { ...input().evidence, orgs: -1 } }))).toThrow(/evidence/);
    expect(() => renderDocsPr(input({ evidence: { ...input().evidence, before_exit_code: 256 } }))).toThrow(/exit code/);
    expect(() => renderDocsPr(input({ evidence: { ...input().evidence, after_exit_code: -1 } }))).toThrow(/exit code/);
  });

  it("renders optional exit_code evidence rows when provided", () => {
    const r = renderDocsPr(input({ evidence: { ...input().evidence, before_exit_code: 1, after_exit_code: 0 } }));
    expect(r.body).toContain("| Exit code before the fix | 1 |");
    expect(r.body).toContain("| Exit code after the fix | 0 |");
  });

  it("uses a safe fence when the docs contain backticks", () => {
    const doc = "## Charge\n\n```js\ncode\n```\n";
    const r = renderDocsPr(input({ current_content: doc }));
    expect(r.body).toContain("````diff");
  });

  it("insertUnderHeading / unifiedDiff basics", () => {
    expect(insertUnderHeading("## A\ntext", "a", "NOTE")).toBe("## A\n\nNOTE\n\ntext");
    expect(unifiedDiff("p", "x", "x")).toBe("");
  });
});

function fakeGitHub() {
  const calls: { method: string; path: string; body?: any }[] = [];
  const files = new Map<string, string>([["docs/api/charge.md", DOC]]);
  const fetchFn = (async (url: string, init: RequestInit) => {
    const u = new URL(url);
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ method, path: u.pathname + u.search, body });
    const j = (o: unknown, status = 200) => new Response(JSON.stringify(o), { status });
    if (method === "GET" && u.pathname.includes("/git/ref/heads/")) return j({ object: { sha: "basesha" } });
    if (method === "POST" && u.pathname.endsWith("/git/refs")) return j({}, 201);
    if (method === "GET" && u.pathname.includes("/contents/")) {
      const p = decodeURIComponent(u.pathname.split("/contents/")[1]!);
      const f = files.get(p);
      return f === undefined ? j({}, 404) : j({ content: btoa(f), sha: "filesha" });
    }
    if (method === "PUT" && u.pathname.includes("/contents/")) {
      files.set(decodeURIComponent(u.pathname.split("/contents/")[1]!), new TextDecoder().decode(Uint8Array.from(atob(body.content), (c) => c.charCodeAt(0))));
      return j({ commit: { sha: "commitsha" } });
    }
    if (method === "POST" && u.pathname.endsWith("/pulls")) return j({ number: 17, html_url: "https://github.com/acme/docs/pull/17" }, 201);
    return j({ message: "unexpected" }, 500);
  }) as unknown as typeof fetch;
  return { calls, files, github: createGitHubApp({ getToken: () => "tok", fetch: fetchFn }) };
}

describe("GitHub App flow", () => {
  it("opens a PR via branch, commit, pull; never merges; records on the claim", async () => {
    const { calls, github } = fakeGitHub();
    const store = new MemoryGraphStore();
    await ingestEvent(store, promotion(1));
    const { claim, repo, base, docs_path, section_heading, evidence } = input();
    const pr = await openDocsPr({ github, store, now: () => 9 }, { repo, base, docs_path, section_heading, claim, evidence });
    expect(pr).toMatchObject({ number: 17, url: "https://github.com/acme/docs/pull/17" });
    const put = calls.find((c) => c.method === "PUT")!;
    expect(put.body.branch).toBe(pr!.branch);
    expect(put.body.sha).toBe("filesha"); // updates the file on the new branch
    expect(calls.some((c) => /merge/.test(c.path))).toBe(false);
    expect(calls.filter((c) => c.method === "POST").map((c) => c.path)).toEqual(["/repos/acme/docs/git/refs", "/repos/acme/docs/pulls"]);
    expect((await store.getNode(nodeIds.claim(clmId(1))))!.props.docs_pr).toMatchObject({ number: 17, state: "open" });
    // idempotent
    const before = calls.length;
    expect(await openDocsPr({ github, store }, { repo, base, docs_path, section_heading, claim, evidence })).toBeNull();
    expect(calls.length).toBe(before);
  });

  it("a rejected PR is a signal, not a deletion", async () => {
    const store = new MemoryGraphStore();
    await ingestEvent(store, promotion(1));
    expect(await recordPrOutcome(store, clmId(1), "rejected", 50)).toBe(true);
    expect(await recordPrOutcome(store, clmId(1), "rejected", 60)).toBe(true);
    const n = (await store.getNode(nodeIds.claim(clmId(1))))!;
    expect(n.props).toMatchObject({ state: "active", docs_pr_rejections: 2, docs_pr: { state: "rejected" } });
    expect(n.t_invalid).toBeNull();
    expect((await store.servedClaims()).map((x) => x.id)).toEqual([n.id]);
    expect(await recordPrOutcome(store, "clm_missing", "merged", 1)).toBe(false);
  });

  it("GitHubApp exposes no merge method", () => {
    const app: GitHubApp = fakeGitHub().github;
    expect(Object.keys(app).sort()).toEqual(["commitFile", "createBranch", "getFile", "openPullRequest"]);
  });

  it("surfaces API errors and tolerates an existing branch", async () => {
    const f = (async (url: string, init: RequestInit) => {
      if (String(url).includes("/git/ref/")) return new Response(JSON.stringify({ object: { sha: "s" } }));
      if ((init.method ?? "GET") === "POST") return new Response("{}", { status: 422 });
      return new Response("{}", { status: 403 });
    }) as unknown as typeof fetch;
    const app = createGitHubApp({ getToken: () => "t", fetch: f });
    expect(await app.createBranch({ repo: "a/b", base: "main", branch: "x" })).toEqual({ created: false });
    await expect(app.openPullRequest({ repo: "a/b", base: "main", head: "x", title: "t", body: "b" })).rejects.toBeInstanceOf(GitHubError);
  });
});

describe("buildDraftPrPreviews", () => {
  it("synthesizes deterministic Docs-PR previews across web, pypi, go, and cli rooms using SAFE_VALUE_RE", async () => {
    expect(SAFE_VALUE_RE.test("clean.symbol")).toBe(true);
    expect(SAFE_VALUE_RE.test("bad`backtick")).toBe(false);
    expect(() => noteFor("exec_step" as never, {} as never)).toThrow(DocsPrError);

    const store = new MemoryGraphStore();
    await ingestEvent(store, promotion(1, { room: "pkg:pypi/pydantic", at: 100 }), { log_index: 10 });
    await ingestEvent(
      store,
      promotion(2, {
        room: "pkg:go/github.com/gin-gonic/gin",
        at: 200,
        kind: "rename_symbol",
        fix: { from: "Context.Bind", to: "Context.ShouldBind" },
      } as never),
      { log_index: 11 },
    );
    await ingestEvent(
      store,
      promotion(3, {
        room: "cli:supabase",
        at: 300,
        kind: "remove_param",
        fix: { symbol: "--legacy", param: "--legacy" },
      } as never),
      { log_index: 12 },
    );

    const previews = await buildDraftPrPreviews(store);
    expect(previews).toHaveLength(3);
    expect(previews.map((p) => [p.room, p.repo, p.docs_path, p.log_index])).toEqual([
      ["cli:supabase", "cli/supabase", "docs/cli/supabase.md", 12],
      ["pkg:go/github.com/gin-gonic/gin", "gin-gonic/gin", "docs/go/github.com/gin-gonic/gin.md", 11],
      ["pkg:pypi/pydantic", "pypi/pydantic", "docs/pypi/pydantic.md", 10],
    ]);

    const filtered = await buildDraftPrPreviews(store, { room: "pkg:pypi/pydantic", repo: "pydantic/pydantic" });
    expect(filtered).toHaveLength(1);
    expect(filtered[0]!.repo).toBe("pydantic/pydantic");
    expect(filtered[0]!.body).toContain("| Transparency log index | 10 |");
  });
});
