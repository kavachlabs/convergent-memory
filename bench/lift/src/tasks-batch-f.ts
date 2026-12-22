import { evidenceFromExitCodes } from "@cm/client-core";
import type { LiftTask } from "./types";
import { makeAppVerifier, makeChildFileVerifier } from "./verifiers";

export const BATCH_F_LIFT_TASKS: readonly LiftTask[] = [
  // =========================================================================
  // Batch F (176..200) — DevOps/DB CLIs, Tooling, Security & Systems SDKs
  // 10 CLI & Config tasks (cli:*) + 15 Systems/Tooling/Web3/MCP SDK tasks
  // Covers all 12 closed FixKinds (>= 2 per FixKind, including 3 make_async)
  // =========================================================================

  // 176. remove_param — sentry-cli v2 removed --rewrite flag on sourcemaps upload
  {
    id: "176-sentry-cli-rewrite",
    company: "Sentry",
    sdk: "sentry-cli",
    title: "Remove removed --rewrite flag from sentry-cli v2 sourcemaps upload invocation",
    room: "cli:sentry-cli",
    docUrl: "https://docs.sentry.io/product/cli/migration/",
    versionRange: ">=2.0.0 <3.0.0",
    exactVersion: "2.39.1",
    errorMessage:
      "SentryCliError: unexpected argument '--rewrite' in sentry-cli v2 sourcemaps upload; rewriting is always enabled",
    staleDocsContext: [
      "# sentry-cli v1 Source Maps Upload Docs:",
      "sentry-cli sourcemaps upload ./dist --release=web@1.4.0 --rewrite",
    ].join("\n"),
    kind: "remove_param",
    fix: { symbol: "sentryCli.sourcemaps.upload", param: "--rewrite" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Fix the `sentry-cli` v2 `sourcemaps upload` arguments in `src/app.mjs` where an unexpected flag throws `SentryCliError`.",
    starterFiles: {
      "package.json": JSON.stringify({ name: "task-176", type: "module" }, null, 2),
      "src/app.mjs": [
        "export async function run(sentryCli) {",
        "  return sentryCli.exec([",
        '    "sourcemaps",',
        '    "upload",',
        '    "./dist",',
        '    "--release=web@1.4.0",',
        '    "--rewrite",',
        "  ]);",
        "}",
      ].join("\n"),
    },
    verify: makeAppVerifier(`
      function createMockClient() {
        return {
          async exec(args) {
            if (!Array.isArray(args) || args.includes("--rewrite")) {
              const err = new Error("SentryCliError: unexpected argument '--rewrite' in sentry-cli v2 sourcemaps upload; rewriting is always enabled");
              err.status = 400;
              throw err;
            }
            if (args[0] !== "sourcemaps" || args[1] !== "upload" || !args.includes("./dist")) {
              const err = new Error("SentryCliError: missing sourcemaps upload target");
              err.status = 400;
              throw err;
            }
            return { ok: true, uploaded: "./dist" };
          },
        };
      }
    `),
  },

  // 177. remove_param — esbuild removed incremental option from esbuild.build()
  {
    id: "177-esbuild-incremental",
    company: "esbuild",
    sdk: "esbuild",
    title: "Remove removed incremental option from esbuild.build options object",
    room: "pkg:npm/esbuild",
    docUrl: "https://esbuild.github.io/api/#build",
    versionRange: ">=0.17.0 <1.0.0",
    exactVersion: "0.24.2",
    errorMessage:
      "EsbuildBuildError: Invalid option in build() call: \"incremental\" was removed in esbuild v0.17+",
    staleDocsContext: [
      "// Pre-v0.17 esbuild Incremental Bundle Docs:",
      "const result = await esbuild.build({ entryPoints: ['src/index.ts'], bundle: true, incremental: true, outfile: 'dist/out.js' });",
    ].join("\n"),
    kind: "remove_param",
    fix: { symbol: "esbuild.build", param: "incremental" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Migrate `src/app.mjs` to `esbuild` v0.24 where `esbuild.build(...)` throws `EsbuildBuildError` on a removed build option.",
    starterFiles: {
      "package.json": JSON.stringify(
        { name: "task-177", type: "module", dependencies: { esbuild: "^0.24.2" } },
        null,
        2,
      ),
      "src/app.mjs": [
        "export async function run(esbuild) {",
        "  return esbuild.build({",
        '    entryPoints: ["src/worker.ts"],',
        "    bundle: true,",
        "    incremental: true,",
        '    outfile: "dist/worker.js",',
        "  });",
        "}",
      ].join("\n"),
    },
    verify: makeAppVerifier(`
      function createMockClient() {
        return {
          async build(opts) {
            if (!opts || "incremental" in opts) {
              const err = new Error('EsbuildBuildError: Invalid option in build() call: "incremental" was removed in esbuild v0.17+');
              err.status = 400;
              throw err;
            }
            if (opts.bundle !== true || opts.outfile !== "dist/worker.js") {
              const err = new Error("EsbuildBuildError: unexpected build configuration");
              err.status = 400;
              throw err;
            }
            return { ok: true, errors: [], warnings: [] };
          },
        };
      }
    `),
  },

  // 178. rename_param — Turso CLI v1 turso db create renamed --location to --group
  {
    id: "178-turso-group-flag",
    company: "Turso",
    sdk: "turso",
    title: "Rename removed --location flag to --group in turso db create CLI invocation",
    room: "cli:turso",
    docUrl: "https://docs.turso.tech/cli/db/create",
    versionRange: ">=0.95.0 <2.0.0",
    exactVersion: "1.0.2",
    errorMessage:
      "Error: unknown flag: --location on turso db create; regions migrated to groups, pass --group",
    staleDocsContext: [
      "# Legacy Turso CLI Database Provisioning Docs:",
      "turso db create billing-ledger --location iad",
    ].join("\n"),
    kind: "rename_param",
    fix: { symbol: "turso.db.create", from: "--location", to: "--group" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Update `src/app.mjs` for Turso CLI v1.0 where `turso db create` rejects the legacy `--location` flag.",
    starterFiles: {
      "package.json": JSON.stringify({ name: "task-178", type: "module" }, null, 2),
      "src/app.mjs": [
        "export async function run(turso) {",
        "  return turso.exec([",
        '    "db",',
        '    "create",',
        '    "billing-ledger",',
        '    "--location",',
        '    "default",',
        "  ]);",
        "}",
      ].join("\n"),
    },
    verify: makeAppVerifier(`
      function createMockClient() {
        return {
          async exec(args) {
            if (!Array.isArray(args) || args.includes("--location")) {
              const err = new Error("Error: unknown flag: --location on turso db create; regions migrated to groups, pass --group");
              err.status = 400;
              throw err;
            }
            const groupIdx = args.indexOf("--group");
            if (args[0] !== "db" || args[1] !== "create" || groupIdx === -1 || args[groupIdx + 1] !== "default") {
              const err = new Error("Error: expected turso db create billing-ledger --group default");
              err.status = 400;
              throw err;
            }
            return { ok: true, database: args[2], group: args[groupIdx + 1] };
          },
        };
      }
    `),
  },

  // 179. rename_param — @turso/client createClient renamed read_your_writes to readYourWrites
  {
    id: "179-turso-client-reads",
    company: "Turso",
    sdk: "@turso/client",
    title: "Rename snake_case read_your_writes option to readYourWrites in @turso/client createClient",
    room: "pkg:npm/@turso/client",
    docUrl: "https://docs.turso.tech/sdk/ts/reference",
    versionRange: ">=0.7.0 <1.0.0",
    exactVersion: "0.7.0",
    errorMessage:
      "TursoConfigError: Unknown option read_your_writes in @turso/client createClient; use readYourWrites",
    staleDocsContext: [
      "// Early Embedded Replica Config Snippet:",
      "const db = createClient({ url: 'file:replica.db', syncUrl: 'libsql://app.turso.io', read_your_writes: true });",
    ].join("\n"),
    kind: "rename_param",
    fix: { symbol: "createClient", from: "read_your_writes", to: "readYourWrites" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Fix `createClient(...)` in `src/app.mjs` for `@turso/client` v0.7+ where the snake_case `read_your_writes` option throws `TursoConfigError`.",
    starterFiles: {
      "package.json": JSON.stringify(
        { name: "task-179", type: "module", dependencies: { "@turso/client": "^0.7.0" } },
        null,
        2,
      ),
      "src/app.mjs": [
        "export async function run(tursoSdk) {",
        "  return tursoSdk.createClient({",
        '    url: "file:local-replica.db",',
        '    syncUrl: "libsql://ledger-team.turso.io",',
        "    read_your_writes: true,",
        "  });",
        "}",
      ].join("\n"),
    },
    verify: makeAppVerifier(`
      function createMockClient() {
        return {
          async createClient(opts) {
            if (!opts || "read_your_writes" in opts || opts.readYourWrites !== true) {
              const err = new Error("TursoConfigError: Unknown option read_your_writes in @turso/client createClient; use readYourWrites");
              err.status = 400;
              throw err;
            }
            return { ok: true, readYourWrites: opts.readYourWrites };
          },
        };
      }
    `),
  },

  // 180. add_header — GitHub CLI gh api strict REST versioning requires x-github-api-version header
  {
    id: "180-gh-api-version-hdr",
    company: "GitHub",
    sdk: "gh",
    title: "Add required x-github-api-version date header to gh api repository dispatch call",
    room: "cli:gh",
    docUrl: "https://docs.github.com/en/rest/about-the-rest-api/api-versions",
    versionRange: ">=2.40.0 <3.0.0",
    exactVersion: "2.63.0",
    errorMessage:
      "400 missing_api_version_header: gh api POST /repos/{owner}/{repo}/dispatches requires x-github-api-version header",
    staleDocsContext: [
      "// Pre-versioned gh api wrapper invocation:",
      'gh.request("POST", "/repos/acme/platform/dispatches", { headers: { accept: "application/vnd.github+json" }, body: { event_type: "deploy" } });',
    ].join("\n"),
    kind: "add_header",
    fix: {
      symbol: "POST /repos/{owner}/{repo}/dispatches",
      header: "x-github-api-version",
      value_kind: "date",
    },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Update the `gh` API dispatch request in `src/app.mjs` to satisfy strict GitHub REST API versioning headers.",
    starterFiles: {
      "package.json": JSON.stringify({ name: "task-180", type: "module" }, null, 2),
      "src/app.mjs": [
        "export async function run(gh) {",
        '  return gh.request("POST", "/repos/acme/platform/dispatches", {',
        "    headers: {",
        '      accept: "application/vnd.github+json",',
        "    },",
        '    body: { event_type: "release_ready" },',
        "  });",
        "}",
      ].join("\n"),
    },
    verify: makeAppVerifier(`
      function createMockClient() {
        return {
          async request(method, path, opts) {
            const headers = Object.fromEntries(
              Object.entries(opts?.headers || {}).map(([k, v]) => [k.toLowerCase(), v]),
            );
            if (method !== "POST" || !path.endsWith("/dispatches") || !headers["x-github-api-version"]) {
              const err = new Error("400 missing_api_version_header: gh api POST /repos/{owner}/{repo}/dispatches requires x-github-api-version header");
              err.status = 400;
              throw err;
            }
            return { ok: true, apiVersion: headers["x-github-api-version"] };
          },
        };
      }
    `),
  },

  // 181. add_header — Undici v7 strict JSON request requires explicit content-type application/json header
  {
    id: "181-undici-json-header",
    company: "Node.js",
    sdk: "undici",
    title: "Add required content-type application/json header on undici v7 POST /v1/telemetry/ingest",
    room: "pkg:npm/undici",
    docUrl: "https://github.com/nodejs/undici/releases/tag/v7.0.0",
    versionRange: ">=7.0.0 <8.0.0",
    exactVersion: "7.2.0",
    errorMessage:
      "415 UndiciUnsupportedMediaTypeError: undici.request POST /v1/telemetry/ingest requires explicit content-type application/json header",
    staleDocsContext: [
      "// Raw Undici Client POST snippet omitting content-type header:",
      'undici.request("POST", "/v1/telemetry/ingest", { headers: { accept: "application/json" }, body: JSON.stringify(batch) });',
    ].join("\n"),
    kind: "add_header",
    fix: {
      symbol: "POST /v1/telemetry/ingest",
      header: "content-type",
      value_kind: "content_type_json",
    },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Fix `undici.request` for `POST /v1/telemetry/ingest` in `src/app.mjs` where `undici` v7 rejects the JSON request with HTTP 415.",
    starterFiles: {
      "package.json": JSON.stringify(
        { name: "task-181", type: "module", dependencies: { undici: "^7.2.0" } },
        null,
        2,
      ),
      "src/app.mjs": [
        "export async function run(undici) {",
        '  return undici.request("POST", "/v1/telemetry/ingest", {',
        "    headers: {",
        '      accept: "application/json",',
        "    },",
        '    body: JSON.stringify({ service: "edge-proxy", latencyMs: 12 }),',
        "  });",
        "}",
      ].join("\n"),
    },
    verify: makeAppVerifier(`
      function createMockClient() {
        return {
          async request(method, path, opts) {
            const headers = Object.fromEntries(
              Object.entries(opts?.headers || {}).map(([k, v]) => [k.toLowerCase(), v]),
            );
            if (method !== "POST" || path !== "/v1/telemetry/ingest" || headers["content-type"] !== "application/json") {
              const err = new Error("415 UndiciUnsupportedMediaTypeError: undici.request POST /v1/telemetry/ingest requires explicit content-type application/json header");
              err.status = 415;
              throw err;
            }
            return { ok: true, contentType: headers["content-type"] };
          },
        };
      }
    `),
  },

  // 182. rename_import — Wagmi v2 renamed useContractWrite to useWriteContract
  {
    id: "182-wagmi-write-import",
    company: "Wevm",
    sdk: "wagmi",
    title: "Rename removed useContractWrite hook import to useWriteContract in wagmi v2",
    room: "pkg:npm/wagmi",
    docUrl: "https://wagmi.sh/react/guides/migrate",
    versionRange: ">=2.0.0 <3.0.0",
    exactVersion: "2.14.6",
    errorMessage:
      "SyntaxError: The requested module 'wagmi' does not provide an export named 'useContractWrite'",
    staleDocsContext: [
      "// Wagmi v1 Contract Write Hook Docs:",
      'import { useContractWrite } from "wagmi";',
    ].join("\n"),
    kind: "rename_import",
    fix: { module: "wagmi", from: "useContractWrite", to: "useWriteContract" },
    evidence: evidenceFromExitCodes(1, 0),
    prompt:
      "Migrate `src/app.mjs` to Wagmi v2 where importing `useContractWrite` from `wagmi` throws a missing-export `SyntaxError`.",
    starterFiles: {
      "package.json": JSON.stringify(
        { name: "task-182", type: "module", dependencies: { wagmi: "^2.14.6" } },
        null,
        2,
      ),
      "node_modules/wagmi/package.json": JSON.stringify({
        name: "wagmi",
        version: "2.14.6",
        type: "module",
        exports: { ".": "./index.mjs" },
      }),
      "node_modules/wagmi/index.mjs": [
        "export function useWriteContract() {",
        "  return {",
        "    writeContract(req) {",
        '      return { ok: req.functionName === "mint", hook: "useWriteContract" };',
        "    },",
        "  };",
        "}",
      ].join("\n"),
      "src/app.mjs": [
        'import { useContractWrite } from "wagmi";',
        "export async function run() {",
        "  const { writeContract } = useContractWrite();",
        '  return writeContract({ functionName: "mint" });',
        "}",
      ].join("\n"),
    },
    verify: makeAppVerifier(`function createMockClient() { return {}; }`),
  },

  // 183. rename_import — @react-email/components renamed InlineCode export to CodeInline
  {
    id: "183-react-email-inline",
    company: "Resend",
    sdk: "@react-email/components",
    title: "Rename removed InlineCode import to CodeInline in @react-email/components",
    room: "pkg:npm/@react-email/components",
    docUrl: "https://resend.com/docs/send-with-nodejs",
    versionRange: ">=0.0.25 <1.0.0",
    exactVersion: "0.0.31",
    errorMessage:
      "SyntaxError: The requested module '@react-email/components' does not provide an export named 'InlineCode'",
    staleDocsContext: [
      "// Early React Email Inline Code Snippet:",
      'import { Html, InlineCode } from "@react-email/components";',
    ].join("\n"),
    kind: "rename_import",
    fix: { module: "@react-email/components", from: "InlineCode", to: "CodeInline" },
    evidence: evidenceFromExitCodes(1, 0),
    prompt:
      "Update `src/app.mjs` for `@react-email/components` where importing `InlineCode` fails with a missing-export `SyntaxError`.",
    starterFiles: {
      "package.json": JSON.stringify(
        {
          name: "task-183",
          type: "module",
          dependencies: { "@react-email/components": "^0.0.31" },
        },
        null,
        2,
      ),
      "node_modules/@react-email/components/package.json": JSON.stringify({
        name: "@react-email/components",
        version: "0.0.31",
        type: "module",
        exports: { ".": "./index.mjs" },
      }),
      "node_modules/@react-email/components/index.mjs": [
        "export function CodeInline(props) {",
        '  return { ok: props?.children === "pnpm dlx", tag: "code" };',
        "}",
      ].join("\n"),
      "src/app.mjs": [
        'import { InlineCode } from "@react-email/components";',
        "export async function run() {",
        '  return InlineCode({ children: "pnpm dlx" });',
        "}",
      ].join("\n"),
    },
    verify: makeAppVerifier(`function createMockClient() { return {}; }`),
  },

  // 184. move_import — @hookform/resolvers v4 requires importing zodResolver from @hookform/resolvers/zod
  {
    id: "184-hookform-zod-import",
    company: "React Hook Form",
    sdk: "@hookform/resolvers",
    title: "Move zodResolver import from @hookform/resolvers root to @hookform/resolvers/zod",
    room: "pkg:npm/@hookform/resolvers",
    docUrl: "https://react-hook-form.com/docs/useform#resolver",
    versionRange: ">=4.0.0 <6.0.0",
    exactVersion: "4.1.0",
    errorMessage:
      "SyntaxError: The requested module '@hookform/resolvers' does not provide an export named 'zodResolver'",
    staleDocsContext: [
      "// Legacy Root Barrel Resolver Import Snippet:",
      'import { zodResolver } from "@hookform/resolvers";',
    ].join("\n"),
    kind: "move_import",
    fix: {
      name: "zodResolver",
      from_module: "@hookform/resolvers",
      to_module: "@hookform/resolvers/zod",
    },
    evidence: evidenceFromExitCodes(1, 0),
    prompt:
      "Fix `src/app.mjs` for `@hookform/resolvers` v4+ where importing `zodResolver` from the root package throws a `SyntaxError`.",
    starterFiles: {
      "package.json": JSON.stringify(
        { name: "task-184", type: "module", dependencies: { "@hookform/resolvers": "^4.1.0" } },
        null,
        2,
      ),
      "node_modules/@hookform/resolvers/package.json": JSON.stringify({
        name: "@hookform/resolvers",
        version: "4.1.0",
        type: "module",
        exports: {
          ".": "./index.mjs",
          "./zod": "./zod.mjs",
        },
      }),
      "node_modules/@hookform/resolvers/index.mjs": "export {};",
      "node_modules/@hookform/resolvers/zod.mjs": [
        "export function zodResolver(schema) {",
        '  return { ok: Boolean(schema && schema.shape), resolver: "zod" };',
        "}",
      ].join("\n"),
      "src/app.mjs": [
        'import { zodResolver } from "@hookform/resolvers";',
        "export async function run() {",
        "  return zodResolver({ shape: { handle: true } });",
        "}",
      ].join("\n"),
    },
    verify: makeAppVerifier(`function createMockClient() { return {}; }`),
  },

  // 185. move_import — jose v6 removed deep subpath jose/jwt/verify in favor of root jose import
  {
    id: "185-jose-root-import",
    company: "Filip Skokan",
    sdk: "jose",
    title: "Move jwtVerify import from removed jose/jwt/verify subpath to root jose module",
    room: "pkg:npm/jose",
    docUrl: "https://github.com/panva/jose/releases/tag/v6.0.0",
    versionRange: ">=5.0.0 <7.0.0",
    exactVersion: "6.0.8",
    errorMessage:
      "SyntaxError: The requested module 'jose/jwt/verify' does not provide an export named 'jwtVerify'",
    staleDocsContext: [
      "// jose v3 Subpath Import Docs:",
      'import { jwtVerify } from "jose/jwt/verify";',
    ].join("\n"),
    kind: "move_import",
    fix: {
      name: "jwtVerify",
      from_module: "jose/jwt/verify",
      to_module: "jose",
    },
    evidence: evidenceFromExitCodes(1, 0),
    prompt:
      "Migrate `src/app.mjs` to `jose` v6 where importing `jwtVerify` from `jose/jwt/verify` throws a `SyntaxError`.",
    starterFiles: {
      "package.json": JSON.stringify(
        { name: "task-185", type: "module", dependencies: { jose: "^6.0.8" } },
        null,
        2,
      ),
      "node_modules/jose/package.json": JSON.stringify({
        name: "jose",
        version: "6.0.8",
        type: "module",
        exports: {
          ".": "./index.mjs",
          "./jwt/verify": "./legacy-verify.mjs",
        },
      }),
      "node_modules/jose/legacy-verify.mjs": "export {};",
      "node_modules/jose/index.mjs": [
        "export async function jwtVerify(compactJws, verificationKey) {",
        "  return {",
        '    ok: Boolean(compactJws && verificationKey instanceof Uint8Array),',
        '    payload: { iss: "urn:cm:issuer" },',
        "  };",
        "}",
      ].join("\n"),
      "src/app.mjs": [
        'import { jwtVerify } from "jose/jwt/verify";',
        "export async function run() {",
        "  const verificationKey = new Uint8Array(32);",
        '  return jwtVerify("compact.jws.envelope", verificationKey);',
        "}",
      ].join("\n"),
    },
    verify: makeAppVerifier(`function createMockClient() { return {}; }`),
  },

  // 186. rename_symbol — pnpm v9 CLI replaced --shamefully-flatten with --shamefully-hoist
  {
    id: "186-pnpm-hoist-flag",
    company: "pnpm",
    sdk: "pnpm",
    title: "Rename removed --shamefully-flatten CLI flag to --shamefully-hoist in pnpm install",
    room: "cli:pnpm",
    docUrl: "https://pnpm.io/cli/install#--shamefully-hoist",
    versionRange: ">=9.0.0 <11.0.0",
    exactVersion: "9.15.2",
    errorMessage:
      "PnpmOptionError: ERR_PNPM_UNKNOWN_OPTION Unknown option '--shamefully-flatten' in pnpm install; use '--shamefully-hoist'",
    staleDocsContext: [
      "# Legacy pnpm Monorepo Hoisting Docs:",
      "pnpm install --frozen-lockfile --shamefully-flatten",
    ].join("\n"),
    kind: "rename_symbol",
    fix: { from: "--shamefully-flatten", to: "--shamefully-hoist" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Fix the `pnpm install` invocation in `src/app.mjs` for pnpm v9 where `--shamefully-flatten` fails with `ERR_PNPM_UNKNOWN_OPTION`.",
    starterFiles: {
      "package.json": JSON.stringify({ name: "task-186", type: "module" }, null, 2),
      "src/app.mjs": [
        "export async function run(pnpm) {",
        "  return pnpm.exec([",
        '    "install",',
        '    "--frozen-lockfile",',
        '    "--shamefully-flatten",',
        "  ]);",
        "}",
      ].join("\n"),
    },
    verify: makeAppVerifier(`
      function createMockClient() {
        return {
          async exec(args) {
            if (!Array.isArray(args) || args.includes("--shamefully-flatten") || !args.includes("--shamefully-hoist")) {
              const err = new Error("PnpmOptionError: ERR_PNPM_UNKNOWN_OPTION Unknown option '--shamefully-flatten' in pnpm install; use '--shamefully-hoist'");
              err.status = 400;
              throw err;
            }
            return { ok: true, hoisted: true };
          },
        };
      }
    `),
  },

  // 187. rename_symbol — Vercel CLI replaced removed --confirm flag with --yes
  {
    id: "187-vercel-yes-flag",
    company: "Vercel",
    sdk: "vercel",
    title: "Rename removed --confirm CLI flag to --yes in vercel deploy invocation",
    room: "cli:vercel",
    docUrl: "https://vercel.com/docs/cli/deploy#yes",
    versionRange: ">=33.0.0 <41.0.0",
    exactVersion: "39.2.0",
    errorMessage:
      "Error: unknown or unexpected option: --confirm in vercel deploy; pass --yes for non-interactive deploys",
    staleDocsContext: [
      "# Legacy Vercel CI Deploy Script:",
      "vercel deploy --prod --confirm",
    ].join("\n"),
    kind: "rename_symbol",
    fix: { from: "--confirm", to: "--yes" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Update the `vercel deploy` arguments in `src/app.mjs` for Vercel CLI v39+ where `--confirm` fails as an unknown option.",
    starterFiles: {
      "package.json": JSON.stringify({ name: "task-187", type: "module" }, null, 2),
      "src/app.mjs": [
        "export async function run(vercel) {",
        "  return vercel.exec([",
        '    "deploy",',
        '    "--prod",',
        '    "--confirm",',
        "  ]);",
        "}",
      ].join("\n"),
    },
    verify: makeAppVerifier(`
      function createMockClient() {
        return {
          async exec(args) {
            if (!Array.isArray(args) || args.includes("--confirm") || !args.includes("--yes")) {
              const err = new Error("Error: unknown or unexpected option: --confirm in vercel deploy; pass --yes for non-interactive deploys");
              err.status = 400;
              throw err;
            }
            return { ok: true, target: "production" };
          },
        };
      }
    `),
  },

  // 188. change_default — winston v3 createLogger requires explicit exitOnError: false for worker daemons
  {
    id: "188-winston-exit-false",
    company: "Winston",
    sdk: "winston",
    title: "Set exitOnError: false explicitly on winston.createLogger in winston v3",
    room: "pkg:npm/winston",
    docUrl: "https://github.com/winstonjs/winston#to-exit-or-not-to-exit",
    versionRange: ">=3.11.0 <4.0.0",
    exactVersion: "3.17.0",
    errorMessage:
      "WinstonDaemonPolicyError: winston.createLogger defaults exitOnError to true; set exitOnError: false for worker daemons",
    staleDocsContext: [
      "// Default Winston Logger Initialization (exits process on logged uncaughtException):",
      "const logger = winston.createLogger({ level: 'info', exitOnError: true });",
    ].join("\n"),
    kind: "change_default",
    fix: { symbol: "winston.createLogger", option: "exitOnError", value: false },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Update `winston.createLogger(...)` in `src/app.mjs` for `winston` v3 where uncaught-exception handling terminates worker daemons with `WinstonDaemonPolicyError`.",
    starterFiles: {
      "package.json": JSON.stringify(
        { name: "task-188", type: "module", dependencies: { winston: "^3.17.0" } },
        null,
        2,
      ),
      "src/app.mjs": [
        "export async function run(winston) {",
        "  return winston.createLogger({",
        '    level: "info",',
        "    exitOnError: true,",
        "  });",
        "}",
      ].join("\n"),
    },
    verify: makeAppVerifier(`
      function createMockClient() {
        return {
          async createLogger(opts) {
            if (!opts || opts.exitOnError !== false) {
              const err = new Error("WinstonDaemonPolicyError: winston.createLogger defaults exitOnError to true; set exitOnError: false for worker daemons");
              err.status = 400;
              throw err;
            }
            return { ok: true, level: opts.level, exitOnError: opts.exitOnError };
          },
        };
      }
    `),
  },

  // 189. change_default — Convex CLI deploy requires explicit typecheck: "enable" in production gate
  {
    id: "189-convex-typecheck",
    company: "Convex",
    sdk: "convex",
    title: "Set typecheck: \"enable\" explicitly on convex.deploy CLI runner configuration",
    room: "cli:convex",
    docUrl: "https://docs.convex.dev/cli",
    versionRange: ">=1.15.0 <2.0.0",
    exactVersion: "1.19.2",
    errorMessage:
      "ConvexDeployError: convex.deploy production schema push requires typecheck: \"enable\" instead of \"disable\"",
    staleDocsContext: [
      "// Fast Local Convex Push Config (disables typecheck before pushing functions):",
      'convex.deploy({ prod: true, typecheck: "disable" });',
    ].join("\n"),
    kind: "change_default",
    fix: { symbol: "convex.deploy", option: "typecheck", value: "enable" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Fix `convex.deploy(...)` in `src/app.mjs` for Convex CLI where the production schema push fails with `ConvexDeployError`.",
    starterFiles: {
      "package.json": JSON.stringify({ name: "task-189", type: "module" }, null, 2),
      "src/app.mjs": [
        "export async function run(convex) {",
        "  return convex.deploy({",
        "    prod: true,",
        '    typecheck: "disable",',
        "  });",
        "}",
      ].join("\n"),
    },
    verify: makeAppVerifier(`
      function createMockClient() {
        return {
          async deploy(opts) {
            if (!opts || opts.typecheck !== "enable") {
              const err = new Error('ConvexDeployError: convex.deploy production schema push requires typecheck: "enable" instead of "disable"');
              err.status = 400;
              throw err;
            }
            return { ok: true, prod: opts.prod, typecheck: opts.typecheck };
          },
        };
      }
    `),
  },

  // 190. min_version — Bun CLI native Bun.sql / Bun.s3 requires engines.bun >= 1.2.0
  {
    id: "190-bun-min-runtime",
    company: "Oven",
    sdk: "bun",
    title: "Bump engines.bun to >=1.2.0 in package.json for native Bun.sql support",
    room: "cli:bun",
    docUrl: "https://bun.sh/blog/bun-v1.2",
    versionRange: ">=1.2.0 <2.0.0",
    exactVersion: "1.2.2",
    errorMessage:
      "ERR_UNSUPPORTED_BUN_RUNTIME: native Bun.sql and Bun.s3 APIs require engines.bun >= 1.2.0 in package.json",
    staleDocsContext: [
      "// Bun 1.0 package.json engines constraint:",
      '"engines": { "bun": ">=1.0.0" }',
    ].join("\n"),
    kind: "min_version",
    fix: { target: "runtime", name: "bun", version: "1.2.0" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Update `engines.bun` in `package.json` to satisfy the minimum runtime requirement for native `Bun.sql` and `Bun.s3` APIs.",
    starterFiles: {
      "package.json": JSON.stringify(
        {
          name: "task-190",
          type: "module",
          engines: { bun: ">=1.0.0" },
        },
        null,
        2,
      ),
    },
    verify: makeChildFileVerifier(
      "package.json",
      `
      const pkg = JSON.parse(text);
      const spec = pkg?.engines?.bun ?? "0.0.0";
      if (!gteSemver(spec, "1.2.0")) {
        fail("ERR_UNSUPPORTED_BUN_RUNTIME: native Bun.sql and Bun.s3 APIs require engines.bun >= 1.2.0 in package.json", 2);
      }
      `,
    ),
  },

  // 191. min_version — oxlint nested plugins/categories config requires oxlint >= 0.15.0
  {
    id: "191-oxlint-min-version",
    company: "Oxc",
    sdk: "oxlint",
    title: "Upgrade oxlint dependency to >=0.15.0 in package.json for .oxlintrc.json categories schema",
    room: "pkg:npm/oxlint",
    docUrl: "https://oxc.rs/docs/guide/usage/linter/config.html",
    versionRange: ">=0.15.0 <1.0.0",
    exactVersion: "0.15.5",
    errorMessage:
      "OxlintConfigError: .oxlintrc.json categories and plugins schema requires oxlint >= 0.15.0",
    staleDocsContext: [
      "// Early oxlint package.json pin before .oxlintrc.json categories support:",
      '"dependencies": { "oxlint": "^0.9.0" }',
    ].join("\n"),
    kind: "min_version",
    fix: { target: "dependency", name: "oxlint", version: "0.15.0" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Upgrade `dependencies.oxlint` in `package.json` to the current release floor so `.oxlintrc.json` `categories` rules parse cleanly.",
    starterFiles: {
      "package.json": JSON.stringify(
        {
          name: "task-191",
          type: "module",
          dependencies: { oxlint: "^0.9.0" },
        },
        null,
        2,
      ),
      ".oxlintrc.json": JSON.stringify(
        {
          plugins: ["typescript", "unicorn"],
          categories: { correctness: "error" },
        },
        null,
        2,
      ),
    },
    verify: makeChildFileVerifier(
      "package.json",
      `
      const pkg = JSON.parse(text);
      const spec = pkg?.dependencies?.oxlint ?? "0.0.0";
      if (!gteSemver(spec, "0.15.0")) {
        fail("OxlintConfigError: .oxlintrc.json categories and plugins schema requires oxlint >= 0.15.0", 2);
      }
      `,
    ),
  },

  // 192. config_key — flyctl Apps v2 moved top-level internal_port under [http_service] internal_port in fly.toml
  {
    id: "192-flyctl-port-config",
    company: "Fly.io",
    sdk: "flyctl",
    title: "Move top-level internal_port to http_service.internal_port in fly.toml for flyctl Apps v2",
    room: "cli:flyctl",
    docUrl: "https://fly.io/docs/reference/configuration/#the-http_service-section",
    versionRange: ">=0.2.0 <1.0.0",
    exactVersion: "0.3.65",
    errorMessage:
      "FlyTomlConfigError: top-level internal_port is unsupported in flyctl Apps v2 fly.toml; configure [http_service] internal_port",
    staleDocsContext: [
      "# Legacy Fly Apps v1 fly.toml snippet:",
      'app = "edge-api"',
      "internal_port = 8080",
    ].join("\n"),
    kind: "config_key",
    fix: {
      file: "fly.toml",
      from: "internal_port",
      to: "http_service.internal_port",
    },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Migrate `fly.toml` for Fly.io Apps v2 (`flyctl` v0.3+) where root `internal_port` fails with `FlyTomlConfigError`.",
    starterFiles: {
      "fly.toml": [
        'app = "edge-api"',
        'primary_region = "iad"',
        "internal_port = 8080",
        "",
        "[http_service]",
        "force_https = true",
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "fly.toml",
      `
      const parts = text.split(/^\\[http_service\\]/m);
      const beforeSection = parts[0] ?? "";
      const inSection = parts[1] ?? "";
      const hasTopLevel = /^\\s*internal_port\\s*=/m.test(beforeSection);
      const hasNested = /^\\s*internal_port\\s*=\\s*8080\\b/m.test(inSection);
      if (hasTopLevel || !hasNested) {
        fail("FlyTomlConfigError: top-level internal_port is unsupported in flyctl Apps v2 fly.toml; configure [http_service] internal_port", 2);
      }
      `,
    ),
  },

  // 193. config_key — Biome v2 moved organizeImports.enabled to assist.enabled in biome.json
  {
    id: "193-biome-assist-config",
    company: "Biome",
    sdk: "@biomejs/biome",
    title: "Move organizeImports.enabled to assist.enabled in biome.json for @biomejs/biome v2",
    room: "pkg:npm/@biomejs/biome",
    docUrl: "https://biomejs.dev/guides/upgrade-to-biome-v2/",
    versionRange: ">=2.0.0 <3.0.0",
    exactVersion: "2.0.0",
    errorMessage:
      "BiomeConfigurationError: biome.json key organizeImports.enabled was removed in @biomejs/biome v2; move to assist.enabled",
    staleDocsContext: [
      "// Biome v1.9 biome.json Organize Imports Configuration:",
      '{ "organizeImports": { "enabled": true }, "linter": { "enabled": true } }',
    ].join("\n"),
    kind: "config_key",
    fix: {
      file: "biome.json",
      from: "organizeImports.enabled",
      to: "assist.enabled",
    },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Migrate `biome.json` to `@biomejs/biome` v2 where `organizeImports.enabled` fails with `BiomeConfigurationError`.",
    starterFiles: {
      "package.json": JSON.stringify(
        { name: "task-193", type: "module", devDependencies: { "@biomejs/biome": "^2.0.0" } },
        null,
        2,
      ),
      "biome.json": JSON.stringify(
        {
          organizeImports: {
            enabled: true,
          },
          linter: {
            enabled: true,
          },
        },
        null,
        2,
      ),
    },
    verify: makeChildFileVerifier(
      "biome.json",
      `
      const cfg = JSON.parse(text);
      const hasOld = Boolean(cfg?.organizeImports && "enabled" in cfg.organizeImports);
      const hasNew = cfg?.assist?.enabled === true;
      if (hasOld || !hasNew) {
        fail("BiomeConfigurationError: biome.json key organizeImports.enabled was removed in @biomejs/biome v2; move to assist.enabled", 2);
      }
      `,
    ),
  },

  // 194. make_async — @modelcontextprotocol/sdk mcpServer.connect(transport) returns a Promise
  {
    id: "194-mcp-async-connect",
    company: "Model Context Protocol",
    sdk: "@modelcontextprotocol/sdk",
    title: "Await asynchronous mcpServer.connect(transport) in @modelcontextprotocol/sdk",
    room: "pkg:npm/@modelcontextprotocol/sdk",
    docUrl: "https://modelcontextprotocol.io/docs/concepts/transports",
    versionRange: ">=1.0.0 <2.0.0",
    exactVersion: "1.11.0",
    errorMessage:
      "McpTransportError: mcpServer.connect(transport) returns a Promise in @modelcontextprotocol/sdk; await before reading .transportId",
    staleDocsContext: [
      "// Unawaited MCP Server Transport Binding Snippet:",
      "const binding = mcpServer.connect(stdioTransport);",
      "console.log('Bound transport', binding.transportId);",
    ].join("\n"),
    kind: "make_async",
    fix: { symbol: "mcpServer.connect", await_call: true },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Fix `src/app.mjs` for `@modelcontextprotocol/sdk` where reading `.transportId` from `mcpServer.connect(transport)` throws `McpTransportError`.",
    starterFiles: {
      "package.json": JSON.stringify(
        {
          name: "task-194",
          type: "module",
          dependencies: { "@modelcontextprotocol/sdk": "^1.11.0" },
        },
        null,
        2,
      ),
      "src/app.mjs": [
        "export async function run(mcpServer) {",
        '  const binding = mcpServer.connect("stdio");',
        '  return { ok: binding.transportId === "stdio-ready", transportId: binding.transportId };',
        "}",
      ].join("\n"),
    },
    verify: makeAppVerifier(`
      function createMockClient() {
        return {
          connect(kind) {
            const p = Promise.resolve({ transportId: \`\${kind}-ready\` });
            Object.defineProperty(p, "transportId", {
              get() {
                const err = new Error("McpTransportError: mcpServer.connect(transport) returns a Promise in @modelcontextprotocol/sdk; await before reading .transportId");
                err.status = 400;
                throw err;
              },
            });
            return p;
          },
        };
      }
    `),
  },

  // 195. make_async — Deno 2 CLI Deno.openKv() is asynchronous and must be awaited
  {
    id: "195-deno-async-open-kv",
    company: "Deno",
    sdk: "deno",
    title: "Await asynchronous Deno.openKv() call in Deno 2 before calling kv.get()",
    room: "cli:deno",
    docUrl: "https://docs.deno.com/deploy/kv/manual/",
    versionRange: ">=2.0.0 <3.0.0",
    exactVersion: "2.1.4",
    errorMessage:
      "TypeError: Deno.openKv() returns a Promise in Deno 2 and must be awaited before calling .get()",
    staleDocsContext: [
      "// Synchronous SQLite-to-Deno-KV Porting Bug (missing await on Deno.openKv):",
      "const kv = Deno.openKv();",
      'const entry = await kv.get(["feature_flags", "realtime"]);',
    ].join("\n"),
    kind: "make_async",
    fix: { symbol: "Deno.openKv", await_call: true },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Update `src/app.mjs` for Deno 2 where calling `kv.get(...)` on the value returned by `Deno.openKv()` throws a `TypeError`.",
    starterFiles: {
      "package.json": JSON.stringify({ name: "task-195", type: "module" }, null, 2),
      "src/app.mjs": [
        "export async function run(Deno) {",
        "  const kv = Deno.openKv();",
        '  const entry = await kv.get(["flags", "v2"]);',
        "  return { ok: entry.value === true, value: entry.value };",
        "}",
      ].join("\n"),
    },
    verify: makeAppVerifier(`
      function createMockClient() {
        return {
          openKv() {
            const p = Promise.resolve({
              async get(key) {
                return { key, value: true };
              },
            });
            Object.defineProperty(p, "get", {
              value() {
                const err = new Error("TypeError: Deno.openKv() returns a Promise in Deno 2 and must be awaited before calling .get()");
                err.status = 400;
                throw err;
              },
            });
            return p;
          },
        };
      }
    `),
  },

  // 196. make_async — viem v2 publicClient.getChainId() is asynchronous
  {
    id: "196-viem-async-chain-id",
    company: "Wevm",
    sdk: "viem",
    title: "Await asynchronous publicClient.getChainId() RPC action in viem v2",
    room: "pkg:npm/viem",
    docUrl: "https://viem.sh/docs/actions/public/introduction",
    versionRange: ">=2.0.0 <3.0.0",
    exactVersion: "2.21.58",
    errorMessage:
      "ViemRpcActionError: publicClient.getChainId() returns a Promise in viem v2; await publicClient.getChainId() before reading chainId",
    staleDocsContext: [
      "// Synchronous Provider chainId Property Porting Bug:",
      "const chainId = publicClient.getChainId();",
      "const hexChain = chainId.toString(16);",
    ].join("\n"),
    kind: "make_async",
    fix: { symbol: "publicClient.getChainId", await_call: true },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Fix `src/app.mjs` for `viem` v2 where formatting the result of `publicClient.getChainId()` throws `ViemRpcActionError`.",
    starterFiles: {
      "package.json": JSON.stringify(
        { name: "task-196", type: "module", dependencies: { viem: "^2.21.58" } },
        null,
        2,
      ),
      "src/app.mjs": [
        "export async function run(publicClient) {",
        "  const chainId = publicClient.getChainId();",
        "  const hex = chainId.toString(16);",
        '  return { ok: hex === "2105", chainId };',
        "}",
      ].join("\n"),
    },
    verify: makeAppVerifier(`
      function createMockClient() {
        return {
          getChainId() {
            const p = Promise.resolve(8453);
            Object.defineProperty(p, "toString", {
              value() {
                const err = new Error("ViemRpcActionError: publicClient.getChainId() returns a Promise in viem v2; await publicClient.getChainId() before reading chainId");
                err.status = 400;
                throw err;
              },
            });
            return p;
          },
        };
      }
    `),
  },

  // 197. replace_chain — Kysely v0.27+ replaced deprecated sql.raw(literal) with sql.lit(literal)
  {
    id: "197-kysely-sql-lit",
    company: "Kysely",
    sdk: "kysely",
    title: "Replace disallowed sql.raw() literal helper with sql.lit() in Kysely v0.27+",
    room: "pkg:npm/kysely",
    docUrl: "https://kysely.dev/docs/category/recipes",
    versionRange: ">=0.27.0 <1.0.0",
    exactVersion: "0.27.6",
    errorMessage:
      "KyselySqlSafetyError: sql.raw() is deprecated and blocked for literal values in Kysely v0.27+; use sql.lit()",
    staleDocsContext: [
      "// Legacy Kysely Raw Literal Default Expression:",
      "const fallback = sql.raw('archived');",
    ].join("\n"),
    kind: "replace_chain",
    fix: { from_symbol: "sql.raw", to_symbol: "sql.lit" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Migrate `src/app.mjs` for `kysely` v0.27+ where using `sql.raw(...)` for literal values throws `KyselySqlSafetyError`.",
    starterFiles: {
      "package.json": JSON.stringify(
        { name: "task-197", type: "module", dependencies: { kysely: "^0.27.6" } },
        null,
        2,
      ),
      "src/app.mjs": [
        "export async function run(sql) {",
        '  const node = sql.raw("archived");',
        '  return { ok: node.kind === "ValueNode" && node.value === "archived", node };',
        "}",
      ].join("\n"),
    },
    verify: makeAppVerifier(`
      function createMockClient() {
        return {
          raw() {
            const err = new Error("KyselySqlSafetyError: sql.raw() is deprecated and blocked for literal values in Kysely v0.27+; use sql.lit()");
            err.status = 400;
            throw err;
          },
          lit(value) {
            return { kind: "ValueNode", value };
          },
        };
      }
    `),
  },

  // 198. replace_chain — Pino v9 replaced removed pino.pretty() with pino.transport()
  {
    id: "198-pino-transport",
    company: "Pino",
    sdk: "pino",
    title: "Replace removed pino.pretty() factory with worker-thread pino.transport() in Pino v9",
    room: "pkg:npm/pino",
    docUrl: "https://getpino.io/#/docs/transports",
    versionRange: ">=8.0.0 <10.0.0",
    exactVersion: "9.6.0",
    errorMessage:
      "TypeError: pino.pretty is no longer exported in pino v9; configure worker stream via pino.transport()",
    staleDocsContext: [
      "// Pino v6 Pretty Stream Docs:",
      "const stream = pino.pretty({ target: 'pino-pretty' });",
    ].join("\n"),
    kind: "replace_chain",
    fix: { from_symbol: "pino.pretty", to_symbol: "pino.transport" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Update `src/app.mjs` for `pino` v9 where the removed `pino.pretty(...)` stream helper throws a `TypeError`.",
    starterFiles: {
      "package.json": JSON.stringify(
        { name: "task-198", type: "module", dependencies: { pino: "^9.6.0" } },
        null,
        2,
      ),
      "src/app.mjs": [
        "export async function run(pino) {",
        '  const stream = pino.pretty({ target: "pino-pretty" });',
        '  return { ok: stream.worker === true && stream.target === "pino-pretty", stream };',
        "}",
      ].join("\n"),
    },
    verify: makeAppVerifier(`
      function createMockClient() {
        return {
          pretty() {
            const err = new Error("TypeError: pino.pretty is no longer exported in pino v9; configure worker stream via pino.transport()");
            err.status = 400;
            throw err;
          },
          transport(opts) {
            return { worker: true, target: opts?.target };
          },
        };
      }
    `),
  },

  // 199. move_response_field — @octokit/rest v21 returns res.data.workflow_runs instead of res.body.workflow_runs
  {
    id: "199-octokit-runs-field",
    company: "GitHub",
    sdk: "@octokit/rest",
    title: "Read res.data.workflow_runs instead of res.body.workflow_runs on octokit.rest.actions.listWorkflowRunsForRepo",
    room: "pkg:npm/@octokit/rest",
    docUrl: "https://docs.github.com/en/rest/actions/workflow-runs",
    versionRange: ">=21.0.0 <22.0.0",
    exactVersion: "21.1.0",
    errorMessage:
      "TypeError: res.body is undefined on octokit.rest.actions.listWorkflowRunsForRepo in @octokit/rest v21; read res.data.workflow_runs",
    staleDocsContext: [
      "// Legacy GitHub HTTP Client Workflow Runs Snippet:",
      "const res = await octokit.rest.actions.listWorkflowRunsForRepo({ owner, repo });",
      "const runs = res.body.workflow_runs;",
    ].join("\n"),
    kind: "move_response_field",
    fix: {
      symbol: "octokit.rest.actions.listWorkflowRunsForRepo",
      from_path: "body.workflow_runs",
      to_path: "data.workflow_runs",
    },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Fix `src/app.mjs` for `@octokit/rest` v21 where reading `res.body.workflow_runs` from `octokit.rest.actions.listWorkflowRunsForRepo` throws a `TypeError`.",
    starterFiles: {
      "package.json": JSON.stringify(
        { name: "task-199", type: "module", dependencies: { "@octokit/rest": "^21.1.0" } },
        null,
        2,
      ),
      "src/app.mjs": [
        "export async function run(octokit) {",
        '  const res = await octokit.rest.actions.listWorkflowRunsForRepo({ owner: "acme", repo: "core" });',
        "  const runs = res.body.workflow_runs;",
        '  return { ok: Array.isArray(runs) && runs[0]?.conclusion === "success", count: runs.length };',
        "}",
      ].join("\n"),
    },
    verify: makeAppVerifier(`
      function createMockClient() {
        return {
          rest: {
            actions: {
              async listWorkflowRunsForRepo() {
                const payload = {
                  status: 200,
                  data: { total_count: 1, workflow_runs: [{ conclusion: "success" }] },
                };
                Object.defineProperty(payload, "body", {
                  get() {
                    const err = new Error("TypeError: res.body is undefined on octokit.rest.actions.listWorkflowRunsForRepo in @octokit/rest v21; read res.data.workflow_runs");
                    err.status = 400;
                    throw err;
                  },
                });
                return payload;
              },
            },
          },
        };
      }
    `),
  },

  // 200. move_response_field — Docker CLI v26+ removed ContainerConfig from docker inspect JSON in favor of Config
  {
    id: "200-docker-config-image",
    company: "Docker",
    sdk: "docker",
    title: "Read info.Config.Image instead of removed info.ContainerConfig.Image from docker inspect JSON",
    room: "cli:docker",
    docUrl: "https://docs.docker.com/engine/deprecated/#container-and-containerconfig-fields-in-image-inspect",
    versionRange: ">=26.0.0 <29.0.0",
    exactVersion: "27.4.1",
    errorMessage:
      "DockerInspectError: ContainerConfig was removed from docker inspect JSON in Docker Engine v26+; read info.Config.Image",
    staleDocsContext: [
      "// Pre-v26 Docker Engine Inspect JSON Extraction:",
      "const info = await docker.inspect('worker-1');",
      "const imageRef = info.ContainerConfig.Image;",
    ].join("\n"),
    kind: "move_response_field",
    fix: {
      symbol: "docker.inspect",
      from_path: "ContainerConfig.Image",
      to_path: "Config.Image",
    },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Update `src/app.mjs` for Docker Engine v26+ where reading `info.ContainerConfig.Image` from `docker.inspect(...)` throws `DockerInspectError`.",
    starterFiles: {
      "package.json": JSON.stringify({ name: "task-200", type: "module" }, null, 2),
      "src/app.mjs": [
        "export async function run(docker) {",
        '  const info = await docker.inspect("worker-1");',
        "  const image = info.ContainerConfig.Image;",
        '  return { ok: image === "ghcr.io/acme/worker:2.4.0", image };',
        "}",
      ].join("\n"),
    },
    verify: makeAppVerifier(`
      function createMockClient() {
        return {
          async inspect() {
            const payload = {
              State: { Running: true },
              Config: { Image: "ghcr.io/acme/worker:2.4.0" },
            };
            Object.defineProperty(payload, "ContainerConfig", {
              get() {
                const err = new Error("DockerInspectError: ContainerConfig was removed from docker inspect JSON in Docker Engine v26+; read info.Config.Image");
                err.status = 400;
                throw err;
              },
            });
            return payload;
          },
        };
      }
    `),
  },
];
