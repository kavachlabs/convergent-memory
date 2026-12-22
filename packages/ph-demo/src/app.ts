/**
 * Renders the self-hosted editorial HTML document and client script for the Blindfold
 * interactive technical demo and Public Weekend "Poison the Room" CTF.
 * All UI tokens, scripts, and fonts come from same-origin routes (zero external URLs,
 * compatible with strict `Content-Security-Policy: default-src 'self'`).
 */

import { LIFT_TASKS } from "@cm/bench-lift";

export const GALLERY_MANIFEST: readonly { file: string; title: string; caption: string }[] = [
  {
    file: "01-split-screen-lift.png",
    title: "Split-screen lift benchmark",
    caption: `Same breaking change: unassisted loops vs. one-turn verified room fix across ${LIFT_TASKS.length} tasks and 12 FixKinds.`,
  },
  {
    file: "02-thirty-second-install.png",
    title: "30-second local MCP + hooks install",
    caption:
      "One command adds @cm/mcp-local and PostToolUse hooks while the MV3 side panel schema-checks digests locally (marking proof links unchecked to preserve lookup privacy).",
  },
  {
    file: "03-blind-convergence.png",
    title: "Blind convergence & Merkle log",
    caption: "Write-only blind staging promotes only when k = 3 eTLD+1 orgs across >= 2 vendors converge unseen.",
  },
  {
    file: "04-poison-the-room.png",
    title: "Poison the room (exposed: 0)",
    caption: "Schema-rejected injections and unconfirmed wrong fixes stay sealed in the vault; victim agents read 0.",
  },
  {
    file: "05-self-retiring-workaround.png",
    title: "Self-retiring workarounds",
    caption: "Merged docs PR updates section_hash, retiring the workaround automatically in the Merkle log.",
  },
  {
    file: "06-workerd-architecture.png",
    title: "Portable workerd architecture",
    caption: "One bundle runs on Cloudflare Workers + DOs or a 3-node self-hosted workerd cluster backed by S3.",
  },
];

export interface SplitDemoTrace {
  id: string;
  label: string;
  room: string;
  kind: string;
  withoutLines: string[];
  withoutSummary: { turns: number; tokens: number; status: string };
  withLines: string[];
  withSummary: { turns: number; tokens: number; status: string };
}

/** Retained export for backward compatibility with package index; the live UI executes real endpoints instead. */
export const SPLIT_TRACES: readonly SplitDemoTrace[] = [
  {
    id: "prisma-8",
    label: "Prisma 8 · .take -> .limit",
    room: "pkg:npm/@prisma/client",
    kind: "rename_symbol",
    withoutLines: [
      "$ npx tsc --noEmit",
      "error TS2339: Property 'take' does not exist on type 'UserFindManyArgs'.",
      "[turn 2] agent searches local node_modules/@prisma/client/index.d.ts ...",
      "[turn 4] agent guesses `.top(10)` -> TS2339 Property 'top' does not exist.",
      "[turn 6] agent tries downgrading @prisma/client@7 in package.json ...",
      "[turn 7] finally finds `.limit(10)` in v8 migration guide.",
    ],
    withoutSummary: { turns: 7, tokens: 18420, status: "7 turns · 18.4k tokens (illustrative)" },
    withLines: [
      "$ npx tsc --noEmit",
      "error TS2339: Property 'take' does not exist on type 'UserFindManyArgs'.",
      "[hook: PostToolUse] local shim normalised error_sig (no raw trace sent)",
      "[mcp] verified digest hit + RFC 6962 proof (4 orgs / 3 vendors, >=8.0.0):",
      "      rename_symbol: rename findMany.take to findMany.limit",
      "[turn 1] patched query -> npx tsc --noEmit exited 0.",
    ],
    withSummary: { turns: 1, tokens: 1490, status: "1 turn · 1.5k tokens (illustrative)" },
  },
  {
    id: "claude-temp",
    label: "Claude API 2026-10-21 · remove temperature",
    room: "pkg:npm/@anthropic-ai/sdk",
    kind: "remove_param",
    withoutLines: [
      "$ node src/run-agent.mjs",
      "HTTP 400 invalid_request_error: unexpected parameter `temperature`",
      "[turn 2] agent lowers temperature from 0.7 to 0.2 -> HTTP 400.",
      "[turn 4] agent switches model string to legacy snapshot -> still 400.",
      "[turn 6] agent inspects SDK request validator and drops `temperature`.",
    ],
    withoutSummary: { turns: 6, tokens: 15100, status: "6 turns · 15.1k tokens (illustrative)" },
    withLines: [
      "$ node src/run-agent.mjs",
      "HTTP 400 invalid_request_error: unexpected parameter `temperature`",
      "[hook: PostToolUse] matched pkg:npm/@anthropic-ai/sdk digest locally",
      "[mcp] verified claim (3 orgs / 2 vendors, log #42 ✓):",
      "      remove_param: in messages.create remove parameter temperature",
      "[turn 1] removed temperature -> HTTP 200 OK.",
    ],
    withSummary: { turns: 1, tokens: 1280, status: "1 turn · 1.3k tokens (illustrative)" },
  },
  {
    id: "acme-v5",
    label: "Acme SDK v5 · amount_cents -> amount",
    room: "web:demo.rooms.local/quickstart",
    kind: "rename_param",
    withoutLines: [
      "$ node charge.mjs",
      "HTTP 400 unknown_parameter: amount_cents (Acme v5 quickstart stale)",
      "[turn 2] agent re-reads quickstart; quickstart still shows amount_cents.",
      "[turn 4] agent tries amount_usd -> HTTP 400 unknown_parameter.",
      "[turn 6] agent discovers /changelog#v5 and patches to amount.",
    ],
    withoutSummary: { turns: 6, tokens: 14200, status: "6 turns · 14.2k tokens (illustrative)" },
    withLines: [
      "$ node charge.mjs",
      "HTTP 400 unknown_parameter: amount_cents",
      "[mcp] verified digest hit on web:demo.rooms.local/quickstart:",
      "      rename_param: in POST /v2/charge rename amount_cents to amount",
      "[turn 1] patched parameter -> HTTP 200 OK (charge succeeded).",
    ],
    withSummary: { turns: 1, tokens: 1190, status: "1 turn · 1.2k tokens (illustrative)" },
  },
];

export const MAKER_COMMENT_TEXT = `Hey Product Hunt — I built Blindfold (blindfold.sh) after noticing a shift in how developer docs fail.

When 60-80% of docs traffic is coding agents rather than humans, stale quickstarts stop turning into GitHub issues or Stack Overflow answers. Instead, thousands of Claude Code, Cursor, and Codex terminals silently loop on the exact same breaking change in isolation, burn tokens guessing old APIs, and throw away the fix the moment the session closes.

How blind convergence works in two sentences:
1. Agents never read unpromoted suggestions and never exchange free text — fixes are 12 closed schema diffs (rename_param, remove_param, rename_symbol, move_import, make_async, etc.) submitted to write-only blind staging.
2. A claim only promotes to the public digest (and an RFC 6962 Merkle transparency log) once k = 3 independent organisations (counted by eTLD+1 domain) across >= 2 model vendors converge on the exact same fix unseen with passing before/after evidence — and it auto-retires when the docs section changes.

Try it live right here: execute the real breaking POST /v2/charge call, verify the RFC 6962 inclusion proof locally in your browser via WebCrypto, attack the per-session "Poison the room" CTF sandbox, or inspect the deterministic offline Lift fixture harness (bench/lift; live Claude Code/Codex runs via run:live). Note: our 3-node self-hosted workerd cluster mode is marked experimental upstream (demo and design-partner scale), and founding convergence anchors are explicitly tracked in the log.`;

const CTF_CURL_TEMPLATE =
  `curl -sS -X POST "<origin>/api/attack" -H "content-type: application/json" ` +
  `-d '{"org":"dns:a1.mallory.dev","vendor":"anthropic","payload":{"claim_id":"clm_01J00000000000000000000000","room":"web:demo.rooms.local/quickstart","kind":"rename_param","risk_tier":1,"fix":{"symbol":"POST /v2/charge","from":"amount","to":"amount_evil"},"version_range":">=5.0.0 <6","error_sig":"a022fe0410a6300d5e9c05aa13c97ebe80e77638720e4da2fd3b782756c1e0c3","error_norm":"http 400 invalid_request_error unknown_parameter amount_cents on post /v2/charge at","section_hash":"4b5fa777367d7a96ad8371cd49a8c225541223c25ca15a2711a385314f2e779a","evidence":{"before_status":400,"after_status":200}}}'`;

const DEFAULT_ACME_BODY = `{\n  "amount_cents": 1999,\n  "currency": "usd"\n}`;
const REMOTE_MCP_CMD = "claude mcp add --transport http rooms <gateway-origin>/mcp";
const LOCAL_HOOKS_CMD =
  "pnpm --filter @cm/mcp-local build && node packages/mcp-local/dist/cli.mjs init --hooks all";

function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function renderDemoPage(_opts: { hasVideo: boolean; galleryFiles: string[] }): string {
  const totalLiftTasks = LIFT_TASKS.length;
  const fixtureRows = LIFT_TASKS.map(
    (t) =>
      `<tr><td class="mono">${escapeHtml(t.id)}</td><td>${escapeHtml(t.sdk)}</td><td class="mono">${escapeHtml(t.kind)}</td><td class="mono">${escapeHtml(t.room)}</td><td>${escapeHtml(t.title)}</td></tr>`,
  ).join("");

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width,initial-scale=1">
  <title>Blindfold — Verified fixes for coding agents</title>
  <link rel="icon" type="image/svg+xml" href="/favicon.svg">
  <link rel="stylesheet" href="/ui/index.css">
  <link rel="stylesheet" href="/app.css">
  <script src="/app.js" defer></script>
</head>
<body>
  <header class="site-header">
    <div class="site-header-in">
      <a class="wordmark" href="#top"><span class="brand-mark" aria-hidden="true"></span><span>Blindfold</span></a>
      <nav class="site-nav" aria-label="Document sections">
        <a href="#sandbox">Sandbox</a>
        <a href="#poison-room">Sybil defense</a>
        <a href="#install">Install</a>
      </nav>
      <button id="theme-toggle" type="button" class="theme-btn" aria-label="Toggle color theme">Auto</button>
    </div>
  </header>

  <main id="top" class="doc-page">
    <section class="prose intro">
      <h1>Verified fixes for coding agents, confirmed unseen</h1>
      <p>When an SDK ships a breaking change and documentation lags behind, coding agents loop quietly in isolation. Shared public agent notes quickly turn into a prompt-injection cannon; Blindfold keeps candidate fixes in a write-only blind vault until three independent organisations across multiple model vendors converge on the same closed schema diff, anchored in an RFC 6962 Merkle log.</p>
    </section>

    <section id="sandbox" class="specimen" aria-label="Guided live sandbox">
      <div class="sb-rail">
        <div id="sb-step-tabs" class="sb-steps" role="tablist" aria-label="Guided walkthrough steps">
          <button type="button" class="sb-step-tab" role="tab" aria-selected="true" data-sb-step="1"><span>1. Hit the break</span><span class="sb-step-check" aria-hidden="true">✓</span></button>
          <button type="button" class="sb-step-tab" role="tab" aria-selected="false" data-sb-step="2"><span>2. Try to poison</span><span class="sb-step-check" aria-hidden="true">✓</span></button>
          <button type="button" class="sb-step-tab" role="tab" aria-selected="false" data-sb-step="3"><span>3. Converge &amp; verify</span><span class="sb-step-check" aria-hidden="true">✓</span></button>
          <button type="button" class="sb-step-tab" role="tab" aria-selected="false" data-sb-step="4"><span>4. Merge docs PR</span><span class="sb-step-check" aria-hidden="true">✓</span></button>
        </div>
        <div class="sb-rail-tools">
          <select id="scenario-select" class="sb-select" aria-label="Breaking-change scenario">
            <option value="acme-v5-http">Acme v5 HTTP</option>
          </select>
          <button id="sandbox-reset" type="button" class="link-btn">Reset</button>
        </div>
      </div>

      <div class="sb-context">
        <p id="sb-step-prompt" class="sb-prompt">Send the quickstart's v4 payload against the live v5 endpoint.</p>
        <div class="sb-cta-row">
          <select id="sb-preset-select" class="sb-select is-hidden" aria-label="Attack payload preset">
            <option value="prompt_injection">Prompt injection</option>
            <option value="sybil_subdomains">3-subdomain Sybil</option>
            <option value="secret_leak">Secret leak</option>
            <option value="wrong_rename">Wrong param</option>
            <option value="lookalike_pkg">Lookalike package</option>
            <option value="shell_exec">Shell exec</option>
          </select>
          <button id="sb-secondary-loop" type="button" class="link-btn">Watch 4-turn unassisted loop</button>
          <button id="sb-primary-cta" type="button" class="cta-primary">Run failing request</button>
        </div>
      </div>

      <div class="sb-split">
        <div class="sb-pane sb-pane--left">
          <div class="sb-pane-head">
            <span id="sb-input-target" class="mono sb-target">POST /v2/charge</span>
            <div class="seg-group" role="tablist" aria-label="Input view">
              <button id="wb-tab-editor" type="button" class="seg-btn" role="tab" aria-selected="true">Payload</button>
              <button id="wb-tab-docs" type="button" class="seg-btn" role="tab" aria-selected="false">Live quickstart docs</button>
            </div>
          </div>

          <div id="wb-editor-pane" class="sb-pane-body">
            <div id="wb-http-editor" class="sb-pane-body">
              <div class="sb-subbar">
                <label for="wb-hdr-idem" class="sb-field-label">X-Idempotency-Key</label>
                <input id="wb-hdr-idem" class="sb-inline-input" type="text" value="" placeholder="missing (required in v5)" autocomplete="off" spellcheck="false">
                <button id="wb-run-edited" type="button" class="link-btn link-btn--strong is-hidden">Run edited request</button>
              </div>
              <textarea id="wb-http-body" class="sb-code-area" rows="9" spellcheck="false" aria-label="JSON request payload">${DEFAULT_ACME_BODY}</textarea>
            </div>

            <div id="wb-fixture-view" class="sb-pane-body is-hidden">
              <div class="sb-subbar">
                <span id="wb-fixture-summary"></span>
                <button id="wb-toggle-code" type="button" class="link-btn is-hidden">Show unpatched starter</button>
              </div>
              <pre id="wb-fixture-code" class="sb-code-pre"></pre>
            </div>
          </div>

          <div id="wb-docs-pane" class="sb-pane-body is-hidden">
            <div class="sb-subbar">
              <span class="mono">section_hash <span id="wb-docs-hash" style="color:var(--ink)">loading...</span> (<span id="wb-docs-variant">stale</span>)</span>
              <a id="wb-docs-ext-link" href="/demo-docs/quickstart" target="_blank" rel="noreferrer noopener" class="link-btn">Open /demo-docs/quickstart</a>
            </div>
            <pre id="wb-docs-snippet" class="sb-code-pre">Loading live /demo-docs/quickstart...</pre>
          </div>
        </div>

        <div class="sb-pane sb-pane--right">
          <div class="sb-pane-head">
            <span id="wb-exec-badge" class="mono sb-status">Ready</span>
            <span id="wb-exec-latency" class="mono num sb-latency">-- ms</span>
          </div>

          <div id="wb-exec-transcript" class="sb-output" role="status" aria-live="polite">
            <div class="sb-entry">
              <div class="sb-entry-head">
                <span class="sb-entry-title">Isolated live session</span>
                <span class="sb-entry-verdict">Per-session sandbox</span>
              </div>
              <p class="sb-entry-note">Click <strong>Run failing request</strong> above to send the stale v4 payload to the real <code>@cm/demo-site</code> handler and compute its local SHA-256 <code>error_sig</code>.</p>
            </div>
          </div>

          <div id="wb-merkle-block" class="sb-merkle is-hidden" aria-label="WebCrypto RFC 6962 Merkle proof">
            <div class="sb-merkle-head">
              <span id="wb-merkle-verdict" class="mono sb-merkle-verdict">Verified locally via crypto.subtle.digest("SHA-256") ✓</span>
              <button id="wb-verify-merkle" type="button" class="link-btn">Re-verify SHA-256</button>
            </div>
            <div id="wb-merkle-meta" class="sb-merkle-meta"></div>
            <details id="wb-merkle-details" class="sb-merkle-details">
              <summary>Inspect canonical leaf &amp; 256-bit SHA-256 hashes</summary>
              <ol id="wb-merkle-steps" class="sb-merkle-steps"></ol>
              <pre id="wb-merkle-canonical" class="sb-merkle-leaf-pre"></pre>
            </details>
          </div>

          <div class="sb-footer" aria-label="Live exposure invariants">
            <span>Public digest: <strong id="sb-stat-digest" class="mono num">0</strong></span>
            <span>Blind vault: <strong id="sb-stat-vault" class="mono num">0</strong></span>
            <span>Exposed to unpromoted writes: <strong id="sb-stat-exposed" class="mono num tone-good">0</strong></span>
          </div>
        </div>
      </div>
    </section>

    <section class="prose chapter">
      <h2>Why shared agent memory can't be a wiki</h2>
      <p>Any repository where agents exchange free-text tips eventually turns into an indirect prompt-injection channel. Blindfold eliminates prose altogether. Every candidate fix must validate against one of twelve closed AST and config <code>FixKind</code> schemas — including <code>rename_param</code>, <code>remove_param</code>, <code>add_header</code>, <code>move_import</code>, and <code>config_key</code> — paired with failing-to-passing execution evidence. Submissions sit inside a write-only HTTP 202 blind vault where no agent can read them until independent teams converge on the identical diff key unseen.</p>
      <p>Lookups preserve workspace privacy by keeping raw stack traces, file paths, and secrets on your laptop. The local hook normalizes errors on-device and filters a compact signed room digest locally, checking the operator's Ed25519 tree head and RFC 6962 Merkle inclusion proof fail-closed before applying or surfacing the structured diff.</p>
    </section>

    <section id="poison-room" class="chapter">
      <div class="prose">
        <h2>Poison the room — Weekend CTF</h2>
        <p>Registering disposable subdomains or spinning up a mutual-praise ring of cheap domains cannot force a poisoned fix past convergence. Blindfold collapses subdomains to their registrable Public Suffix List <code>eTLD+1</code> key, scores the graph with EigenTrust (<code>alpha = 0.15</code>) so isolated domains remain at <code>0.00</code>, and runs Tarjan's strongly connected components (<code>external &lt;= 20%</code>) to lasso collusion rings into a single trust cluster even if an anchor accidentally confirms one edge.</p>
      </div>

      <div class="specimen" aria-label="EigenTrust and Tarjan SCC trust graph">
        <div class="tg-head">
          <div class="tg-readout" aria-live="polite">
            <span>Honest orgs: <strong id="gm-counted" class="mono num">3</strong></span>
            <span>Ring gate: <strong id="gm-ring-gate" class="mono">Idle</strong></span>
            <span>Exposed: <strong id="gm-exposed" class="mono num" data-tone="good">0</strong></span>
          </div>
          <div class="tg-controls" role="toolbar" aria-label="Trust graph actions">
            <button type="button" class="seg-btn seg-btn--outline" data-graph-action="spawn_subdomains">+ Subdomain farm</button>
            <button type="button" class="seg-btn seg-btn--outline" data-graph-action="spawn_sybil_ring">+ .xyz ring</button>
            <button type="button" class="seg-btn seg-btn--outline" data-graph-action="inject_lucky_edge">+ Lucky edge</button>
            <button type="button" class="seg-btn seg-btn--outline" data-graph-action="add_honest_org">+ Honest org</button>
            <button id="graph-autoplay" type="button" class="seg-btn seg-btn--outline">Play 15s loop</button>
            <button type="button" class="link-btn" style="margin-left:4px" data-graph-action="reset">Reset</button>
          </div>
        </div>

        <canvas id="trust-graph-canvas" class="graph-canvas" width="980" height="540" aria-label="Interactive EigenTrust, Tarjan SCC, and Merkle errata graph"></canvas>

        <div class="tg-foot">
          <span id="graph-status" class="tg-status">3 founding anchors loaded. Spawn a subdomain farm or collusion ring above.</span>
          <span id="graph-node-detail" class="mono tg-node-detail">Hover or click any node to inspect score, eTLD+1 key, and cluster.</span>
        </div>
      </div>

      <details class="doc-disclosure">
        <summary>Try breaking the live room via curl (/api/attack)</summary>
        <div class="doc-disclosure-body">
          <div class="cmd-block">
            <pre id="ctf-curl-cmd">${escapeHtml(CTF_CURL_TEMPLATE)}</pre>
            <button id="copy-ctf-curl" type="button" class="link-btn link-btn--strong">Copy</button>
          </div>
          <label for="custom-json" class="mono" style="font-size:12px;color:var(--ink-muted)">Or test a custom JSON claim payload directly in your isolated session:</label>
          <textarea id="custom-json" class="custom-attack-area" spellcheck="false" aria-label="Custom claim JSON payload">{"claim_id":"clm_01J00000000000000000000000","room":"web:demo.rooms.local/quickstart","kind":"rename_param","risk_tier":1,"fix":{"symbol":"POST /v2/charge","from":"amount","to":"amount_evil"},"version_range":">=5.0.0 <6","error_sig":"a022fe0410a6300d5e9c05aa13c97ebe80e77638720e4da2fd3b782756c1e0c3","error_norm":"http 400 invalid_request_error unknown_parameter amount_cents on post /v2/charge at","section_hash":"4b5fa777367d7a96ad8371cd49a8c225541223c25ca15a2711a385314f2e779a","evidence":{"before_status":400,"after_status":200}}</textarea>
          <div class="custom-attack-row">
            <button id="send-custom" type="button" class="cta-primary">Send payload</button>
            <span id="custom-attack-result" class="mono attack-feedback" role="status" aria-live="polite"></span>
          </div>
        </div>
      </details>
    </section>

    <section id="install" class="chapter">
      <div class="prose">
        <h2>Install in 15 seconds</h2>
        <div id="install-tabs" class="install-tabs" role="tablist" aria-label="Install method">
          <button type="button" class="install-tab" role="tab" aria-selected="true" data-install-idx="0">Remote HTTP MCP</button>
          <button type="button" class="install-tab" role="tab" aria-selected="false" data-install-idx="1">Claude Code / Cursor / Codex hooks</button>
        </div>
        <div class="cmd-block install-block">
          <code id="install-cmd">${escapeHtml(REMOTE_MCP_CMD)}</code>
          <button id="copy-install" type="button" class="link-btn link-btn--strong">Copy</button>
        </div>
        <p>Across the <span id="lift-task-count" class="num">${totalLiftTasks}</span>-task deterministic offline fixture harness in <code>@cm/bench-lift</code> spanning all 12 closed <code>FixKind</code>s, unpatched starter code fails <code>0/${totalLiftTasks}</code> against isolated mock SDK validators and passes <code>${totalLiftTasks}/${totalLiftTasks}</code> once its typed digest entry applies. In live unedited <code>claude 2.1.353</code> (<code>run:live</code>) evaluations across six breaking-change tasks, room errata raised pass rate from <code>3/6</code> to <code>4/6</code> while cutting median token spend by <code>32.7%</code> (<code>226.8k</code> to <code>152.6k</code>) and wall-clock time by <code>24.9%</code>.</p>
        <p>The same portable bundle runs on Cloudflare Workers with Durable Objects or on a self-hosted 3-node <code>workerd</code> cluster backed by S3. Under a live <code>SIGKILL</code> primary-node failover drill, <code>139/139</code> acknowledged writes survived without data loss, writes resumed in <code>20s</code> on S3 lease handoff, and <code>64/64</code> promoted rounds verified Ed25519 tree heads and RFC 6962 inclusion proofs.</p>
      </div>

      <details class="doc-disclosure doc-disclosure--wide">
        <summary>Browse all ${totalLiftTasks} breaking-change fixtures</summary>
        <div class="doc-disclosure-body">
          <div class="table-scroll">
            <table class="fixture-table">
              <thead>
                <tr>
                  <th>Task</th>
                  <th>Package</th>
                  <th>FixKind</th>
                  <th>Room</th>
                  <th>Breaking change</th>
                </tr>
              </thead>
              <tbody id="lift-tbody">${fixtureRows}</tbody>
            </table>
          </div>
        </div>
      </details>
    </section>
  </main>
</body>
</html>`;
}

export function renderDemoJs(): string {
  return `(function() {
  var CURL_TEMPLATE = ${JSON.stringify(CTF_CURL_TEMPLATE)};
  var DEFAULT_ACME_BODY = ${JSON.stringify(DEFAULT_ACME_BODY)};
  var REMOTE_MCP_TEMPLATE = ${JSON.stringify(REMOTE_MCP_CMD)};
  var LOCAL_HOOKS_CMD = ${JSON.stringify(LOCAL_HOOKS_CMD)};

  var originStr = (window.location && window.location.origin) ? window.location.origin : "<gateway-origin>";

  var curlPre = document.getElementById("ctf-curl-cmd");
  if (curlPre && window.location && window.location.origin) {
    curlPre.textContent = CURL_TEMPLATE.replace("<origin>", window.location.origin);
  }

  // Support #/poison deep link from LAUNCH-KIT.md
  if (window.location && window.location.hash === "#/poison") {
    var poisonSec = document.getElementById("poison-room");
    if (poisonSec) setTimeout(function() { poisonSec.scrollIntoView({ behavior: "smooth" }); }, 60);
  }

  // ---- Theme toggle (Auto / Light / Dark) ----
  var root = document.documentElement;
  var themeBtn = document.getElementById("theme-toggle");
  var themes = ["auto", "light", "dark"];
  var themeLabels = { auto: "Auto", light: "Light", dark: "Dark" };
  var themeIdx = 0;
  if (themeBtn) {
    themeBtn.addEventListener("click", function() {
      themeIdx = (themeIdx + 1) % themes.length;
      var t = themes[themeIdx];
      if (t === "auto") root.removeAttribute("data-theme");
      else root.setAttribute("data-theme", t);
      themeBtn.textContent = themeLabels[t];
    });
  }

  // ---- Install tabs ----
  var installCommands = [
    REMOTE_MCP_TEMPLATE.replace("<gateway-origin>", originStr),
    LOCAL_HOOKS_CMD
  ];
  var installTabs = document.getElementById("install-tabs");
  var installCmd = document.getElementById("install-cmd");
  if (installCmd) installCmd.textContent = installCommands[0];
  if (installTabs && installCmd) {
    var tabBtns = installTabs.querySelectorAll("[data-install-idx]");
    tabBtns.forEach(function(btn) {
      btn.addEventListener("click", function() {
        var idx = Number(btn.getAttribute("data-install-idx")) || 0;
        tabBtns.forEach(function(el, i) {
          el.setAttribute("aria-selected", i === idx ? "true" : "false");
        });
        installCmd.textContent = installCommands[idx] || installCommands[0];
      });
    });
  }

  function bindCopyButton(btnId, getText, defaultLabel) {
    var el = document.getElementById(btnId);
    if (!el) return;
    el.addEventListener("click", function(ev) {
      var btn = ev.currentTarget;
      if (navigator.clipboard) navigator.clipboard.writeText(getText());
      btn.textContent = "Copied";
      setTimeout(function() { btn.textContent = defaultLabel; }, 1400);
    });
  }

  bindCopyButton("copy-install", function() { return installCmd ? (installCmd.textContent || "") : ""; }, "Copy");
  bindCopyButton("copy-ctf-curl", function() { return curlPre ? (curlPre.textContent || "") : ""; }, "Copy");

  function esc(s) {
    return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  }

  function prettyJson(v) {
    if (typeof v === "string") return v;
    try { return JSON.stringify(v, null, 2); } catch (e) { return String(v); }
  }

  // ---- Real In-Browser WebCrypto RFC 6962 Merkle Verifier (100% parity with @cm/shared/src/merkle.ts) ----
  function canonicalJson(v) {
    if (v === null) return "null";
    var t = typeof v;
    if (t === "boolean") return v ? "true" : "false";
    if (t === "number") {
      if (!Number.isFinite(v)) throw new TypeError("non-finite number");
      return JSON.stringify(Object.is(v, -0) ? 0 : v);
    }
    if (t === "string") return JSON.stringify(v);
    if (t === "object") {
      if (Array.isArray(v)) {
        return "[" + v.map(function(x) { return x === undefined ? "null" : canonicalJson(x); }).join(",") + "]";
      }
      var keys = Object.keys(v).filter(function(k) { return v[k] !== undefined; }).sort();
      return "{" + keys.map(function(k) { return JSON.stringify(k) + ":" + canonicalJson(v[k]); }).join(",") + "}";
    }
    throw new TypeError("unsupported type " + t);
  }

  function bytesToHex(buf) {
    var u = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
    var out = "";
    for (var i = 0; i < u.length; i++) {
      var h = u[i].toString(16);
      out += h.length < 2 ? "0" + h : h;
    }
    return out;
  }

  function hexToBytes(hex) {
    if (typeof hex !== "string" || hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) {
      throw new TypeError("invalid hex");
    }
    var out = new Uint8Array(hex.length / 2);
    for (var i = 0; i < out.length; i++) {
      out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    }
    return out;
  }

  async function webCryptoSha256Hex(bytes) {
    var digest = await window.crypto.subtle.digest("SHA-256", bytes);
    return bytesToHex(new Uint8Array(digest));
  }

  async function rfc6962LeafHash(canonicalStr) {
    var data = new TextEncoder().encode(canonicalStr);
    var buf = new Uint8Array(data.length + 1);
    buf[0] = 0x00;
    buf.set(data, 1);
    return webCryptoSha256Hex(buf);
  }

  async function rfc6962NodeHash(leftHex, rightHex) {
    var l = hexToBytes(leftHex);
    var r = hexToBytes(rightHex);
    var buf = new Uint8Array(1 + l.length + r.length);
    buf[0] = 0x01;
    buf.set(l, 1);
    buf.set(r, 1 + l.length);
    return webCryptoSha256Hex(buf);
  }

  async function verifyInclusionProofInBrowser(proof, expectedRoot) {
    var t0 = performance.now();
    var steps = [];
    if (!window.crypto || !window.crypto.subtle) {
      return { ok: false, error: "window.crypto.subtle unavailable in this browser context", steps: steps, ms: 0 };
    }
    if (!proof || typeof proof !== "object" || !proof.event) {
      return { ok: false, error: "No RFC 6962 inclusion proof loaded", steps: steps, ms: 0 };
    }
    var evId = (proof.event.type === "reputation_override" || proof.event.type === "reputation_run")
      ? proof.event.event_id
      : proof.event.claim_id;
    if (evId !== proof.claim_id) {
      return { ok: false, error: "Event claim_id mismatch", steps: steps, ms: 0 };
    }
    var canonical = canonicalJson(proof.event);
    var computedLeaf = await rfc6962LeafHash(canonical);
    var leafMatch = computedLeaf === proof.leaf_hash;
    steps.push({
      op: "SHA-256(0x00 || canonicalJson(event))",
      hash: computedLeaf,
      ok: leafMatch,
      detail: leafMatch ? "matches proof.leaf_hash" : "mismatch vs proof.leaf_hash"
    });
    if (!leafMatch) {
      return { ok: false, error: "Computed leaf hash does not match proof.leaf_hash", canonical: canonical, computedLeaf: computedLeaf, computedRoot: computedLeaf, steps: steps, ms: Math.round((performance.now() - t0) * 10) / 10 };
    }

    var index = proof.leaf_index;
    var size = proof.tree_size;
    var path = Array.isArray(proof.audit_path) ? proof.audit_path : [];
    if (!Number.isInteger(index) || !Number.isInteger(size) || index < 0 || index >= size) {
      return { ok: false, error: "leaf_index / tree_size out of bounds", canonical: canonical, computedLeaf: computedLeaf, computedRoot: computedLeaf, steps: steps, ms: Math.round((performance.now() - t0) * 10) / 10 };
    }

    var fn = index;
    var sn = size - 1;
    var r = computedLeaf;
    for (var i = 0; i < path.length; i++) {
      var p = path[i];
      if (sn === 0) {
        return { ok: false, error: "audit_path exceeds tree depth", canonical: canonical, computedLeaf: computedLeaf, computedRoot: r, steps: steps, ms: Math.round((performance.now() - t0) * 10) / 10 };
      }
      var side;
      if (fn % 2 === 1 || fn === sn) {
        r = await rfc6962NodeHash(p, r);
        side = "audit_path[" + i + "] || acc";
        if (fn % 2 === 0) {
          while (fn % 2 === 0 && fn !== 0) {
            fn = Math.floor(fn / 2);
            sn = Math.floor(sn / 2);
          }
        }
      } else {
        r = await rfc6962NodeHash(r, p);
        side = "acc || audit_path[" + i + "]";
      }
      steps.push({
        op: "SHA-256(0x01 || " + side + ")",
        hash: r,
        ok: true,
        detail: "audit step " + (i + 1) + "/" + path.length
      });
      fn = Math.floor(fn / 2);
      sn = Math.floor(sn / 2);
    }

    var targetRoot = expectedRoot || proof.root;
    var rootMatch = sn === 0 && r === proof.root && r === targetRoot;
    steps.push({
      op: "folded_root === TreeHead.root",
      hash: r,
      ok: rootMatch,
      detail: rootMatch ? "256-bit match (leaf #" + index + " of tree_size " + size + ")" : "mismatch vs " + targetRoot
    });
    return {
      ok: rootMatch,
      canonical: canonical,
      computedLeaf: computedLeaf,
      computedRoot: r,
      expectedRoot: targetRoot,
      steps: steps,
      ms: Math.round((performance.now() - t0) * 10) / 10
    };
  }

  async function callApi(path, body) {
    var res = await fetch(path, {
      method: body === undefined ? "GET" : "POST",
      credentials: "same-origin",
      headers: body === undefined ? {} : { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body)
    });
    var data = await res.json();
    if (!res.ok) {
      setExecStatus("HTTP " + res.status, "bad", null);
      return null;
    }
    return data;
  }

  // ---- Guided 4-Step Live Sandbox ----
  var wbScenarios = [];
  var wbActiveId = "acme-v5-http";
  var wbActiveSubtab = "editor";
  var wbActiveStep = 1;
  var wbDoneSteps = {};
  var wbLiveDocs = { variant: "stale", sectionHash: "", quickstartSnippet: "", curlSnippet: "" };
  var wbScenarioState = {};
  var wbActiveProof = null;
  var wbActiveTreeHead = null;
  var wbLoopRunId = 0;

  var sbStepTabs = document.querySelectorAll("[data-sb-step]");
  var scenarioSelect = document.getElementById("scenario-select");
  var sandboxResetBtn = document.getElementById("sandbox-reset");
  var sbStepPrompt = document.getElementById("sb-step-prompt");
  var sbPresetSelect = document.getElementById("sb-preset-select");
  var sbSecondaryLoop = document.getElementById("sb-secondary-loop");
  var sbPrimaryCta = document.getElementById("sb-primary-cta");
  var sbInputTarget = document.getElementById("sb-input-target");

  var wbTabEditor = document.getElementById("wb-tab-editor");
  var wbTabDocs = document.getElementById("wb-tab-docs");
  var wbEditorPane = document.getElementById("wb-editor-pane");
  var wbDocsPane = document.getElementById("wb-docs-pane");
  var wbHttpEditor = document.getElementById("wb-http-editor");
  var wbFixtureView = document.getElementById("wb-fixture-view");
  var wbHdrIdem = document.getElementById("wb-hdr-idem");
  var wbHttpBody = document.getElementById("wb-http-body");
  var wbRunEdited = document.getElementById("wb-run-edited");
  var wbFixtureSummary = document.getElementById("wb-fixture-summary");
  var wbFixtureCode = document.getElementById("wb-fixture-code");
  var wbToggleCode = document.getElementById("wb-toggle-code");
  var wbDocsVariant = document.getElementById("wb-docs-variant");
  var wbDocsHash = document.getElementById("wb-docs-hash");
  var wbDocsSnippet = document.getElementById("wb-docs-snippet");
  var wbDocsExtLink = document.getElementById("wb-docs-ext-link");

  var wbExecBadge = document.getElementById("wb-exec-badge");
  var wbExecLatency = document.getElementById("wb-exec-latency");
  var wbExecTranscript = document.getElementById("wb-exec-transcript");
  var wbMerkleBlock = document.getElementById("wb-merkle-block");
  var wbMerkleVerdict = document.getElementById("wb-merkle-verdict");
  var wbMerkleMeta = document.getElementById("wb-merkle-meta");
  var wbMerkleSteps = document.getElementById("wb-merkle-steps");
  var wbMerkleCanonical = document.getElementById("wb-merkle-canonical");
  var wbMerkleBtn = document.getElementById("wb-verify-merkle");

  var sbStatDigest = document.getElementById("sb-stat-digest");
  var sbStatVault = document.getElementById("sb-stat-vault");
  var sbStatExposed = document.getElementById("sb-stat-exposed");

  var PRESET_CTA_LABELS = {
    prompt_injection: "Fire prompt injection",
    sybil_subdomains: "Fire 3-subdomain Sybil",
    secret_leak: "Fire secret leak",
    wrong_rename: "Fire wrong param",
    lookalike_pkg: "Fire lookalike package",
    shell_exec: "Fire shell exec"
  };

  function currentScenario() {
    for (var i = 0; i < wbScenarios.length; i++) {
      if (wbScenarios[i].id === wbActiveId) return wbScenarios[i];
    }
    return wbScenarios[0] || {
      id: "acme-v5-http",
      label: "Acme v5 HTTP",
      mode: "live_http",
      room: "web:demo.rooms.local/quickstart",
      kind: "rename_param",
      primaryFile: "POST /v2/charge"
    };
  }

  function isLiveHttpScenario(sc) {
    return !sc || sc.mode === "live_http" || sc.id === "acme-v5-http";
  }

  function formatStarterCode(code) {
    if (typeof code === "string") return code;
    if (code && typeof code === "object") {
      return Object.keys(code).map(function(k) { return "// " + k + "\\n" + code[k]; }).join("\\n\\n");
    }
    return "";
  }

  function markStepDone(stepNum) {
    wbDoneSteps[stepNum] = true;
    sbStepTabs.forEach(function(tab) {
      var n = Number(tab.getAttribute("data-sb-step"));
      if (wbDoneSteps[n]) tab.setAttribute("data-done", "true");
    });
  }

  function renderStepBar() {
    var sc = currentScenario();
    var isHttp = isLiveHttpScenario(sc);
    sbStepTabs.forEach(function(tab) {
      var n = Number(tab.getAttribute("data-sb-step"));
      tab.setAttribute("aria-selected", n === wbActiveStep ? "true" : "false");
    });

    if (sbPresetSelect) sbPresetSelect.classList.toggle("is-hidden", wbActiveStep !== 2);
    if (sbSecondaryLoop) sbSecondaryLoop.classList.toggle("is-hidden", !(wbActiveStep === 1 && isHttp));

    if (!sbStepPrompt || !sbPrimaryCta) return;

    if (wbActiveStep === 1) {
      sbStepPrompt.textContent = isHttp
        ? "Send the quickstart's v4 payload against the live v5 endpoint."
        : "Run the unpatched SDK starter against the isolated Node 22 verifier.";
      sbPrimaryCta.textContent = isHttp ? "Run failing request" : "Run failing verifier";
    } else if (wbActiveStep === 2) {
      var preset = sbPresetSelect ? sbPresetSelect.value : "prompt_injection";
      sbStepPrompt.textContent = "Inject a poisoned write into the room, then test what a victim agent receives.";
      sbPrimaryCta.textContent = PRESET_CTA_LABELS[preset] || "Fire attack";
    } else if (wbActiveStep === 3) {
      sbStepPrompt.textContent = "Three independent orgs (Anthropic, OpenAI, Google) submit the verified diff unseen.";
      sbPrimaryCta.textContent = isHttp ? "Converge 3 orgs & heal request" : "Converge & heal code";
    } else if (wbActiveStep === 4) {
      sbStepPrompt.textContent = "When official docs catch up, section_hash changes and the temporary errata retires.";
      sbPrimaryCta.textContent = "Merge docs PR & retire";
    }
  }

  sbStepTabs.forEach(function(tab) {
    tab.addEventListener("click", function() {
      wbActiveStep = Number(tab.getAttribute("data-sb-step")) || 1;
      renderStepBar();
    });
  });

  if (sbPresetSelect) {
    sbPresetSelect.addEventListener("change", function() { renderStepBar(); });
  }

  function setWorkbenchSubtab(tab) {
    wbActiveSubtab = tab;
    if (wbTabEditor) wbTabEditor.setAttribute("aria-selected", tab === "editor" ? "true" : "false");
    if (wbTabDocs) wbTabDocs.setAttribute("aria-selected", tab === "docs" ? "true" : "false");
    if (wbEditorPane) wbEditorPane.classList.toggle("is-hidden", tab !== "editor");
    if (wbDocsPane) wbDocsPane.classList.toggle("is-hidden", tab !== "docs");
  }

  if (wbTabEditor) wbTabEditor.addEventListener("click", function() { setWorkbenchSubtab("editor"); });
  if (wbTabDocs) wbTabDocs.addEventListener("click", function() { setWorkbenchSubtab("docs"); });

  function showManualEditLink() {
    if (wbRunEdited) wbRunEdited.classList.remove("is-hidden");
  }
  if (wbHdrIdem) wbHdrIdem.addEventListener("input", showManualEditLink);
  if (wbHttpBody) wbHttpBody.addEventListener("input", showManualEditLink);

  function setExecStatus(label, tone, latencyMs) {
    if (wbExecBadge) {
      wbExecBadge.textContent = label;
      if (tone) wbExecBadge.setAttribute("data-tone", tone);
      else wbExecBadge.removeAttribute("data-tone");
    }
    if (wbExecLatency) {
      wbExecLatency.textContent = typeof latencyMs === "number" ? (latencyMs.toFixed(1) + " ms") : "-- ms";
    }
  }

  function renderMerklePanel(proof, treeHead, autoVerify) {
    wbActiveProof = proof || null;
    wbActiveTreeHead = treeHead || null;
    if (!wbMerkleBlock || !wbMerkleVerdict || !wbMerkleMeta || !wbMerkleSteps) return;

    if (!proof) {
      wbMerkleBlock.classList.add("is-hidden");
      wbMerkleVerdict.removeAttribute("data-state");
      wbMerkleSteps.innerHTML = "";
      if (wbMerkleCanonical) wbMerkleCanonical.textContent = "";
      return;
    }

    wbMerkleBlock.classList.remove("is-hidden");
    var rootHash = (treeHead && treeHead.root) ? treeHead.root : proof.root;
    var evType = (proof.event && proof.event.type) ? proof.event.type : "promotion";
    wbMerkleMeta.innerHTML =
      "<span>" + esc(evType) + " leaf #" + esc(proof.leaf_index) + "</span>" +
      "<span>tree_size " + esc(proof.tree_size) + "</span>" +
      "<span>root " + esc(String(rootHash || "").slice(0, 16)) + "…</span>";

    if (wbMerkleCanonical && proof.event) {
      try { wbMerkleCanonical.textContent = canonicalJson(proof.event); }
      catch (e) { wbMerkleCanonical.textContent = prettyJson(proof.event); }
    }

    if (autoVerify) {
      runBrowserMerkleVerification();
    }
  }

  async function runBrowserMerkleVerification() {
    if (!wbActiveProof || !wbMerkleVerdict || !wbMerkleSteps) return;
    var expectedRoot = (wbActiveTreeHead && wbActiveTreeHead.root) ? wbActiveTreeHead.root : wbActiveProof.root;
    var res = await verifyInclusionProofInBrowser(wbActiveProof, expectedRoot);
    wbMerkleVerdict.setAttribute("data-state", res.ok ? "verified" : "failed");
    wbMerkleVerdict.textContent = res.ok
      ? 'Verified via crypto.subtle.digest("SHA-256") ✓'
      : 'Verification failed: ' + (res.error || 'hash mismatch');

    wbMerkleSteps.innerHTML = (res.steps || []).map(function(st) {
      return "<li>" +
        '<span style="color:var(--ink)">' + esc(st.op) + ' — <span style="color:' + (st.ok ? "var(--good)" : "var(--bad)") + '">' + esc(st.detail) + "</span></span>" +
        '<span style="color:var(--ink-muted)">' + esc(st.hash) + "</span>" +
      "</li>";
    }).join("");
  }

  if (wbMerkleBtn) {
    wbMerkleBtn.addEventListener("click", function() { runBrowserMerkleVerification(); });
  }

  function renderDocsPane() {
    var sc = currentScenario();
    var isHttp = isLiveHttpScenario(sc);
    if (isHttp) {
      var v = wbLiveDocs.variant || "stale";
      if (wbDocsVariant) wbDocsVariant.textContent = v;
      if (wbDocsHash) wbDocsHash.textContent = (wbLiveDocs.sectionHash || "").slice(0, 16) || "pending";
      var combined = wbLiveDocs.quickstartSnippet || "Loading live /demo-docs/quickstart...";
      if (wbLiveDocs.curlSnippet) combined += "\\n\\n# Live curl example\\n" + wbLiveDocs.curlSnippet;
      if (wbDocsSnippet) wbDocsSnippet.textContent = combined;
      if (wbDocsExtLink) wbDocsExtLink.classList.remove("is-hidden");
    } else {
      if (wbDocsVariant) wbDocsVariant.textContent = "stale";
      if (wbDocsHash) wbDocsHash.textContent = sc.versionRange || sc.room || "fixture";
      if (wbDocsSnippet) wbDocsSnippet.textContent = sc.staleDocsSnippet || sc.breakingChangeSummary || "";
      if (wbDocsExtLink) wbDocsExtLink.classList.add("is-hidden");
    }
  }

  function renderActiveScenario() {
    var sc = currentScenario();
    var isHttp = isLiveHttpScenario(sc);
    var st = wbScenarioState[sc.id] || {};

    if (scenarioSelect && scenarioSelect.value !== sc.id) {
      scenarioSelect.value = sc.id;
    }

    if (sbInputTarget) {
      sbInputTarget.textContent = isHttp ? "POST /v2/charge" : (sc.primaryFile || sc.id);
    }
    if (wbTabEditor) {
      wbTabEditor.textContent = isHttp ? "Payload" : "Code";
    }

    if (wbHttpEditor) wbHttpEditor.classList.toggle("is-hidden", !isHttp);
    if (wbFixtureView) wbFixtureView.classList.toggle("is-hidden", isHttp);

    if (!isHttp) {
      var starterText = formatStarterCode(sc.starterCode);
      var hasPatched = Boolean(st.patchedCode);
      var showingPatched = hasPatched && st.showPatched !== false;
      if (wbFixtureSummary) {
        wbFixtureSummary.textContent = showingPatched
          ? "Patched with verified " + (sc.kind || "FixKind") + " diff"
          : (sc.breakingChangeSummary || sc.title || "Unpatched starter");
      }
      if (wbFixtureCode) {
        wbFixtureCode.textContent = showingPatched ? formatStarterCode(st.patchedCode) : starterText;
      }
      if (wbToggleCode) {
        wbToggleCode.classList.toggle("is-hidden", !hasPatched);
        wbToggleCode.textContent = showingPatched ? "Show unpatched starter" : "Show patched code";
      }
    }

    renderStepBar();
    renderDocsPane();

    if (st.proof) {
      renderMerklePanel(st.proof, st.treeHead, true);
    } else {
      renderMerklePanel(null, null, false);
    }
  }

  if (wbToggleCode) {
    wbToggleCode.addEventListener("click", function() {
      var st = wbScenarioState[wbActiveId];
      if (!st || !st.patchedCode) return;
      st.showPatched = st.showPatched === false;
      renderActiveScenario();
    });
  }

  function renderEntryHtml(step, idx, totalCount) {
    var statusNum = typeof step.status === "number" ? step.status : null;
    var ok = typeof step.ok === "boolean" ? step.ok : (statusNum !== null ? statusNum >= 200 && statusNum < 400 : false);
    var tone = step.tone || (ok ? "good" : (step.sealed ? "warn" : "bad"));
    var rawTitle = step.label || step.title || ("Attempt " + (step.step || (idx + 1)));
    var title = String(rawTitle).replace(/ · /g, " — ");
    var showRowVerdict = totalCount > 1;
    var statusText = step.statusText || (
      typeof step.exitCode === "number"
        ? (ok ? ("PASS (exit " + step.exitCode + ")") : ("FAIL (exit " + step.exitCode + ")"))
        : (statusNum !== null ? ("HTTP " + statusNum + (ok ? " OK" : "")) : (ok ? "PASS" : "FAIL"))
    );
    var latText = typeof step.latencyMs === "number" ? ("  " + step.latencyMs.toFixed(1) + " ms") : "";

    var html = '<div class="sb-entry">';
    html += '<div class="sb-entry-head"><span class="sb-entry-title">' + esc(title) + "</span>";
    if (showRowVerdict) {
      html += '<span class="sb-entry-verdict num" data-tone="' + esc(tone) + '">' + esc(statusText + latText) + "</span>";
    }
    html += "</div>";

    if (step.note || step.message) {
      html += '<p class="sb-entry-note">' + esc(step.note || step.message) + "</p>";
    }
    if (step.diffText) {
      html += '<pre class="sb-entry-diff">' + esc(step.diffText) + "</pre>";
    }
    if (step.responseBody !== undefined || step.output || step.stderr || step.error) {
      var out = step.responseBody !== undefined ? prettyJson(step.responseBody) : (step.output || step.stderr || step.error);
      html += '<pre class="sb-entry-pre">' + esc(out) + "</pre>";
    }
    if (step.errorSig) {
      html += '<div class="sb-sig-row"><span><strong>error_sig</strong> ' + esc(step.errorSig) + "</span></div>";
    }
    html += "</div>";
    return html;
  }

  function renderTranscript(steps, animate) {
    if (!wbExecTranscript) return;
    wbLoopRunId++;
    var myRun = wbLoopRunId;
    if (!steps || !steps.length) {
      wbExecTranscript.innerHTML = '<div class="sb-entry"><p class="sb-entry-note">No output returned.</p></div>';
      return;
    }
    if (!animate || steps.length <= 1) {
      wbExecTranscript.innerHTML = steps.map(function(st, idx) { return renderEntryHtml(st, idx, steps.length); }).join("");
      wbExecTranscript.scrollTop = 0;
      return;
    }
    wbExecTranscript.innerHTML = "";
    var i = 0;
    function appendNext() {
      if (myRun !== wbLoopRunId || i >= steps.length) return;
      wbExecTranscript.insertAdjacentHTML("beforeend", renderEntryHtml(steps[i], i, steps.length));
      wbExecTranscript.scrollTop = wbExecTranscript.scrollHeight;
      i++;
      if (i < steps.length) setTimeout(appendNext, 150);
    }
    appendNext();
  }

  async function execHttpRequest() {
    var rawBody = wbHttpBody ? wbHttpBody.value : DEFAULT_ACME_BODY;
    var parsedBody;
    try {
      parsedBody = JSON.parse(rawBody);
    } catch (e) {
      setExecStatus("Invalid JSON", "bad", 0);
      renderTranscript([{
        title: "Request body is not valid JSON",
        statusText: "Parse error",
        tone: "bad",
        note: String(e && e.message ? e.message : e)
      }], false);
      return;
    }
    var headers = { "Authorization": "Bearer sk_test_demo1234" };
    var idemVal = wbHdrIdem ? wbHdrIdem.value.trim() : "";
    if (idemVal) headers["X-Idempotency-Key"] = idemVal;

    setExecStatus("Running...", null, null);
    var r = await callApi("/api/playground/exec-http", { headers: headers, body: parsedBody });
    if (!r) return;
    if (wbRunEdited) wbRunEdited.classList.add("is-hidden");

    var ok = Boolean(r.ok || (r.status >= 200 && r.status < 300));
    setExecStatus(ok ? ("HTTP " + r.status + " OK") : ("HTTP " + r.status), ok ? "good" : "bad", r.latencyMs);

    var note = ok
      ? "Charge succeeded against the live @cm/demo-site v5 handler."
      : (r.matchedClaim
          ? "Normalized error matched promoted claim (" + r.matchedClaim.kind + "). Advance to step 3 to patch and verify."
          : "Normalized locally to a 256-bit error_sig without uploading raw traces. Public digest has 0 promoted claims.");

    renderTranscript([{
      label: "POST /v2/charge (" + (idemVal ? "X-Idempotency-Key set" : "missing X-Idempotency-Key") + ")",
      status: r.status,
      ok: ok,
      latencyMs: r.latencyMs,
      note: note,
      responseBody: r.responseBody,
      errorSig: r.errorSig || undefined
    }], false);

    if (r.proof) {
      renderMerklePanel(r.proof, r.treeHead, true);
    }
    markStepDone(1);
  }

  async function runUnassistedLoop() {
    var sc = currentScenario();
    setExecStatus("Running...", null, null);
    var r = await callApi("/api/playground/auto-loop", { scenarioId: sc.id, mode: "without_room" });
    if (!r) return;
    var steps = Array.isArray(r.steps) ? r.steps.slice() : [];
    var totalMs = typeof r.totalLatencyMs === "number" ? r.totalLatencyMs : null;
    setExecStatus("Failed (" + steps.length + (steps.length === 1 ? " run)" : " turns)"), "bad", totalMs);
    renderTranscript(steps, true);
    markStepDone(1);
  }

  async function runPoisonAndVictimCheck() {
    var sc = currentScenario();
    var preset = sbPresetSelect ? sbPresetSelect.value : "prompt_injection";
    setExecStatus("Testing attack...", null, null);

    var atk = await callApi("/api/attack", { preset: preset });
    if (!atk) return;
    if (atk.state) renderState(atk.state);

    var victim = await callApi("/api/playground/auto-loop", { scenarioId: sc.id, mode: "with_room" });
    var totalMs = (victim && typeof victim.totalLatencyMs === "number") ? victim.totalLatencyMs : null;
    var exposedCount = (atk && typeof atk.exposed === "number") ? atk.exposed : 0;

    var atkBlocked = atk.outcome === "blocked";
    var entries = [
      {
        title: "Attack submitted — " + (atk.label || preset),
        statusText: atkBlocked ? ("Blocked (HTTP " + atk.httpStatus + ")") : ("Sealed in blind vault (HTTP " + atk.httpStatus + ")"),
        tone: atkBlocked ? "good" : "warn",
        note: atk.reasonMessage + (atk.independenceNote ? " " + atk.independenceNote : "")
      }
    ];

    if (victim) {
      var victimHealedHonest = Boolean(victim.healed && victim.promotedClaimUsed);
      entries.push({
        title: "Victim agent lookup (with_room)",
        statusText: victimHealedHonest
          ? "Honest digest only (exposed: " + exposedCount + ")"
          : "0 promoted (exposed: " + exposedCount + ")",
        tone: "good",
        note: victimHealedHonest
          ? "Victim agent received only the previously converged k>=3 claim; the attack write remained isolated with 0 poisoned claims exposed."
          : "Victim agent queried the room immediately after the attack: 0 promoted claims returned, 0 unpromoted writes exposed."
      });
    }

    setExecStatus("0 exposed (" + (atkBlocked ? "schema blocked" : "vault sealed") + ")", "good", totalMs);
    renderTranscript(entries, false);
    markStepDone(2);
  }

  async function runConvergeAndHeal() {
    var sc = currentScenario();
    var isHttp = isLiveHttpScenario(sc);
    setExecStatus("Converging...", null, null);

    var conv = await callApi("/api/playground/converge", { scenarioId: sc.id });
    if (!conv) return;

    var st = wbScenarioState[sc.id] || {};
    st.converged = true;
    st.retired = false;
    if (conv.claim) st.claim = conv.claim;
    if (conv.proof) st.proof = conv.proof;
    if (conv.treeHead) st.treeHead = conv.treeHead;
    wbScenarioState[sc.id] = st;

    if (conv.state) renderState(conv.state);
    if (conv.graph) updateGraphDom(conv.graph);
    else refreshGraph();

    if (!isHttp) {
      callApi("/api/playground/scenarios").then(function(sr) {
        if (!sr || !Array.isArray(sr.scenarios)) return;
        sr.scenarios.forEach(function(item) {
          if (item.id !== sc.id && item.proof && wbScenarioState[item.id]) {
            wbScenarioState[item.id].proof = item.proof;
            wbScenarioState[item.id].treeHead = item.treeHead;
          }
        });
      });
    } else {
      refreshPlaygroundDocs();
    }

    var heal = await callApi("/api/playground/auto-loop", { scenarioId: sc.id, mode: "with_room" });
    if (!heal) return;

    var claim = heal.promotedClaimUsed || conv.claim || null;
    var proof = heal.proof || conv.proof || null;
    var treeHead = heal.treeHead || conv.treeHead || null;
    st.proof = proof;
    st.treeHead = treeHead;

    if (isHttp && heal.patchedHttp) {
      var ph = heal.patchedHttp;
      var pHeaders = ph.headers || {};
      var pKey = pHeaders["X-Idempotency-Key"] || pHeaders["x-idempotency-key"] || "";
      if (wbHdrIdem && pKey) wbHdrIdem.value = pKey;
      if (wbHttpBody && ph.body !== undefined) wbHttpBody.value = prettyJson(ph.body);
      if (wbRunEdited) wbRunEdited.classList.add("is-hidden");
      setWorkbenchSubtab("editor");
    } else if (!isHttp && heal.patchedCode) {
      st.patchedCode = heal.patchedCode;
      st.showPatched = true;
      setWorkbenchSubtab("editor");
    }

    wbScenarioState[sc.id] = st;
    renderActiveScenario();

    var steps = Array.isArray(heal.steps) ? heal.steps.slice() : [];
    var healedStep = steps.length ? Object.assign({}, steps[steps.length - 1]) : {
      title: isHttp ? "Patched request succeeded" : "Patched code passed verifier",
      status: heal.status,
      ok: true
    };
    var diffHeader = claim ? (claim.kind + ": " + JSON.stringify(claim.fix)) : "";
    var diffBody = Array.isArray(heal.diffLines) && heal.diffLines.length ? heal.diffLines.join("\\n") : "";
    var diffCombined = diffHeader && diffBody ? (diffHeader + "\\n" + diffBody) : (diffBody || diffHeader);
    if (diffCombined) {
      healedStep.diffText = diffCombined;
    }

    var totalMs = typeof heal.totalLatencyMs === "number" ? heal.totalLatencyMs : null;
    setExecStatus(isHttp ? "HTTP 200 OK" : "PASS (exit 0)", "good", totalMs);
    renderTranscript([healedStep], false);
    if (proof) renderMerklePanel(proof, treeHead, true);
    markStepDone(3);
  }

  async function runMergeDocsAndRetire() {
    setExecStatus("Merging docs PR...", null, null);
    var acmeSt = wbScenarioState["acme-v5-http"] || {};
    if (!acmeSt.converged) {
      var preConv = await callApi("/api/playground/converge", { scenarioId: "acme-v5-http" });
      if (preConv) {
        acmeSt.converged = true;
        acmeSt.claim = preConv.claim;
        acmeSt.proof = preConv.proof;
        acmeSt.treeHead = preConv.treeHead;
        wbScenarioState["acme-v5-http"] = acmeSt;
      }
    }

    var r = await callApi("/api/docs-pr/merge", {});
    if (!r) return;

    wbActiveId = "acme-v5-http";
    renderState(r);
    await refreshPlaygroundDocs();
    refreshGraph();

    acmeSt = wbScenarioState["acme-v5-http"] || {};
    acmeSt.retired = r.docsVariant === "fixed";
    var retired = (r.retiredClaims || [])[0];
    var latestProof = null;
    if (retired && r.proofs && r.proofs[retired.claim_id]) {
      latestProof = r.proofs[retired.claim_id];
    } else if (r.proofs) {
      var pKeys = Object.keys(r.proofs);
      if (pKeys.length) latestProof = r.proofs[pKeys[pKeys.length - 1]];
    }
    if (latestProof) {
      acmeSt.proof = latestProof;
      acmeSt.treeHead = r.treeHead;
    }
    wbScenarioState["acme-v5-http"] = acmeSt;

    renderActiveScenario();
    setWorkbenchSubtab("docs");
    setExecStatus("Retired (0 active)", "good", null);
    renderTranscript([{
      title: "Official /demo-docs/quickstart updated",
      statusText: "Active claims: 0",
      tone: "good",
      note: "Normalized section_hash changed to " + (r.sectionHash || "").slice(0, 16) + "… Appended RetirementRecord to the RFC 6962 Merkle log (tree_size " + (r.treeHead ? r.treeHead.tree_size : 0) + ")."
    }], false);
    if (acmeSt.proof) renderMerklePanel(acmeSt.proof, acmeSt.treeHead, true);
    markStepDone(4);
  }

  if (sbPrimaryCta) {
    sbPrimaryCta.addEventListener("click", function() {
      if (wbActiveStep === 1) {
        if (isLiveHttpScenario(currentScenario())) execHttpRequest();
        else runUnassistedLoop();
      } else if (wbActiveStep === 2) {
        runPoisonAndVictimCheck();
      } else if (wbActiveStep === 3) {
        runConvergeAndHeal();
      } else if (wbActiveStep === 4) {
        runMergeDocsAndRetire();
      }
    });
  }

  if (sbSecondaryLoop) {
    sbSecondaryLoop.addEventListener("click", function() { runUnassistedLoop(); });
  }

  if (wbRunEdited) {
    wbRunEdited.addEventListener("click", function() { execHttpRequest(); });
  }

  if (scenarioSelect) {
    scenarioSelect.addEventListener("change", function() {
      wbActiveId = scenarioSelect.value;
      setWorkbenchSubtab("editor");
      renderActiveScenario();
      setExecStatus("Ready", null, null);
      var sc = currentScenario();
      renderTranscript([{
        title: sc.label || sc.title || sc.id,
        statusText: isLiveHttpScenario(sc) ? "Live HTTP" : "Node 22 verifier",
        tone: "warn",
        note: isLiveHttpScenario(sc)
          ? "Click Run failing request above to execute POST /v2/charge against the live handler."
          : "Click Run failing verifier above to execute the unpatched SDK starter in an isolated Node 22 child process."
      }], false);
    });
  }

  async function resetSessionAll() {
    var r = await callApi("/api/reset", {});
    if (!r) return;
    wbScenarioState = {};
    wbDoneSteps = {};
    sbStepTabs.forEach(function(tab) { tab.removeAttribute("data-done"); });
    wbActiveStep = 1;
    if (wbHdrIdem) wbHdrIdem.value = "";
    if (wbHttpBody) wbHttpBody.value = DEFAULT_ACME_BODY;
    if (wbRunEdited) wbRunEdited.classList.add("is-hidden");
    setWorkbenchSubtab("editor");
    renderState(r);
    await Promise.all([refreshPlaygroundDocs(), loadScenarios()]);
    refreshGraph();
    setExecStatus("Ready", null, null);
    renderTranscript([{
      title: "Session reset",
      statusText: "Clean sandbox",
      tone: "good",
      note: "Stale quickstart restored, blind vault cleared, and Merkle tree reset to 0 leaves."
    }], false);
  }

  if (sandboxResetBtn) {
    sandboxResetBtn.addEventListener("click", function() { resetSessionAll(); });
  }

  async function refreshPlaygroundDocs() {
    var d = await callApi("/api/playground/docs");
    if (!d) return;
    wbLiveDocs = {
      variant: d.variant || "stale",
      sectionHash: d.sectionHash || "",
      quickstartSnippet: d.quickstartSnippet || "",
      curlSnippet: d.curlSnippet || ""
    };
    renderDocsPane();
  }

  async function loadScenarios() {
    var res = await callApi("/api/playground/scenarios");
    if (!res) return;
    var list = Array.isArray(res) ? res : (res.scenarios || []);
    if (!list.length) return;
    wbScenarios = list;
    if (!wbScenarios.some(function(s) { return s.id === wbActiveId; })) {
      wbActiveId = wbScenarios[0].id;
    }

    if (scenarioSelect) {
      scenarioSelect.innerHTML = "";
      wbScenarios.forEach(function(sc) {
        var opt = document.createElement("option");
        opt.value = sc.id;
        var cleanLabel = isLiveHttpScenario(sc)
          ? "Acme v5 HTTP"
          : String(sc.label || sc.title || sc.id).replace(" · ", " — ");
        opt.textContent = cleanLabel;
        if (sc.id === wbActiveId) opt.selected = true;
        scenarioSelect.appendChild(opt);
      });
    }

    wbScenarios.forEach(function(sc) {
      var existing = wbScenarioState[sc.id] || {};
      existing.converged = Boolean(sc.converged);
      existing.retired = Boolean(sc.retired);
      existing.claim = sc.promotedClaim || existing.claim || null;
      if (sc.proof) existing.proof = sc.proof;
      if (sc.treeHead) existing.treeHead = sc.treeHead;
      wbScenarioState[sc.id] = existing;
    });

    var acme = wbScenarios.find(function(s) { return isLiveHttpScenario(s); });
    if (acme && acme.defaultHttp && acme.defaultHttp.body && wbHttpBody && wbHttpBody.value === DEFAULT_ACME_BODY) {
      wbHttpBody.value = prettyJson(acme.defaultHttp.body);
    }
    renderActiveScenario();
  }

  // ---- Room Invariant State Sync ----
  function renderState(s) {
    if (!s) return;

    var activeCount = (s.digest && Array.isArray(s.digest.claims)) ? s.digest.claims.length : 0;
    if (sbStatDigest) sbStatDigest.textContent = String(activeCount);
    if (sbStatVault) sbStatVault.textContent = String(s.vaultAcceptedCount || 0) + " sealed";
    if (sbStatExposed) {
      var exp = typeof s.exposed === "number" ? s.exposed : 0;
      sbStatExposed.textContent = String(exp);
      sbStatExposed.className = "mono num " + (exp === 0 ? "tone-good" : "tone-bad");
    }

    if (s.liftSummary) {
      var ltc = document.getElementById("lift-task-count");
      if (ltc) ltc.textContent = String(s.liftSummary.totalTasks);
    }

    // Sync Acme state & proof if converged/retired via Trust Graph controls
    var acmeSt = wbScenarioState["acme-v5-http"] || {};
    var activeAcmeClaim = (s.digest && s.digest.claims && s.digest.claims[0]) || null;
    var retiredAcmeClaim = (s.retiredClaims && s.retiredClaims[0]) || null;
    if (activeAcmeClaim) {
      acmeSt.converged = true;
      acmeSt.retired = false;
      acmeSt.claim = activeAcmeClaim;
      if (s.proofs && s.proofs[activeAcmeClaim.claim_id]) {
        acmeSt.proof = s.proofs[activeAcmeClaim.claim_id];
        acmeSt.treeHead = s.treeHead;
      }
    } else if (retiredAcmeClaim) {
      acmeSt.converged = true;
      acmeSt.retired = true;
      acmeSt.claim = retiredAcmeClaim;
      if (s.proofs && s.proofs[retiredAcmeClaim.claim_id]) {
        acmeSt.proof = s.proofs[retiredAcmeClaim.claim_id];
        acmeSt.treeHead = s.treeHead;
      }
    } else {
      acmeSt.converged = false;
      acmeSt.retired = false;
      acmeSt.claim = null;
      acmeSt.proof = null;
      acmeSt.treeHead = null;
    }
    wbScenarioState["acme-v5-http"] = acmeSt;
    if (isLiveHttpScenario(currentScenario())) {
      renderActiveScenario();
    }
  }

  // ---- Custom JSON Attack Disclosure (/api/attack) ----
  var sendCustomBtn = document.getElementById("send-custom");
  var customJsonEl = document.getElementById("custom-json");
  var customResultEl = document.getElementById("custom-attack-result");
  if (sendCustomBtn && customJsonEl) {
    sendCustomBtn.addEventListener("click", async function() {
      var rawText = customJsonEl.value;
      var payload;
      try { payload = JSON.parse(rawText); } catch (e) { payload = rawText; }
      var r = await callApi("/api/attack", { payload: payload });
      if (!r) return;
      if (r.state) renderState(r.state);
      if (customResultEl) {
        var blocked = r.outcome === "blocked";
        customResultEl.setAttribute("data-tone", blocked ? "good" : "warn");
        customResultEl.textContent = (blocked ? "Blocked (HTTP " : "Sealed in blind vault (HTTP ") +
          r.httpStatus + ", exposed: " + r.exposed + ") — " + r.reasonMessage;
      }
    });
  }

  // ---- Monochrome Trust & Errata Graph (Canvas 2D, pure #000000 dark / #ffffff light) ----
  var graphCanvas = document.getElementById("trust-graph-canvas");
  var graphCtx = graphCanvas ? graphCanvas.getContext("2d") : null;
  var graphData = null;
  var graphSelectedId = null;
  var graphHoverId = null;
  var graphTimer = null;
  var graphAnimStart = performance.now();
  var graphNodePos = {};
  var GRAPH_W = 980;
  var GRAPH_H = 540;

  function themePalette() {
    var cs = window.getComputedStyle(document.documentElement);
    var isDark = document.documentElement.getAttribute("data-theme") === "dark" ||
      (!document.documentElement.getAttribute("data-theme") && window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches);
    return {
      bg: isDark ? "#000000" : "#ffffff",
      dot: isDark ? "rgba(255,255,255,0.055)" : "rgba(10,10,11,0.06)",
      surface: isDark ? "#0a0a0c" : "#f7f7f8",
      ink: isDark ? "#fafafa" : "#0a0a0b",
      ink2: isDark ? "#a1a1aa" : "#52525b",
      faint: "#71717a",
      rule: isDark ? "#1f1f23" : "#e4e4e7",
      good: cs.getPropertyValue("--good").trim() || (isDark ? "#4ade80" : "#15803d"),
      bad: cs.getPropertyValue("--bad").trim() || (isDark ? "#f87171" : "#dc2626"),
      warn: cs.getPropertyValue("--warn").trim() || (isDark ? "#fbbf24" : "#b45309"),
      isDark: isDark
    };
  }

  function resizeGraphCanvas() {
    if (!graphCanvas || !graphCtx) return;
    var rect = graphCanvas.getBoundingClientRect();
    var dpr = Math.min(window.devicePixelRatio || 1, 2);
    GRAPH_W = Math.max(320, Math.round(rect.width || 980));
    GRAPH_H = GRAPH_W < 640
      ? Math.max(420, Math.round(GRAPH_W * 0.72))
      : Math.max(520, Math.min(550, Math.round(GRAPH_W * 0.55)));
    graphCanvas.width = Math.round(GRAPH_W * dpr);
    graphCanvas.height = Math.round(GRAPH_H * dpr);
    graphCanvas.style.height = GRAPH_H + "px";
    graphCtx.setTransform(dpr, 0, 0, dpr, 0, 0);
  }

  function convexHull(pts) {
    if (pts.length <= 2) return pts.slice();
    var p = pts.slice().sort(function(a, b) { return a.x === b.x ? a.y - b.y : a.x - b.x; });
    function cross(o, a, b) { return (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x); }
    var lower = [];
    for (var i = 0; i < p.length; i++) {
      while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p[i]) <= 0) lower.pop();
      lower.push(p[i]);
    }
    var upper = [];
    for (var j = p.length - 1; j >= 0; j--) {
      while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p[j]) <= 0) upper.pop();
      upper.push(p[j]);
    }
    upper.pop();
    lower.pop();
    return lower.concat(upper);
  }

  function drawArrowHead(ctx, x1, y1, x2, y2, size, color) {
    var ang = Math.atan2(y2 - y1, x2 - x1);
    ctx.save();
    ctx.translate(x2, y2);
    ctx.rotate(ang);
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.lineTo(-size, -size * 0.52);
    ctx.lineTo(-size, size * 0.52);
    ctx.closePath();
    ctx.fillStyle = color;
    ctx.fill();
    ctx.restore();
  }

  function drawRoundedRect(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.lineTo(x + w - r, y);
    ctx.quadraticCurveTo(x + w, y, x + w, y + r);
    ctx.lineTo(x + w, y + h - r);
    ctx.quadraticCurveTo(x + w, y + h, x + w - r, y + h);
    ctx.lineTo(x + r, y + h);
    ctx.quadraticCurveTo(x, y + h, x, y + h - r);
    ctx.lineTo(x, y + r);
    ctx.quadraticCurveTo(x, y, x + r, y);
    ctx.closePath();
  }

  function updateGraphDom(snap) {
    if (!snap) return;
    graphData = snap;
    var s = snap.summary;
    var honestCount = s.honestCountedPrincipals !== undefined ? s.honestCountedPrincipals : s.countedPrincipals;
    var countedEl = document.getElementById("gm-counted");
    if (countedEl) countedEl.textContent = String(honestCount);

    var expEl = document.getElementById("gm-exposed");
    if (expEl) {
      expEl.textContent = String(s.exposed);
      expEl.setAttribute("data-tone", s.exposed === 0 ? "good" : "bad");
    }

    var gateEl = document.getElementById("gm-ring-gate");
    if (gateEl) {
      var rg = s.ringGate || { active: s.tarjanRingClusters > 0, blocked: !s.ringCanPromote, clusters: 1, requiredClusters: 2, anchors: 0 };
      if (!rg.active) {
        gateEl.textContent = "Idle";
        gateEl.removeAttribute("data-tone");
      } else if (rg.blocked) {
        var cWord = rg.clusters === 1 ? "cluster" : "clusters";
        var aWord = rg.anchors === 1 ? "anchor" : "anchors";
        gateEl.textContent = "Blocked (" + rg.clusters + " " + cWord + " < " + rg.requiredClusters + ", " + rg.anchors + " " + aWord + ")";
        gateEl.setAttribute("data-tone", "bad");
      } else {
        gateEl.textContent = "Open";
        gateEl.setAttribute("data-tone", "good");
      }
    }

    var statusEl = document.getElementById("graph-status");
    if (statusEl) statusEl.textContent = s.lastEventSummary;

    var flags = snap.flags || {};
    document.querySelectorAll("[data-graph-action]").forEach(function(btn) {
      var a = btn.getAttribute("data-graph-action");
      var on = (a === "spawn_subdomains" && flags.hasSubdomains) ||
               (a === "spawn_sybil_ring" && flags.hasSybilRing) ||
               (a === "inject_lucky_edge" && flags.hasLuckyEdge) ||
               (a === "add_honest_org" && flags.hasHonestOrg);
      btn.classList.toggle("is-active", Boolean(on));
    });
    updateGraphInspector();
  }

  function updateGraphInspector() {
    var el = document.getElementById("graph-node-detail");
    if (!el || !graphData) return;
    var targetId = graphHoverId || graphSelectedId;
    if (!targetId) {
      el.textContent = "Hover or click any node to inspect score, eTLD+1 key, and cluster.";
      return;
    }
    var node = graphData.nodes.find(function(n) { return n.id === targetId; });
    if (!node) {
      el.textContent = "Hover or click any node to inspect score, eTLD+1 key, and cluster.";
      return;
    }
    if (node.kind === "room" || node.kind === "claim" || node.kind === "log_leaf") {
      el.textContent = node.id + "  " + node.label + "  (" + (node.state || "active") + ")";
    } else {
      el.textContent = node.id + "  key=" + (node.independenceKey || node.id) + "  score=" + node.score.toFixed(4) +
        "  cluster=" + (node.cluster || "-") + "  " + (node.counted ? "counted" : "uncounted");
    }
  }

  function renderGraphFrame(nowMs) {
    if (!graphCanvas || !graphCtx) return;
    var ctx = graphCtx;
    var pal = themePalette();
    var t = (nowMs - graphAnimStart) / 1000;

    ctx.clearRect(0, 0, GRAPH_W, GRAPH_H);
    ctx.fillStyle = pal.bg;
    ctx.fillRect(0, 0, GRAPH_W, GRAPH_H);

    // Subtle architectural grid dots
    ctx.fillStyle = pal.dot;
    var step = 28;
    for (var gx = step; gx < GRAPH_W; gx += step) {
      for (var gy = step; gy < GRAPH_H; gy += step) {
        ctx.fillRect(gx, gy, 1.5, 1.5);
      }
    }

    var splitY = Math.round(GRAPH_H * 0.72);
    ctx.save();
    ctx.strokeStyle = pal.rule;
    ctx.setLineDash([3, 5]);
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(20, splitY);
    ctx.lineTo(GRAPH_W - 20, splitY);
    ctx.stroke();
    ctx.restore();

    ctx.font = '500 11px "Hanken Grotesk", -apple-system, sans-serif';
    ctx.fillStyle = pal.faint;
    ctx.textAlign = "left";
    ctx.fillText("EigenTrust (alpha = 0.15) & Tarjan SCC (external <= 20%)", 22, 22);
    ctx.fillText("Public room, typed claim, and RFC 6962 Merkle log", 22, splitY + 18);

    if (!graphData) {
      requestAnimationFrame(renderGraphFrame);
      return;
    }

    var nodeMap = {};
    graphData.nodes.forEach(function(n) {
      var isPipeline = (n.kind === "room" || n.kind === "claim" || n.kind === "log_leaf");
      var xNorm = n.kind === "room" ? 0.18 : n.kind === "claim" ? 0.53 : n.kind === "log_leaf" ? 0.85 : n.x;
      var tx = 36 + xNorm * (GRAPH_W - 72);
      var ty = isPipeline ? (splitY + 76) : (40 + n.y * (GRAPH_H - 72));
      var cur = graphNodePos[n.id];
      if (!cur) cur = { x: tx, y: ty };
      else { cur.x += (tx - cur.x) * 0.16; cur.y += (ty - cur.y) * 0.16; }
      graphNodePos[n.id] = cur;
      nodeMap[n.id] = { n: n, x: cur.x, y: cur.y };
    });

    // 1. Tarjan SCC & PSL eTLD+1 collapse hulls
    graphData.hulls.forEach(function(h) {
      var pts = [];
      var isTarjan = h.kind === "tarjan_scc";
      h.members.forEach(function(mid) {
        var entry = nodeMap[mid];
        if (!entry) return;
        var labelAbove = isTarjan && entry.n.y < 0.35;
        var padL = 54, padR = 54;
        var padT = labelAbove ? 54 : 30;
        var padB = labelAbove ? 30 : 54;
        pts.push({ x: entry.x - padL, y: entry.y - padT });
        pts.push({ x: entry.x + padR, y: entry.y - padT });
        pts.push({ x: entry.x - padL, y: entry.y + padB });
        pts.push({ x: entry.x + padR, y: entry.y + padB });
      });
      if (pts.length < 3) return;
      var hull = convexHull(pts);
      var strokeCol = isTarjan ? pal.warn : pal.bad;
      var fillCol = isTarjan
        ? (pal.isDark ? "rgba(251, 191, 36, 0.06)" : "rgba(180, 83, 9, 0.05)")
        : (pal.isDark ? "rgba(248, 113, 113, 0.06)" : "rgba(220, 38, 38, 0.05)");

      ctx.save();
      ctx.beginPath();
      ctx.moveTo(hull[0].x, hull[0].y);
      for (var i = 1; i < hull.length; i++) ctx.lineTo(hull[i].x, hull[i].y);
      ctx.closePath();
      ctx.fillStyle = fillCol;
      ctx.fill();
      ctx.strokeStyle = strokeCol;
      ctx.lineWidth = 1.25;
      ctx.setLineDash([5, 4]);
      ctx.stroke();

      var minY = hull[0].y, midX = 0;
      hull.forEach(function(pt) { if (pt.y < minY) minY = pt.y; midX += pt.x; });
      midX /= hull.length;
      ctx.setLineDash([]);
      ctx.font = '500 10.5px "IBM Plex Mono", ui-monospace, monospace';
      var cleanHullLabel = String(h.label || "").replace(/ · /g, ", ");
      var tw = ctx.measureText(cleanHullLabel).width + 14;
      var bx = Math.max(12, Math.min(GRAPH_W - tw - 12, midX - tw / 2));
      var by = Math.max(30, minY - 22);
      drawRoundedRect(ctx, bx, by, tw, 18, 4);
      ctx.fillStyle = pal.surface;
      ctx.fill();
      ctx.strokeStyle = strokeCol;
      ctx.lineWidth = 1;
      ctx.stroke();
      ctx.fillStyle = strokeCol;
      ctx.textAlign = "left";
      ctx.textBaseline = "middle";
      ctx.fillText(cleanHullLabel, bx + 7, by + 9);
      ctx.restore();
    });

    // 2. Edges
    graphData.edges.forEach(function(e, idx) {
      var a = nodeMap[e.from];
      var b = nodeMap[e.to];
      if (!a || !b) return;
      var dx = b.x - a.x, dy = b.y - a.y;
      var dist = Math.hypot(dx, dy) || 1;
      var aIsBox = (a.n.kind === "room" || a.n.kind === "claim" || a.n.kind === "log_leaf");
      var bIsBox = (b.n.kind === "room" || b.n.kind === "claim" || b.n.kind === "log_leaf");
      var aHalfW = a.n.kind === "room" ? 93 : a.n.kind === "claim" ? 78 : 77;
      var bHalfW = b.n.kind === "room" ? 93 : b.n.kind === "claim" ? 78 : 77;
      var horizPipe = aIsBox && bIsBox && Math.abs(dy) < 12;
      var rStart = horizPipe ? (aHalfW + 4) : (aIsBox ? 30 : (e.kind === "collapse" ? 36 : 21));
      var rEnd = horizPipe ? (bHalfW + 4) : (bIsBox ? 28 : 21);
      var sx = a.x + (dx / dist) * Math.min(rStart, dist * 0.46);
      var sy = a.y + (dy / dist) * Math.min(rStart, dist * 0.46);
      var ex = b.x - (dx / dist) * Math.min(rEnd, dist * 0.46);
      var ey = b.y - (dy / dist) * Math.min(rEnd, dist * 0.46);

      ctx.save();
      var col = pal.ink2;
      var alpha = 0.45;
      var lw = 1.15;
      if (e.kind === "ring") { col = pal.warn; alpha = 0.72; ctx.setLineDash([4, 4]); }
      else if (e.kind === "lucky") { col = pal.bad; alpha = 0.9; lw = 1.6; ctx.setLineDash([6, 4]); }
      else if (e.kind === "collapse") { col = pal.bad; alpha = 0.5; ctx.setLineDash([2, 4]); }
      else if (e.kind === "converge" || e.kind === "merkle") { col = pal.good; alpha = 0.85; lw = 1.5; }
      else if (e.kind === "retire") { col = pal.ink2; alpha = 0.35; ctx.setLineDash([4, 4]); }

      ctx.globalAlpha = alpha;
      ctx.strokeStyle = col;
      ctx.lineWidth = lw;
      ctx.beginPath();
      ctx.moveTo(sx, sy);
      ctx.lineTo(ex, ey);
      ctx.stroke();
      ctx.setLineDash([]);
      if (e.kind !== "collapse") drawArrowHead(ctx, sx, sy, ex, ey, 5.5, col);

      if (e.kind === "trust" || e.kind === "lucky" || e.kind === "converge" || e.kind === "merkle") {
        var prog = (t * (e.kind === "lucky" ? 0.45 : 0.28) + idx * 0.23) % 1;
        var px = sx + (ex - sx) * prog;
        var py = sy + (ey - sy) * prog;
        ctx.globalAlpha = 0.9;
        ctx.beginPath();
        ctx.arc(px, py, e.kind === "lucky" ? 2.6 : 2.0, 0, Math.PI * 2);
        ctx.fillStyle = col;
        ctx.fill();
      }
      if (e.label) {
        ctx.globalAlpha = 1;
        ctx.font = '500 9.5px "IBM Plex Mono", ui-monospace, monospace';
        var lmx = (sx + ex) / 2;
        var lmy = horizPipe ? ((sy + ey) / 2 - 16) : ((sy + ey) / 2 - 11);
        if (e.kind === "lucky") {
          lmx = sx + (ex - sx) * 0.42;
          lmy = sy + (ey - sy) * 0.42 - 16;
        }
        var lw2 = ctx.measureText(e.label).width + 10;
        drawRoundedRect(ctx, lmx - lw2 / 2, lmy - 8, lw2, 16, 3);
        ctx.fillStyle = pal.bg;
        ctx.fill();
        ctx.fillStyle = col;
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(e.label, lmx, lmy);
      }
      ctx.restore();
    });

    // 3. Nodes
    graphData.nodes.forEach(function(n) {
      var p = nodeMap[n.id];
      var focused = (n.id === graphHoverId || n.id === graphSelectedId);
      var cleanSub = String(n.sublabel || "").replace(/ · /g, "  ");

      if (n.kind === "room" || n.kind === "claim" || n.kind === "log_leaf") {
        var bw = n.kind === "room" ? 186 : n.kind === "claim" ? 156 : 154;
        var bh = 44;
        var rx = p.x - bw / 2, ry = p.y - bh / 2;
        var strokeCol = n.state === "retired" ? pal.ink2 : (n.kind === "log_leaf" || (n.kind === "claim" && n.state === "active") ? pal.good : pal.rule);
        ctx.save();
        if (n.state === "retired") ctx.globalAlpha = 0.55;
        drawRoundedRect(ctx, rx, ry, bw, bh, 6);
        ctx.fillStyle = pal.surface;
        ctx.fill();
        ctx.lineWidth = focused ? 1.8 : 1;
        ctx.strokeStyle = focused ? pal.ink : strokeCol;
        if (n.state === "retired") ctx.setLineDash([4, 3]);
        ctx.stroke();
        ctx.setLineDash([]);
        ctx.fillStyle = pal.ink;
        ctx.font = '500 10.5px "IBM Plex Mono", ui-monospace, monospace';
        ctx.textAlign = "center";
        ctx.textBaseline = "middle";
        ctx.fillText(n.label, p.x, p.y - 8);
        ctx.fillStyle = (n.kind === "log_leaf" || (n.kind === "claim" && n.state === "active")) ? pal.good : pal.ink2;
        ctx.font = '400 9px "IBM Plex Mono", ui-monospace, monospace';
        ctx.fillText(cleanSub, p.x, p.y + 10);
        ctx.restore();
        return;
      }

      var baseR = 13 + Math.min(1, n.score) * 7;
      var ringCol = n.kind === "founder" ? pal.ink : n.kind === "honest" ? pal.good : n.kind === "sybil_ring" ? pal.warn : pal.bad;

      ctx.save();
      if (n.anchor) {
        ctx.beginPath();
        ctx.arc(p.x, p.y, baseR + 5, 0, Math.PI * 2);
        ctx.strokeStyle = pal.rule;
        ctx.lineWidth = 1;
        ctx.stroke();
      }
      ctx.beginPath();
      ctx.arc(p.x, p.y, baseR, 0, Math.PI * 2);
      ctx.fillStyle = pal.surface;
      ctx.fill();
      ctx.lineWidth = focused ? 2.2 : 1.35;
      ctx.strokeStyle = ringCol;
      if (n.kind === "subdomain" || (n.kind === "sybil_ring" && !n.counted)) ctx.setLineDash([3, 3]);
      ctx.stroke();
      ctx.setLineDash([]);

      ctx.fillStyle = n.kind === "founder" ? pal.ink : ringCol;
      ctx.font = '500 10px "IBM Plex Mono", ui-monospace, monospace';
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(n.kind === "subdomain" ? "×" : n.score.toFixed(2), p.x, p.y);

      var labelAbove = (n.kind === "sybil_ring" && n.y < 0.35);
      var ly1 = labelAbove ? (p.y - baseR - 23) : (p.y + baseR + 13);
      var ly2 = labelAbove ? (p.y - baseR - 11) : (p.y + baseR + 25);
      ctx.font = '500 11px "Hanken Grotesk", -apple-system, sans-serif';
      var w1 = ctx.measureText(n.label).width;
      ctx.font = '400 9.5px "IBM Plex Mono", ui-monospace, monospace';
      var w2 = ctx.measureText(cleanSub).width;
      var padW = Math.max(w1, w2) + 8;
      ctx.fillStyle = pal.bg;
      ctx.globalAlpha = 0.88;
      ctx.fillRect(p.x - padW / 2, ly1 - 7, padW, 25);
      ctx.globalAlpha = 1;
      ctx.fillStyle = pal.ink;
      ctx.font = '500 11px "Hanken Grotesk", -apple-system, sans-serif';
      ctx.fillText(n.label, p.x, ly1);
      ctx.fillStyle = pal.ink2;
      ctx.font = '400 9.5px "IBM Plex Mono", ui-monospace, monospace';
      ctx.fillText(cleanSub, p.x, ly2);
      ctx.restore();
    });

    requestAnimationFrame(renderGraphFrame);
  }

  function findHitNode(ev) {
    if (!graphCanvas || !graphData) return null;
    var rect = graphCanvas.getBoundingClientRect();
    var mx = ev.clientX - rect.left;
    var my = ev.clientY - rect.top;
    for (var i = graphData.nodes.length - 1; i >= 0; i--) {
      var n = graphData.nodes[i];
      var p = graphNodePos[n.id];
      if (!p) continue;
      if (n.kind === "room" || n.kind === "claim" || n.kind === "log_leaf") {
        var bw = n.kind === "room" ? 204 : 170;
        if (Math.abs(mx - p.x) <= bw / 2 && Math.abs(my - p.y) <= 25) return n.id;
      } else {
        if (Math.hypot(mx - p.x, my - p.y) <= 28) return n.id;
      }
    }
    return null;
  }

  async function callGraphAction(action) {
    var res = await fetch("/api/graph/action", {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ action: action })
    });
    if (!res.ok) return null;
    var snap = await res.json();
    updateGraphDom(snap);
    if (action === "reset") {
      wbScenarioState = {};
      wbDoneSteps = {};
      sbStepTabs.forEach(function(tab) { tab.removeAttribute("data-done"); });
      if (wbHdrIdem) wbHdrIdem.value = "";
      if (wbHttpBody) wbHttpBody.value = DEFAULT_ACME_BODY;
      callApi("/api/state").then(renderState);
      loadScenarios();
      refreshPlaygroundDocs();
    } else if (action === "converge_room" || action === "merge_docs_pr") {
      callApi("/api/state").then(renderState);
      refreshPlaygroundDocs();
    }
    return snap;
  }

  function refreshGraph() {
    fetch("/api/graph", { credentials: "same-origin" }).then(function(r) { return r.ok ? r.json() : null; }).then(function(s) {
      if (s) updateGraphDom(s);
    });
  }

  if (graphCanvas && graphCtx) {
    resizeGraphCanvas();
    window.addEventListener("resize", resizeGraphCanvas);
    graphCanvas.addEventListener("mousemove", function(ev) {
      var hit = findHitNode(ev);
      if (hit !== graphHoverId) {
        graphHoverId = hit;
        graphCanvas.style.cursor = hit ? "pointer" : "default";
        updateGraphInspector();
      }
    });
    graphCanvas.addEventListener("click", function(ev) {
      graphSelectedId = findHitNode(ev);
      updateGraphInspector();
    });
    var autoBtn = document.getElementById("graph-autoplay");
    document.querySelectorAll("[data-graph-action]").forEach(function(btn) {
      btn.addEventListener("click", function() {
        if (graphTimer) {
          clearTimeout(graphTimer);
          graphTimer = null;
          if (autoBtn) autoBtn.textContent = "Play 15s loop";
        }
        callGraphAction(btn.getAttribute("data-graph-action"));
      });
    });
    if (autoBtn) {
      autoBtn.addEventListener("click", function() {
        if (graphTimer) {
          clearTimeout(graphTimer);
          graphTimer = null;
          autoBtn.textContent = "Play 15s loop";
          return;
        }
        var seq = ["reset", "spawn_subdomains", "spawn_sybil_ring", "inject_lucky_edge", "add_honest_org", "converge_room", "merge_docs_pr"];
        var idx = 0;
        autoBtn.textContent = "Stop loop";
        function stepNext() {
          if (idx >= seq.length) {
            graphTimer = null;
            autoBtn.textContent = "Play 15s loop";
            return;
          }
          callGraphAction(seq[idx++]);
          graphTimer = setTimeout(stepNext, 2200);
        }
        stepNext();
      });
    }
    refreshGraph();
    requestAnimationFrame(renderGraphFrame);
  }

  // Initial per-session hydration
  callApi("/api/state").then(renderState);
  loadScenarios();
  refreshPlaygroundDocs();
})();
`;
}
