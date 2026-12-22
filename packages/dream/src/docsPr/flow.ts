import {
  CLAIM_ID_RE,
  HEX64_RE,
  MAX_EXIT_CODE,
  MAX_RANGE_LENGTH,
  MIN_EXIT_CODE,
  isValidRange,
  parseFix,
  parseRoomId,
  type Fix,
  type FixKind,
} from "@cm/shared";
import { nodeIds, type GraphStore } from "../graph/types";
import type { GitHubApp } from "./github";
import {
  DocsPrError,
  PATH_RE,
  REPO_RE,
  SAFE_VALUE_RE,
  renderDocsPr,
  renderNote,
  type DocsPrClaim,
  type DocsPrEvidence,
  type DocsPrInput,
  type RenderedDocsPr,
} from "./template";

export interface OpenedPr {
  number: number;
  url: string;
  branch: string;
  rendered: RenderedDocsPr;
}

export type OpenDocsPrInput = Omit<DocsPrInput, "current_content">;

export class DocsFileMissing extends Error {
  constructor() {
    super("docs file not found at base");
    this.name = "DocsFileMissing";
  }
}

/**
 * Draft a docs PR: read the vendor's file, render the fixed template, branch, commit, open the PR.
 * Idempotent per (claim, repo): a second call returns null and opens nothing. Never merges.
 */
export async function openDocsPr(
  deps: { github: GitHubApp; store?: GraphStore; now?: () => number },
  input: OpenDocsPrInput,
): Promise<OpenedPr | null> {
  const now = deps.now ?? Date.now;
  const key = `docspr:${input.claim.claim_id}:${input.repo}`;
  if (deps.store && (await deps.store.hasApplied(key))) return null;

  const file = await deps.github.getFile({ repo: input.repo, path: input.docs_path, ref: input.base });
  if (!file) throw new DocsFileMissing();
  const rendered = renderDocsPr({ ...input, current_content: file.content });

  await deps.github.createBranch({ repo: input.repo, base: input.base, branch: rendered.branch });
  await deps.github.commitFile({
    repo: input.repo,
    branch: rendered.branch,
    path: rendered.docs_path,
    content: rendered.new_content,
    message: rendered.commit_message,
  });
  const pr = await deps.github.openPullRequest({
    repo: input.repo,
    base: input.base,
    head: rendered.branch,
    title: rendered.title,
    body: rendered.body,
  });
  if (deps.store) {
    await deps.store.patchNodeProps(nodeIds.claim(input.claim.claim_id), {
      docs_pr: { repo: input.repo, number: pr.number, url: pr.url, state: "open", at: now() },
    });
    await deps.store.markApplied(key, now());
  }
  return { number: pr.number, url: pr.url, branch: rendered.branch, rendered };
}

export type PrOutcome = "merged" | "rejected";

/**
 * Record how a docs PR ended. A rejected PR is a signal (counted on the claim), never a deletion:
 * the claim stays live until the docs actually change and its section hash moves.
 */
export async function recordPrOutcome(store: GraphStore, claimId: string, outcome: PrOutcome, at: number): Promise<boolean> {
  const id = nodeIds.claim(claimId);
  const node = await store.getNode(id);
  if (!node) return false;
  const prev = (node.props.docs_pr ?? {}) as Record<string, unknown>;
  const rejections = typeof node.props.docs_pr_rejections === "number" ? node.props.docs_pr_rejections : 0;
  await store.patchNodeProps(id, {
    docs_pr: { ...prev, state: outcome, at },
    ...(outcome === "rejected" ? { docs_pr_rejections: rejections + 1 } : {}),
  });
  return true;
}

export interface DraftPrPreviewOptions {
  /** Optional "owner/name" repo slug override. Derived deterministically from each claim's room when omitted. */
  repo?: string;
  /** Optional exact room id filter. */
  room?: string;
  /** Maximum previews to render (1..200, default 50). */
  limit?: number;
}

export interface DraftPrPreview {
  claim_id: string;
  room: string;
  error_sig: string;
  section_hash: string;
  version_range: string;
  kind: FixKind;
  fix: Fix;
  principals: number;
  vendors: number;
  log_index: number;
  repo: string;
  base: string;
  branch: string;
  docs_path: string;
  commit_message: string;
  title: string;
  note: string;
  diff: string;
  body: string;
}

function cleanRepoToken(raw: string, fallback: string): string {
  const s = raw
    .replace(/[^A-Za-z0-9_.-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80);
  return s || fallback;
}

function cleanPathToken(raw: string, fallback: string): string {
  let decoded = raw;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    decoded = raw;
  }
  const s = decoded
    .replace(/[^A-Za-z0-9._@-]+/g, "-")
    .replace(/^\.+/, "")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);
  return !s || s === "." || s === ".." ? fallback : s;
}

function derivePreviewTarget(
  room: string,
  repoOverride?: string,
): { repo: string; docs_path: string; section_heading: string; page_title: string } | null {
  if (!SAFE_VALUE_RE.test(room)) return null;
  const parsed = parseRoomId(room);
  if (!parsed.ok) return null;
  const k = parsed.value;

  let derivedRepo: string;
  let docs_path: string;
  let section_heading: string;
  let page_title: string;

  if (k.surface === "web") {
    const host = cleanRepoToken(k.origin.replace(/:\d+$/, ""), "web");
    derivedRepo = `${host}/docs`;
    const segs = k.path
      .split("/")
      .filter(Boolean)
      .map((s) => cleanPathToken(s, "section"))
      .slice(0, 6);
    const rel = segs.length === 0 ? "index" : segs.join("/").replace(/\.md$/i, "");
    docs_path = `docs/${rel}.md`.slice(0, 190);
    section_heading = segs.length > 0 ? segs[segs.length - 1]! : "Overview";
    page_title = `${host}${k.path}`;
  } else if (k.surface === "pkg") {
    const reg = cleanRepoToken(k.registry, "pkg");
    const rawParts = k.name.split("/").filter(Boolean);
    if (k.registry === "npm" && k.name.startsWith("@") && rawParts.length >= 2) {
      derivedRepo = `${cleanRepoToken(rawParts[0]!.slice(1), reg)}/${cleanRepoToken(rawParts[1]!, "docs")}`;
    } else if (k.registry === "go" && rawParts.length >= 3) {
      derivedRepo = `${cleanRepoToken(rawParts[1]!, "go")}/${cleanRepoToken(rawParts[2]!, "docs")}`;
    } else {
      derivedRepo = `${reg}/${cleanRepoToken(k.name, "docs")}`;
    }
    const pathSegs = rawParts.map((s) => cleanPathToken(s, "pkg")).slice(0, 5);
    docs_path = `docs/${reg}/${pathSegs.join("/")}.md`.slice(0, 190);
    section_heading = "Migration Notes";
    page_title = `${k.registry}/${k.name}`;
  } else {
    const tool = cleanRepoToken(k.tool, "cli");
    derivedRepo = `cli/${tool}`;
    docs_path = `docs/cli/${tool}.md`;
    section_heading = "CLI Reference";
    page_title = `cli:${k.tool}`;
  }

  const repo = repoOverride ?? derivedRepo;
  if (!REPO_RE.test(repo) || !PATH_RE.test(docs_path) || !SAFE_VALUE_RE.test(section_heading) || !SAFE_VALUE_RE.test(page_title)) {
    return null;
  }
  return { repo, docs_path, section_heading, page_title };
}

/**
 * Render deterministic, `SAFE_VALUE_RE`-sanitized Docs-PR previews from active converged claims in `store`
 * using `docsPr/template.ts` — with ZERO external GitHub or HTTP calls.
 */
export async function buildDraftPrPreviews(
  store: GraphStore,
  opts: DraftPrPreviewOptions = {},
): Promise<DraftPrPreview[]> {
  if (opts.repo !== undefined && !REPO_RE.test(opts.repo)) {
    throw new DocsPrError("bad repo");
  }
  const limit = opts.limit ?? 50;
  if (!Number.isInteger(limit) || limit < 1 || limit > 200) {
    throw new DocsPrError("bad limit");
  }

  const nodes = await store.nodesByType("Claim", { origin: "converged" });
  const active = nodes
    .filter((n) => {
      if (n.origin !== "converged" || n.t_invalid !== null) return false;
      if (n.props.state !== "active") return false;
      if (opts.room !== undefined && n.props.room !== opts.room) return false;
      return true;
    })
    .sort((a, b) => {
      const pa = typeof a.props.promoted_at === "number" ? a.props.promoted_at : a.t_valid;
      const pb = typeof b.props.promoted_at === "number" ? b.props.promoted_at : b.t_valid;
      if (pb !== pa) return pb - pa;
      return String(a.props.claim_id ?? a.id).localeCompare(String(b.props.claim_id ?? b.id));
    });

  const out: DraftPrPreview[] = [];
  for (const node of active) {
    if (out.length >= limit) break;
    const p = node.props;
    const claim_id = typeof p.claim_id === "string" ? p.claim_id : "";
    const room = typeof p.room === "string" ? p.room : "";
    const error_sig = typeof p.error_sig === "string" ? p.error_sig : "";
    const section_hash = typeof p.section_hash === "string" ? p.section_hash : "";
    const version_range = typeof p.version_range === "string" ? p.version_range : "";

    if (!CLAIM_ID_RE.test(claim_id) || !HEX64_RE.test(error_sig) || !HEX64_RE.test(section_hash)) continue;
    if (!version_range || version_range.length > MAX_RANGE_LENGTH || !isValidRange(version_range) || !SAFE_VALUE_RE.test(version_range)) {
      continue;
    }

    const parsedFix = parseFix(p.kind, p.fix);
    if (!parsedFix.ok) continue;

    const target = derivePreviewTarget(room, opts.repo);
    if (!target) continue;

    const principals = typeof p.principals === "number" && Number.isInteger(p.principals) && p.principals >= 0 ? p.principals : 0;
    const vendors = typeof p.vendors === "number" && Number.isInteger(p.vendors) && p.vendors >= 0 ? p.vendors : 0;
    const log_index = typeof p.log_index === "number" && Number.isInteger(p.log_index) && p.log_index >= 0 ? p.log_index : 0;

    const rawEv = typeof p.evidence === "object" && p.evidence !== null ? (p.evidence as Record<string, unknown>) : null;
    const before_status =
      typeof rawEv?.before_status === "number" && Number.isInteger(rawEv.before_status) && rawEv.before_status >= 100 && rawEv.before_status <= 599
        ? rawEv.before_status
        : 400;
    const after_status =
      typeof rawEv?.after_status === "number" && Number.isInteger(rawEv.after_status) && rawEv.after_status >= 100 && rawEv.after_status <= 599
        ? rawEv.after_status
        : 200;
    const before_exit_code =
      typeof rawEv?.before_exit_code === "number" &&
      Number.isInteger(rawEv.before_exit_code) &&
      rawEv.before_exit_code >= MIN_EXIT_CODE &&
      rawEv.before_exit_code <= MAX_EXIT_CODE
        ? rawEv.before_exit_code
        : undefined;
    const after_exit_code =
      typeof rawEv?.after_exit_code === "number" &&
      Number.isInteger(rawEv.after_exit_code) &&
      rawEv.after_exit_code >= MIN_EXIT_CODE &&
      rawEv.after_exit_code <= MAX_EXIT_CODE
        ? rawEv.after_exit_code
        : undefined;

    const claim: DocsPrClaim = {
      claim_id,
      room,
      error_sig,
      section_hash,
      version_range,
      kind: parsedFix.value.kind,
      fix: parsedFix.value.fix,
    } as DocsPrClaim;

    const evidence: DocsPrEvidence = {
      orgs: principals,
      vendors,
      versions: [version_range],
      before_status,
      after_status,
      ...(before_exit_code !== undefined ? { before_exit_code } : {}),
      ...(after_exit_code !== undefined ? { after_exit_code } : {}),
      log_index,
    };

    const current_content = [
      `# ${target.page_title}`,
      "",
      `## ${target.section_heading}`,
      "",
      `Reference documentation for \`${room}\` (section \`${section_hash.slice(0, 12)}\`).`,
      "",
    ].join("\n");

    try {
      const note = renderNote(claim, evidence);
      const rendered = renderDocsPr({
        repo: target.repo,
        base: "main",
        docs_path: target.docs_path,
        section_heading: target.section_heading,
        claim,
        evidence,
        current_content,
      });
      out.push({
        claim_id,
        room,
        error_sig,
        section_hash,
        version_range,
        kind: parsedFix.value.kind,
        fix: parsedFix.value.fix as Fix,
        principals,
        vendors,
        log_index,
        repo: target.repo,
        base: "main",
        branch: rendered.branch,
        docs_path: rendered.docs_path,
        commit_message: rendered.commit_message,
        title: rendered.title,
        note,
        diff: rendered.diff,
        body: rendered.body,
      });
    } catch (e) {
      if (e instanceof DocsPrError) continue;
      throw e;
    }
  }

  return out;
}
