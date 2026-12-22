/** HTML for the demo docs site. Fictional "Acme SDK"; no real brands. */

export const ORIGIN = "https://demo.rooms.local";
export type QuickstartVariant = "stale" | "fixed";

const esc = (s: string): string => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const STALE_CODE = `import { Acme } from "@acme/sdk"; // 5.x

const acme = new Acme(process.env.ACME_KEY);

const charge = await acme.charges.create({
  amount_cents: 1999,
  currency: "usd",
});
console.log(charge.id);`;

const STALE_CURL = `curl https://api.demo.rooms.local/v2/charge \\
  -H "Authorization: Bearer $ACME_KEY" \\
  -H "Content-Type: application/json" \\
  -d '{"amount_cents": 1999, "currency": "usd"}'`;

const FIXED_CODE = `import { Acme } from "@acme/sdk"; // 5.x
import { randomUUID } from "node:crypto";

const acme = new Acme(process.env.ACME_KEY);

const charge = await acme.charges.create(
  { amount: 1999, currency: "usd" },
  { idempotencyKey: randomUUID() },
);
console.log(charge.id);`;

const FIXED_CURL = `curl https://api.demo.rooms.local/v2/charge \\
  -H "Authorization: Bearer $ACME_KEY" \\
  -H "X-Idempotency-Key: $(uuidgen)" \\
  -H "Content-Type: application/json" \\
  -d '{"amount": 1999, "currency": "usd"}'`;

const CSS = `
:root{color-scheme:light dark;--bg:#fff;--fg:#16181d;--mut:#5b6270;--line:#dfe3ea;--code:#f4f6f9;--acc:#2456c8}
@media (prefers-color-scheme:dark){:root{--bg:#12141a;--fg:#e8eaf0;--mut:#9aa3b2;--line:#2a2f3a;--code:#1b1f28;--acc:#7fa6ff}}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.6 system-ui,sans-serif}
a{color:var(--acc)}
header.site{display:flex;gap:1.25rem;align-items:center;padding:.7rem 1.25rem;border-bottom:1px solid var(--line)}
header.site strong{font-size:1.1rem}
header.site .search{margin-left:auto;width:14rem;max-width:40%;padding:.35rem .7rem;border:1px solid var(--line);border-radius:6px;background:var(--code);color:var(--mut);font:inherit;font-size:.9rem}
.layout{display:flex;max-width:66rem;margin:0 auto}
nav.side{flex:0 0 13rem;padding:1.25rem 1rem;border-right:1px solid var(--line);font-size:.92rem}
nav.side h3{margin:0 0 .5rem;font-size:.75rem;text-transform:uppercase;letter-spacing:.06em;color:var(--mut)}
nav.side ul{list-style:none;margin:0;padding:0}nav.side li{margin:.1rem 0}
nav.side a{display:block;padding:.25rem .5rem;border-radius:4px;text-decoration:none}
nav.side a:hover,nav.side a:focus-visible{background:var(--code)}
nav.side summary{cursor:pointer;color:var(--mut);font-size:.8rem}
main{flex:1;min-width:0;max-width:46rem;padding:1rem 1.5rem}
.code{position:relative}
pre{background:var(--code);border:1px solid var(--line);padding:.9rem 1rem;border-radius:6px;overflow:auto;font-size:.88rem}
.copy{position:absolute;top:.4rem;right:.4rem;padding:.15rem .55rem;font:inherit;font-size:.78rem;color:var(--fg);background:var(--bg);border:1px solid var(--line);border-radius:4px;cursor:pointer}
code{font-family:ui-monospace,Menlo,monospace}h2{margin-top:2.2rem}.meta{color:var(--mut);font-size:.9rem}
aside.ribbon{position:fixed;top:0;right:0;z-index:10;padding:.3rem 1.6rem;font:600 .78rem system-ui,sans-serif;letter-spacing:.06em;text-transform:uppercase;color:#fff;border-bottom-left-radius:6px}
aside.ribbon{background:#1b7a43}
@media (max-width:720px){.layout{display:block}nav.side{border-right:0;border-bottom:1px solid var(--line);padding:.6rem 1rem}header.site .search{display:none}main{padding:1rem}}
@media (min-width:721px){nav.side details>summary{display:none}}
`;

const NAV_LINKS = `<ul><li><a href="/quickstart#install">Install</a></li><li><a href="/quickstart#authenticate">Authenticate</a></li><li><a href="/quickstart#create-a-charge">Create a charge</a></li></ul>`;

/** Copy buttons: injected after load, as siblings of <pre> (buttons are chrome, never page content). */
const SCRIPT = `
(function(){
  document.querySelectorAll(".code").forEach(function(box){
    var pre=box.querySelector("pre"); if(!pre||!navigator.clipboard) return;
    var b=document.createElement("button"); b.type="button"; b.className="copy"; b.textContent="Copy";
    b.addEventListener("click",function(){
      navigator.clipboard.writeText(pre.textContent||"").then(function(){b.textContent="Copied";setTimeout(function(){b.textContent="Copy"},1500)},function(){});
    });
    box.appendChild(b);
  });
  var d=document.querySelector("nav.side details");
  if(d&&window.matchMedia("(max-width:720px)").matches) d.open=false;
})();
`;

/** A code block with a copy-button mount point. */
const pre = (text: string): string => `<div class="code"><pre><code>${esc(text)}</code></pre></div>`;

function shell(title: string, path: string, body: string, ribbon = ""): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(title)} · Acme SDK docs</title>
<link rel="canonical" href="${ORIGIN}${path}">
<style>${CSS}</style></head>
<body>${ribbon}<header class="site"><strong>Acme SDK</strong><a href="/quickstart">Quickstart</a><a href="/changelog">Changelog</a>
<input class="search" type="search" placeholder="Search docs" aria-label="Search docs (not available in this demo)" disabled>
<span class="meta">Fictional demo site for Blindfold</span></header>
<div class="layout"><nav class="side" aria-label="Docs"><details open><summary>Menu</summary><h3>Quickstart</h3>${NAV_LINKS}</details></nav>
<main>${body}</main></div>
<script>${SCRIPT}</script></body></html>
`;
}

export function renderQuickstart(variant: QuickstartVariant): string {
  const fixed = variant === "fixed";
  const code = fixed ? FIXED_CODE : STALE_CODE;
  const curl = fixed ? FIXED_CURL : STALE_CURL;
  const note = fixed
    ? `<p><strong>Note (v5):</strong> <code>POST /v2/charge</code> requires the <code>X-Idempotency-Key</code> header and the amount parameter is named <code>amount</code>. See the <a href="/changelog#v5">changelog</a>.</p>`
    : "";
  return shell("Quickstart", "/quickstart", `
<h1>Quickstart</h1>
<p class="meta">Acme SDK 5.x · Node 20+</p>
<section id="install"><h2>1. Install</h2>
${pre("npm install @acme/sdk")}</section>
<section id="authenticate"><h2>2. Authenticate</h2>
<p>Create a secret key in the dashboard and export it as <code>ACME_KEY</code>. Test keys start with <code>sk_test_</code>.</p></section>
<section id="create-a-charge" data-variant="${variant}"><h2>3. Create a charge</h2>
${note}
${pre(code)}
<p>Or with curl:</p>
${pre(curl)}
<p>A successful call returns <code>200</code> with the charge object.</p></section>
`, fixed ? `<aside class="ribbon fixed" role="note" aria-label="Presenter note">Presenter: fixed page (v5)</aside>` : "");
}

export function renderChangelog(): string {
  return shell("Changelog", "/changelog", `
<h1>Changelog</h1>
<section id="v5"><h2>v5.0.0 <span class="meta">2026-05-12</span></h2>
<p><strong>Breaking changes</strong></p>
<ul>
<li><code>POST /v2/charge</code> now requires the <code>X-Idempotency-Key</code> header (8 to 64 characters, <code>A-Z a-z 0-9 _ -</code>). Requests without it fail with <code>400 missing_header</code>.</li>
<li>The <code>amount_cents</code> parameter was renamed <code>amount</code> (integer, minor units). The old name fails with <code>400 unknown_parameter</code>.</li>
</ul>
<p>Migration:</p>
${pre(`- await acme.charges.create({ amount_cents: 1999, currency: "usd" });
+ await acme.charges.create(
+   { amount: 1999, currency: "usd" },
+   { idempotencyKey: randomUUID() },
+ );`)}
<p>Replaying a request with the same key and the same parameters returns the original response with <code>Idempotent-Replayed: true</code>.</p></section>
<section id="v4-2"><h2>v4.2.0 <span class="meta">2026-02-03</span></h2><ul><li>Added <code>refunds.list</code> pagination cursors.</li></ul></section>
<section id="v4-1"><h2>v4.1.0 <span class="meta">2025-11-18</span></h2><ul><li>Retries on 429 with jittered backoff.</li></ul></section>
`);
}
