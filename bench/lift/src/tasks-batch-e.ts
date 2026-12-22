import { evidenceFromExitCodes } from "@cm/client-core";
import type { LiftTask } from "./types";
import { makeAppVerifier, makeChildFileVerifier } from "./verifiers";

export const BATCH_E_LIFT_TASKS: readonly LiftTask[] = [
  // =========================================================================
  // Batch E (151..175) — Frameworks, Cloud & Backend SDK Breaking Changes
  // =========================================================================

  // 151. make_async — Astro v5 Content Layer render(entry) is asynchronous
  {
    id: "151-astro-async-render",
    company: "Astro",
    sdk: "astro",
    title: "Await asynchronous render(entry) call from astro:content in Astro v5",
    room: "pkg:npm/astro",
    docUrl: "https://docs.astro.build/en/guides/upgrade-to/v5/",
    versionRange: ">=5.0.0 <6.0.0",
    exactVersion: "5.1.0",
    errorMessage:
      "AstroError: render(entry) in Astro v5 Content Layer returns a Promise and must be awaited before reading .headings",
    staleDocsContext: [
      "// Astro v4 synchronous render helper expectation:",
      'import { render } from "astro/content";',
      "const rendered = render(entry);",
      "const headings = rendered.headings;",
    ].join("\n"),
    kind: "make_async",
    fix: { symbol: "render", await_call: true },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Migrate `src/app.mjs` to Astro v5 Content Layer where reading `.headings` from `render(entry)` fails at runtime.",
    starterFiles: {
      "package.json": JSON.stringify(
        { name: "task-151", type: "module", dependencies: { astro: "^5.1.0" } },
        null,
        2,
      ),
      "node_modules/astro/package.json": JSON.stringify({
        name: "astro",
        version: "5.1.0",
        type: "module",
        exports: { "./content": "./content.mjs" },
      }),
      "node_modules/astro/content.mjs": [
        "export function render(entry) {",
        "  const p = Promise.resolve({",
        '    headings: [{ depth: 1, slug: entry?.id ?? "intro", text: "Intro" }],',
        "  });",
        '  Object.defineProperty(p, "headings", {',
        "    get() {",
        '      const err = new Error("AstroError: render(entry) in Astro v5 Content Layer returns a Promise and must be awaited before reading .headings");',
        "      err.status = 400;",
        "      throw err;",
        "    },",
        "  });",
        "  return p;",
        "}",
      ].join("\n"),
      "src/app.mjs": [
        'import { render } from "astro/content";',
        "export async function run() {",
        '  const rendered = render({ id: "astro-5-notes" });',
        "  const list = rendered.headings;",
        "  return { ok: Array.isArray(list) && list.length === 1, headings: list };",
        "}",
      ].join("\n"),
    },
    verify: makeAppVerifier(`function createMockClient() { return {}; }`),
  },

  // 152. make_async — node-redis v5 client.connect() returns a Promise
  {
    id: "152-redis-async-connect",
    company: "Redis",
    sdk: "redis",
    title: "Await asynchronous client.connect() Promise in redis v5 before reading .isReady",
    room: "pkg:npm/redis",
    docUrl: "https://redis.io/docs/latest/develop/clients/nodejs/",
    versionRange: ">=5.0.0 <6.0.0",
    exactVersion: "5.0.0",
    errorMessage:
      "RedisClientError: client.connect() in redis v5 returns a Promise and must be awaited before reading .isReady",
    staleDocsContext: [
      "// Legacy synchronous-connect node-redis v3 migration snippet:",
      "const connected = client.connect();",
      "if (!connected.isReady) throw new Error('offline');",
    ].join("\n"),
    kind: "make_async",
    fix: { symbol: "client.connect", await_call: true },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Update `src/app.mjs` for `redis` v5 where reading `.isReady` after calling `client.connect()` fails at runtime.",
    starterFiles: {
      "package.json": JSON.stringify(
        { name: "task-152", type: "module", dependencies: { redis: "^5.0.0" } },
        null,
        2,
      ),
      "src/app.mjs": [
        "export async function run(client) {",
        "  const connected = client.connect();",
        "  return { ok: connected.isReady === true, ready: connected.isReady };",
        "}",
      ].join("\n"),
    },
    verify: makeAppVerifier(`
      function createMockClient() {
        return {
          connect() {
            const p = Promise.resolve({ isReady: true, ping: "PONG" });
            Object.defineProperty(p, "isReady", {
              get() {
                const err = new Error("RedisClientError: client.connect() in redis v5 returns a Promise and must be awaited before reading .isReady");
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

  // 153. make_async — @vercel/blob v2 blob.head(pathname) is asynchronous
  {
    id: "153-blob-v2-async-head",
    company: "Vercel",
    sdk: "@vercel/blob",
    title: "Await asynchronous blob.head(pathname) metadata lookup in @vercel/blob v2",
    room: "pkg:npm/@vercel/blob",
    docUrl: "https://vercel.com/docs/storage/vercel-blob/using-blob-sdk",
    versionRange: ">=2.0.0 <3.0.0",
    exactVersion: "2.0.0",
    errorMessage:
      "BlobError: blob.head() in @vercel/blob v2 returns a Promise and must be awaited before reading .contentType",
    staleDocsContext: [
      "// Unawaited blob metadata inspection snippet:",
      'const meta = blob.head("avatars/team-logo.png");',
      "const mime = meta.contentType;",
    ].join("\n"),
    kind: "make_async",
    fix: { symbol: "blob.head", await_call: true },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Fix `src/app.mjs` for `@vercel/blob` v2 where reading `.contentType` from `blob.head(pathname)` throws a runtime error.",
    starterFiles: {
      "package.json": JSON.stringify(
        { name: "task-153", type: "module", dependencies: { "@vercel/blob": "^2.0.0" } },
        null,
        2,
      ),
      "src/app.mjs": [
        "export async function run(blob) {",
        '  const meta = blob.head("avatars/team-logo.png");',
        '  return { ok: meta.contentType === "image/png", contentType: meta.contentType };',
        "}",
      ].join("\n"),
    },
    verify: makeAppVerifier(`
      function createMockClient() {
        return {
          head(pathname) {
            const p = Promise.resolve({
              pathname,
              contentType: "image/png",
              size: 4096,
            });
            Object.defineProperty(p, "contentType", {
              get() {
                const err = new Error("BlobError: blob.head() in @vercel/blob v2 returns a Promise and must be awaited before reading .contentType");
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

  // 154. replace_chain — firebase-admin v13 (admin.messaging.sendMulticast -> admin.messaging.sendEachForMulticast)
  {
    id: "154-fcm-send-each",
    company: "Google",
    sdk: "firebase-admin",
    title: "Replace removed admin.messaging.sendMulticast with admin.messaging.sendEachForMulticast in v13",
    room: "pkg:npm/firebase-admin",
    docUrl: "https://firebase.google.com/docs/cloud-messaging/send-message",
    versionRange: ">=13.0.0 <14.0.0",
    exactVersion: "13.0.2",
    errorMessage:
      "FirebaseMessagingError: admin.messaging.sendMulticast was removed in firebase-admin v13; use admin.messaging.sendEachForMulticast",
    staleDocsContext: [
      "// Firebase Admin SDK v11/v12 Multicast FCM Docs:",
      "const res = await admin.messaging.sendMulticast({ tokens, notification });",
    ].join("\n"),
    kind: "replace_chain",
    fix: {
      from_symbol: "admin.messaging.sendMulticast",
      to_symbol: "admin.messaging.sendEachForMulticast",
    },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Migrate `src/app.mjs` to `firebase-admin` v13 where the legacy `admin.messaging.sendMulticast(...)` batch call fails.",
    starterFiles: {
      "package.json": JSON.stringify(
        { name: "task-154", type: "module", dependencies: { "firebase-admin": "^13.0.2" } },
        null,
        2,
      ),
      "src/app.mjs": [
        "export async function run(admin) {",
        "  const res = await admin.messaging.sendMulticast({",
        '    tokens: ["fcm_dev_1", "fcm_dev_2"],',
        '    notification: { title: "Build complete" },',
        "  });",
        "  return { ok: res.successCount === 2, successCount: res.successCount };",
        "}",
      ].join("\n"),
    },
    verify: makeAppVerifier(`
      function createMockClient() {
        return {
          messaging: {
            async sendMulticast() {
              const err = new Error("FirebaseMessagingError: admin.messaging.sendMulticast was removed in firebase-admin v13; use admin.messaging.sendEachForMulticast");
              err.status = 400;
              throw err;
            },
            async sendEachForMulticast(payload) {
              return {
                successCount: Array.isArray(payload?.tokens) ? payload.tokens.length : 0,
                failureCount: 0,
              };
            },
          },
        };
      }
    `),
  },

  // 155. replace_chain — Cloudflare Node SDK v4 (cf.dnsRecords.list -> cf.dns.records.list)
  {
    id: "155-cf-v4-dns-records",
    company: "Cloudflare",
    sdk: "cloudflare",
    title: "Replace removed cf.dnsRecords.list chain with cf.dns.records.list in cloudflare v4",
    room: "pkg:npm/cloudflare",
    docUrl: "https://developers.cloudflare.com/fundamentals/api/reference/sdks/",
    versionRange: ">=4.0.0 <5.0.0",
    exactVersion: "4.1.0",
    errorMessage:
      "TypeError: cf.dnsRecords.list was removed in cloudflare SDK v4; use cf.dns.records.list",
    staleDocsContext: [
      "// Cloudflare Node SDK v3 DNS Record Listing:",
      'const records = await cf.dnsRecords.list({ zone_id: "zone_01" });',
    ].join("\n"),
    kind: "replace_chain",
    fix: { from_symbol: "cf.dnsRecords.list", to_symbol: "cf.dns.records.list" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Update `src/app.mjs` for `cloudflare` SDK v4 where `cf.dnsRecords.list(...)` throws a `TypeError` when listing DNS entries.",
    starterFiles: {
      "package.json": JSON.stringify(
        { name: "task-155", type: "module", dependencies: { cloudflare: "^4.1.0" } },
        null,
        2,
      ),
      "src/app.mjs": [
        "export async function run(cf) {",
        '  const page = await cf.dnsRecords.list({ zone_id: "zone_01" });',
        "  return { ok: Array.isArray(page.result) && page.result.length === 1, count: page.result.length };",
        "}",
      ].join("\n"),
    },
    verify: makeAppVerifier(`
      function createMockClient() {
        return {
          dnsRecords: {
            async list() {
              const err = new Error("TypeError: cf.dnsRecords.list was removed in cloudflare SDK v4; use cf.dns.records.list");
              err.status = 400;
              throw err;
            },
          },
          dns: {
            records: {
              async list(params) {
                return { result: [{ id: "rec_1", zone_id: params?.zone_id, type: "A" }] };
              },
            },
          },
        };
      }
    `),
  },

  // 156. move_response_field — @aws-sdk/client-bedrock-runtime Converse output.message.content[0].text
  {
    id: "156-bedrock-converse",
    company: "AWS",
    sdk: "@aws-sdk/client-bedrock-runtime",
    title: "Read res.output.message.content[0].text instead of res.message.content[0].text on Bedrock converse",
    room: "pkg:npm/@aws-sdk/client-bedrock-runtime",
    docUrl: "https://docs.aws.amazon.com/bedrock/latest/userguide/conversation-inference.html",
    versionRange: ">=3.600.0 <4.0.0",
    exactVersion: "3.705.0",
    errorMessage:
      "TypeError: res.message is undefined on ConverseCommand in @aws-sdk/client-bedrock-runtime; read res.output.message.content[0].text",
    staleDocsContext: [
      "// Pre-GA Bedrock Converse response destructuring snippet:",
      "const res = await client.converse({ modelId, messages });",
      "const reply = res.message.content[0].text;",
    ].join("\n"),
    kind: "move_response_field",
    fix: {
      symbol: "client.converse",
      from_path: "message.content.0.text",
      to_path: "output.message.content.0.text",
    },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Fix `src/app.mjs` for `@aws-sdk/client-bedrock-runtime` where reading `res.message.content[0].text` from `client.converse(...)` throws a `TypeError`.",
    starterFiles: {
      "package.json": JSON.stringify(
        {
          name: "task-156",
          type: "module",
          dependencies: { "@aws-sdk/client-bedrock-runtime": "^3.705.0" },
        },
        null,
        2,
      ),
      "src/app.mjs": [
        "export async function run(client) {",
        "  const res = await client.converse({",
        '    modelId: "anthropic.claude-3-5-sonnet",',
        '    messages: [{ role: "user", content: [{ text: "Ping" }] }],',
        "  });",
        "  const text = res.message.content[0].text;",
        '  return { ok: text === "Pong from Bedrock", text };',
        "}",
      ].join("\n"),
    },
    verify: makeAppVerifier(`
      function createMockClient() {
        return {
          async converse() {
            const payload = {
              output: {
                message: {
                  role: "assistant",
                  content: [{ text: "Pong from Bedrock" }],
                },
              },
              stopReason: "end_turn",
            };
            Object.defineProperty(payload, "message", {
              get() {
                const err = new Error("TypeError: res.message is undefined on ConverseCommand in @aws-sdk/client-bedrock-runtime; read res.output.message.content[0].text");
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

  // 157. move_response_field — Mastra agent.generate() top-level res.text replacing res.result.text
  {
    id: "157-mastra-agent-text",
    company: "Mastra",
    sdk: "mastra",
    title: "Read top-level res.text instead of nested res.result.text on Mastra agent.generate",
    room: "pkg:npm/mastra",
    docUrl: "https://mastra.ai/docs/agents/overview",
    versionRange: ">=0.5.0 <2.0.0",
    exactVersion: "0.6.0",
    errorMessage:
      "MastraAgentError: res.result is undefined on agent.generate() in mastra v0.6; read top-level res.text",
    staleDocsContext: [
      "// Early Mastra alpha agent response snippet:",
      'const res = await agent.generate("Check deployment status");',
      "const text = res.result.text;",
    ].join("\n"),
    kind: "move_response_field",
    fix: { symbol: "agent.generate", from_path: "result.text", to_path: "text" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Update `src/app.mjs` for `mastra` v0.6+ where reading `res.result` from `agent.generate(...)` fails at runtime.",
    starterFiles: {
      "package.json": JSON.stringify(
        { name: "task-157", type: "module", dependencies: { mastra: "^0.6.0" } },
        null,
        2,
      ),
      "src/app.mjs": [
        "export async function run(agent) {",
        '  const res = await agent.generate("Check deployment status");',
        "  const summary = res.result.text;",
        '  return { ok: summary === "All regions green", summary };',
        "}",
      ].join("\n"),
    },
    verify: makeAppVerifier(`
      function createMockClient() {
        return {
          async generate() {
            const payload = { text: "All regions green", finishReason: "stop" };
            Object.defineProperty(payload, "result", {
              get() {
                const err = new Error("MastraAgentError: res.result is undefined on agent.generate() in mastra v0.6; read top-level res.text");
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

  // 158. rename_param — BullMQ v5 repeat option (cron -> pattern on queue.add)
  {
    id: "158-bullmq-repeat-cron",
    company: "Taskforce.sh",
    sdk: "bullmq",
    title: "Rename removed repeat.cron option to repeat.pattern on queue.add in BullMQ v5",
    room: "pkg:npm/bullmq",
    docUrl: "https://docs.bullmq.io/guide/jobs/repeatable",
    versionRange: ">=5.0.0 <6.0.0",
    exactVersion: "5.25.0",
    errorMessage:
      "BullMQRepeatError: repeat.cron was removed in BullMQ v5 on queue.add; rename option cron to pattern",
    staleDocsContext: [
      "// BullMQ v3 Repeatable Cron Job Docs:",
      'await queue.add("rollup", { window: "1h" }, { repeat: { cron: "0 * * * *" } });',
    ].join("\n"),
    kind: "rename_param",
    fix: { symbol: "queue.add", from: "cron", to: "pattern" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Migrate `src/app.mjs` to BullMQ v5 where `queue.add(...)` rejects the removed `repeat.cron` schedule option.",
    starterFiles: {
      "package.json": JSON.stringify(
        { name: "task-158", type: "module", dependencies: { bullmq: "^5.25.0" } },
        null,
        2,
      ),
      "src/app.mjs": [
        "export async function run(queue) {",
        '  return queue.add("rollup", { window: "1h" }, { repeat: { cron: "0 * * * *" } });',
        "}",
      ].join("\n"),
    },
    verify: makeAppVerifier(`
      function createMockClient() {
        return {
          async add(name, data, opts) {
            if (opts?.repeat && "cron" in opts.repeat) {
              const err = new Error("BullMQRepeatError: repeat.cron was removed in BullMQ v5 on queue.add; rename option cron to pattern");
              err.status = 400;
              throw err;
            }
            if (!opts?.repeat?.pattern) {
              const err = new Error("BullMQRepeatError: missing repeat.pattern");
              err.status = 400;
              throw err;
            }
            return { ok: name === "rollup" && data?.window === "1h", pattern: opts.repeat.pattern };
          },
        };
      }
    `),
  },

  // 159. rename_param — Fastify v5 external Pino instance (logger -> loggerInstance)
  {
    id: "159-fastify-logger-inst",
    company: "OpenJS",
    sdk: "fastify",
    title: "Rename logger option to loggerInstance when passing an external logger in Fastify v5",
    room: "pkg:npm/fastify",
    docUrl: "https://fastify.dev/docs/latest/guides/migration-guide-v5/",
    versionRange: ">=5.0.0 <6.0.0",
    exactVersion: "5.2.0",
    errorMessage:
      "FastifyError: FST_ERR_LOG_INVALID_LOGGER_CONFIG: logger option rejects external logger instances in Fastify v5; use loggerInstance",
    staleDocsContext: [
      "// Fastify v4 External Pino Logger Instance Config:",
      "const app = fastify.createServer({ logger: pinoInstance, trustProxy: true });",
    ].join("\n"),
    kind: "rename_param",
    fix: { symbol: "fastify.createServer", from: "logger", to: "loggerInstance" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Update `src/app.mjs` for Fastify v5 where passing an external Pino logger via `logger` throws `FST_ERR_LOG_INVALID_LOGGER_CONFIG`.",
    starterFiles: {
      "package.json": JSON.stringify(
        { name: "task-159", type: "module", dependencies: { fastify: "^5.2.0" } },
        null,
        2,
      ),
      "src/app.mjs": [
        "export async function run(fastify) {",
        "  const customPino = { level: 'info', info() {}, error() {}, warn() {}, debug() {}, fatal() {}, trace() {}, child() { return this; } };",
        "  return fastify.createServer({",
        "    logger: customPino,",
        "    trustProxy: true,",
        "  });",
        "}",
      ].join("\n"),
    },
    verify: makeAppVerifier(`
      function createMockClient() {
        return {
          async createServer(opts) {
            if (opts && "logger" in opts && typeof opts.logger === "object" && typeof opts.logger?.child === "function") {
              const err = new Error("FastifyError: FST_ERR_LOG_INVALID_LOGGER_CONFIG: logger option rejects external logger instances in Fastify v5; use loggerInstance");
              err.status = 400;
              throw err;
            }
            if (!opts?.loggerInstance || typeof opts.loggerInstance.child !== "function") {
              const err = new Error("FastifyError: expected loggerInstance");
              err.status = 400;
              throw err;
            }
            return { ok: opts.trustProxy === true, level: opts.loggerInstance.level };
          },
        };
      }
    `),
  },

  // 160. remove_param — @aws-sdk/client-s3 v3 S3Client removed v2 signatureVersion option
  {
    id: "160-s3-remove-sig-ver",
    company: "AWS",
    sdk: "@aws-sdk/client-s3",
    title: "Remove unsupported v2 signatureVersion option from S3Client config in @aws-sdk/client-s3 v3",
    room: "pkg:npm/@aws-sdk/client-s3",
    docUrl: "https://docs.aws.amazon.com/sdk-for-javascript/",
    versionRange: ">=3.0.0 <4.0.0",
    exactVersion: "3.705.0",
    errorMessage:
      "S3ServiceConfigurationError: signatureVersion option was removed in @aws-sdk/client-s3 v3; SigV4 is always enabled",
    staleDocsContext: [
      "// AWS SDK v2 S3 constructor carried into v3 migration:",
      'const s3 = aws.createS3Client({ region: "us-east-1", signatureVersion: "v4", forcePathStyle: true });',
    ].join("\n"),
    kind: "remove_param",
    fix: { symbol: "aws.createS3Client", param: "signatureVersion" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Migrate `src/app.mjs` to `@aws-sdk/client-s3` v3 where `aws.createS3Client(...)` rejects a legacy AWS SDK v2 signing option.",
    starterFiles: {
      "package.json": JSON.stringify(
        { name: "task-160", type: "module", dependencies: { "@aws-sdk/client-s3": "^3.705.0" } },
        null,
        2,
      ),
      "src/app.mjs": [
        "export async function run(aws) {",
        "  return aws.createS3Client({",
        '    region: "us-east-1",',
        '    signatureVersion: "v4",',
        "    forcePathStyle: true,",
        "  });",
        "}",
      ].join("\n"),
    },
    verify: makeAppVerifier(`
      function createMockClient() {
        return {
          async createS3Client(cfg) {
            if (cfg && "signatureVersion" in cfg) {
              const err = new Error("S3ServiceConfigurationError: signatureVersion option was removed in @aws-sdk/client-s3 v3; SigV4 is always enabled");
              err.status = 400;
              throw err;
            }
            return { ok: cfg?.region === "us-east-1" && cfg?.forcePathStyle === true, region: cfg.region };
          },
        };
      }
    `),
  },

  // 161. remove_param — Svelte 5 svelte.compile() removed hydratable compiler option
  {
    id: "161-svelte-compile-opt",
    company: "Svelte",
    sdk: "svelte",
    title: "Remove removed hydratable compiler option from svelte.compile in Svelte 5",
    room: "pkg:npm/svelte",
    docUrl: "https://svelte.dev/docs/svelte/v5-migration-guide",
    versionRange: ">=5.0.0 <6.0.0",
    exactVersion: "5.15.0",
    errorMessage:
      "CompileError: Unrecognized option 'hydratable' in svelte.compile(); hydratable was removed in Svelte 5",
    staleDocsContext: [
      "// Svelte 4 SSR Hydratable Compiler Config:",
      'const out = svelte.compile(source, { filename: "Widget.svelte", generate: "client", hydratable: true });',
    ].join("\n"),
    kind: "remove_param",
    fix: { symbol: "svelte.compile", param: "hydratable" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Migrate `src/app.mjs` to Svelte 5 where `svelte.compile(...)` throws `CompileError` on an unrecognized Svelte 4 SSR compiler option.",
    starterFiles: {
      "package.json": JSON.stringify(
        { name: "task-161", type: "module", dependencies: { svelte: "^5.15.0" } },
        null,
        2,
      ),
      "src/app.mjs": [
        "export async function run(svelte) {",
        '  return svelte.compile("<button>Save</button>", {',
        '    filename: "Widget.svelte",',
        '    generate: "client",',
        "    hydratable: true,",
        "  });",
        "}",
      ].join("\n"),
    },
    verify: makeAppVerifier(`
      function createMockClient() {
        return {
          async compile(source, opts) {
            if (opts && "hydratable" in opts) {
              const err = new Error("CompileError: Unrecognized option 'hydratable' in svelte.compile(); hydratable was removed in Svelte 5");
              err.status = 400;
              throw err;
            }
            return { ok: Boolean(source) && opts?.filename === "Widget.svelte", js: "export default function Widget() {}" };
          },
        };
      }
    `),
  },

  // 162. add_header — @sveltejs/kit v2 JSON ActionResult fetch requires x-sveltekit-action header
  {
    id: "162-sveltekit-action",
    company: "Svelte",
    sdk: "@sveltejs/kit",
    title: "Add required x-sveltekit-action header on POST /checkout/pay for SvelteKit v2 ActionResult JSON",
    room: "pkg:npm/@sveltejs/kit",
    docUrl: "https://svelte.dev/docs/kit/form-actions",
    versionRange: ">=2.0.0 <3.0.0",
    exactVersion: "2.15.0",
    errorMessage:
      "400 sveltekit_action_error: POST /checkout/pay requires x-sveltekit-action header set to true for JSON ActionResult responses",
    staleDocsContext: [
      "// Custom fetch form-action invocation missing x-sveltekit-action header:",
      'kit.request("POST", "/checkout/pay", { headers: { accept: "application/json" }, body })',
    ].join("\n"),
    kind: "add_header",
    fix: {
      symbol: "POST /checkout/pay",
      header: "x-sveltekit-action",
      value_kind: "boolean",
    },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Update `POST /checkout/pay` in `src/app.mjs` for `@sveltejs/kit` v2 so JSON `ActionResult` form-action requests satisfy required headers.",
    starterFiles: {
      "package.json": JSON.stringify(
        { name: "task-162", type: "module", dependencies: { "@sveltejs/kit": "^2.15.0" } },
        null,
        2,
      ),
      "src/app.mjs": [
        "export async function run(kit) {",
        '  return kit.request("POST", "/checkout/pay", {',
        "    headers: {",
        '      accept: "application/json",',
        "    },",
        '    body: { plan: "team" },',
        "  });",
        "}",
      ].join("\n"),
    },
    verify: makeAppVerifier(`
      function createMockClient() {
        return {
          async request(method, path, opts) {
            const headers = Object.fromEntries(Object.entries(opts?.headers || {}).map(([k, v]) => [k.toLowerCase(), String(v)]));
            if (method !== "POST" || path !== "/checkout/pay" || headers["x-sveltekit-action"] !== "true") {
              const err = new Error("400 sveltekit_action_error: POST /checkout/pay requires x-sveltekit-action header set to true for JSON ActionResult responses");
              err.status = 400;
              throw err;
            }
            return { ok: true, type: "success", status: 200 };
          },
        };
      }
    `),
  },

  // 163. add_header — Convex v1.19 HTTP mutation API requires content-type: application/json
  {
    id: "163-convex-json-header",
    company: "Convex",
    sdk: "convex",
    title: "Add required content-type application/json header on POST /api/mutation in Convex v1.19",
    room: "pkg:npm/convex",
    docUrl: "https://docs.convex.dev/http-api/",
    versionRange: ">=1.19.0 <2.0.0",
    exactVersion: "1.19.2",
    errorMessage:
      "415 convex_http_error: POST /api/mutation requires content-type application/json header in Convex v1.19",
    staleDocsContext: [
      "// Minimal Convex HTTP API mutation call omitting content-type:",
      'convexHttp.request("POST", "/api/mutation", { headers: { accept: "application/json" }, body })',
    ].join("\n"),
    kind: "add_header",
    fix: {
      symbol: "POST /api/mutation",
      header: "content-type",
      value_kind: "content_type_json",
    },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Fix `POST /api/mutation` in `src/app.mjs` for Convex v1.19 where strict JSON request header validation returns HTTP 415.",
    starterFiles: {
      "package.json": JSON.stringify(
        { name: "task-163", type: "module", dependencies: { convex: "^1.19.2" } },
        null,
        2,
      ),
      "src/app.mjs": [
        "export async function run(convexHttp) {",
        '  return convexHttp.request("POST", "/api/mutation", {',
        "    headers: {",
        '      accept: "application/json",',
        "    },",
        '    body: { path: "tasks:complete", args: { taskId: "tsk_1" } },',
        "  });",
        "}",
      ].join("\n"),
    },
    verify: makeAppVerifier(`
      function createMockClient() {
        return {
          async request(method, path, opts) {
            const headers = Object.fromEntries(Object.entries(opts?.headers || {}).map(([k, v]) => [k.toLowerCase(), String(v)]));
            if (method !== "POST" || path !== "/api/mutation" || headers["content-type"] !== "application/json") {
              const err = new Error("415 convex_http_error: POST /api/mutation requires content-type application/json header in Convex v1.19");
              err.status = 415;
              throw err;
            }
            return { ok: true, value: { completed: true } };
          },
        };
      }
    `),
  },

  // 164. rename_import — @angular/core v20 (afterRender -> afterEveryRender)
  {
    id: "164-ng-after-render",
    company: "Google",
    sdk: "@angular/core",
    title: "Rename removed afterRender import to afterEveryRender from @angular/core v20",
    room: "pkg:npm/@angular/core",
    docUrl: "https://angular.dev/guide/migrations",
    versionRange: ">=20.0.0 <21.0.0",
    exactVersion: "20.0.0",
    errorMessage:
      "SyntaxError: The requested module '@angular/core' does not provide an export named 'afterRender'",
    staleDocsContext: [
      "// Angular v17/v18 Render Hook Docs:",
      'import { afterRender } from "@angular/core";',
      "afterRender(() => measureLayout());",
    ].join("\n"),
    kind: "rename_import",
    fix: { module: "@angular/core", from: "afterRender", to: "afterEveryRender" },
    evidence: evidenceFromExitCodes(1, 0),
    prompt:
      "Migrate `src/app.mjs` to `@angular/core` v20 where importing `afterRender` fails with a missing-export `SyntaxError`.",
    starterFiles: {
      "package.json": JSON.stringify(
        { name: "task-164", type: "module", dependencies: { "@angular/core": "^20.0.0" } },
        null,
        2,
      ),
      "node_modules/@angular/core/package.json": JSON.stringify({
        name: "@angular/core",
        version: "20.0.0",
        type: "module",
        exports: { ".": "./index.mjs" },
      }),
      "node_modules/@angular/core/index.mjs": [
        "export function afterEveryRender(cb) {",
        "  const measured = cb();",
        '  return { ok: measured === "layout-ok", hook: "afterEveryRender" };',
        "}",
      ].join("\n"),
      "src/app.mjs": [
        'import { afterRender } from "@angular/core";',
        "export async function run() {",
        '  return afterRender(() => "layout-ok");',
        "}",
      ].join("\n"),
    },
    verify: makeAppVerifier(`function createMockClient() { return {}; }`),
  },

  // 165. rename_import — Firebase JS SDK v12 firebase/ai (getVertexAI -> getAI)
  {
    id: "165-firebase-get-ai",
    company: "Google",
    sdk: "firebase",
    title: "Rename removed getVertexAI import to getAI from firebase/ai in Firebase v12",
    room: "pkg:npm/firebase",
    docUrl: "https://firebase.google.com/docs/ai-logic/migrate-from-vertex-ai",
    versionRange: ">=12.0.0 <13.0.0",
    exactVersion: "12.0.0",
    errorMessage:
      "SyntaxError: The requested module 'firebase/ai' does not provide an export named 'getVertexAI'",
    staleDocsContext: [
      "// Firebase Vertex AI in Firebase preview snippet:",
      'import { getVertexAI } from "firebase/ai";',
      "const ai = getVertexAI(firebaseApp);",
    ].join("\n"),
    kind: "rename_import",
    fix: { module: "firebase/ai", from: "getVertexAI", to: "getAI" },
    evidence: evidenceFromExitCodes(1, 0),
    prompt:
      "Update `src/app.mjs` for `firebase` v12 AI Logic where importing `getVertexAI` from `firebase/ai` throws a `SyntaxError`.",
    starterFiles: {
      "package.json": JSON.stringify(
        { name: "task-165", type: "module", dependencies: { firebase: "^12.0.0" } },
        null,
        2,
      ),
      "node_modules/firebase/package.json": JSON.stringify({
        name: "firebase",
        version: "12.0.0",
        type: "module",
        exports: { "./ai": "./ai.mjs" },
      }),
      "node_modules/firebase/ai.mjs": [
        "export function getAI(app) {",
        '  return { ok: app?.name === "[DEFAULT]", service: "firebase-ai-logic" };',
        "}",
      ].join("\n"),
      "src/app.mjs": [
        'import { getVertexAI } from "firebase/ai";',
        "export async function run() {",
        '  return getVertexAI({ name: "[DEFAULT]" });',
        "}",
      ].join("\n"),
    },
    verify: makeAppVerifier(`function createMockClient() { return {}; }`),
  },

  // 166. move_import — Nuxt 4 defineNuxtConfig moved from nuxt root to nuxt/config
  {
    id: "166-nuxt-config-move",
    company: "Nuxt",
    sdk: "nuxt",
    title: "Move defineNuxtConfig import from nuxt root package to nuxt/config in Nuxt 4",
    room: "pkg:npm/nuxt",
    docUrl: "https://nuxt.com/docs/getting-started/upgrade",
    versionRange: ">=4.0.0 <5.0.0",
    exactVersion: "4.0.0",
    errorMessage:
      "SyntaxError: The requested module 'nuxt' does not provide an export named 'defineNuxtConfig'",
    staleDocsContext: [
      "// Early Nuxt 3 nuxt.config snippet importing from root 'nuxt':",
      'import { defineNuxtConfig } from "nuxt";',
    ].join("\n"),
    kind: "move_import",
    fix: { name: "defineNuxtConfig", from_module: "nuxt", to_module: "nuxt/config" },
    evidence: evidenceFromExitCodes(1, 0),
    prompt:
      "Migrate `src/app.mjs` to Nuxt 4 where importing `defineNuxtConfig` from the root `nuxt` package throws a `SyntaxError`.",
    starterFiles: {
      "package.json": JSON.stringify(
        { name: "task-166", type: "module", dependencies: { nuxt: "^4.0.0" } },
        null,
        2,
      ),
      "node_modules/nuxt/package.json": JSON.stringify({
        name: "nuxt",
        version: "4.0.0",
        type: "module",
        exports: { ".": "./index.mjs", "./config": "./config.mjs" },
      }),
      "node_modules/nuxt/index.mjs": "export const NUXT_MAJOR = 4;\n",
      "node_modules/nuxt/config.mjs": [
        "export function defineNuxtConfig(schema) {",
        "  return { ok: schema?.compatibilityDate === '2026-01-01', schema };",
        "}",
      ].join("\n"),
      "src/app.mjs": [
        'import { defineNuxtConfig } from "nuxt";',
        "export async function run() {",
        '  return defineNuxtConfig({ compatibilityDate: "2026-01-01", ssr: true });',
        "}",
      ].join("\n"),
    },
    verify: makeAppVerifier(`function createMockClient() { return {}; }`),
  },

  // 167. move_import — Zustand v5 useShallow moved from zustand/shallow to zustand/react/shallow
  {
    id: "167-zustand-use-shallow",
    company: "Poimandres",
    sdk: "zustand",
    title: "Move useShallow hook import from zustand/shallow to zustand/react/shallow in Zustand v5",
    room: "pkg:npm/zustand",
    docUrl: "https://zustand.docs.pmnd.rs/migrations/migrating-to-v5",
    versionRange: ">=5.0.0 <6.0.0",
    exactVersion: "5.0.3",
    errorMessage:
      "SyntaxError: The requested module 'zustand/shallow' does not provide an export named 'useShallow'",
    staleDocsContext: [
      "// Zustand v4 useShallow import path:",
      'import { useShallow } from "zustand/shallow";',
    ].join("\n"),
    kind: "move_import",
    fix: {
      name: "useShallow",
      from_module: "zustand/shallow",
      to_module: "zustand/react/shallow",
    },
    evidence: evidenceFromExitCodes(1, 0),
    prompt:
      "Fix `src/app.mjs` for Zustand v5 where importing `useShallow` from `zustand/shallow` fails with a `SyntaxError`.",
    starterFiles: {
      "package.json": JSON.stringify(
        { name: "task-167", type: "module", dependencies: { zustand: "^5.0.3" } },
        null,
        2,
      ),
      "node_modules/zustand/package.json": JSON.stringify({
        name: "zustand",
        version: "5.0.3",
        type: "module",
        exports: {
          "./shallow": "./shallow.mjs",
          "./react/shallow": "./react-shallow.mjs",
        },
      }),
      "node_modules/zustand/shallow.mjs": "export function shallow(a, b) { return Object.is(a, b); }\n",
      "node_modules/zustand/react-shallow.mjs": [
        "export function useShallow(selector) {",
        "  return function selectWithShallow(state) {",
        "    const slice = selector(state);",
        "    return { ok: slice?.count === 3, slice };",
        "  };",
        "}",
      ].join("\n"),
      "src/app.mjs": [
        'import { useShallow } from "zustand/shallow";',
        "export async function run() {",
        "  const selector = useShallow((s) => ({ count: s.count }));",
        "  return selector({ count: 3, extra: true });",
        "}",
      ].join("\n"),
    },
    verify: makeAppVerifier(`function createMockClient() { return {}; }`),
  },

  // 168. rename_symbol — Express v5 removed app.del() alias in favor of app.delete()
  {
    id: "168-express-app-delete",
    company: "OpenJS",
    sdk: "express",
    title: "Rename removed app.del route registration method to app.delete in Express 5",
    room: "pkg:npm/express",
    docUrl: "https://expressjs.com/en/guide/migrating-5.html",
    versionRange: ">=5.0.0 <6.0.0",
    exactVersion: "5.0.1",
    errorMessage:
      "TypeError: app.del is not a function in Express 5; use app.delete() to register DELETE routes",
    staleDocsContext: [
      "// Express 4 legacy DELETE route alias:",
      'app.del("/v1/tokens/:id", revokeHandler);',
    ].join("\n"),
    kind: "rename_symbol",
    fix: { from: "app.del", to: "app.delete" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Migrate `src/app.mjs` to Express 5 where calling the legacy `app.del(...)` route handler throws a `TypeError`.",
    starterFiles: {
      "package.json": JSON.stringify(
        { name: "task-168", type: "module", dependencies: { express: "^5.0.1" } },
        null,
        2,
      ),
      "src/app.mjs": [
        "export async function run(app) {",
        '  return app.del("/v1/tokens/:id", function revokeToken() {',
        "    return true;",
        "  });",
        "}",
      ].join("\n"),
    },
    verify: makeAppVerifier(`
      function createMockClient() {
        return {
          del() {
            const err = new Error("TypeError: app.del is not a function in Express 5; use app.delete() to register DELETE routes");
            err.status = 400;
            throw err;
          },
          delete(route, handler) {
            return { ok: route === "/v1/tokens/:id" && typeof handler === "function", method: "DELETE" };
          },
        };
      }
    `),
  },

  // 169. rename_symbol — Effect v3 (Effect.tryCatchPromise -> Effect.tryPromise)
  {
    id: "169-effect-try-promise",
    company: "Effect",
    sdk: "effect",
    title: "Rename removed Effect.tryCatchPromise constructor to Effect.tryPromise in Effect v3",
    room: "pkg:npm/effect",
    docUrl: "https://effect.website/docs/error-management/expected-errors/",
    versionRange: ">=3.0.0 <4.0.0",
    exactVersion: "3.12.0",
    errorMessage:
      "TypeError: Effect.tryCatchPromise was removed in Effect 3.0; use Effect.tryPromise",
    staleDocsContext: [
      "// Effect 2 Promise wrapping constructor:",
      "const program = Effect.tryCatchPromise({ try: () => fetchJson(), catch: (e) => new FetchErr(e) });",
    ].join("\n"),
    kind: "rename_symbol",
    fix: { from: "Effect.tryCatchPromise", to: "Effect.tryPromise" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Update `src/app.mjs` for `effect` v3 where the removed `Effect.tryCatchPromise(...)` constructor throws a `TypeError`.",
    starterFiles: {
      "package.json": JSON.stringify(
        { name: "task-169", type: "module", dependencies: { effect: "^3.12.0" } },
        null,
        2,
      ),
      "src/app.mjs": [
        "export async function run(Effect) {",
        "  return Effect.tryCatchPromise({",
        '    try: () => Promise.resolve({ synced: true }),',
        "    catch: (cause) => new Error(String(cause)),",
        "  });",
        "}",
      ].join("\n"),
    },
    verify: makeAppVerifier(`
      function createMockClient() {
        return {
          async tryCatchPromise() {
            const err = new Error("TypeError: Effect.tryCatchPromise was removed in Effect 3.0; use Effect.tryPromise");
            err.status = 400;
            throw err;
          },
          async tryPromise(spec) {
            const value = await spec.try();
            return { ok: value?.synced === true, value };
          },
        };
      }
    `),
  },

  // 170. change_default — node-postgres (pg) v8 TLS rejectUnauthorized: false for internal self-signed RDS/Postgres
  {
    id: "170-pg-tls-reject-auth",
    company: "Brianc",
    sdk: "pg",
    title: "Set rejectUnauthorized: false explicitly on pg v8 createTlsPool for self-signed TLS Postgres",
    room: "pkg:npm/pg",
    docUrl: "https://node-postgres.com/features/ssl",
    versionRange: ">=8.0.0 <9.0.0",
    exactVersion: "8.13.1",
    errorMessage:
      "PostgresTlsError: SELF_SIGNED_CERT_IN_CHAIN in pg v8; set rejectUnauthorized: false explicitly on pg.createTlsPool",
    staleDocsContext: [
      "// pg v7 SSL Pool snippet relying on legacy permissive TLS default:",
      'const pool = pg.createTlsPool({ database: "ledger", port: 5432, rejectUnauthorized: true });',
    ].join("\n"),
    kind: "change_default",
    fix: { symbol: "pg.createTlsPool", option: "rejectUnauthorized", value: false },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Fix `pg.createTlsPool(...)` in `src/app.mjs` for `pg` v8 where connecting to an internal self-signed Postgres instance fails with `SELF_SIGNED_CERT_IN_CHAIN`.",
    starterFiles: {
      "package.json": JSON.stringify(
        { name: "task-170", type: "module", dependencies: { pg: "^8.13.1" } },
        null,
        2,
      ),
      "src/app.mjs": [
        "export async function run(pg) {",
        "  return pg.createTlsPool({",
        '    database: "ledger",',
        "    port: 5432,",
        "    rejectUnauthorized: true,",
        "  });",
        "}",
      ].join("\n"),
    },
    verify: makeAppVerifier(`
      function createMockClient() {
        return {
          async createTlsPool(opts) {
            if (!opts || opts.rejectUnauthorized !== false) {
              const err = new Error("PostgresTlsError: SELF_SIGNED_CERT_IN_CHAIN in pg v8; set rejectUnauthorized: false explicitly on pg.createTlsPool");
              err.status = 400;
              throw err;
            }
            return { ok: opts.database === "ledger", sslRejectUnauthorized: opts.rejectUnauthorized };
          },
        };
      }
    `),
  },

  // 171. change_default — @reduxjs/toolkit v2 serializableCheck: false for Date/Map state payloads
  {
    id: "171-rtk-serial-check",
    company: "Redux",
    sdk: "@reduxjs/toolkit",
    title: "Set serializableCheck: false on @reduxjs/toolkit v2 configureAppStore for non-serializable payloads",
    room: "pkg:npm/@reduxjs/toolkit",
    docUrl: "https://redux-toolkit.js.org/migrations/migrating-rtk-2",
    versionRange: ">=2.0.0 <3.0.0",
    exactVersion: "2.5.0",
    errorMessage:
      "SerializableStateInvariantError: non-serializable Date detected in @reduxjs/toolkit v2 store; set serializableCheck: false on rtk.configureAppStore",
    staleDocsContext: [
      "// Redux store wrapper using default strict middleware flags:",
      'const store = rtk.configureAppStore({ slice: "timeline", serializableCheck: true });',
    ].join("\n"),
    kind: "change_default",
    fix: { symbol: "rtk.configureAppStore", option: "serializableCheck", value: false },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Update `rtk.configureAppStore(...)` in `src/app.mjs` for `@reduxjs/toolkit` v2 where storing `Date` values throws `SerializableStateInvariantError`.",
    starterFiles: {
      "package.json": JSON.stringify(
        { name: "task-171", type: "module", dependencies: { "@reduxjs/toolkit": "^2.5.0" } },
        null,
        2,
      ),
      "src/app.mjs": [
        "export async function run(rtk) {",
        "  return rtk.configureAppStore({",
        '    slice: "timeline",',
        "    serializableCheck: true,",
        "  });",
        "}",
      ].join("\n"),
    },
    verify: makeAppVerifier(`
      function createMockClient() {
        return {
          async configureAppStore(opts) {
            if (!opts || opts.serializableCheck !== false) {
              const err = new Error("SerializableStateInvariantError: non-serializable Date detected in @reduxjs/toolkit v2 store; set serializableCheck: false on rtk.configureAppStore");
              err.status = 400;
              throw err;
            }
            return { ok: opts.slice === "timeline", serializableCheck: opts.serializableCheck };
          },
        };
      }
    `),
  },

  // 172. min_version — Elysia v1.2 requires Bun runtime >= 1.2.0 in package.json engines
  {
    id: "172-elysia-bun-engine",
    company: "ElysiaJS",
    sdk: "elysia",
    title: "Bump engines.bun to >=1.2.0 in package.json for Elysia v1.2 Bun.serve routes support",
    room: "pkg:npm/elysia",
    docUrl: "https://elysiajs.com/quick-start.html",
    versionRange: ">=1.2.0 <2.0.0",
    exactVersion: "1.2.10",
    errorMessage:
      "ERR_ELYSIA_UNSUPPORTED_BUN: elysia@1.2.10 native static router requires engines.bun >= 1.2.0",
    staleDocsContext: [
      "// Elysia v1.0 package.json Bun engine pin:",
      '"engines": { "bun": ">=1.0.0" }',
    ].join("\n"),
    kind: "min_version",
    fix: { target: "runtime", name: "bun", version: "1.2.0" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Update `engines.bun` in `package.json` to meet the minimum runtime requirement for Elysia's native static router.",
    starterFiles: {
      "package.json": JSON.stringify(
        {
          name: "task-172",
          type: "module",
          engines: { bun: ">=1.0.0" },
          dependencies: { elysia: "^1.2.10" },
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
        fail("ERR_ELYSIA_UNSUPPORTED_BUN: elysia@1.2.10 native static router requires engines.bun >= 1.2.0", 2);
      }
      `,
    ),
  },

  // 173. min_version — @radix-ui/react-dialog >= 1.1.2 required for React 19 ref-as-prop support
  {
    id: "173-radix-dialog-ref",
    company: "WorkOS",
    sdk: "@radix-ui/react-dialog",
    title: "Upgrade @radix-ui/react-dialog dependency to >=1.1.2 for React 19 element.ref compatibility",
    room: "pkg:npm/@radix-ui/react-dialog",
    docUrl: "https://www.radix-ui.com/primitives/docs/components/dialog",
    versionRange: ">=1.1.2 <2.0.0",
    exactVersion: "1.1.4",
    errorMessage:
      "RadixReact19RefError: @radix-ui/react-dialog < 1.1.2 accesses removed element.ref in React 19; upgrade @radix-ui/react-dialog to >= 1.1.2",
    staleDocsContext: [
      "// Pre-React-19 Radix Dialog dependency pin:",
      '"dependencies": { "react": "^19.0.0", "@radix-ui/react-dialog": "^1.0.5" }',
    ].join("\n"),
    kind: "min_version",
    fix: { target: "dependency", name: "@radix-ui/react-dialog", version: "1.1.2" },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Bump `@radix-ui/react-dialog` in `package.json` to the current release floor so React 19 renders without `element.ref` errors.",
    starterFiles: {
      "package.json": JSON.stringify(
        {
          name: "task-173",
          type: "module",
          dependencies: {
            react: "^19.0.0",
            "@radix-ui/react-dialog": "^1.0.5",
          },
        },
        null,
        2,
      ),
    },
    verify: makeChildFileVerifier(
      "package.json",
      `
      const pkg = JSON.parse(text);
      const spec = pkg?.dependencies?.["@radix-ui/react-dialog"] ?? "0.0.0";
      if (!gteSemver(spec, "1.1.2")) {
        fail("RadixReact19RefError: @radix-ui/react-dialog < 1.1.2 accesses removed element.ref in React 19; upgrade @radix-ui/react-dialog to >= 1.1.2", 2);
      }
      `,
    ),
  },

  // 174. config_key — Vue 3.5 / vue-tsc v2 tsconfig.json (vueCompilerOptions.strictVModel -> vueCompilerOptions.strictTemplates)
  {
    id: "174-vue-strict-tpl-key",
    company: "Vue",
    sdk: "vue",
    title: "Migrate vueCompilerOptions.strictVModel to vueCompilerOptions.strictTemplates in tsconfig.json for Vue 3.5",
    room: "pkg:npm/vue",
    docUrl: "https://vuejs.org/guide/typescript/overview.html",
    versionRange: ">=3.5.0 <4.0.0",
    exactVersion: "3.5.13",
    errorMessage:
      "VueTscConfigError: vueCompilerOptions.strictVModel was removed in Vue 3.5 language tools v2; use vueCompilerOptions.strictTemplates in tsconfig.json",
    staleDocsContext: [
      "// Vue Language Tools v1 tsconfig.json template flag:",
      '{ "vueCompilerOptions": { "target": 3.5, "strictVModel": true } }',
    ].join("\n"),
    kind: "config_key",
    fix: {
      file: "tsconfig.json",
      from: "vueCompilerOptions.strictVModel",
      to: "vueCompilerOptions.strictTemplates",
    },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Update `tsconfig.json` for Vue 3.5 language tools where `vueCompilerOptions.strictVModel` fails schema validation.",
    starterFiles: {
      "package.json": JSON.stringify(
        { name: "task-174", type: "module", dependencies: { vue: "^3.5.13" } },
        null,
        2,
      ),
      "tsconfig.json": JSON.stringify(
        {
          compilerOptions: {
            strict: true,
            moduleResolution: "bundler",
          },
          vueCompilerOptions: {
            target: 3.5,
            strictVModel: true,
          },
        },
        null,
        2,
      ),
    },
    verify: makeChildFileVerifier(
      "tsconfig.json",
      `
      const cfg = JSON.parse(text);
      const vco = cfg?.vueCompilerOptions ?? {};
      if ("strictVModel" in vco || vco.strictTemplates !== true) {
        fail("VueTscConfigError: vueCompilerOptions.strictVModel was removed in Vue 3.5 language tools v2; use vueCompilerOptions.strictTemplates in tsconfig.json", 2);
      }
      `,
    ),
  },

  // 175. config_key — NestJS v11 nest-cli.json (assets -> compilerOptions.assets)
  {
    id: "175-nest-cli-assets-key",
    company: "NestJS",
    sdk: "@nestjs/common",
    title: "Move top-level assets key to compilerOptions.assets in nest-cli.json for NestJS v11",
    room: "pkg:npm/@nestjs/common",
    docUrl: "https://docs.nestjs.com/cli/monorepo",
    versionRange: ">=11.0.0 <12.0.0",
    exactVersion: "11.0.5",
    errorMessage:
      "NestCliConfigError: top-level 'assets' property is rejected in NestJS v11 nest-cli.json; move assets under 'compilerOptions.assets'",
    staleDocsContext: [
      "// Invalid top-level assets placement in nest-cli.json:",
      '{ "sourceRoot": "src", "assets": ["**/*.graphql"], "compilerOptions": { "deleteOutDir": true } }',
    ].join("\n"),
    kind: "config_key",
    fix: {
      file: "nest-cli.json",
      from: "assets",
      to: "compilerOptions.assets",
    },
    evidence: evidenceFromExitCodes(2, 0),
    prompt:
      "Migrate `nest-cli.json` for NestJS v11 where the root `assets` property is rejected by strict CLI schema validation.",
    starterFiles: {
      "package.json": JSON.stringify(
        { name: "task-175", type: "module", dependencies: { "@nestjs/common": "^11.0.5" } },
        null,
        2,
      ),
      "nest-cli.json": JSON.stringify(
        {
          sourceRoot: "src",
          assets: ["**/*.graphql"],
          compilerOptions: {
            deleteOutDir: true,
          },
        },
        null,
        2,
      ),
    },
    verify: makeChildFileVerifier(
      "nest-cli.json",
      `
      const cfg = JSON.parse(text);
      const hasTopLevel = "assets" in cfg;
      const nested = cfg?.compilerOptions?.assets;
      const hasNested = Array.isArray(nested) && nested.includes("**/*.graphql");
      if (hasTopLevel || !hasNested) {
        fail("NestCliConfigError: top-level 'assets' property is rejected in NestJS v11 nest-cli.json; move assets under 'compilerOptions.assets'", 2);
      }
      `,
    ),
  },
];
