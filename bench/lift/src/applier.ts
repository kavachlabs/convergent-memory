import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type {
  AddHeaderFix,
  ChangeDefaultFix,
  ConfigKeyFix,
  DigestEntry,
  MakeAsyncFix,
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

function safePathWithin(workDir: string, relPath: string): string {
  const normalized = relPath.replace(/^\.\//, "");
  const target = resolve(workDir, normalized);
  const rel = relative(workDir, target);
  if (!rel || rel.startsWith("..") || isAbsolute(rel)) {
    throw new Error(`Unsafe path outside workspace: ${relPath}`);
  }
  return target;
}

export async function withTempWorkspace<T>(prefix: string, fn: (workDir: string) => Promise<T>): Promise<T> {
  const workDir = mkdtempSync(join(tmpdir(), prefix));
  try {
    return await fn(workDir);
  } finally {
    try {
      rmSync(workDir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup.
    }
  }
}

export function materializeStarter(task: LiftTask, workDir: string): void {
  for (const [relPath, content] of Object.entries(task.starterFiles)) {
    const abs = safePathWithin(workDir, relPath);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, content, "utf8");
  }
}

function headerSampleValue(kind: AddHeaderFix["value_kind"]): string {
  switch (kind) {
    case "api_version":
      return "2026-09-30.endive";
    case "bearer_token":
      return "Bearer tok_demo_123";
    case "uuid":
      return "550e8400-e29b-41d4-a716-446655440000";
    case "api_key":
      return "cm_demo_key";
    case "date":
      return "2026-10-21";
    case "content_type_json":
      return "application/json";
    case "content_type_form":
      return "application/x-www-form-urlencoded";
    case "boolean":
      return "true";
    case "integer":
      return "1";
    case "token":
      return "tok_demo";
  }
}

function findPrimarySource(workDir: string): { path: string; lang: "mjs" | "py" | "rs" | "go" | "cpp" } {
  const candidates: readonly { rel: string; lang: "mjs" | "py" | "rs" | "go" | "cpp" }[] = [
    { rel: "src/app.mjs", lang: "mjs" },
    { rel: "src/app.py", lang: "py" },
    { rel: "src/main.rs", lang: "rs" },
    { rel: "src/main.go", lang: "go" },
    { rel: "src/main.cpp", lang: "cpp" },
  ];
  for (const c of candidates) {
    const abs = join(workDir, c.rel);
    if (existsSync(abs)) return { path: abs, lang: c.lang };
  }
  return { path: join(workDir, "src", "app.mjs"), lang: "mjs" };
}

function normalizeThreePartSemver(v: string): string {
  const parts = v.split(".");
  if (parts.length === 1) return `${parts[0]}.0.0`;
  if (parts.length === 2) return `${parts[0]}.${parts[1]}.0`;
  return v;
}

function formatPythonDefault(v: ChangeDefaultFix["value"]): string {
  if (v === true) return "True";
  if (v === false) return "False";
  if (v === null) return "None";
  return JSON.stringify(v);
}

function formatRustDefault(v: ChangeDefaultFix["value"]): string {
  if (v === null) return "None";
  return JSON.stringify(v);
}

function deleteNestedKey(obj: Record<string, unknown>, dotted: string): { found: boolean; value: unknown } {
  const parts = dotted.split(".");
  let cur: Record<string, unknown> = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    const next = cur[parts[i]!];
    if (typeof next !== "object" || next === null || Array.isArray(next)) {
      return { found: false, value: undefined };
    }
    cur = next as Record<string, unknown>;
  }
  const leaf = parts[parts.length - 1]!;
  if (!(leaf in cur)) return { found: false, value: undefined };
  const val = cur[leaf];
  delete cur[leaf];
  // Clean up empty parent object if needed.
  if (parts.length > 1) {
    const parentKey = parts[0]!;
    const parentVal = obj[parentKey];
    if (typeof parentVal === "object" && parentVal !== null && !Array.isArray(parentVal) && Object.keys(parentVal).length === 0) {
      delete obj[parentKey];
    }
  }
  return { found: true, value: val };
}

function setNestedKey(obj: Record<string, unknown>, dotted: string, value: unknown): void {
  const parts = dotted.split(".");
  let cur: Record<string, unknown> = obj;
  for (let i = 0; i < parts.length - 1; i++) {
    const seg = parts[i]!;
    const existing = cur[seg];
    if (typeof existing !== "object" || existing === null || Array.isArray(existing)) {
      cur[seg] = {};
    }
    cur = cur[seg] as Record<string, unknown>;
  }
  cur[parts[parts.length - 1]!] = value;
}

/**
 * Deterministically apply a curated DigestEntry's typed fix to a starter workspace
 * (simulating a single-turn treatment agent acting on the verified room claim).
 */
export function applyDigestEntry(workDir: string, entry: DigestEntry): void {
  switch (entry.kind) {
    case "remove_param": {
      const fix = entry.fix as RemoveParamFix;
      const { path, lang } = findPrimarySource(workDir);
      let src = readFileSync(path, "utf8");
      if (fix.param.startsWith("-")) {
        const flagLineRe = new RegExp(`^\\s*["']${escapeRegExp(fix.param)}["']\\s*,?\\s*\\r?\\n?`, "gm");
        const inlineFlagRe = new RegExp(`["']${escapeRegExp(fix.param)}["']\\s*,\\s*`, "g");
        const updated = src.replace(flagLineRe, "");
        src = updated !== src ? updated : src.replace(inlineFlagRe, "");
      } else if (lang === "py") {
        const kwRe = new RegExp(`^\\s*${escapeRegExp(fix.param)}\\s*=.*\\r?\\n?`, "gm");
        src = src.replace(kwRe, "");
      } else if (lang === "rs") {
        const methodRe = new RegExp(`^\\s*\\.${escapeRegExp(fix.param)}\\([^)]*\\)\\s*\\r?\\n?`, "gm");
        const fieldRe = new RegExp(`^\\s*${escapeRegExp(fix.param)}\\s*:.*\\r?\\n?`, "gm");
        src = src.replace(methodRe, "").replace(fieldRe, "");
      } else if (lang === "cpp") {
        const desigRe = new RegExp(`^\\s*\\.${escapeRegExp(fix.param)}\\s*=.*\\r?\\n?`, "gm");
        const assignRe = new RegExp(`^\\s*[A-Za-z_][A-Za-z0-9_]*\\.${escapeRegExp(fix.param)}\\s*=.*\\r?\\n?`, "gm");
        src = src.replace(desigRe, "").replace(assignRe, "");
      } else {
        const lineRe = new RegExp(`^\\s*${escapeRegExp(fix.param)}\\s*:.*\\r?\\n?`, "gm");
        src = src.replace(lineRe, "");
      }
      writeFileSync(path, src, "utf8");
      return;
    }

    case "rename_param": {
      const fix = entry.fix as RenameParamFix;
      const { path, lang } = findPrimarySource(workDir);
      let src = readFileSync(path, "utf8");
      if (fix.from.startsWith("-")) {
        const flagRe = new RegExp(`(["'])${escapeRegExp(fix.from)}\\1`, "g");
        src = src.replace(flagRe, `$1${fix.to}$1`);
      } else if (lang === "py") {
        const kwRe = new RegExp(`\\b${escapeRegExp(fix.from)}(\\s*=)`, "g");
        src = src.replace(kwRe, `${fix.to}$1`);
      } else if (lang === "rs") {
        const methodRe = new RegExp(`\\.${escapeRegExp(fix.from)}\\(`, "g");
        const fieldRe = new RegExp(`\\b${escapeRegExp(fix.from)}\\s*:`, "g");
        src = methodRe.test(src) ? src.replace(methodRe, `.${fix.to}(`) : src.replace(fieldRe, `${fix.to}:`);
      } else if (lang === "cpp") {
        const desigRe = new RegExp(`\\.${escapeRegExp(fix.from)}(\\s*=)`, "g");
        src = src.replace(desigRe, `.${fix.to}$1`);
      } else {
        const keyRe = new RegExp(`\\b${escapeRegExp(fix.from)}\\s*:`, "g");
        src = src.replace(keyRe, `${fix.to}:`);
      }
      writeFileSync(path, src, "utf8");
      return;
    }

    case "add_header": {
      const fix = entry.fix as AddHeaderFix;
      const { path, lang } = findPrimarySource(workDir);
      const src = readFileSync(path, "utf8");
      const val = headerSampleValue(fix.value_kind);
      let updated = src;
      if (lang === "py") {
        updated = src.replace(
          /headers\s*=\s*\{/,
          `headers={\n        ${JSON.stringify(fix.header)}: ${JSON.stringify(val)},`,
        );
      } else if (lang === "go" && /headers\s*:?=\s*map\[string\]string\s*\{/.test(src)) {
        updated = src.replace(
          /(headers\s*:?=\s*map\[string\]string\s*\{)/,
          `$1\n\t\t${JSON.stringify(fix.header)}: ${JSON.stringify(val)},`,
        );
      } else if (lang === "cpp") {
        if (/headers\s*=\s*\{/.test(src)) {
          updated = src.replace(
            /(headers\s*=\s*\{)/,
            `$1\n    {${JSON.stringify(fix.header)}, ${JSON.stringify(val)}},`,
          );
        } else if (/AddMetadata\s*\(/.test(src)) {
          updated = src.replace(
            /([A-Za-z_][A-Za-z0-9_]*\.AddMetadata\([^;]*;\s*)/,
            `$1\n  ctx.AddMetadata(${JSON.stringify(fix.header)}, ${JSON.stringify(val)});\n`,
          );
        }
      } else {
        updated = src.replace(
          /headers:\s*\{/,
          `headers: {\n      ${JSON.stringify(fix.header)}: ${JSON.stringify(val)},`,
        );
      }
      writeFileSync(path, updated, "utf8");
      return;
    }

    case "rename_import": {
      const fix = entry.fix as RenameImportFix;
      const { path } = findPrimarySource(workDir);
      const src = readFileSync(path, "utf8");
      const idRe = new RegExp(`\\b${escapeRegExp(fix.from)}\\b`, "g");
      writeFileSync(path, src.replace(idRe, fix.to), "utf8");
      return;
    }

    case "move_import": {
      const fix = entry.fix as MoveImportFix;
      const { path, lang } = findPrimarySource(workDir);
      const src = readFileSync(path, "utf8");
      if (lang === "py") {
        const pyFromRe = new RegExp(`\\bfrom\\s+${escapeRegExp(fix.from_module)}\\s+import\\b`, "g");
        writeFileSync(path, src.replace(pyFromRe, `from ${fix.to_module} import`), "utf8");
        return;
      }
      if (lang === "cpp") {
        const incRe = new RegExp(`#include\\s*[<"]${escapeRegExp(fix.from_module)}[>"]`, "g");
        writeFileSync(path, src.replace(incRe, `#include <${fix.to_module}>`), "utf8");
        return;
      }
      const modRe = new RegExp(`(["'])${escapeRegExp(fix.from_module)}\\1`, "g");
      writeFileSync(path, src.replace(modRe, `"${fix.to_module}"`), "utf8");
      return;
    }

    case "rename_symbol": {
      const fix = entry.fix as RenameSymbolFix;
      const { path } = findPrimarySource(workDir);
      const src = readFileSync(path, "utf8");
      const symRe = fix.from.startsWith("-")
        ? new RegExp(`(?<![A-Za-z0-9_-])${escapeRegExp(fix.from)}(?![A-Za-z0-9_-])`, "g")
        : new RegExp(`(?<![A-Za-z0-9_$])${escapeRegExp(fix.from)}(?![A-Za-z0-9_$])`, "g");
      writeFileSync(path, src.replace(symRe, fix.to), "utf8");
      return;
    }

    case "change_default": {
      const fix = entry.fix as ChangeDefaultFix;
      const { path, lang } = findPrimarySource(workDir);
      let src = readFileSync(path, "utf8");
      if (lang === "py") {
        const pyVal = formatPythonDefault(fix.value);
        const existingRe = new RegExp(`\\b${escapeRegExp(fix.option)}\\s*=\\s*[^,\\n)]+`);
        if (existingRe.test(src)) {
          src = src.replace(existingRe, `${fix.option}=${pyVal}`);
        } else {
          src = src.replace(new RegExp(`(${escapeRegExp(fix.symbol)}\\s*\\()`), `$1${fix.option}=${pyVal}, `);
        }
      } else if (lang === "rs") {
        const rsVal = formatRustDefault(fix.value);
        const existingMethodRe = new RegExp(`\\.${escapeRegExp(fix.option)}\\([^)]*\\)`);
        if (existingMethodRe.test(src)) {
          src = src.replace(existingMethodRe, `.${fix.option}(${rsVal})`);
        } else {
          src = src.replace(/(\.build\(\))/, `.${fix.option}(${rsVal})$1`);
        }
      } else if (lang === "go") {
        const goVal = fix.value === null ? "nil" : JSON.stringify(fix.value);
        const existingFieldRe = new RegExp(`\\b${escapeRegExp(fix.option)}\\s*:\\s*[^,\\n}]+`);
        if (existingFieldRe.test(src)) {
          src = src.replace(existingFieldRe, `${fix.option}: ${goVal}`);
        } else {
          const structRe = new RegExp(`(${escapeRegExp(fix.symbol)}\\s*\\{)`);
          src = structRe.test(src)
            ? src.replace(structRe, `$1 ${fix.option}: ${goVal},`)
            : src.replace(/\{\s*/, `{ ${fix.option}: ${goVal}, `);
        }
      } else if (lang === "cpp") {
        const cppVal = fix.value === null ? "nullptr" : JSON.stringify(fix.value);
        const existingRe = new RegExp(`\\.${escapeRegExp(fix.option)}\\s*=\\s*[^,\\n}]+`);
        if (existingRe.test(src)) {
          src = src.replace(existingRe, `.${fix.option} = ${cppVal}`);
        } else {
          const initRe = new RegExp(`(${escapeRegExp(fix.symbol)}\\s*\\{)`);
          src = initRe.test(src)
            ? src.replace(initRe, `$1 .${fix.option} = ${cppVal},`)
            : src.replace(/\{\s*/, `{ .${fix.option} = ${cppVal}, `);
        }
      } else {
        const prop = `${fix.option}: ${JSON.stringify(fix.value)}`;
        const existingPropRe = new RegExp(`\\b${escapeRegExp(fix.option)}\\s*:\\s*[^,\\n}]+`);
        if (existingPropRe.test(src)) {
          src = src.replace(existingPropRe, prop);
        } else {
          src = src.replace(/\(\{\s*/, `({ ${prop}, `);
        }
      }
      writeFileSync(path, src, "utf8");
      return;
    }

    case "min_version": {
      const fix = entry.fix as MinVersionFix;
      const pkgPath = join(workDir, "package.json");
      const pyprojectPath = join(workDir, "pyproject.toml");
      const cargoPath = join(workDir, "Cargo.toml");
      const goModPath = join(workDir, "go.mod");
      const cmakePath = join(workDir, "CMakeLists.txt");
      const vcpkgPath = join(workDir, "vcpkg.json");

      if (existsSync(vcpkgPath) && fix.target === "dependency") {
        const manifest = JSON.parse(readFileSync(vcpkgPath, "utf8")) as {
          dependencies?: Array<string | { name: string; "version>="?: string }>;
        };
        if (Array.isArray(manifest.dependencies)) {
          manifest.dependencies = manifest.dependencies.map((d) => {
            if (typeof d === "string" && d === fix.name) {
              return { name: fix.name, "version>=": fix.version };
            }
            if (typeof d === "object" && d !== null && d.name === fix.name) {
              return { ...d, "version>=": fix.version };
            }
            return d;
          });
        }
        writeFileSync(vcpkgPath, JSON.stringify(manifest, null, 2), "utf8");
        return;
      }

      if (existsSync(cmakePath)) {
        let text = readFileSync(cmakePath, "utf8");
        if (fix.target === "runtime" && fix.name === "cmake") {
          text = text.replace(/cmake_minimum_required\(\s*VERSION\s+[0-9.]+\s*\)/i, `cmake_minimum_required(VERSION ${fix.version})`);
        } else if (fix.target === "runtime" && fix.name === "cpp") {
          const stdMajor = fix.version.split(".")[0] ?? fix.version;
          text = text.replace(/set\(\s*CMAKE_CXX_STANDARD\s+\d+\s*\)/i, `set(CMAKE_CXX_STANDARD ${stdMajor})`);
        }
        writeFileSync(cmakePath, text, "utf8");
        return;
      }

      if (existsSync(goModPath)) {
        let text = readFileSync(goModPath, "utf8");
        if (fix.target === "runtime" && fix.name === "go") {
          text = text.replace(/^go\s+[0-9A-Za-z._-]+$/m, `go ${fix.version}`);
        } else if (fix.target === "dependency") {
          const depRe = new RegExp(`(${escapeRegExp(fix.name)}\\s+)v[0-9A-Za-z.+_-]+`, "g");
          text = text.replace(depRe, `$1v${fix.version}`);
        }
        writeFileSync(goModPath, text, "utf8");
        return;
      }

      if (existsSync(pyprojectPath)) {
        let text = readFileSync(pyprojectPath, "utf8");
        if (fix.target === "runtime" && fix.name === "python") {
          text = text.replace(/requires-python\s*=\s*"[^"]*"/, `requires-python = ">=${fix.version}"`);
        } else if (fix.target === "dependency") {
          const depRe = new RegExp(`"${escapeRegExp(fix.name)}(?:>=|==|~=|\\^)[0-9A-Za-z._-]+"`, "g");
          text = text.replace(depRe, `"${fix.name}>=${fix.version}"`);
        }
        writeFileSync(pyprojectPath, text, "utf8");
        return;
      }

      if (existsSync(cargoPath)) {
        let text = readFileSync(cargoPath, "utf8");
        if (fix.target === "runtime" && fix.name === "rust") {
          text = text.replace(/rust-version\s*=\s*"[^"]*"/, `rust-version = "${fix.version}"`);
        } else if (fix.target === "dependency") {
          const depRe = new RegExp(`^(\\s*${escapeRegExp(fix.name)}\\s*=\\s*)"[^"]*"`, "m");
          text = text.replace(depRe, `$1"${fix.version}"`);
        }
        writeFileSync(cargoPath, text, "utf8");
        return;
      }

      const pkg = JSON.parse(readFileSync(pkgPath, "utf8")) as {
        engines?: Record<string, string>;
        dependencies?: Record<string, string>;
      };
      if (fix.target === "runtime") {
        pkg.engines = { ...(pkg.engines ?? {}), [fix.name]: `>=${normalizeThreePartSemver(fix.version)}` };
      } else {
        pkg.dependencies = { ...(pkg.dependencies ?? {}), [fix.name]: `^${fix.version}` };
      }
      writeFileSync(pkgPath, JSON.stringify(pkg, null, 2), "utf8");
      return;
    }

    case "config_key": {
      const fix = entry.fix as ConfigKeyFix;
      const cfgPath = safePathWithin(workDir, fix.file);
      if (fix.file.endsWith(".json")) {
        const obj = JSON.parse(readFileSync(cfgPath, "utf8")) as Record<string, unknown>;
        const removed = deleteNestedKey(obj, fix.from);
        if (removed.found) {
          setNestedKey(obj, fix.to, removed.value);
        }
        writeFileSync(cfgPath, JSON.stringify(obj, null, 2), "utf8");
        return;
      }

      let text = readFileSync(cfgPath, "utf8");
      const fromParts = fix.from.split(".");
      const toParts = fix.to.split(".");
      const fromLeaf = fromParts[fromParts.length - 1]!;
      const toLeaf = toParts[toParts.length - 1]!;
      const fromSec = fromParts.length > 1 ? fromParts.slice(0, -1).join(".") : "";
      const toSec = toParts.length > 1 ? toParts.slice(0, -1).join(".") : "";

      if (fix.file === "CMakeLists.txt") {
        text = text.replace(new RegExp(`(set\\s*\\(\\s*)${escapeRegExp(fromLeaf)}(\\b)`, "g"), `$1${toLeaf}$2`);
      } else if (fix.file === ".clang-tidy") {
        text = text.replace(new RegExp(`^(\\s*)${escapeRegExp(fromLeaf)}(\\s*:)`, "m"), `$1${toLeaf}$2`);
      } else if (fix.file === "conanfile.txt") {
        text = text.replace(new RegExp(`^(\\s*)${escapeRegExp(fromLeaf)}\\s*$`, "m"), `$1${toLeaf}`);
      } else if (fix.to === "compatibility_flags") {
        text = text.replace(new RegExp(`^(\\s*)${escapeRegExp(fromLeaf)}\\s*=.*$`, "m"), `$1${toLeaf} = ["nodejs_compat"]`);
      } else if (fromSec !== toSec && toSec.length > 0 && fromSec.length === 0) {
        // Top-level TOML key moved under a section header (e.g. ruff.toml: extend-select -> [lint] extend-select).
        const m = new RegExp(`^\\s*${escapeRegExp(fromLeaf)}\\s*=\\s*(.+)$`, "m").exec(text);
        if (m) {
          const val = m[1]!.trim();
          text = text.replace(new RegExp(`^\\s*${escapeRegExp(fromLeaf)}\\s*=.*\\r?\\n?`, "m"), "");
          if (new RegExp(`^\\[${escapeRegExp(toSec)}\\]`, "m").test(text)) {
            text = text.replace(new RegExp(`(^\\[${escapeRegExp(toSec)}\\]\\s*$)`, "m"), `$1\n${toLeaf} = ${val}`);
          } else {
            text = `${text.trimEnd()}\n\n[${toSec}]\n${toLeaf} = ${val}\n`;
          }
        }
      } else {
        text = text.replace(new RegExp(`^(\\s*)${escapeRegExp(fromLeaf)}(\\s*=)`, "m"), `$1${toLeaf}$2`);
      }
      writeFileSync(cfgPath, text, "utf8");
      return;
    }

    case "make_async": {
      const fix = entry.fix as MakeAsyncFix;
      const { path, lang } = findPrimarySource(workDir);
      let src = readFileSync(path, "utf8");
      const symEsc = escapeRegExp(fix.symbol);
      if (lang === "rs") {
        const rsCallRe = new RegExp(`(${symEsc}\\([^()]*\\))(?!\\s*\\.await\\b)`, "g");
        src = src.replace(rsCallRe, "$1.await");
        writeFileSync(path, src, "utf8");
        return;
      }
      if (lang === "cpp") {
        const cppCallRe = new RegExp(
          `(?<!\\bco_await\\s+)(?<![A-Za-z0-9_$.])((?:[A-Za-z_][A-Za-z0-9_]*(?:\\.|->|::))*${symEsc}\\s*\\()`,
          "g",
        );
        src = src.replace(cppCallRe, "co_await $1");
        writeFileSync(path, src, "utf8");
        return;
      }
      // Chained call e.g. `cookies().get(...)` -> `(await cookies()).get(...)`
      const chainedRe = new RegExp(
        `(?<!\\bawait\\s+)(?<![A-Za-z0-9_$.])((?:[A-Za-z_$][A-Za-z0-9_$]*\\.)*${symEsc}\\([^()]*\\))(?=\\s*\\.)`,
        "g",
      );
      src = src.replace(chainedRe, "(await $1)");
      // Direct call e.g. `const store = cookies();` -> `const store = await cookies();`
      const directRe = new RegExp(
        `(?<!\\bawait\\s+)(?<!\\(await\\s+)(?<![A-Za-z0-9_$.])((?:[A-Za-z_$][A-Za-z0-9_$]*\\.)*${symEsc}\\s*\\()`,
        "g",
      );
      src = src.replace(directRe, "await $1");
      writeFileSync(path, src, "utf8");
      return;
    }

    case "replace_chain": {
      const fix = entry.fix as ReplaceChainFix;
      const { path } = findPrimarySource(workDir);
      let src = readFileSync(path, "utf8");
      // Match both direct symbol chains (`z.string.email`) and zero-arg builder chains (`z.string().email`).
      const chainPattern = fix.from_symbol.includes("::")
        ? escapeRegExp(fix.from_symbol)
        : fix.from_symbol
            .split(".")
            .map(escapeRegExp)
            .join("(?:\\(\\s*\\))?\\.");
      const chainRe = new RegExp(`(?<![A-Za-z0-9_$])${chainPattern}(?![A-Za-z0-9_$])`, "g");
      src = src.replace(chainRe, fix.to_symbol);
      writeFileSync(path, src, "utf8");
      return;
    }

    case "move_response_field": {
      const fix = entry.fix as MoveResponseFieldFix;
      const { path } = findPrimarySource(workDir);
      let src = readFileSync(path, "utf8");
      const fromSegs = fix.from_path.split(".");
      const toSegs = fix.to_path.split(".");
      const firstFrom = escapeRegExp(fromSegs[0]!);
      const restPattern = fromSegs
        .slice(1)
        .map((seg) =>
          /^\d+$/.test(seg)
            ? `(?:(?:\\?\\.)?\\[\\s*${seg}\\s*\\]|\\??\\.${seg})`
            : `\\??\\.${escapeRegExp(seg)}`,
        )
        .join("");
      const accessRe = new RegExp(`(\\??\\.)${firstFrom}${restPattern}(?![A-Za-z0-9_$])`, "g");
      const formattedTo =
        toSegs[0]! +
        toSegs
          .slice(1)
          .map((seg) => (/^\d+$/.test(seg) ? `[${seg}]` : `.${seg}`))
          .join("");
      src = src.replace(accessRe, `$1${formattedTo}`);
      writeFileSync(path, src, "utf8");
      return;
    }
  }
}
