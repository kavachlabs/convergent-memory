/**
 * The FIXED docs-PR template (spec section 8, docs-PR loop). Everything that reaches the PR is either
 * the vendor's own docs text, a closed claim field validated against a strict charset, or a number.
 * No agent-written free text exists anywhere in the pipeline, so none can be interpolated.
 */

import { MAX_EXIT_CODE, MIN_EXIT_CODE, type Fix, type FixByKind, type FixKind, type KindedFix } from "@cm/shared";
import { unifiedDiff } from "./diff";

export class DocsPrError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "DocsPrError";
  }
}

export type DocsPrClaim = KindedFix & {
  claim_id: string;
  room: string;
  error_sig: string;
  section_hash: string;
  version_range: string;
};

export interface DocsPrEvidence {
  /** Distinct organisations that converged. */
  orgs: number;
  vendors: number;
  /** Version ranges the claim was observed on. */
  versions: string[];
  before_status: number;
  after_status: number;
  before_exit_code?: number;
  after_exit_code?: number;
  /** Transparency-log index of the promotion. */
  log_index: number;
}

export interface DocsPrInput {
  /** "owner/name" of the vendor's docs repository (the App is installed on this repo only). */
  repo: string;
  base: string;
  /** Path of the docs file in the repo. */
  docs_path: string;
  /** Heading line of the section (as it appears in the file, without leading #), from the vendor's docs. */
  section_heading: string;
  claim: DocsPrClaim;
  evidence: DocsPrEvidence;
  /** Current content of docs_path at `base`. */
  current_content: string;
}

export interface RenderedDocsPr {
  branch: string;
  title: string;
  body: string;
  commit_message: string;
  docs_path: string;
  new_content: string;
  diff: string;
}

export const REPO_RE = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
export const BRANCH_RE = /^[A-Za-z0-9._/-]{1,100}$/;
export const PATH_RE = /^(?!\/)(?!.*\.\.)[A-Za-z0-9._/@ -]{1,200}$/;
/** Characters allowed in any interpolated claim value: printable ASCII minus backtick, no newlines. */
export const SAFE_VALUE_RE = /^[\x21-\x5f\x61-\x7e](?:[\x20-\x5f\x61-\x7e]*[\x21-\x5f\x61-\x7e])?$/;

function safe(v: unknown, what: string): string {
  const s = typeof v === "string" ? v : JSON.stringify(v);
  if (typeof s !== "string" || !SAFE_VALUE_RE.test(s) || s.length > 200) throw new DocsPrError(`unsafe value for ${what}`);
  return s;
}
const code = (v: unknown, what: string): string => "`" + safe(v, what) + "`";

/** One fixed sentence per fix kind. */
export function noteFor(kind: FixKind, fix: Fix): string {
  switch (kind) {
    case "rename_param": {
      const f = fix as FixByKind["rename_param"];
      return `For ${code(f.symbol, "symbol")}, the parameter ${code(f.from, "from")} is now ${code(f.to, "to")}.`;
    }
    case "remove_param": {
      const f = fix as FixByKind["remove_param"];
      return `For ${code(f.symbol, "symbol")}, the parameter ${code(f.param, "param")} was removed.`;
    }
    case "add_header": {
      const f = fix as FixByKind["add_header"];
      return `${code(f.symbol, "symbol")} requires the ${code(f.header, "header")} header (${safe(f.value_kind, "value_kind")}).`;
    }
    case "rename_import": {
      const f = fix as FixByKind["rename_import"];
      return `In ${code(f.module, "module")}, import ${code(f.to, "to")} instead of ${code(f.from, "from")}.`;
    }
    case "move_import": {
      const f = fix as FixByKind["move_import"];
      return `Import ${code(f.name, "name")} from ${code(f.to_module, "to_module")} instead of ${code(f.from_module, "from_module")}.`;
    }
    case "rename_symbol": {
      const f = fix as FixByKind["rename_symbol"];
      return `Use ${code(f.to, "to")} instead of ${code(f.from, "from")}.`;
    }
    case "change_default": {
      const f = fix as FixByKind["change_default"];
      return `For ${code(f.symbol, "symbol")}, the default of ${code(f.option, "option")} is now ${code(f.value, "value")}.`;
    }
    case "min_version": {
      const f = fix as FixByKind["min_version"];
      return `Requires ${safe(f.target, "target")} ${code(f.name, "name")} version ${code(f.version, "version")} or later.`;
    }
    case "config_key": {
      const f = fix as FixByKind["config_key"];
      return `In ${code(f.file, "file")}, the key ${code(f.from, "from")} is now ${code(f.to, "to")}.`;
    }
    case "make_async": {
      const f = fix as FixByKind["make_async"];
      if (f.await_call !== true) throw new DocsPrError("unsafe value for await_call");
      return `Calls to ${code(f.symbol, "symbol")} are now asynchronous and must be awaited.`;
    }
    case "replace_chain": {
      const f = fix as FixByKind["replace_chain"];
      return `Use ${code(f.to_symbol, "to_symbol")} instead of ${code(f.from_symbol, "from_symbol")}.`;
    }
    case "move_response_field": {
      const f = fix as FixByKind["move_response_field"];
      return `On ${code(f.symbol, "symbol")}, read ${code(f.to_path, "to_path")} instead of ${code(f.from_path, "from_path")}.`;
    }
    default:
      throw new DocsPrError("unknown fix kind");
  }
}

/** The block inserted under the section heading. */
export function renderNote(claim: DocsPrClaim, evidence: DocsPrEvidence): string {
  return [
    `> **Note:** ${noteFor(claim.kind, claim.fix as Fix)}`,
    `> Observed independently by ${evidence.orgs} organisations on ${evidence.versions.map((v) => code(v, "version range")).join(", ")}.`,
  ].join("\n");
}

/** Insert `note` directly under the heading line (a blank line before and after). */
export function insertUnderHeading(content: string, heading: string, note: string): string {
  const lines = content.split("\n");
  const want = heading.trim().toLowerCase();
  const idx = lines.findIndex((l) => {
    const m = /^#{1,6}\s+(.*?)\s*#*\s*$/.exec(l);
    return m !== null && m[1]!.trim().toLowerCase() === want;
  });
  if (idx < 0) throw new DocsPrError("section heading not found in docs file");
  const out = [...lines.slice(0, idx + 1), "", ...note.split("\n")];
  if (lines[idx + 1] !== "") out.push("");
  out.push(...lines.slice(idx + 1));
  return out.join("\n");
}

function fenceFor(text: string): string {
  let longest = 2;
  for (const m of text.matchAll(/`+/g)) longest = Math.max(longest, m[0].length);
  return "`".repeat(longest + 1);
}

function checkInput(i: DocsPrInput): void {
  if (!REPO_RE.test(i.repo)) throw new DocsPrError("bad repo");
  if (!BRANCH_RE.test(i.base)) throw new DocsPrError("bad base branch");
  if (!PATH_RE.test(i.docs_path)) throw new DocsPrError("bad docs path");
  const nums = [i.evidence.orgs, i.evidence.vendors, i.evidence.before_status, i.evidence.after_status, i.evidence.log_index];
  if (!nums.every((n) => Number.isInteger(n) && n >= 0)) throw new DocsPrError("bad evidence numbers");
  for (const ec of [i.evidence.before_exit_code, i.evidence.after_exit_code]) {
    if (ec !== undefined && (!Number.isInteger(ec) || ec < MIN_EXIT_CODE || ec > MAX_EXIT_CODE)) {
      throw new DocsPrError("bad evidence exit code");
    }
  }
  if (i.evidence.versions.length === 0) throw new DocsPrError("evidence needs at least one version range");
}

export function renderDocsPr(i: DocsPrInput): RenderedDocsPr {
  checkInput(i);
  const note = renderNote(i.claim, i.evidence);
  const new_content = insertUnderHeading(i.current_content, i.section_heading, note);
  const diff = unifiedDiff(i.docs_path, i.current_content, new_content);
  const fence = fenceFor(diff);
  const short = i.claim.claim_id.replace(/^clm_/, "").slice(-10).toLowerCase();
  const title = `docs: note on ${i.claim.kind.replace(/_/g, " ")} (${i.evidence.orgs} organisations converged)`;
  const body = [
    "## Proposed docs update (draft, human review required)",
    "",
    "Independent agents from several organisations hit the same failure on this section and converged on one fix.",
    "This pull request was drafted from a fixed template. It is never merged automatically.",
    "",
    "### Section diff",
    "",
    `${fence}diff`,
    diff,
    fence,
    "",
    "### Evidence",
    "",
    "| | |",
    "| --- | --- |",
    `| Independent organisations | ${i.evidence.orgs} |`,
    `| Model vendors | ${i.evidence.vendors} |`,
    `| Versions | ${i.evidence.versions.map((v) => code(v, "version range")).join(", ")} |`,
    `| Status before the fix | ${i.evidence.before_status} |`,
    `| Status after the fix | ${i.evidence.after_status} |`,
    ...(i.evidence.before_exit_code !== undefined ? [`| Exit code before the fix | ${i.evidence.before_exit_code} |`] : []),
    ...(i.evidence.after_exit_code !== undefined ? [`| Exit code after the fix | ${i.evidence.after_exit_code} |`] : []),
    `| Transparency log index | ${i.evidence.log_index} |`,
    `| Claim | ${code(i.claim.claim_id, "claim id")} |`,
    `| Section hash | ${code(i.claim.section_hash, "section hash")} |`,
    "",
    "### What happens next",
    "",
    "- Merge: your docs redeploy, the section hash changes, and the workaround is retired automatically.",
    "- Close without merging: that is recorded as a signal. The claim stays live until the docs actually change.",
    "",
  ].join("\n");
  return {
    branch: `cm/docs-${i.claim.kind.replace(/_/g, "-")}-${short}`,
    title,
    body,
    commit_message: `docs: add note for ${i.claim.kind.replace(/_/g, " ")} (claim ${short})`,
    docs_path: i.docs_path,
    new_content,
    diff,
  };
}
