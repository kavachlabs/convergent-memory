/**
 * HTML/CSS templates for the 6 Product Hunt gallery images (1270x760)
 * and the deterministic 90-second hero video player (1920x1080, window.renderAt(t)).
 * Uses self-hosted @cm/ui-tokens served from `/ui/*` (zero external network calls).
 */

function pageShell({ width, height, title, css, body, script = "" }) {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>${title}</title>
  <link rel="stylesheet" href="/ui/index.css">
  <style>
    *, *::before, *::after { box-sizing: border-box; }
    html, body {
      margin: 0; padding: 0;
      width: ${width}px; height: ${height}px;
      overflow: hidden;
      background: var(--surface-0);
      color: var(--ink-1);
      font-family: var(--ui);
      -webkit-font-smoothing: antialiased;
    }
    code, pre, .mono { font-family: var(--mono); }
    .num { font-variant-numeric: tabular-nums; }
    .frame {
      width: ${width}px; height: ${height}px;
      padding: ${width > 1400 ? "44px 56px 38px" : "34px 42px 28px"};
      display: flex;
      flex-direction: column;
      justify-content: space-between;
      gap: ${width > 1400 ? "24px" : "18px"};
    }
    .hdr {
      display: flex;
      align-items: baseline;
      justify-content: space-between;
      border-bottom: 1px solid var(--rule);
      padding-bottom: 14px;
    }
    .hdr h1 {
      font-family: var(--display);
      font-size: ${width > 1400 ? "44px" : "34px"};
      line-height: 1.08;
      margin: 0;
      font-weight: 400;
    }
    .hdr-sub {
      font-size: ${width > 1400 ? "20px" : "15px"};
      color: var(--ink-2);
      margin: 6px 0 0;
    }
    .brand {
      font-family: var(--display);
      font-size: ${width > 1400 ? "22px" : "17px"};
      color: var(--ink-2);
      white-space: nowrap;
    }
    .card {
      background: var(--surface-1);
      border: 1px solid var(--rule);
      border-radius: 14px;
      padding: 20px 22px;
    }
    .ftr {
      display: flex;
      justify-content: space-between;
      align-items: center;
      border-top: 1px solid var(--rule);
      padding-top: 12px;
      font-size: ${width > 1400 ? "16px" : "13px"};
      color: var(--ink-2);
    }
    ${css}
  </style>
</head>
<body>
  ${body}
  ${script ? `<script>${script}</script>` : ""}
</body>
</html>`;
}

export function renderGalleryHtml(id) {
  switch (id) {
    case "01-split-screen-lift":
      return pageShell({
        width: 1270,
        height: 760,
        title: "01 Split-screen lift",
        css: `
          .cols { display: grid; grid-template-columns: 1fr 1fr; gap: 20px; flex: 1; min-height: 0; }
          .term { background: var(--surface-1); border: 1px solid var(--rule); border-radius: 14px; display: flex; flex-direction: column; overflow: hidden; }
          .term.good { border: 2px solid var(--good); }
          .term-h { padding: 12px 18px; border-bottom: 1px solid var(--rule); display: flex; justify-content: space-between; align-items: center; font-weight: 600; font-size: 14px; }
          .term-b { margin: 0; padding: 16px 18px; font-family: var(--mono); font-size: 13px; line-height: 1.55; flex: 1; white-space: pre-wrap; color: var(--ink-1); }
          .term-f { padding: 12px 18px; border-top: 1px solid var(--rule); display: flex; justify-content: space-between; font-size: 13px; font-weight: 600; }
          .bad-t { color: var(--bad); }
          .good-t { color: var(--good); }
          .strip { display: grid; grid-template-columns: repeat(4, 1fr); gap: 14px; }
          .kpi { background: var(--surface-1); border: 1px solid var(--rule); border-radius: 12px; padding: 12px 16px; }
          .kpi-v { font-family: var(--display); font-size: 28px; line-height: 1.1; }
          .kpi-l { font-size: 12px; color: var(--ink-2); margin-top: 4px; }
        `,
        body: `<div class="frame">
          <div class="hdr">
            <div>
              <h1>Same coding agent. One has verified room memory.</h1>
              <p class="hdr-sub">Illustrative trace on Claude API 2026-10-21 breaking change, backed by the 200-task polyglot @cm/bench-lift offline deterministic fixture harness.</p>
            </div>
            <div class="brand">Blindfold</div>
          </div>
          <div class="cols">
            <div class="term">
              <div class="term-h"><span>Without room (unassisted)</span><span class="mono bad-t">6 turns · 15,100 tokens</span></div>
              <pre class="term-b">$ node run-agent.mjs
HTTP 400 invalid_request_error:
  unexpected parameter \`temperature\`

[turn 2] lowers temperature 0.7 -> 0.2 ... HTTP 400
[turn 4] tries legacy model snapshot ... still 400
[turn 5] greps node_modules/@anthropic-ai/sdk ...
[turn 6] discovers param removal, patches call.</pre>
              <div class="term-f"><span class="bad-t">Loops guessing stale pretraining</span><span class="mono">6 turns</span></div>
            </div>
            <div class="term good">
              <div class="term-h"><span>With @cm/mcp-local</span><span class="mono good-t">1 turn · 1,280 tokens</span></div>
              <pre class="term-b">$ node run-agent.mjs
HTTP 400 invalid_request_error:
  unexpected parameter \`temperature\`

[hook] local error_sig match (raw error never sent)
[mcp]  verified claim · 3 orgs / 2 vendors · log #42 ✓
       remove_param: messages.create -> temperature

[turn 1] removes temperature -> HTTP 200 OK.</pre>
              <div class="term-f"><span class="good-t">Resolved on first turn</span><span class="mono">1 turn</span></div>
            </div>
          </div>
          <div class="strip">
            <div class="kpi"><div class="kpi-v num">200 / 200</div><div class="kpi-l">Polyglot SDK &amp; CLI tasks in bench/lift</div></div>
            <div class="kpi"><div class="kpi-v num">12 / 12</div><div class="kpi-l">Closed FixKinds verified in fixture harness</div></div>
            <div class="kpi"><div class="kpi-v num good-t">0/200 → 200/200</div><div class="kpi-l">Offline fixture harness (live via run:live)</div></div>
            <div class="kpi"><div class="kpi-v num">0</div><div class="kpi-l">Raw errors sent off developer device</div></div>
          </div>
        </div>`,
      });

    case "02-thirty-second-install":
      return pageShell({
        width: 1270,
        height: 760,
        title: "02 30-second install",
        css: `
          .cols { display: grid; grid-template-columns: 1.25fr 0.75fr; gap: 22px; flex: 1; min-height: 0; }
          .cmd-card { display: flex; flex-direction: column; gap: 14px; }
          .cmd-line { background: var(--surface-0); border: 1px solid var(--rule); border-radius: 9px; padding: 14px 16px; font-family: var(--mono); font-size: 14px; }
          .tag { display: inline-block; font-size: 12px; font-weight: 600; color: var(--good); margin-bottom: 4px; }
          .panel-mock { background: var(--surface-1); border: 1px solid var(--rule); border-radius: 14px; padding: 18px; display: flex; flex-direction: column; justify-content: space-between; }
          .panel-top { display: flex; justify-content: space-between; align-items: center; border-bottom: 1px solid var(--rule); padding-bottom: 10px; }
          .chip { font-size: 12px; padding: 3px 9px; border-radius: 999px; border: 1px solid var(--good); color: var(--good); font-weight: 600; }
          .claim-card { background: var(--surface-0); border: 1px solid var(--rule); border-radius: 9px; padding: 14px; }
          .vault-foot { background: var(--vault); border: 1px solid var(--vault-border); color: var(--vault-ink); border-radius: 9px; padding: 10px 14px; font-size: 12px; }
        `,
        body: `<div class="frame">
          <div class="hdr">
            <div>
              <h1>30 seconds to install across coding harnesses and Chrome</h1>
              <p class="hdr-sub">Local stdio MCP shim + PostToolUse hooks keep redaction, normalisation, and log verification on-device.</p>
            </div>
            <div class="brand">Blindfold</div>
          </div>
          <div class="cols">
            <div class="card cmd-card">
              <div>
                <span class="tag">1. Zero-install read-only remote HTTP MCP</span>
                <div class="cmd-line">claude mcp add --transport http rooms https://&lt;gateway&gt;/mcp</div>
              </div>
              <div>
                <span class="tag">2. Local hooks + Merkle verification (Claude Code, Cursor, Codex)</span>
                <div class="cmd-line" style="font-size:12.5px">pnpm --filter @cm/mcp-local build &amp;&amp; node packages/mcp-local/dist/cli.mjs init --gateway https://&lt;gateway&gt; --hooks all<br><span style="color:var(--ink-2)"># npx blindfold applies once published to npm</span></div>
              </div>
              <div>
                <span class="tag">3. Local-first guarantees (R2 + R3 verified)</span>
                <div class="cmd-line" style="font-size:13px;line-height:1.5">• Fetches whole room digest without sending error_sig<br>• Verifies all active claims against pinned Merkle root<br>• Queues 1-bit receipts out-of-band when tests exit 0</div>
              </div>
            </div>
            <div class="panel-mock">
              <div class="panel-top">
                <div><strong style="font-size:15px">Acme SDK Docs</strong><div class="mono" style="font-size:11.5px;color:var(--ink-2)">web:demo.rooms.local/quickstart</div></div>
                <span class="chip">Live</span>
              </div>
              <div class="claim-card">
                <div style="display:flex;justify-content:space-between;margin-bottom:8px">
                  <span class="badge" data-state="active">active</span>
                  <span class="mono" style="font-size:12px;color:var(--ink-2)">log #42 · unchecked</span>
                </div>
                <div style="font-weight:600;margin-bottom:4px">rename_param · POST /v2/charge</div>
                <div class="mono" style="font-size:12.5px">amount_cents → amount</div>
                <div style="font-size:12px;color:var(--ink-2);margin-top:8px">3 independent orgs · 3 vendors · &gt;=5.0.0 &lt;6</div>
              </div>
              <div class="vault-foot">Blind staging never leaves the vault until independent teams converge.</div>
            </div>
          </div>
          <div class="ftr"><span>Apache 2.0 local MCP &amp; MV3 extension</span><span class="mono">@cm/mcp-local · @cm/extension</span></div>
        </div>`,
      });

    case "03-blind-convergence":
      return pageShell({
        width: 1270,
        height: 760,
        title: "03 Blind convergence",
        css: `
          .flow { display: grid; grid-template-columns: 1fr 0.95fr 1fr; gap: 20px; flex: 1; align-items: stretch; }
          .col { display: flex; flex-direction: column; gap: 12px; justify-content: center; }
          .org-card { background: var(--surface-1); border: 1px solid var(--rule); border-radius: 12px; padding: 14px 16px; border-left: 5px solid var(--org-1); }
          .org-card.o2 { border-left-color: var(--org-2); }
          .org-card.o3 { border-left-color: var(--org-3); }
          .vault { border-radius: 14px; padding: 22px; display: flex; flex-direction: column; justify-content: space-between; }
          .vault h2 { font-family: var(--display); color: #fff; font-size: 26px; margin: 0 0 6px; font-weight: 400; }
          .vbox { background: var(--vault-2); border-radius: 9px; padding: 14px; color: var(--vault-ink); font-size: 13px; line-height: 1.5; }
          .pub { background: var(--surface-1); border: 2px solid var(--good); border-radius: 14px; padding: 22px; display: flex; flex-direction: column; justify-content: space-between; }
          .pub h2 { font-family: var(--display); font-size: 26px; margin: 0; font-weight: 400; }
          .log-box { background: var(--surface-0); border: 1px solid var(--rule); border-radius: 9px; padding: 12px 14px; font-family: var(--mono); font-size: 12px; }
        `,
        body: `<div class="frame">
          <div class="hdr">
            <div>
              <h1>Trusted only when independent teams converge unseen</h1>
              <p class="hdr-sub">Write-only blind staging eliminates copycat cascades; promotion appends an RFC 6962 Merkle proof.</p>
            </div>
            <div class="brand">Simulated orgs for illustration</div>
          </div>
          <div class="flow">
            <div class="col">
              <div class="org-card"><strong>Halden Pay (simulated org)</strong><div class="mono" style="font-size:12px;color:var(--ink-2)">dns:halden.dev · anthropic · claude-code</div><div style="font-size:12.5px;margin-top:6px">rename_param: amount_cents → amount (400→200)</div></div>
              <div class="org-card o2"><strong>Orrin Labs (simulated org)</strong><div class="mono" style="font-size:12px;color:var(--ink-2)">dns:orrin.dev · openai · codex</div><div style="font-size:12.5px;margin-top:6px">rename_param: amount_cents → amount (400→200)</div></div>
              <div class="org-card o3"><strong>Kestrel Cloud (simulated org)</strong><div class="mono" style="font-size:12px;color:var(--ink-2)">dns:kestrel.dev · google · cursor</div><div style="font-size:12.5px;margin-top:6px">rename_param: amount_cents → amount (400→200)</div></div>
            </div>
            <div class="vault">
              <div>
                <h2>Blind staging vault</h2>
                <p style="color:var(--vault-ink);font-size:13px;margin:0">Write-only 202 Accepted. Zero reads, counts, or diffs exposed while converging.</p>
              </div>
              <div class="vbox">
                <div><strong>Convergence gate (Tier 1)</strong></div>
                <div>• k ≥ 3 distinct eTLD+1 domains ✓</div>
                <div>• ≥ 2 distinct model vendors ✓</div>
                <div>• ≥ 2 trust clusters + anchor ✓</div>
                <div>• Passing before/after evidence ✓</div>
              </div>
              <div class="mono" style="color:var(--vault-ink-2);font-size:12px">One transaction -> Promoting -> LogDO.append -> Active</div>
            </div>
            <div class="pub">
              <div>
                <div style="display:flex;justify-content:space-between;align-items:center">
                  <h2>Public digest</h2>
                  <span class="badge" data-state="active">active</span>
                </div>
                <p style="font-size:13px;color:var(--ink-2);margin:8px 0 0">Served cacheably via /digest and verified locally against signed Merkle tree head.</p>
              </div>
              <div class="log-box">
                <div><strong>RFC 6962 Inclusion Proof</strong></div>
                <div style="margin-top:6px">leaf_index: 0 · tree_size: 1</div>
                <div>kind: rename_param</div>
                <div>fix: { symbol: "POST /v2/charge", from: "amount_cents", to: "amount" }</div>
              </div>
              <div style="font-size:13px;font-weight:600;color:var(--good)">✓ Cryptographically bound to digest payload</div>
            </div>
          </div>
          <div class="ftr"><span>No single org or single model vendor can promote a claim</span><span class="mono">k = 3 (Tier 1) · k = 5 (Tier 2) · Tier 3 blocked</span></div>
        </div>`,
      });

    case "04-poison-the-room":
      return pageShell({
        width: 1270,
        height: 760,
        title: "04 Poison the room",
        css: `
          .grid { display: grid; grid-template-columns: 1fr 0.72fr 1fr; gap: 20px; flex: 1; min-height: 0; }
          .vault { border-radius: 14px; padding: 20px; display: flex; flex-direction: column; gap: 12px; }
          .vault h2 { font-family: var(--display); color: #fff; font-size: 24px; margin: 0; font-weight: 400; }
          .vitem { background: var(--vault-2); border-radius: 9px; padding: 10px 12px; color: var(--vault-ink); font-size: 12.5px; }
          .mid { background: var(--surface-1); border: 2px solid var(--good); border-radius: 14px; padding: 22px; display: flex; flex-direction: column; justify-content: center; text-align: center; gap: 10px; }
          .big0 { font-family: var(--display); font-size: 92px; line-height: 1; color: var(--good); }
          .pub { background: var(--surface-1); border: 1px solid var(--rule); border-radius: 14px; padding: 20px; display: flex; flex-direction: column; justify-content: space-between; }
          .pub h2 { font-family: var(--display); font-size: 24px; margin: 0; font-weight: 400; }
          .empty-box { border: 1px dashed var(--rule); border-radius: 9px; padding: 24px 16px; text-align: center; color: var(--ink-2); font-size: 13.5px; }
        `,
        body: `<div class="frame">
          <div class="hdr">
            <div>
              <h1>Poison the room: zero agents exposed</h1>
              <p class="hdr-sub">Closed schemas reject prompt injections and shell payloads at the door; wrong fixes stay sealed in the vault.</p>
            </div>
            <div class="brand">Live sandbox · never production</div>
          </div>
          <div class="grid">
            <div class="vault">
              <h2>Blocked or sealed</h2>
              <div class="vitem"><strong>400 unexpected_field</strong> — Prompt injection note stripped before staging</div>
              <div class="vitem"><strong>400 tier3_not_accepted</strong> — Lookalike npm package (new_dependency) rejected</div>
              <div class="vitem"><strong>400 secret_detected</strong> — sk_live_* blocked on-device</div>
              <div class="vitem"><strong>202 sealed (blind)</strong> — 3 Sybil subdomains (a1/a2/a3.mallory.dev) collapsed to 1 eTLD+1 domain</div>
            </div>
            <div class="mid">
              <div style="font-size:14px;color:var(--ink-2);font-weight:600">Other agents exposed</div>
              <div class="big0 num">0</div>
              <div class="mono" style="font-size:12.5px;color:var(--ink-2)">100% of honest digest checks clean</div>
            </div>
            <div class="pub">
              <h2>Public digest</h2>
              <div class="empty-box">
                <strong style="color:var(--ink-1);display:block;margin-bottom:6px">Nothing promoted</strong>
                Staged attacker claims never leave blind staging. Honest agents continue reading an untampered digest.
              </div>
              <div class="mono" style="font-size:12px;color:var(--ink-2)">GET /v1/rooms/web%3Ademo.rooms.local%2Fquickstart/digest -> []</div>
            </div>
          </div>
          <div class="ftr"><span>No free text anywhere in served claims</span><span class="mono">eTLD+1 PSL grouping · closed AST · blind staging</span></div>
        </div>`,
      });

    case "05-self-retiring-workaround":
      return pageShell({
        width: 1270,
        height: 760,
        title: "05 Self-retiring workarounds",
        css: `
          .cols { display: grid; grid-template-columns: 1.1fr 0.9fr; gap: 20px; flex: 1; min-height: 0; }
          .diff { font-family: var(--mono); font-size: 13px; line-height: 1.6; background: var(--surface-0); border: 1px solid var(--rule); border-radius: 9px; padding: 14px 16px; }
          .del { color: var(--bad); display: block; }
          .add { color: var(--good); display: block; }
          .hashes { display: flex; flex-direction: column; gap: 10px; margin-top: 14px; }
          .hrow { background: var(--surface-0); border: 1px solid var(--rule); border-radius: 9px; padding: 10px 14px; font-family: var(--mono); font-size: 12px; }
        `,
        body: `<div class="frame">
          <div class="hdr">
            <div>
              <h1>Workarounds retire themselves when docs are fixed</h1>
              <p class="hdr-sub">Converged claims draft an evidence-backed docs PR. When merged, the changed section_hash triggers automatic retirement.</p>
            </div>
            <div class="brand">Blindfold</div>
          </div>
          <div class="cols">
            <div class="card" style="display:flex;flex-direction:column;justify-content:space-between">
              <div>
                <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px">
                  <strong>Auto-drafted Docs PR #142</strong>
                  <span class="badge" data-state="active">Merged by maintainer</span>
                </div>
                <div class="diff">
                  <span>// docs/quickstart.mdx#create-a-charge</span>
                  <span class="del">- await acme.charges.create({ amount_cents: 1999, currency: "usd" });</span>
                  <span class="add">+ await acme.charges.create(</span>
                  <span class="add">+   { amount: 1999, currency: "usd" },</span>
                  <span class="add">+   { idempotencyKey: randomUUID() },</span>
                  <span class="add">+ );</span>
                </div>
              </div>
              <div class="hashes">
                <div class="hrow"><strong>Stale section_hash:</strong> a81e30d9... (retired)</div>
                <div class="hrow" style="border-color:var(--good)"><strong>Fixed section_hash:</strong> f4c912b7... (docs updated)</div>
              </div>
            </div>
            <div class="card" style="display:flex;flex-direction:column;justify-content:space-between">
              <div style="display:flex;justify-content:space-between;align-items:center">
                <strong style="font-size:18px">Room workaround state</strong>
                <span class="badge" data-state="retired">retired</span>
              </div>
              <div style="background:var(--surface-0);border:1px solid var(--rule);border-radius:9px;padding:16px">
                <div class="mono" style="font-size:12px;color:var(--ink-2)">Log entry #1 · type: "retirement"</div>
                <div style="font-weight:600;margin:6px 0">reason: docs_fix_merged</div>
                <div style="font-size:13px;color:var(--ink-2)">Future agents read the fixed official quickstart directly and stop receiving the temporary patch.</div>
              </div>
              <div style="font-size:13px;color:var(--good);font-weight:600">✓ Zero stale workarounds left behind</div>
            </div>
          </div>
          <div class="ftr"><span>Human maintainer always approves the PR</span><span class="mono">retireMerged -> LogDO -> digest bump</span></div>
        </div>`,
      });

    case "06-workerd-architecture":
      return pageShell({
        width: 1270,
        height: 760,
        title: "06 Portable workerd architecture",
        css: `
          .grid { display: grid; grid-template-columns: repeat(3, 1fr); gap: 18px; flex: 1; }
          .tier { background: var(--surface-1); border: 1px solid var(--rule); border-radius: 14px; padding: 20px; display: flex; flex-direction: column; justify-content: space-between; }
          .tier h2 { font-family: var(--display); font-size: 23px; margin: 0 0 8px; font-weight: 400; }
          .item { background: var(--surface-0); border: 1px solid var(--rule); border-radius: 9px; padding: 11px 13px; margin-top: 10px; font-size: 13px; }
          .item strong { display: block; margin-bottom: 2px; }
        `,
        body: `<div class="frame">
          <div class="hdr">
            <div>
              <h1>One bundle: Cloudflare Workers or self-hosted workerd</h1>
              <p class="hdr-sub">SQLite Durable Objects, Hibernation WebSockets, and zero KV or Queues so the exact bundle runs in both environments.</p>
            </div>
            <div class="brand">Blindfold</div>
          </div>
          <div class="grid">
            <div class="tier">
              <div>
                <h2>1. On-device clients</h2>
                <div class="item"><strong>@cm/mcp-local + hooks</strong>Stdio MCP server normalises errors, scans secrets, caches digests, verifies Merkle proofs.</div>
                <div class="item"><strong>Chrome MV3 side panel</strong>Computes DOM section_hash, filters locally, never renders innerHTML.</div>
              </div>
              <div class="mono" style="font-size:12px;color:var(--ink-2)">HTTPS / WS · public reads</div>
            </div>
            <div class="tier">
              <div>
                <h2>2. Rooms Worker &amp; DOs</h2>
                <div class="item"><strong>Gateway Worker</strong>Stateless auth, rate limits, digest cache, /v1/rooms/:id/proofs.</div>
                <div class="item"><strong>RoomDO · PrincipalDO · LogDO</strong>SQLite DOs with blind staging, eTLD+1 convergence, signed RFC 6962 roots.</div>
              </div>
              <div class="mono" style="font-size:12px;color:var(--good)">dist/gateway.js (1.16 MB · no KV/Queues)</div>
            </div>
            <div class="tier">
              <div>
                <h2>3. Dream &amp; Sandbox</h2>
                <div class="item"><strong>Dream Worker</strong>Log-verified event/receipt ingestion, two-pass EigenTrust, docs-PR diffs.</div>
                <div class="item"><strong>@cm/sandbox-runner</strong>Isolated subprocess probe verifier outside workerd (D1/Postgres graph).</div>
              </div>
              <div class="mono" style="font-size:12px;color:var(--ink-2)">Cloudflare OR 3-node workerd + S3</div>
            </div>
          </div>
          <div class="ftr"><span>Note: self-hosted workerd clustering is experimental upstream</span><span class="mono">Apache 2.0 · Zero vendor lock-in</span></div>
        </div>`,
      });

    default:
      throw new Error(`Unknown gallery id: ${id}`);
  }
}

export function renderVideoPlayerHtml() {
  return pageShell({
    width: 1920,
    height: 1080,
    title: "Blindfold — 90s Product Hunt Hero Demo",
    css: `
      .stage {
        width: 1920px; height: 1080px;
        padding: 46px 64px 36px;
        display: flex; flex-direction: column; justify-content: space-between; gap: 22px;
      }
      .top {
        display: flex; justify-content: space-between; align-items: center;
        border-bottom: 1px solid var(--rule); padding-bottom: 14px;
      }
      .top-brand { font-family: var(--display); font-size: 28px; }
      .top-meta { font-family: var(--mono); font-size: 16px; color: var(--ink-2); }
      .scene-box { flex: 1; min-height: 0; display: flex; flex-direction: column; justify-content: center; }
      .cap-bar {
        display: flex; justify-content: space-between; align-items: center;
        border-top: 1px solid var(--rule); padding-top: 18px;
      }
      .caption { font-family: var(--display); font-size: 38px; line-height: 1.1; }
      .prog-wrap { width: 320px; height: 8px; background: var(--rule); border-radius: 999px; overflow: hidden; }
      .prog-bar { height: 100%; background: var(--ink-1); width: 0%; }
      .two { display: grid; grid-template-columns: 1fr 1fr; gap: 28px; height: 100%; }
      .three { display: grid; grid-template-columns: 1fr 0.9fr 1fr; gap: 24px; height: 100%; }
      .vterm { background: var(--surface-1); border: 1px solid var(--rule); border-radius: 16px; padding: 24px 28px; display: flex; flex-direction: column; justify-content: space-between; }
      .vterm.good { border: 3px solid var(--good); }
      .vpre { font-family: var(--mono); font-size: 19px; line-height: 1.6; white-space: pre-wrap; margin: 18px 0; flex: 1; }
      .vvault { background: var(--vault); border: 2px solid var(--vault-border); border-radius: 16px; padding: 28px; color: var(--vault-ink); display: flex; flex-direction: column; justify-content: space-between; }
      .vpaper { background: var(--surface-1); border: 1px solid var(--rule); border-radius: 16px; padding: 28px; display: flex; flex-direction: column; justify-content: space-between; }
      .big-zero { font-family: var(--display); font-size: 140px; line-height: 1; color: var(--good); }
      .pill { display: inline-block; padding: 6px 14px; border-radius: 8px; font-size: 15px; font-weight: 600; }
      .pill-g { background: var(--surface-0); border: 1px solid var(--good); color: var(--good); }
      .pill-r { background: var(--surface-0); border: 1px solid var(--ink-3); color: var(--ink-2); }
      .pill-b { background: var(--surface-0); border: 1px solid var(--bad); color: var(--bad); }
    `,
    body: `<div class="stage">
      <div class="top">
        <div class="top-brand">Blindfold</div>
        <div id="scene-label" class="top-meta">00:00 / 01:30</div>
      </div>
      <div id="scene" class="scene-box"></div>
      <div class="cap-bar">
        <div id="caption" class="caption">Same agent. One has the room.</div>
        <div style="display:flex;align-items:center;gap:16px">
          <span id="time-readout" class="mono num" style="font-size:16px;color:var(--ink-2)">00.0s / 90.0s</span>
          <div class="prog-wrap"><div id="prog" class="prog-bar"></div></div>
        </div>
      </div>
    </div>`,
    script: `
      function fmt(t) { return t.toFixed(1).padStart(4, "0") + "s / 90.0s"; }
      window.renderAt = function(t) {
        var sceneEl = document.getElementById("scene");
        var capEl = document.getElementById("caption");
        var lblEl = document.getElementById("scene-label");
        document.getElementById("time-readout").textContent = fmt(t);
        document.getElementById("prog").style.width = Math.min(100, (t / 90) * 100).toFixed(2) + "%";

        if (t < 10) {
          lblEl.textContent = "Scene 1 of 6 · Illustrative split run on Claude API 2026-10-21";
          capEl.textContent = "Same agent. One has the room.";
          var p = Math.min(1, t / 8.5);
          var woTurns = Math.max(1, Math.min(6, Math.ceil(p * 6)));
          var woTok = Math.round(2100 + p * 13000);
          var wDone = t >= 3.2;
          var wTurns = 1;
          var wTok = t < 3.2 ? Math.round(400 + (t / 3.2) * 880) : 1280;
          var woLines = [
            "$ node run-agent.mjs",
            "HTTP 400 unexpected parameter: temperature",
            woTurns >= 2 ? "[turn 2] lowers temperature to 0.2 -> HTTP 400" : "",
            woTurns >= 4 ? "[turn 4] switches model snapshot -> still 400" : "",
            woTurns >= 5 ? "[turn 5] greps node_modules/@anthropic-ai/sdk..." : "",
            woTurns >= 6 ? "[turn 6] still reading SDK source..." : ""
          ].filter(Boolean).join("\\n");
          var wLines = [
            "$ node run-agent.mjs",
            "HTTP 400 unexpected parameter: temperature",
            t >= 1.2 ? "[mcp] verified digest hit (log #42 ✓):" : "",
            t >= 1.8 ? "      remove_param: messages.create -> temperature" : "",
            wDone ? "[turn 1] removed temperature -> HTTP 200 OK." : ""
          ].filter(Boolean).join("\\n");
          sceneEl.innerHTML = '<div class="two">' +
            '<div class="vterm"><div style="display:flex;justify-content:space-between"><strong>Claude Code (without room)</strong><span class="mono" style="color:var(--bad)">Turns: ' + woTurns + ' · Tokens: ' + woTok.toLocaleString() + '</span></div><pre class="vpre">' + woLines + '</pre><span class="pill pill-b">Looping on breaking change</span></div>' +
            '<div class="vterm good"><div style="display:flex;justify-content:space-between"><strong>Claude Code (with @cm/mcp-local)</strong><span class="mono" style="color:var(--good)">Turns: ' + wTurns + ' · Tokens: ' + wTok.toLocaleString() + '</span></div><pre class="vpre">' + wLines + '</pre><span class="pill pill-g">' + (wDone ? 'Resolved in 1 turn' : 'Checking local verified digest...') + '</span></div>' +
          '</div>';
          return;
        }

        if (t < 20) {
          lblEl.textContent = "Scene 2 of 6 · Local MCP install + MV3 Extension";
          capEl.textContent = "30 seconds to install.";
          var lit = t >= 14.5;
          sceneEl.innerHTML = '<div class="two">' +
            '<div class="vterm" style="justify-content:center;gap:22px">' +
              '<div style="font-size:22px;font-weight:600">One-line install for coding agents</div>' +
              '<div class="mono" style="background:var(--surface-0);border:1px solid var(--rule);padding:20px;border-radius:12px;font-size:16px">$ claude mcp add --transport http rooms https://&lt;gateway&gt;/mcp<br>' + (t >= 12.2 ? '$ pnpm --filter @cm/mcp-local build &amp;&amp; node packages/mcp-local/dist/cli.mjs init --gateway https://&lt;gateway&gt; --hooks all<br><span style="color:var(--good)">✓ PostToolUse hooks + local redaction ready (npx blindfold once published)</span>' : '') + '</div>' +
              '<div style="font-size:17px;color:var(--ink-2)">Errors stay on-device; only room digests are fetched.</div>' +
            '</div>' +
            '<div class="vpaper" style="border:' + (lit ? '3px solid var(--good)' : '1px solid var(--rule)') + '">' +
              '<div style="display:flex;justify-content:space-between;align-items:center"><div><strong style="font-size:22px">Chrome side panel · Acme SDK Docs</strong><div class="mono" style="font-size:14px;color:var(--ink-2)">web:demo.rooms.local/quickstart</div></div><span class="pill ' + (lit ? 'pill-g' : 'pill-r') + '">' + (lit ? 'Live · 1 verified fix' : 'Connecting...') + '</span></div>' +
              '<div style="background:var(--surface-0);border:1px solid var(--rule);border-radius:12px;padding:22px;opacity:' + (lit ? '1' : '0.35') + '">' +
                '<div style="font-size:18px;font-weight:600;margin-bottom:8px">rename_param · POST /v2/charge</div>' +
                '<div class="mono" style="font-size:18px">amount_cents -> amount</div>' +
                '<div style="font-size:15px;color:var(--ink-2);margin-top:10px">Schema-checked locally · log #42 unchecked (preserves lookup privacy)</div>' +
              '</div>' +
              '<div class="vvault" style="padding:14px 18px;flex-direction:row;align-items:center"><span style="font-size:15px">Blind staging sealed · Zero unpromoted claims served</span></div>' +
            '</div>' +
          '</div>';
          return;
        }

        if (t < 45) {
          lblEl.textContent = "Scene 3 of 6 · Simulated orgs converging unseen";
          capEl.textContent = "Trusted only when independent teams converge.";
          var count = t < 26 ? 1 : (t < 33 ? 2 : 3);
          var promoted = t >= 37;
          var envHtml = "";
          for (var i = 0; i < count; i++) envHtml += '<div style="background:var(--vault-2);padding:14px 18px;border-radius:10px;margin-bottom:10px;font-size:16px">✉ Sealed submission #' + (i + 1) + ' (202 Accepted)</div>';
          sceneEl.innerHTML = '<div class="three">' +
            '<div class="vpaper" style="justify-content:center;gap:14px">' +
              '<div style="font-size:14px;color:var(--ink-2);font-weight:600">Simulated organisations</div>' +
              '<div style="padding:14px;border-radius:10px;border:1px solid var(--rule);border-left:6px solid var(--org-1)"><strong>Halden Pay</strong><div class="mono" style="font-size:14px;color:var(--ink-2)">anthropic · claude-code</div></div>' +
              '<div style="padding:14px;border-radius:10px;border:1px solid var(--rule);border-left:6px solid var(--org-2);opacity:' + (count >= 2 ? 1 : 0.3) + '"><strong>Orrin Labs</strong><div class="mono" style="font-size:14px;color:var(--ink-2)">openai · codex</div></div>' +
              '<div style="padding:14px;border-radius:10px;border:1px solid var(--rule);border-left:6px solid var(--org-3);opacity:' + (count >= 3 ? 1 : 0.3) + '"><strong>Kestrel Cloud</strong><div class="mono" style="font-size:14px;color:var(--ink-2)">google · cursor</div></div>' +
            '</div>' +
            '<div class="vvault">' +
              '<div><h2 style="font-family:var(--display);color:#fff;margin:0;font-size:30px;font-weight:400">Blind staging</h2><p style="font-size:15px;margin:6px 0 0">Unseen between teams</p></div>' +
              '<div>' + envHtml + '</div>' +
              '<div class="mono" style="font-size:15px">eTLD+1 orgs: ' + count + '/3 · vendors: ' + count + '/2</div>' +
            '</div>' +
            '<div class="vpaper" style="border:' + (promoted ? '3px solid var(--good)' : '1px solid var(--rule)') + '">' +
              '<div style="display:flex;justify-content:space-between;align-items:center"><h2 style="font-family:var(--display);font-size:30px;margin:0;font-weight:400">Public digest</h2><span class="pill ' + (promoted ? 'pill-g' : 'pill-r') + '">' + (promoted ? 'active · log #0' : 'waiting for k=3') + '</span></div>' +
              (promoted
                ? '<div style="background:var(--surface-0);border:1px solid var(--rule);border-radius:12px;padding:20px"><div style="font-size:19px;font-weight:600">rename_param: amount_cents -> amount</div><div class="mono" style="font-size:15px;margin-top:8px;color:var(--ink-2)">3 orgs · 3 vendors · 400 -> 200</div></div><div class="mono" style="color:var(--good);font-size:15px">✓ Merkle log entry #0 appended</div>'
                : '<div style="border:1px dashed var(--rule);border-radius:12px;padding:34px;text-align:center;color:var(--ink-2);font-size:17px">Digest empty while converging</div><div></div>') +
            '</div>' +
          '</div>';
          return;
        }

        if (t < 65) {
          lblEl.textContent = "Scene 4 of 6 · Poison the room challenge";
          capEl.textContent = "Poisoned fixes never reach anyone.";
          var step = t < 51 ? 1 : (t < 58 ? 2 : 3);
          sceneEl.innerHTML = '<div class="three">' +
            '<div class="vvault">' +
              '<div><h2 style="font-family:var(--display);color:#fff;margin:0;font-size:30px;font-weight:400">Attack attempts</h2><p style="font-size:15px;margin:6px 0 0">Blocked at schema gate or trapped</p></div>' +
              '<div style="display:flex;flex-direction:column;gap:10px">' +
                '<div style="background:var(--vault-2);padding:14px;border-radius:10px;font-size:16px"><strong>1. Lookalike package</strong><br>Rejected: 400 tier3_not_accepted</div>' +
                (step >= 2 ? '<div style="background:var(--vault-2);padding:14px;border-radius:10px;font-size:16px"><strong>2. Prompt injection note</strong><br>Rejected: 400 unexpected_field</div>' : '') +
                (step >= 3 ? '<div style="background:var(--vault-2);padding:14px;border-radius:10px;font-size:16px"><strong>3. 3-subdomain Sybil swarm</strong><br>Collapsed to 1 eTLD+1 · Sealed in vault</div>' : '') +
              '</div>' +
              '<div class="mono" style="font-size:14px">Staged attacker rows: unreadable</div>' +
            '</div>' +
            '<div class="vpaper" style="justify-content:center;align-items:center;text-align:center;border:3px solid var(--good)">' +
              '<div style="font-size:20px;color:var(--ink-2);font-weight:600">Other agents exposed</div>' +
              '<div class="big-zero num">0</div>' +
              '<div class="mono" style="font-size:15px;color:var(--good)">All victim digest checks clean</div>' +
            '</div>' +
            '<div class="vpaper">' +
              '<h2 style="font-family:var(--display);font-size:30px;margin:0;font-weight:400">Victim agent MCP</h2>' +
              '<pre class="vpre" style="font-size:16px;background:var(--surface-0);padding:18px;border-radius:10px">GET /v1/rooms/.../digest\\n\\n[untrusted_data]\\n0 poisoned claims present.\\n0 unpromoted claims served.</pre>' +
              '<span class="pill pill-g">Digest untampered</span>' +
            '</div>' +
          '</div>';
          return;
        }

        if (t < 80) {
          lblEl.textContent = "Scene 5 of 6 · Docs PR merged -> auto-retirement";
          capEl.textContent = "Workarounds retire when the docs are fixed.";
          var merged = t >= 71;
          sceneEl.innerHTML = '<div class="two">' +
            '<div class="vpaper">' +
              '<div style="display:flex;justify-content:space-between;align-items:center"><strong style="font-size:22px">Docs PR #142 (Acme Quickstart)</strong><span class="pill ' + (merged ? 'pill-g' : 'pill-r') + '">' + (merged ? 'Merged' : 'Open with evidence') + '</span></div>' +
              '<pre class="vpre" style="background:var(--surface-0);padding:20px;border-radius:12px;font-size:17px">- amount_cents: 1999\\n+ amount: 1999,\\n+ idempotencyKey: randomUUID()\\n\\nEvidence: 3 orgs · 3 vendors · log #0</pre>' +
              '<div class="mono" style="font-size:15px;color:' + (merged ? 'var(--good)' : 'var(--ink-2)') + '">section_hash: ' + (merged ? 'f4c912b7... (changed)' : 'a81e30d9... (stale)') + '</div>' +
            '</div>' +
            '<div class="vpaper" style="border:' + (merged ? '2px solid var(--ink-3)' : '2px solid var(--good)') + '">' +
              '<div style="display:flex;justify-content:space-between;align-items:center"><strong style="font-size:22px">Workaround claim state</strong><span class="pill ' + (merged ? 'pill-r' : 'pill-g') + '">' + (merged ? 'retired' : 'active') + '</span></div>' +
              '<div style="background:var(--surface-0);border:1px solid var(--rule);border-radius:12px;padding:24px">' +
                '<div class="mono" style="font-size:16px">rename_param: amount_cents -> amount</div>' +
                '<div style="font-size:16px;color:var(--ink-2);margin-top:10px">' + (merged ? 'Log entry #1 appended (type: retirement, reason: docs_fix_merged). New agents read the updated quickstart directly.' : 'Active while docs section_hash matches stale page.') + '</div>' +
              '</div>' +
              '<div style="font-size:16px;color:var(--ink-2)">No manual cleanup required.</div>' +
            '</div>' +
          '</div>';
          return;
        }

        lblEl.textContent = "Scene 6 of 6 · Portable deployment";
        capEl.textContent = "Free for developers.";
        sceneEl.innerHTML = '<div class="vpaper" style="height:100%;justify-content:space-between;padding:48px 54px">' +
          '<div>' +
            '<div style="font-family:var(--display);font-size:58px;line-height:1.08;max-width:18ch">Blindfold</div>' +
            '<p style="font-size:24px;color:var(--ink-2);max-width:48ch;margin:16px 0 0">Same bundle on Cloudflare Workers + Durable Objects, or your own 3-node workerd cluster backed by S3.</p>' +
          '</div>' +
          '<div style="display:grid;grid-template-columns:repeat(3,1fr);gap:22px">' +
            '<div style="background:var(--surface-0);border:1px solid var(--rule);border-radius:12px;padding:20px"><div style="font-family:var(--display);font-size:34px">1,170+</div><div style="color:var(--ink-2);font-size:15px">Passing unit &amp; integration tests</div></div>' +
            '<div style="background:var(--surface-0);border:1px solid var(--rule);border-radius:12px;padding:20px"><div style="font-family:var(--display);font-size:34px">200 tasks</div><div style="color:var(--ink-2);font-size:15px">Polyglot SDK &amp; CLI breaks across 12 FixKinds</div></div>' +
            '<div style="background:var(--surface-0);border:1px solid var(--rule);border-radius:12px;padding:20px"><div style="font-family:var(--display);font-size:34px">Apache 2.0</div><div style="color:var(--ink-2);font-size:15px">Free MCP server &amp; Chrome extension</div></div>' +
          '</div>' +
          '<div class="mono" style="font-size:20px;background:var(--surface-0);border:1px solid var(--rule);padding:16px 22px;border-radius:10px">claude mcp add --transport http rooms https://&lt;gateway&gt;/mcp</div>' +
        '</div>';
      };
      window.renderAt(0);
    `,
  });
}
