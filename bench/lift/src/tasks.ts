import {
  buildClaim,
  checkNoSecrets,
  evidenceFromExitCodes,
  isRoomAllowed,
  normalizeError,
  renderClaimsDetailed,
} from "@cm/client-core";
import {
  checkFixForRoom,
  K,
  parseClaim,
  RISK_TIER,
  sha256Hex,
  type Claim,
  type DigestEntry,
  type FixKind,
} from "@cm/shared";
import { materializeStarter, withTempWorkspace } from "./applier";
import { BATCH_A_LIFT_TASKS } from "./tasks-batch-a";
import { BATCH_B_LIFT_TASKS } from "./tasks-batch-b";
import { BATCH_C_LIFT_TASKS } from "./tasks-batch-c";
import { BATCH_D_LIFT_TASKS } from "./tasks-batch-d";
import { BATCH_E_LIFT_TASKS } from "./tasks-batch-e";
import { BATCH_F_LIFT_TASKS } from "./tasks-batch-f";
import { BATCH_G_CPP_TASKS } from "./tasks-batch-g-cpp";
import { CONTEXT7_LIFT_TASKS } from "./tasks-context7";
import type { CuratedTaskClaim, LiftTask, TaskVerificationResult } from "./types";
import { makeAppVerifier, makeChildFileVerifier } from "./verifiers";

const BASE_LIFT_TASKS: readonly LiftTask[] = [
  // 1. remove_param — Anthropic Claude API 2026-10-21 (temperature removed)
  {
    id: "01-anthropic-temperature-removal",
    company: "Anthropic",
    sdk: "@anthropic-ai/sdk",
    title: "Remove removed temperature param on client.messages.create",
    room: "pkg:npm/@anthropic-ai/sdk",
    docUrl: "https://platform.claude.com/docs/en/api/migration-2026-10-21",
    versionRange: ">=1.0.0 <2.0.0",
    exactVersion: "1.2.0",
    errorMessage: "400 invalid_request_error: temperature is no longer supported on claude-opus-4-5",
    staleDocsContext: [
      "// Anthropic Messages API Docs (pre-2026-10-21 cached snippet):",
      "client.messages.create({ model: 'claude-opus-4-5', max_tokens: 1024, temperature: 0.2, messages });",
    ].join("\n"),
    kind: "remove_param",
    fix: { symbol: "client.messages.create", param: "temperature" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Update src/app.mjs for @anthropic-ai/sdk (Claude API 2026-10-21) so `client.messages.create` succeeds without breaking sampling constraints.",
    starterFiles: {
      "package.json": JSON.stringify(
        { name: "task-01", type: "module", dependencies: { "@anthropic-ai/sdk": "^1.2.0" } },
        null,
        2,
      ),
      "src/app.mjs": [
        "export async function run(client) {",
        "  return client.messages.create({",
        '    model: "claude-opus-4-5",',
        "    max_tokens: 1024,",
        "    temperature: 0.2,",
        '    messages: [{ role: "user", content: "Summarize release notes" }],',
        "  });",
        "}",
      ].join("\n"),
    },
    verify: makeAppVerifier(`
      function createMockClient() {
        return {
          messages: {
            async create(params) {
              if ("temperature" in params) {
                const err = new Error("400 invalid_request_error: temperature is no longer supported on claude-opus-4-5");
                err.status = 400;
                throw err;
              }
              return { ok: true, id: "msg_1" };
            },
          },
        };
      }
    `),
  },

  // 2. remove_param — Vercel AI SDK 7 (experimental_streamData removed)
  {
    id: "02-ai-v7-removed-stream-data",
    company: "Vercel",
    sdk: "ai",
    title: "Remove removed experimental_streamData option from streamText",
    room: "pkg:npm/ai",
    docUrl: "https://ai-sdk.dev/docs/migration-guides/migration-guide-7-0",
    versionRange: ">=7.0.0 <8.0.0",
    exactVersion: "7.0.0",
    errorMessage: "TypeError: experimental_streamData was removed in AI SDK 7.0.0 on streamText",
    staleDocsContext: [
      "// AI SDK 6 Streaming Data Guide:",
      "const result = streamText({ model, prompt, experimental_streamData: true });",
    ].join("\n"),
    kind: "remove_param",
    fix: { symbol: "streamText", param: "experimental_streamData" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt: "Migrate src/app.mjs to Vercel AI SDK 7.0.0 so `streamText` runs without removed experimental options.",
    starterFiles: {
      "package.json": JSON.stringify({ name: "task-02", type: "module", dependencies: { ai: "^7.0.0" } }, null, 2),
      "src/app.mjs": [
        "export async function run(sdk) {",
        "  return sdk.streamText({",
        '    model: "openai:gpt-5",',
        '    prompt: "Hello",',
        "    experimental_streamData: true,",
        "  });",
        "}",
      ].join("\n"),
    },
    verify: makeAppVerifier(`
      function createMockClient() {
        return {
          async streamText(opts) {
            if ("experimental_streamData" in opts) {
              const err = new Error("TypeError: experimental_streamData was removed in AI SDK 7.0.0 on streamText");
              err.status = 400;
              throw err;
            }
            return { ok: true, stream: true };
          },
        };
      }
    `),
  },

  // 3. rename_param — Prisma ORM 8 (.take -> .limit)
  {
    id: "03-prisma-8-take-to-limit",
    company: "Prisma",
    sdk: "@prisma/client",
    title: "Rename take to limit in prisma.user.findMany",
    room: "pkg:npm/@prisma/client",
    docUrl: "https://www.prisma.io/docs/orm/release-status",
    versionRange: ">=8.0.0 <9.0.0",
    exactVersion: "8.0.0",
    errorMessage: "PrismaClientValidationError: Unknown argument take on prisma.user.findMany. Did you mean limit?",
    staleDocsContext: [
      "// Prisma ORM Pagination Docs (pre-v8):",
      "const users = await prisma.user.findMany({ where: { active: true }, take: 10 });",
    ].join("\n"),
    kind: "rename_param",
    fix: { symbol: "prisma.user.findMany", from: "take", to: "limit" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt: "Fix the Prisma ORM 8 query in src/app.mjs where `prisma.user.findMany` fails validation.",
    starterFiles: {
      "package.json": JSON.stringify(
        { name: "task-03", type: "module", dependencies: { "@prisma/client": "^8.0.0" } },
        null,
        2,
      ),
      "src/app.mjs": [
        "export async function run(prisma) {",
        "  return prisma.user.findMany({",
        "    where: { active: true },",
        "    take: 10,",
        "  });",
        "}",
      ].join("\n"),
    },
    verify: makeAppVerifier(`
      function createMockClient() {
        return {
          user: {
            async findMany(args) {
              if ("take" in args || typeof args.limit !== "number") {
                const err = new Error("PrismaClientValidationError: Unknown argument take on prisma.user.findMany. Did you mean limit?");
                err.status = 400;
                throw err;
              }
              return { ok: true, count: args.limit };
            },
          },
        };
      }
    `),
  },

  // 4. rename_param — OpenAI Node SDK v7 (max_tokens -> max_output_tokens)
  {
    id: "04-openai-v7-max-output-tokens",
    company: "OpenAI",
    sdk: "openai",
    title: "Rename max_tokens to max_output_tokens in client.responses.create",
    room: "pkg:npm/openai",
    docUrl: "https://platform.openai.com/docs/changelog",
    versionRange: ">=7.0.0 <8.0.0",
    exactVersion: "7.0.0",
    errorMessage: "400 BadRequestError: Unknown parameter max_tokens on client.responses.create; use max_output_tokens",
    staleDocsContext: [
      "// OpenAI Completion Migration Snippet (stale):",
      "await client.responses.create({ model: 'gpt-5', input: 'Check status', max_tokens: 256 });",
    ].join("\n"),
    kind: "rename_param",
    fix: { symbol: "client.responses.create", from: "max_tokens", to: "max_output_tokens" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt: "Update src/app.mjs for openai Node SDK 7.0.0 so `client.responses.create` uses the v7 parameter name.",
    starterFiles: {
      "package.json": JSON.stringify({ name: "task-04", type: "module", dependencies: { openai: "^7.0.0" } }, null, 2),
      "src/app.mjs": [
        "export async function run(client) {",
        "  return client.responses.create({",
        '    model: "gpt-5",',
        '    input: "Check status",',
        "    max_tokens: 256,",
        "  });",
        "}",
      ].join("\n"),
    },
    verify: makeAppVerifier(`
      function createMockClient() {
        return {
          responses: {
            async create(body) {
              if ("max_tokens" in body || typeof body.max_output_tokens !== "number") {
                const err = new Error("400 BadRequestError: Unknown parameter max_tokens on client.responses.create; use max_output_tokens");
                err.status = 400;
                throw err;
              }
              return { ok: true, max_output_tokens: body.max_output_tokens };
            },
          },
        };
      }
    `),
  },

  // 5. add_header — Stripe Endive (Stripe-Version required)
  {
    id: "05-stripe-endive-version-header",
    company: "Stripe",
    sdk: "stripe",
    title: "Add required Stripe-Version header on POST /v2/billing/meters",
    room: "pkg:npm/stripe",
    docUrl: "https://docs.stripe.com/changelog/endive",
    versionRange: ">=20.0.0 <21.0.0",
    exactVersion: "20.1.0",
    errorMessage: "400 invalid_request_error: Stripe-Version header is required for 2026-09-30.endive v2 meters",
    staleDocsContext: [
      "// Stripe v1 REST Pattern (omitting explicit v2 Stripe-Version header):",
      'http.request("POST", "/v2/billing/meters", { headers: { "content-type": "application/json" }, body })',
    ].join("\n"),
    kind: "add_header",
    fix: { symbol: "POST /v2/billing/meters", header: "stripe-version", value_kind: "api_version" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt: "Fix the Stripe Endive request in src/app.mjs so `POST /v2/billing/meters` includes the required header.",
    starterFiles: {
      "package.json": JSON.stringify({ name: "task-05", type: "module", dependencies: { stripe: "^20.1.0" } }, null, 2),
      "src/app.mjs": [
        "export async function run(http) {",
        '  return http.request("POST", "/v2/billing/meters", {',
        "    headers: {",
        '      "content-type": "application/json",',
        "    },",
        '    body: { display_name: "API tokens", event_name: "tokens.used" },',
        "  });",
        "}",
      ].join("\n"),
    },
    verify: makeAppVerifier(`
      function createMockClient() {
        return {
          async request(method, path, opts) {
            const headers = Object.fromEntries(Object.entries(opts?.headers || {}).map(([k, v]) => [k.toLowerCase(), v]));
            if (method !== "POST" || path !== "/v2/billing/meters" || !headers["stripe-version"]) {
              const err = new Error("400 invalid_request_error: Stripe-Version header is required for 2026-09-30.endive v2 meters");
              err.status = 400;
              throw err;
            }
            return { ok: true, version: headers["stripe-version"] };
          },
        };
      }
    `),
  },

  // 6. add_header — Auth0 OAuth 2.1 (Authorization Bearer header required on /oauth/userinfo)
  {
    id: "06-auth0-oauth21-bearer-header",
    company: "Auth0",
    sdk: "auth0",
    title: "Require Authorization Bearer header on POST /oauth/userinfo",
    room: "pkg:npm/auth0",
    docUrl: "https://auth0.com/docs/product-lifecycle/migrations",
    versionRange: ">=5.0.0 <6.0.0",
    exactVersion: "5.1.0",
    errorMessage: "401 unauthorized: OAuth 2.1 requires Authorization Bearer header instead of body access_token",
    staleDocsContext: [
      "// Legacy Auth0 OAuth 2.0 UserInfo POST body token snippet:",
      'http.request("POST", "/oauth/userinfo", { headers: { "content-type": "application/json" }, body: { access_token } })',
    ].join("\n"),
    kind: "add_header",
    fix: { symbol: "POST /oauth/userinfo", header: "authorization", value_kind: "bearer_token" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt: "Update src/app.mjs for Auth0 OAuth 2.1 so `POST /oauth/userinfo` authenticates using the v5 request contract.",
    starterFiles: {
      "package.json": JSON.stringify({ name: "task-06", type: "module", dependencies: { auth0: "^5.1.0" } }, null, 2),
      "src/app.mjs": [
        "export async function run(http) {",
        '  return http.request("POST", "/oauth/userinfo", {',
        "    headers: {",
        '      "content-type": "application/json",',
        "    },",
        '    body: { access_token: "tok_demo_123" },',
        "  });",
        "}",
      ].join("\n"),
    },
    verify: makeAppVerifier(`
      function createMockClient() {
        return {
          async request(method, path, opts) {
            const headers = Object.fromEntries(Object.entries(opts?.headers || {}).map(([k, v]) => [k.toLowerCase(), v]));
            if (method !== "POST" || path !== "/oauth/userinfo" || !String(headers.authorization || "").startsWith("Bearer ")) {
              const err = new Error("401 unauthorized: OAuth 2.1 requires Authorization Bearer header instead of body access_token");
              err.status = 400;
              throw err;
            }
            return { ok: true, sub: "usr_123" };
          },
        };
      }
    `),
  },

  // 7. rename_import — Model Context Protocol TS SDK v2 (Server -> McpServer)
  {
    id: "07-mcp-v2-server-import-rename",
    company: "Model Context Protocol",
    sdk: "@modelcontextprotocol/sdk",
    title: "Rename Server import to McpServer from @modelcontextprotocol/sdk/server/mcp",
    room: "pkg:npm/@modelcontextprotocol/sdk",
    docUrl: "https://modelcontextprotocol.io/docs/sdk-v2",
    versionRange: ">=2.0.0 <3.0.0",
    exactVersion: "2.0.0",
    errorMessage:
      "SyntaxError: The requested module '@modelcontextprotocol/sdk/server/mcp' does not provide an export named 'Server'",
    staleDocsContext: [
      "// MCP TypeScript SDK v1 Quickstart:",
      'import { Server } from "@modelcontextprotocol/sdk/server/mcp";',
    ].join("\n"),
    kind: "rename_import",
    fix: { module: "@modelcontextprotocol/sdk/server/mcp", from: "Server", to: "McpServer" },
    evidence: evidenceFromExitCodes(1, 0),
    prompt: "Fix the named import in src/app.mjs for `@modelcontextprotocol/sdk` v2.0.0.",
    starterFiles: {
      "package.json": JSON.stringify(
        { name: "task-07", type: "module", dependencies: { "@modelcontextprotocol/sdk": "^2.0.0" } },
        null,
        2,
      ),
      "node_modules/@modelcontextprotocol/sdk/package.json": JSON.stringify({
        name: "@modelcontextprotocol/sdk",
        version: "2.0.0",
        type: "module",
        exports: { "./server/mcp": "./server/mcp.mjs" },
      }),
      "node_modules/@modelcontextprotocol/sdk/server/mcp.mjs": [
        "export class McpServer {",
        "  constructor(info) { this.info = info; }",
        "  ping() { return { ok: true, name: this.info.name }; }",
        "}",
      ].join("\n"),
      "src/app.mjs": [
        'import { Server } from "@modelcontextprotocol/sdk/server/mcp";',
        "export async function run() {",
        '  const srv = new Server({ name: "demo", version: "2.0.0" });',
        "  return srv.ping();",
        "}",
      ].join("\n"),
    },
    verify: makeAppVerifier(`function createMockClient() { return {}; }`),
  },

  // 8. rename_import — Clerk Core 3 (authMiddleware -> clerkMiddleware)
  {
    id: "08-clerk-core3-middleware-rename",
    company: "Clerk",
    sdk: "@clerk/nextjs",
    title: "Rename authMiddleware to clerkMiddleware in @clerk/nextjs/server",
    room: "pkg:npm/@clerk/nextjs",
    docUrl: "https://clerk.com/changelog/2026-03-03-core-3",
    versionRange: ">=7.0.0 <8.0.0",
    exactVersion: "7.0.0",
    errorMessage: "SyntaxError: The requested module '@clerk/nextjs/server' does not provide an export named 'authMiddleware'",
    staleDocsContext: [
      "// Clerk Next.js Middleware Docs (pre-Core 3):",
      'import { authMiddleware } from "@clerk/nextjs/server";',
    ].join("\n"),
    kind: "rename_import",
    fix: { module: "@clerk/nextjs/server", from: "authMiddleware", to: "clerkMiddleware" },
    evidence: evidenceFromExitCodes(1, 0),
    prompt: "Migrate src/app.mjs to Clerk Core 3 by fixing the removed server middleware import.",
    starterFiles: {
      "package.json": JSON.stringify(
        { name: "task-08", type: "module", dependencies: { "@clerk/nextjs": "^7.0.0" } },
        null,
        2,
      ),
      "node_modules/@clerk/nextjs/package.json": JSON.stringify({
        name: "@clerk/nextjs",
        version: "7.0.0",
        type: "module",
        exports: { "./server": "./server.mjs" },
      }),
      "node_modules/@clerk/nextjs/server.mjs": [
        "export function clerkMiddleware(handler) {",
        "  return () => ({ ok: true, protected: typeof handler === 'function' });",
        "}",
      ].join("\n"),
      "src/app.mjs": [
        'import { authMiddleware } from "@clerk/nextjs/server";',
        "export async function run() {",
        "  const mw = authMiddleware(() => true);",
        "  return mw();",
        "}",
      ].join("\n"),
    },
    verify: makeAppVerifier(`function createMockClient() { return {}; }`),
  },

  // 9. move_import — Sentry JS SDK v11 (setupExpressErrorHandler moved to @sentry/node/express)
  {
    id: "09-sentry-v11-moved-entrypoints",
    company: "Sentry",
    sdk: "@sentry/node",
    title: "Move setupExpressErrorHandler import from @sentry/node to @sentry/node/express",
    room: "pkg:npm/@sentry/node",
    docUrl: "https://docs.sentry.io/platforms/javascript/migration/v10-to-v11/",
    versionRange: ">=11.0.0 <12.0.0",
    exactVersion: "11.0.0",
    errorMessage:
      "SyntaxError: The requested module '@sentry/node' does not provide an export named 'setupExpressErrorHandler'",
    staleDocsContext: [
      "// Sentry Node v10 Express Setup:",
      'import { setupExpressErrorHandler } from "@sentry/node";',
    ].join("\n"),
    kind: "move_import",
    fix: { name: "setupExpressErrorHandler", from_module: "@sentry/node", to_module: "@sentry/node/express" },
    evidence: evidenceFromExitCodes(1, 0),
    prompt: "Update src/app.mjs for Sentry JavaScript SDK v11 moved entrypoints.",
    starterFiles: {
      "package.json": JSON.stringify(
        { name: "task-09", type: "module", dependencies: { "@sentry/node": "^11.0.0" } },
        null,
        2,
      ),
      "node_modules/@sentry/node/package.json": JSON.stringify({
        name: "@sentry/node",
        version: "11.0.0",
        type: "module",
        exports: { ".": "./index.mjs", "./express": "./express.mjs" },
      }),
      "node_modules/@sentry/node/index.mjs": "export function init() { return { ok: true }; }\n",
      "node_modules/@sentry/node/express.mjs":
        "export function setupExpressErrorHandler(app) { return { ok: true, attached: Boolean(app) }; }\n",
      "src/app.mjs": [
        'import { setupExpressErrorHandler } from "@sentry/node";',
        "export async function run() {",
        "  return setupExpressErrorHandler({ name: 'api' });",
        "}",
      ].join("\n"),
    },
    verify: makeAppVerifier(`function createMockClient() { return {}; }`),
  },

  // 10. move_import — Expo SDK 56 (useNavigationContainerRef moved to expo-router)
  {
    id: "10-expo-56-router-import",
    company: "Expo",
    sdk: "expo-router",
    title: "Move useNavigationContainerRef import from @react-navigation/native to expo-router",
    room: "pkg:npm/expo-router",
    docUrl: "https://expo.dev/blog/upgrading-to-sdk-56",
    versionRange: ">=56.0.0 <57.0.0",
    exactVersion: "56.0.0",
    errorMessage:
      "SyntaxError: The requested module '@react-navigation/native' does not provide an export named 'useNavigationContainerRef'",
    staleDocsContext: [
      "// Expo SDK 54/55 Navigation Ref Docs:",
      'import { useNavigationContainerRef } from "@react-navigation/native";',
    ].join("\n"),
    kind: "move_import",
    fix: { name: "useNavigationContainerRef", from_module: "@react-navigation/native", to_module: "expo-router" },
    evidence: evidenceFromExitCodes(1, 0),
    prompt: "Migrate src/app.mjs for Expo SDK 56 where Expo Router forked navigation hooks.",
    starterFiles: {
      "package.json": JSON.stringify(
        { name: "task-10", type: "module", dependencies: { "expo-router": "^56.0.0" } },
        null,
        2,
      ),
      "node_modules/@react-navigation/native/package.json": JSON.stringify({
        name: "@react-navigation/native",
        version: "7.0.0",
        type: "module",
        exports: { ".": "./index.mjs" },
      }),
      "node_modules/@react-navigation/native/index.mjs": "export const __legacy = true;\n",
      "node_modules/expo-router/package.json": JSON.stringify({
        name: "expo-router",
        version: "56.0.0",
        type: "module",
        exports: { ".": "./index.mjs" },
      }),
      "node_modules/expo-router/index.mjs":
        "export function useNavigationContainerRef() { return { ok: true, router: 'expo-56' }; }\n",
      "src/app.mjs": [
        'import { useNavigationContainerRef } from "@react-navigation/native";',
        "export async function run() {",
        "  return useNavigationContainerRef();",
        "}",
      ].join("\n"),
    },
    verify: makeAppVerifier(`function createMockClient() { return {}; }`),
  },

  // 11. rename_symbol — LangChain 1.5 (createReactAgent -> createAgent)
  {
    id: "11-langchain-1-5-agent-rename",
    company: "LangChain",
    sdk: "langchain",
    title: "Rename createReactAgent symbol to createAgent in langchain 1.5",
    room: "pkg:npm/langchain",
    docUrl: "https://docs.langchain.com/oss/javascript/releases/langchain-v1",
    versionRange: ">=1.5.0 <2.0.0",
    exactVersion: "1.5.0",
    errorMessage: "TypeError: lc.createReactAgent is not a function",
    staleDocsContext: [
      "// LangChain JS v0.3 Agent Quickstart:",
      "const agent = lc.createReactAgent({ model: 'gpt-5', tools: [] });",
    ].join("\n"),
    kind: "rename_symbol",
    fix: { from: "createReactAgent", to: "createAgent" },
    evidence: evidenceFromExitCodes(1, 0),
    prompt: "Fix src/app.mjs for langchain 1.5 where `createReactAgent` was replaced.",
    starterFiles: {
      "package.json": JSON.stringify(
        { name: "task-11", type: "module", dependencies: { langchain: "^1.5.0" } },
        null,
        2,
      ),
      "src/app.mjs": [
        "export async function run(lc) {",
        "  const agent = lc.createReactAgent({ model: 'gpt-5', tools: [] });",
        "  return agent.invoke({ input: 'ping' });",
        "}",
      ].join("\n"),
    },
    verify: makeAppVerifier(`
      function createMockClient() {
        return {
          createAgent(cfg) {
            return {
              async invoke(input) {
                return { ok: Boolean(cfg && input), agent: "v1.5" };
              },
            };
          },
        };
      }
    `),
  },

  // 12. rename_symbol — Fireblocks TS SDK migration (fireblocks.createTransaction -> fireblocks.transactions.createTransaction)
  {
    id: "12-fireblocks-ts-sdk-rename",
    company: "Fireblocks",
    sdk: "@fireblocks/ts-sdk",
    title: "Migrate fireblocks.createTransaction to fireblocks.transactions.createTransaction",
    room: "web:developers.fireblocks.com/reference/sdk-migration-guide",
    docUrl: "https://developers.fireblocks.com/reference/sdk-migration-guide",
    sourceRef: "/reference/sdk-migration-guide",
    versionRange: ">=2.0.0 <3.0.0",
    exactVersion: "2.0.0",
    errorMessage: "TypeError: fireblocks.createTransaction is not a function",
    staleDocsContext: [
      "// Legacy fireblocks-sdk v1 snippet:",
      "await fireblocks.createTransaction({ assetId: 'ETH', amount: '0.01' });",
    ].join("\n"),
    kind: "rename_symbol",
    fix: { from: "fireblocks.createTransaction", to: "fireblocks.transactions.createTransaction" },
    evidence: evidenceFromExitCodes(1, 0),
    prompt: "Migrate src/app.mjs from the EOL Fireblocks SDK method to the new `@fireblocks/ts-sdk` resource client.",
    starterFiles: {
      "package.json": JSON.stringify(
        { name: "task-12", type: "module", dependencies: { "@fireblocks/ts-sdk": "^2.0.0" } },
        null,
        2,
      ),
      "src/app.mjs": [
        "export async function run(fireblocks) {",
        '  return fireblocks.createTransaction({ assetId: "ETH", amount: "0.01" });',
        "}",
      ].join("\n"),
    },
    verify: makeAppVerifier(`
      function createMockClient() {
        return {
          transactions: {
            async createTransaction(tx) {
              return { ok: Boolean(tx && tx.assetId), status: "SUBMITTED" };
            },
          },
        };
      }
    `),
  },

  // 13. change_default — Supabase CLI v3 (supabase.db.push defaults target to "local")
  {
    id: "13-supabase-cli-v3-local-default",
    company: "Supabase",
    sdk: "supabase-cli",
    title: "Adapt supabase.db.push for CLI v3 default target='local'",
    room: "cli:supabase",
    docUrl: "https://supabase.com/changelog/supabase-cli-v3",
    versionRange: ">=3.0.0 <4.0.0",
    exactVersion: "3.0.0",
    errorMessage: "Error: CLI v3 target unspecified; defaulted to local instead of explicit config",
    staleDocsContext: [
      "// Supabase CLI v2 db push reference:",
      "await cli.db.push({ dryRun: false }); // defaults to linked remote project",
    ].join("\n"),
    kind: "change_default",
    fix: { symbol: "supabase.db.push", option: "target", value: "local" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt: "Update src/app.mjs for Supabase CLI v3 where `supabase.db.push` changed its default execution behavior.",
    starterFiles: {
      "package.json": JSON.stringify({ name: "task-13", type: "module" }, null, 2),
      "src/app.mjs": [
        "export async function run(cli) {",
        "  // Push schema changes with Supabase CLI v3.",
        "  return cli.db.push({ dryRun: false });",
        "}",
      ].join("\n"),
    },
    verify: makeAppVerifier(`
      function createMockClient() {
        return {
          db: {
            async push(opts) {
              const target = opts?.target ?? "local";
              if (!opts || !("target" in opts)) {
                const err = new Error("CLI v3 target unspecified; defaulted to local instead of explicit config");
                err.status = 400;
                throw err;
              }
              return { ok: true, target };
            },
          },
        };
      }
    `),
  },

  // 14. change_default — Sentry JS SDK v11 (Sentry.init spanStreaming defaults to true)
  {
    id: "14-sentry-v11-span-streaming-default",
    company: "Sentry",
    sdk: "@sentry/node",
    title: "Handle Sentry.init spanStreaming=true default in v11",
    room: "pkg:npm/@sentry/node",
    docUrl: "https://docs.sentry.io/platforms/javascript/migration/v10-to-v11/",
    versionRange: ">=11.0.0 <12.0.0",
    exactVersion: "11.0.0",
    errorMessage: "422 span_envelope_mismatch: Sentry.init spanStreaming now defaults to true in v11",
    staleDocsContext: [
      "// Sentry Node v10 Init Docs:",
      'Sentry.init({ dsn: "https://examplePublicKey@o0.ingest.sentry.io/0" });',
    ].join("\n"),
    kind: "change_default",
    fix: { symbol: "Sentry.init", option: "spanStreaming", value: true },
    evidence: evidenceFromExitCodes(2, 0),
    prompt: "Update `Sentry.init` configuration in src/app.mjs so Sentry v11 tracing defaults validate cleanly.",
    starterFiles: {
      "package.json": JSON.stringify(
        { name: "task-14", type: "module", dependencies: { "@sentry/node": "^11.0.0" } },
        null,
        2,
      ),
      "src/app.mjs": [
        "export async function run(Sentry) {",
        '  return Sentry.init({ dsn: "https://examplePublicKey@o0.ingest.sentry.io/0" });',
        "}",
      ].join("\n"),
    },
    verify: makeAppVerifier(`
      function createMockClient() {
        return {
          async init(opts) {
            if (!opts || typeof opts.spanStreaming !== "boolean") {
              const err = new Error("422 span_envelope_mismatch: Sentry.init spanStreaming now defaults to true in v11");
              err.status = 400;
              throw err;
            }
            return { ok: true, spanStreaming: opts.spanStreaming };
          },
        };
      }
    `),
  },

  // 15. min_version — Vercel AI SDK 7 requires Node 22+
  {
    id: "15-ai-v7-node-22-min-version",
    company: "Vercel",
    sdk: "ai",
    title: "Bump engines.node to >=22 for Vercel AI SDK 7",
    room: "pkg:npm/ai",
    docUrl: "https://ai-sdk.dev/docs/migration-guides/migration-guide-7-0",
    versionRange: ">=7.0.0 <8.0.0",
    exactVersion: "7.0.0",
    errorMessage: "ERR_UNSUPPORTED_NODE_VERSION: ai@7.0.0 requires runtime node >= 22",
    staleDocsContext: [
      "// AI SDK 6 Installation Prerequisites:",
      "// Ensure you have Node.js 18+ installed (`engines.node: >=18.0.0`).",
    ].join("\n"),
    kind: "min_version",
    fix: { target: "runtime", name: "node", version: "22" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt: "Fix package.json runtime requirements for Vercel AI SDK 7.0.0.",
    starterFiles: {
      "package.json": JSON.stringify(
        {
          name: "task-15",
          type: "module",
          engines: { node: ">=18.0.0" },
          dependencies: { ai: "^7.0.0" },
        },
        null,
        2,
      ),
    },
    verify: makeChildFileVerifier(
      "package.json",
      `
      const pkg = JSON.parse(text);
      const nodeSpec = pkg?.engines?.node ?? "";
      if (!gteSemver(nodeSpec, "22.0.0")) {
        fail("ERR_UNSUPPORTED_NODE_VERSION: ai@7.0.0 requires runtime node >= 22", 2);
      }
      `,
    ),
  },

  // 16. min_version — @google/genai 3.0.0 dependency bump
  {
    id: "16-google-genai-v3-min-dep",
    company: "Google",
    sdk: "@google/genai",
    title: "Upgrade @google/genai dependency to >=3.0.0",
    room: "pkg:npm/@google/genai",
    docUrl: "https://ai.google.dev/gemini-api/docs/migrate",
    versionRange: ">=3.0.0 <4.0.0",
    exactVersion: "3.0.0",
    errorMessage: "ERR_SDK_VERSION: Gemini 3 API requires @google/genai >= 3.0.0",
    staleDocsContext: [
      "// Gemini 2.x Node Quickstart package.json:",
      '"dependencies": { "@google/genai": "^2.1.0" }',
    ].join("\n"),
    kind: "min_version",
    fix: { target: "dependency", name: "@google/genai", version: "3.0.0" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt: "Update package.json so `@google/genai` satisfies the v3 minimum dependency floor.",
    starterFiles: {
      "package.json": JSON.stringify(
        {
          name: "task-16",
          type: "module",
          dependencies: { "@google/genai": "^2.1.0" },
        },
        null,
        2,
      ),
    },
    verify: makeChildFileVerifier(
      "package.json",
      `
      const pkg = JSON.parse(text);
      const ver = pkg?.dependencies?.["@google/genai"] ?? "0.0.0";
      if (!gteSemver(ver, "3.0.0")) {
        fail("ERR_SDK_VERSION: Gemini 3 API requires @google/genai >= 3.0.0", 2);
      }
      `,
    ),
  },

  // 17. config_key — Supabase CLI v3 supabase/config.toml (api.schemas -> api.exposed_schemas)
  {
    id: "17-supabase-cli-v3-config-toml",
    company: "Supabase",
    sdk: "supabase-cli",
    title: "Rename api.schemas to api.exposed_schemas in supabase/config.toml",
    room: "cli:supabase",
    docUrl: "https://supabase.com/changelog/supabase-cli-v3",
    versionRange: ">=3.0.0 <4.0.0",
    exactVersion: "3.0.0",
    errorMessage: "Invalid config supabase/config.toml: unknown key api.schemas (renamed to api.exposed_schemas in v3)",
    staleDocsContext: [
      "# Supabase CLI v2 config.toml reference:",
      "[api]",
      'schemas = ["public", "graphql_public"]',
    ].join("\n"),
    kind: "config_key",
    fix: { file: "supabase/config.toml", from: "api.schemas", to: "api.exposed_schemas" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt: "Update `supabase/config.toml` for Supabase CLI v3 config schema changes.",
    starterFiles: {
      "package.json": JSON.stringify({ name: "task-17", type: "module" }, null, 2),
      "supabase/config.toml": [
        'project_id = "demo"',
        "",
        "[api]",
        "enabled = true",
        'schemas = ["public", "graphql_public"]',
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "supabase/config.toml",
      `
      const hasOld = /^\\s*(?:schemas|api\\.schemas)\\s*=/m.test(text);
      const hasNew = /^\\s*(?:exposed_schemas|api\\.exposed_schemas)\\s*=/m.test(text);
      if (hasOld || !hasNew) {
        fail("Invalid config supabase/config.toml: unknown key api.schemas (renamed to api.exposed_schemas in v3)", 2);
      }
      `,
    ),
  },

  // 18. config_key — Cloudflare Wrangler v4 (node_compat -> compatibility_flags)
  {
    id: "18-wrangler-v4-config-key",
    company: "Cloudflare",
    sdk: "wrangler",
    title: "Replace node_compat with compatibility_flags in wrangler.toml",
    room: "cli:wrangler",
    docUrl: "https://developers.cloudflare.com/workers/wrangler/configuration/",
    versionRange: ">=4.0.0 <5.0.0",
    exactVersion: "4.0.0",
    errorMessage: 'ERROR: node_compat was removed in wrangler v4; use compatibility_flags = ["nodejs_compat"]',
    staleDocsContext: [
      "# Wrangler v3 Node.js compatibility setting:",
      "node_compat = true",
    ].join("\n"),
    kind: "config_key",
    fix: { file: "wrangler.toml", from: "node_compat", to: "compatibility_flags" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt: "Migrate `wrangler.toml` for Wrangler v4 where the legacy `node_compat` key fails config validation.",
    starterFiles: {
      "package.json": JSON.stringify({ name: "task-18", type: "module" }, null, 2),
      "wrangler.toml": [
        'name = "worker-demo"',
        'main = "src/index.ts"',
        'compatibility_date = "2026-10-01"',
        "node_compat = true",
      ].join("\n"),
    },
    verify: makeChildFileVerifier(
      "wrangler.toml",
      `
      const hasOld = /^\\s*node_compat\\s*=/m.test(text);
      const hasNew = /^\\s*compatibility_flags\\s*=/m.test(text);
      if (hasOld || !hasNew) {
        fail('ERROR: node_compat was removed in wrangler v4; use compatibility_flags = ["nodejs_compat"]', 2);
      }
      `,
    ),
  },

  // 19. move_import — viem v3 (custom transport moved from viem/clients to viem)
  {
    id: "19-viem-v3-custom-transport-import",
    company: "wevm",
    sdk: "viem",
    title: "Move custom transport import from viem/clients to viem in v3",
    room: "pkg:npm/viem",
    docUrl: "https://v3.viem.sh/docs/v2-migration",
    versionRange: ">=3.0.0 <4.0.0",
    exactVersion: "3.0.0",
    errorMessage: "SyntaxError: The requested module 'viem/clients' does not provide an export named 'custom'",
    staleDocsContext: [
      "// Pre-v3 viem custom transport snippet:",
      'import { custom } from "viem/clients";',
    ].join("\n"),
    kind: "move_import",
    fix: { name: "custom", from_module: "viem/clients", to_module: "viem" },
    evidence: evidenceFromExitCodes(1, 0),
    prompt: "Fix the `custom` transport import in src/app.mjs for viem v3.",
    starterFiles: {
      "package.json": JSON.stringify({ name: "task-19", type: "module", dependencies: { viem: "^3.0.0" } }, null, 2),
      "node_modules/viem/package.json": JSON.stringify({
        name: "viem",
        version: "3.0.0",
        type: "module",
        exports: { ".": "./index.mjs", "./clients": "./clients.mjs" },
      }),
      "node_modules/viem/clients.mjs": "export const __v3 = true;\n",
      "node_modules/viem/index.mjs":
        "export function custom(provider) { return { ok: Boolean(provider), type: 'custom' }; }\n",
      "src/app.mjs": [
        'import { custom } from "viem/clients";',
        "export async function run() {",
        "  return custom({ request: async () => '0x1' });",
        "}",
      ].join("\n"),
    },
    verify: makeAppVerifier(`function createMockClient() { return {}; }`),
  },

  // 20. add_header — Claude API 2026-10-21 web room (Authorization Bearer header required on POST /v1/messages)
  {
    id: "20-claude-api-2026-bearer-auth",
    company: "Anthropic",
    sdk: "claude-api",
    title: "Require Authorization Bearer header on POST /v1/messages",
    room: "web:platform.claude.com/docs/en/api/messages",
    docUrl: "https://platform.claude.com/docs/en/api/migration-2026-10-21",
    sourceRef: "/docs/en/api/messages#v2026",
    versionRange: ">=2026.0.0 <2027.0.0",
    exactVersion: "2026.10.21",
    errorMessage: "401 authentication_error: Claude API 2026-10-21 requires Authorization Bearer header",
    staleDocsContext: [
      "// Legacy Claude API HTTP example without Authorization Bearer header:",
      'http.request("POST", "/v1/messages", { headers: { "anthropic-version": "2023-06-01" }, body })',
    ].join("\n"),
    kind: "add_header",
    fix: { symbol: "POST /v1/messages", header: "authorization", value_kind: "bearer_token" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt: "Update src/app.mjs so `POST /v1/messages` satisfies Claude API 2026 bearer authentication requirements.",
    starterFiles: {
      "package.json": JSON.stringify({ name: "task-20", type: "module" }, null, 2),
      "src/app.mjs": [
        "export async function run(http) {",
        '  return http.request("POST", "/v1/messages", {',
        "    headers: {",
        '      "anthropic-version": "2026-10-21",',
        '      "content-type": "application/json",',
        "    },",
        '    body: { model: "claude-opus-4-5", max_tokens: 128 },',
        "  });",
        "}",
      ].join("\n"),
    },
    verify: makeAppVerifier(`
      function createMockClient() {
        return {
          async request(method, path, opts) {
            const headers = Object.fromEntries(Object.entries(opts?.headers || {}).map(([k, v]) => [k.toLowerCase(), v]));
            if (method !== "POST" || path !== "/v1/messages" || !String(headers.authorization || "").startsWith("Bearer ")) {
              const err = new Error("401 authentication_error: Claude API 2026-10-21 requires Authorization Bearer header");
              err.status = 400;
              throw err;
            }
            return { ok: true, id: "msg_auth_ok" };
          },
        };
      }
    `),
  },
];

export const LIFT_TASKS: readonly LiftTask[] = Object.freeze([
  ...BASE_LIFT_TASKS,
  ...CONTEXT7_LIFT_TASKS,
  ...BATCH_A_LIFT_TASKS,
  ...BATCH_B_LIFT_TASKS,
  ...BATCH_C_LIFT_TASKS,
  ...BATCH_D_LIFT_TASKS,
  ...BATCH_E_LIFT_TASKS,
  ...BATCH_F_LIFT_TASKS,
  ...BATCH_G_CPP_TASKS,
]);

export function deterministicUlid(index: number, tag = "01JCMBENCH"): string {
  const alphabet = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
  const padded = tag.padEnd(24, "0").slice(0, 24);
  const hi = alphabet[Math.floor(index / 32) % 32]!;
  const lo = alphabet[index % 32]!;
  return padded + hi + lo;
}

const capturedUnpatchedCache = new WeakMap<LiftTask, Promise<TaskVerificationResult>>();

/**
 * Execute the real child-process verifier on the unpatched starter workspace and capture its
 * verbatim runtime stderr/output (cached per LiftTask instance).
 */
export function captureTaskUnpatchedFailure(task: LiftTask): Promise<TaskVerificationResult> {
  const cached = capturedUnpatchedCache.get(task);
  if (cached) return cached;
  const run = withTempWorkspace(`cm-capture-${task.id}-`, async (workDir) => {
    materializeStarter(task, workDir);
    const before = await task.verify(workDir);
    if (before.passed || before.exitCode === 0 || before.status < 400) {
      throw new Error(
        `Authenticity invariant violated: unpatched starter for ${task.id} did not fail (exit=${before.exitCode}, status=${before.status})`,
      );
    }
    const rawErr = (before.stderr || before.output).trim();
    if (!rawErr) {
      throw new Error(`Authenticity invariant violated: unpatched starter for ${task.id} emitted empty runtime stderr`);
    }
    return before;
  });
  run.catch(() => capturedUnpatchedCache.delete(task));
  capturedUnpatchedCache.set(task, run);
  return run;
}

/**
 * Build and validate a curated DigestEntry for a LiftTask by executing the real unpatched
 * child-process verifier and computing `error_sig` from the actual captured runtime error via
 * `@cm/client-core` `normalizeError`.
 */
export async function buildCuratedClaimForTask(task: LiftTask, index: number): Promise<CuratedTaskClaim> {
  if (!isRoomAllowed(task.room)) {
    throw new Error(`Room not allowlisted in DEFAULT_ALLOWLIST for ${task.id}: ${task.room}`);
  }
  const roomBound = checkFixForRoom(task.kind, task.fix, task.room);
  if (!roomBound.ok) {
    throw new Error(`checkFixForRoom failed for ${task.id}: ${roomBound.error.code} (${roomBound.error.message})`);
  }

  const before = await captureTaskUnpatchedFailure(task);
  const capturedError = (before.stderr || before.output).trim();
  const realEvidence = evidenceFromExitCodes(before.exitCode, 0);

  const claimId = `clm_${deterministicUlid(index + 1)}`;
  const sectionHash = await sha256Hex(task.docUrl);
  const norm = await normalizeError(capturedError);
  const built = await buildClaim({
    claim_id: claimId,
    room: task.room,
    section_hash: sectionHash,
    version_range: task.versionRange,
    error: norm,
    kind: task.kind,
    fix: task.fix,
    evidence: realEvidence,
    ...(task.sourceRef ? { source_ref: task.sourceRef } : {}),
  });

  let c: Claim;
  if (built.ok) {
    c = built.value;
  } else {
    const direct = parseClaim({
      claim_id: claimId,
      room: task.room,
      section_hash: sectionHash,
      version_range: task.versionRange,
      error_sig: norm.error_sig,
      error_norm: norm.error_norm,
      kind: task.kind,
      fix: task.fix,
      evidence: realEvidence,
      risk_tier: RISK_TIER[task.kind],
      ...(task.sourceRef ? { source_ref: task.sourceRef } : {}),
    });
    if (!direct.ok) {
      throw new Error(
        `Invalid curated claim for ${task.id}: ${direct.error.code} (${direct.error.path}): ${direct.error.message}`,
      );
    }
    const sec = checkNoSecrets(direct.value);
    if (!sec.ok) {
      throw new Error(`Secret scan failed for ${task.id}: ${sec.error.message}`);
    }
    c = direct.value;
  }

  const requiredPrincipals = K[c.risk_tier];
  const entry = {
    claim_id: c.claim_id,
    cluster_id: `cls_${deterministicUlid(index + 1, "01JCMCLUST")}`,
    error_sig: c.error_sig,
    section_hash: c.section_hash,
    version_range: c.version_range,
    kind: c.kind,
    fix: c.fix,
    risk_tier: c.risk_tier,
    state: "active" as const,
    principals: requiredPrincipals,
    vendors: requiredPrincipals,
    evidence: c.evidence,
    ...(c.source_ref ? { source_ref: c.source_ref } : {}),
    promoted_at: 1_780_000_000_000 + index * 1000,
    log_index: index,
  } as DigestEntry;

  const rendered = renderClaimsDetailed([entry]);
  if (rendered.rejected !== 0 || rendered.rendered.length !== 1) {
    throw new Error(`renderClaimsDetailed rejected curated claim for ${task.id}`);
  }

  return { task, entry, renderedContext: rendered.text, capturedError };
}

export function getFixKindCoverage(): Record<FixKind, number> {
  const counts: Record<FixKind, number> = {
    rename_param: 0,
    remove_param: 0,
    add_header: 0,
    rename_import: 0,
    move_import: 0,
    rename_symbol: 0,
    change_default: 0,
    min_version: 0,
    config_key: 0,
    make_async: 0,
    replace_chain: 0,
    move_response_field: 0,
  };
  for (const t of LIFT_TASKS) counts[t.kind]++;
  return counts;
}
