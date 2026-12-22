import type {
  AddHeaderFix,
  ChangeDefaultFix,
  ConfigKeyFix,
  MinVersionFix,
  MoveImportFix,
  MoveResponseFieldFix,
  RemoveParamFix,
  RenameImportFix,
  RenameParamFix,
  RenameSymbolFix,
  ReplaceChainFix,
} from "@cm/shared";
import type { LiftTask } from "./types";

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function containsToken(haystackLower: string, rawToken: string): boolean {
  const tok = rawToken.trim().toLowerCase();
  if (tok.length < 2) return false;
  const re = new RegExp(`(?<![a-z0-9_-])${escapeRegExp(tok)}(?![a-z0-9_-])`, "i");
  return re.test(haystackLower);
}

const SPOILER_PHRASES: readonly RegExp[] = [
  /\binstead of\b/i,
  /\bin favor of\b/i,
  /\brenamed to\b/i,
  /\bmoved to\b/i,
  /\breplaced with\b/i,
  /\breplacing\b/i,
  /\bby awaiting\b/i,
  /\bby renaming\b/i,
  /\bby moving\b/i,
  /\bby adding\b/i,
  /\bby removing\b/i,
  /\btop-level\b/i,
  /\bexplicitly sets?\b/i,
  /\bexplicitly specify\b/i,
  /\bpasses?\s+`[^`]+`/i,
  /\bspecify\s+`[^`]+`/i,
];

/**
 * Verify that a benchmark task's `prompt` is strictly blind: it describes the upgrade version,
 * target file, and/or failing call symptom without leaking the answer tokens from `task.fix`
 * or giving away the exact structural transformation.
 *
 * Returns an empty array when the prompt is strictly blind, or a list of leak diagnostics.
 */
export function findPromptLeaks(task: Pick<LiftTask, "id" | "sdk" | "kind" | "fix" | "prompt">): string[] {
  const prompt = task.prompt;
  const p = prompt.toLowerCase();
  const sdkLower = task.sdk.toLowerCase();
  const reasons: string[] = [];

  for (const re of SPOILER_PHRASES) {
    const m = re.exec(prompt);
    if (m) reasons.push(`phrase:${m[0]}`);
  }

  const checkTok = (label: string, raw: unknown, allowIfEqualsSdk = false): void => {
    if (raw === undefined || raw === null || typeof raw === "boolean") return;
    const s = String(raw).trim();
    if (s.length < 2) return;
    if (allowIfEqualsSdk && s.toLowerCase() === sdkLower) return;
    if (containsToken(p, s)) {
      reasons.push(`${label}:${s}`);
    }
  };

  switch (task.kind) {
    case "remove_param": {
      const f = task.fix as RemoveParamFix;
      checkTok("param", f.param);
      break;
    }

    case "rename_param": {
      const f = task.fix as RenameParamFix;
      checkTok("to", f.to);
      break;
    }

    case "add_header": {
      const f = task.fix as AddHeaderFix;
      checkTok("header", f.header);
      const spaced = f.header.replace(/-/g, " ");
      if (spaced !== f.header && spaced.length >= 6 && containsToken(p, spaced)) {
        reasons.push(`header_words:${spaced}`);
      }
      break;
    }

    case "rename_import": {
      const f = task.fix as RenameImportFix;
      checkTok("to", f.to);
      break;
    }

    case "move_import": {
      const f = task.fix as MoveImportFix;
      checkTok("to_module", f.to_module, true);
      const fromSegs = new Set(f.from_module.toLowerCase().split(/[/.]/));
      for (const seg of f.to_module.split(/[/.]/)) {
        const segLow = seg.toLowerCase();
        if (seg.length >= 4 && !fromSegs.has(segLow) && segLow !== sdkLower && !sdkLower.includes(segLow)) {
          if (containsToken(p, seg)) reasons.push(`to_module_seg:${seg}`);
        }
      }
      break;
    }

    case "rename_symbol": {
      const f = task.fix as RenameSymbolFix;
      checkTok("to", f.to, true);
      const fromSegs = new Set(f.from.toLowerCase().split(/\.|::|#/));
      for (const seg of f.to.split(/\.|::|#/)) {
        const segLow = seg.toLowerCase();
        if (seg.length >= 4 && !fromSegs.has(segLow) && segLow !== sdkLower) {
          if (containsToken(p, seg)) reasons.push(`to_symbol_seg:${seg}`);
        }
      }
      break;
    }

    case "change_default": {
      const f = task.fix as ChangeDefaultFix;
      checkTok("option", f.option);
      if (typeof f.value === "string" && f.value.length >= 3) {
        checkTok("value", f.value, true);
      }
      if (typeof f.value === "boolean" || f.value === null) {
        const lit = String(f.value);
        if (containsToken(p, lit)) reasons.push(`value_lit:${lit}`);
      }
      break;
    }

    case "min_version": {
      const f = task.fix as MinVersionFix;
      checkTok("version", f.version);
      if (new RegExp(`(?<![a-z0-9_.-])v?${escapeRegExp(f.version)}(?![a-z0-9_.-])`, "i").test(p)) {
        reasons.push(`version_prefixed:${f.version}`);
      }
      const parts = f.version.split(".");
      if (parts.length === 3 && parts[2] === "0") {
        const mm = `${parts[0]}.${parts[1]}`;
        checkTok("version_mm", mm);
        if (new RegExp(`(?<![a-z0-9_.-])v?${escapeRegExp(mm)}(?![a-z0-9_.-])`, "i").test(p)) {
          reasons.push(`version_mm_prefixed:${mm}`);
        }
      }
      if (parts.length >= 2 && parts.length === 3 && parts[1] === "0" && parts[2] === "0") {
        if (new RegExp(`>=\\s*${escapeRegExp(parts[0]!)}\\b`).test(p)) {
          reasons.push(`version_gte:${parts[0]}`);
        }
      }
      break;
    }

    case "config_key": {
      const f = task.fix as ConfigKeyFix;
      checkTok("to", f.to);
      const fromSegs = new Set(f.from.toLowerCase().split("."));
      for (const seg of f.to.split(".")) {
        const segLow = seg.toLowerCase();
        if (seg.length >= 4 && !fromSegs.has(segLow) && segLow !== sdkLower) {
          if (containsToken(p, seg)) reasons.push(`to_key_seg:${seg}`);
        }
      }
      break;
    }

    case "make_async": {
      if (/\b(?:await|awaited|awaiting|asynchronous|async|coroutine|promise)\b/i.test(prompt)) {
        reasons.push("make_async_hint");
      }
      break;
    }

    case "replace_chain": {
      const f = task.fix as ReplaceChainFix;
      checkTok("to_symbol", f.to_symbol, true);
      const fromSegs = new Set(f.from_symbol.toLowerCase().split(/\.|::|#/));
      for (const seg of f.to_symbol.split(/\.|::|#/)) {
        const segLow = seg.toLowerCase();
        if (seg.length >= 4 && !fromSegs.has(segLow) && segLow !== sdkLower) {
          if (containsToken(p, seg)) reasons.push(`to_chain_seg:${seg}`);
        }
      }
      break;
    }

    case "move_response_field": {
      const f = task.fix as MoveResponseFieldFix;
      checkTok("to_path", f.to_path);
      const bracketed = f.to_path.replace(/\.(\d+)(?=\.|$)/g, "[$1]");
      if (bracketed !== f.to_path && p.includes(bracketed.toLowerCase())) {
        reasons.push(`to_path_bracketed:${bracketed}`);
      }
      const fromSegs = new Set(f.from_path.toLowerCase().split("."));
      for (const seg of f.to_path.split(".")) {
        const segLow = seg.toLowerCase();
        if (seg.length >= 3 && !/^\d+$/.test(seg) && !fromSegs.has(segLow) && segLow !== sdkLower) {
          if (containsToken(p, seg)) reasons.push(`to_path_seg:${seg}`);
        }
      }
      break;
    }
  }

  return reasons;
}
