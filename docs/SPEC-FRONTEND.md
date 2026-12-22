# Frontend design: unfinished work

Status: draft, 2026-12-15. Scope: everything a person sees.
Backend work that is still open (REVIEW-3 R1 to R15) is out of scope here, except where a screen has to show it.

## 0. Where things stand

| Surface | Code | Design state |
|---|---|---|
| Room theater (`deploy/local-cluster/theater/`) | 532-line HTML, 669-line TS | **Designed.** It has its own visual language: Gloock display type, Hanken Grotesk UI type, Plex Mono, a mist and paper palette, a dark "vault" for blind staging, a cast colour per org, motion for staging, fusing and stamping. It is the reference for everything below. |
| Dashboard (`packages/dashboard`) | 24 lines of CSS, string views | **Functional only.** system-ui font, flat tables, stat tiles, hand-rolled SVG charts (accessible, direct labels). No visual identity. No room page charts. No empty or loading design beyond text. |
| Extension side panel and options (`packages/extension/static`) | 14 lines of CSS | **Bare.** Hard-coded GitHub-ish colours that ignore dark mode, no spacing system, the options page uses unstyled native buttons. |
| Demo docs site (`packages/demo-site`) | inline CSS in `pages.ts` | **Fine for purpose.** It is a fictional "Acme SDK" and should look like a generic docs site, *not* like Convergent Memory. It only needs small fixes. |

The product has one idea to communicate on every screen: **staged knowledge is sealed and never shown; only converged, logged claims are public.**
The theater shows this well with the vault and paper split. The other surfaces state it in grey footnote text.

## 1. Goals

1. One shared design system (tokens plus a few components) used by the dashboard, extension and theater, so the three read as one product.
2. Make the blind-staging guarantee *visible* by layout, not by footnote: a sealed region that shows only counts, next to a public region that shows claims with log proofs.
3. Every surface works in light and dark mode, at 360 px wide (panel) and up to 1440 px (dashboard), and with keyboard only.
4. No third-party requests at runtime. Fonts are self-hosted. The extension CSP and the privacy rule (SPEC §7) forbid Google Fonts.
5. Keep the security properties that exist today. These are hard constraints, and tests already cover them:
   - Dashboard views are pure `snapshot → string` functions, and every dynamic value goes through `escapeHtml`.
   - The extension panel renders only through `viewTree` / `mount`, with its tag and attribute allowlist. There is no `innerHTML`.
   - The operator token lives only in `sessionStorage` and is never put in a URL.

Non-goals: a framework migration (no React, no Tailwind), a marketing site, and changing what data is shown to whom.

## 2. Design system: `packages/ui-tokens` (new)

There is no runtime JS: CSS and font files only, copied into each build.

### 2.1 Tokens (`tokens.css`)

Lift the theater palette and give it semantic names. Then add a dark set; the theater has none today.

| Token | Light | Dark | Use |
|---|---|---|---|
| `--surface-0` | `#e6eaee` (mist) | `#11151b` | page background |
| `--surface-1` | `#f8fafb` (paper) | `#1a2029` | public record, cards |
| `--ink-1/2/3` | `#18222c / #4a5663 / #7d8894` | `#e8ecf1 / #a9b3bf / #76808c` | text tiers |
| `--rule` | `#c9d1d8` | `#2c3440` | hairlines |
| `--vault`, `--vault-2`, `--vault-ink` | `#262b50 / #323866 / #c9cdf0` | `#1c2040 / #272c55 / #c9cdf0` | sealed (staging) regions only |
| `--good`, `--bad`, `--warn` | `#2e7d5b / #b23a2b / #8a5a00` | `#5fd68d / #ff7b80 / #e6b450` | verdicts |
| `--org-1..5` | halden, orrin, kestrel, tamsin, mallory | lightened versions | per-org identity (theater, room page) |
| `--series-0..3` | the dashboard's current `--s0..s3` | same | charts only |

Rules:
- `--vault*` is reserved for "this is sealed". Nothing public may use it, and nothing sealed may use paper.
- State colour is always paired with a text label or icon, never colour alone.
- Every text and background pair must meet WCAG AA (4.5:1 for body, 3:1 for large text and chart marks). A token test checks the table above (see §6).

Type and spacing:
- `--display`: Gloock, used only for headings and big numbers. `--ui`: Hanken Grotesk 400/500/600/700. `--mono`: IBM Plex Mono 400/500 (claim ids, room ids, hashes).
- Self-host WOFF2 subsets (Latin) under `ui-tokens/fonts/`, about 120 KB in total. The system fallback stacks stay as they are in the theater.
- Type scale: 12 / 13 / 15 / 18 / 22 / 28 / 40. Spacing scale: 4 / 8 / 12 / 16 / 24 / 32.
- Radius: 4 (badges), 9 (rows), 14 (panels). Numbers always use `tabular-nums`.

### 2.2 Components (`components.css`)

These are class-based, so they work from string views and from `viewTree`:

- `.badge[data-state=active|contested|stale_reverify|retired]`: a pill with a label.
- `.stat` / `.stat--big`: a number in display type, a label in ui type, an optional sub-line. Replaces the dashboard `.stat` and the theater `.fact`.
- `.claim-card`: state badge, kind, summary (mono), meta line ("3 orgs · 2 vendors · v5.0–5.2"), and log links. Shared by the panel and the dashboard room page.
- `.vault`: a dark sealed panel. It may contain only counts and the envelope glyph, never text from a claim.
- `.seal`: a round stamp that marks a promoted claim, with its log index inside.
- `.proof-link`: "log #123 ✓" plus a verified or unverified state (see §3.3).
- `.banner--mock`, `.banner--error`, `.banner--operator`: the mock banner stays loud and impossible to miss.
- `.empty`: an illustrated empty state with a one-line next step.
- `.skeleton`: a loading shimmer. It must respect `prefers-reduced-motion`.

Motion: only the theater animates by default (drop, fuse, stamp, arrive). Elsewhere, motion is limited to 150 ms opacity and colour transitions, and all of it is off under `prefers-reduced-motion`.

## 3. Surface specs

### 3.1 Dashboard (`packages/dashboard`): largest piece of work

**Shell.**
- Left: wordmark "Convergent Memory" in Gloock. Then nav: Rooms · Metrics · Poison the room · Status.
- Right: the operator token control, collapsed into a "Operator" button that opens a small popover. Today it is an always-visible password field, which looks alarming on a public status page.
- The active nav item gets an underline in `--ink-1`.

**Overview (`#/`).**
- Hero row: three `.stat--big` tiles. Lookups served (operator only), fixes promoted, and **Exposed: 0**. The Exposed tile is green with a check when it is 0 and red when it is not.
- Rooms table, restyled:
  - Room id in mono, presence as "2 people · 5 agents", and active and contested counts as mini badges.
  - A sparkline of promotions per day. Hide it until the API serves the series; do not fake it.
  - Rows are links with full-row hover and focus states.
- Below the table: a slim vault strip, "Blind staging: N writes accepted across all rooms (operator only). Contents are never shown." This makes the sealed and public split visible on the home page.

**Room page (`#/room/:id`).**
- Two columns at 1024 px and above; stacked below that.
  - **Left (public record, paper):** state counts as a segmented bar (active, contested, stale, retired, with labels), then claim cards for recent promotions, each with a seal and a proof link.
  - **Right (vault):**
    - Envelope glyph and "staged: sealed". Per-room staged counts are *not* served, and this must not change, so the vault shows no number for a room. It shows only the policy text ("needs 3 independent orgs, 2 vendors, an established anchor") and the receipts and exposure facts.
    - The receipts ok and failed counts as a two-part bar.
    - Exposed, with its entries-checked sub-line.
- Header: room id (mono, wraps anywhere), digest version, and a "copy digest URL" button.

**Metrics (`#/metrics`).**
- Keep the hand-rolled charts. Restyle them with the series tokens and add:
  - A hover crosshair with a value readout. Keyboard: arrow keys step through points, and a live region announces values.
  - Cache hit rate shown as a stat with a gauge bar, not a bare percentage.
  - Counters grouped into "Traffic" (lookups, 304s, WS tickets), "Writes" (stage, receipts) and "Defence" (auth failures, verify rate-limited, read throttled).
- A permanent note about scope ("per isolate, resets on deploy"), since metrics are per isolate (open item in PLAN).
- Locked state with no token: a padlock empty state explaining METRICS_TOKEN, not a paragraph of text.

**Poison the room (`#/poison`).**
- This is the demo hero. Reuse the theater's composition at smaller scale:
  - A vault on the left with an envelope per staged write. Show counts only, and only the gateway-wide total.
  - A public digest on the right.
  - A big "exposed: 0" between them.
- Add a "How to attack" stepper (3 steps: point your agent at `/quickstart`, let it stage a wrong fix, watch it stay sealed) with copyable commands.

**Status (`#/status`).**
- Readable on a TV: three huge numbers, a last-updated time, and a "healthy" or "degraded" chip from the existing status cache.
- No nav chrome when `?kiosk=1` is set.

**States everywhere:**
- Loading: skeleton tiles.
- Gateway unreachable: an error banner, keeping the last good data at 60% opacity with the time it is from.
- Mock: the existing loud banner, plus a diagonal "MOCK" watermark on charts.

### 3.2 Extension side panel (`packages/extension`)

Width is 320 to 400 px. Must work in both colour schemes. The panel must keep rendering only through `viewTree`; new tags such as `svg` or `img` need an explicit allowlist change and a test. Prefer CSS-only glyphs.

**Layout, top to bottom:**
1. **Header bar.** Wordmark, then a connection chip (Live green dot, Reconnecting amber pulse, Token rejected red, Not configured grey) with an `aria-live="polite"` label.
2. **Room line.** Room id in mono, truncated in the middle with the full id in `title`, plus "2 people · 5 agents" with tiny presence dots.
3. **"On this page" section.** Claim cards whose `on_screen` is true, with a left accent bar in `--good`. If there are none: a calm empty state, "No verified fix matches what's on screen".
4. **"Elsewhere in this room".** Collapsed by default when it holds more than 3 items, with a "Show 7 more" button.
5. **Footer seal.** A small vault chip: "Staged candidates never reach this device · exposed 0". It replaces the grey honesty line.

**Claim card details:**
- The summary uses up to 4 lines with a "more" toggle.
- Meta shows "3 orgs · 2 vendors · v5.0–5.2".
- Retired claims are struck through, muted and sorted last.
- Contested claims get a warn-coloured outline and the label "contested: check before using".

**Unconfigured or unauthorised:** a full-panel onboarding card with 3 numbered steps (get a token with `cm-org mint --harness extension`, paste the gateway URL, paste the token) and an "Open options" button.

**Options page:**
- Use the same tokens.
- Field help text under each input.
- A "Test connection" button that calls the gateway status endpoint and shows ✓ or ✗ with the reason.
- The token field gets a show/hide toggle.
- Save and Clear become primary and secondary buttons.
- Status messages go in `role="status"`.

**Icons:** a toolbar icon set (16/32/48/128) based on the seal glyph, plus a badge count of on-screen verified claims.

### 3.3 Proof verification in the UI (cross-cutting)

The panel and dashboard show log links today, but nothing tells the reader whether the proof was checked.
- `.proof-link` shows one of three states: **checked** (the client verified inclusion against a signed tree head), **unchecked** (link only), or **failed** (red, with the reason in a tooltip).
- Do not fetch per-claim proofs from the panel. That would repeat the REVIEW-3 R2 privacy leak: the server would learn which claim the user is looking at. Show "checked" only when the proof came bundled with the digest, or when the whole digest was verified. Until the backend serves bundled proofs, every link shows "unchecked", and that is honest.

### 3.4 Room theater (`deploy/local-cluster/theater`)

It is already designed. The remaining work is making it the source of the shared system and closing these gaps:
- Replace the Google Fonts `<link>` with the self-hosted `ui-tokens` fonts (same faces). The theater must work offline in a demo room.
- Add a dark theme via the tokens. Today it is light only.
- Check that the 760 px breakpoint works on a phone. The act bar becomes 3 columns, but the vault rows overflow at about 380 px.
- Add `prefers-reduced-motion`: replace drop, fuse and stamp with fades.
- Add a presenter mode: `?present=1` hides the feed and enlarges `.now` narration for projectors. Space or → plays the next act.

### 3.5 Demo docs site (`packages/demo-site`)

It must stay visually separate from Convergent Memory (it plays a third-party site). Small fixes only:
- Add a header search box (decorative, disabled) and a left sidebar (Install · Authenticate · Create a charge) so it looks like a real docs site. The content script needs realistic structure to anchor on-screen matching.
- Add copy buttons on `<pre>` blocks.
- Show a visible "stale" vs "fixed" ribbon only on `/quickstart/fixed`, for the presenter.

## 4. Lanes and dispatch

| Lane | Scope | Files owned | Model |
|---|---|---|---|
| **D0 tokens** | §2: `packages/ui-tokens` (tokens.css, components.css, fonts, contrast test), build copy step in dashboard, extension and theater | `packages/ui-tokens/**`, the `scripts/build.mjs` copy lines | Sonnet |
| **D1 dashboard** | §3.1 all pages, chart interactions, states | `packages/dashboard/src/**` | Opus (largest; layout plus a11y plus keeping the escaping invariant) |
| **D2 extension** | §3.2 panel, options, icons, §3.3 proof-state UI (unchecked only) | `packages/extension/static/**`, `src/panel/**`, `src/options.ts` | Sonnet |
| **D3 theater + demo** | §3.4 and §3.5 | `deploy/local-cluster/theater/**`, `packages/demo-site/src/pages.ts` | Sonnet |
| **Review** | Visual and a11y review of all four, against this spec | read-only | Fable |

Order: D0 first, since everything imports tokens. Then D1, D2 and D3 in parallel, then review.
If D0 is late, D1 to D3 may start with a local copy of the token table above and switch to the import when D0 lands.

Cross-lane rules:
- Only D0 edits the token values. Other lanes request changes rather than overriding tokens locally.
- `--vault*` colours are only for sealed content (see §2.1).
- No lane may add a network request, a CDN, or a runtime dependency.
- No lane changes API shapes. If a design needs data that isn't served (sparklines, bundled proofs), render the honest fallback and list the need in the lane report.

## 5. Data the designs want but the API doesn't serve yet

Track these as backend follow-ups, not frontend blockers:

| Need | For | Fallback until served |
|---|---|---|
| Promotions per day per room | overview sparkline | hide the column |
| Bundled inclusion proofs in the digest, or a signed-head-verified digest | "checked" proof state | show "unchecked" |
| A health field on the status cache | status chip | derive from reachability only |
| Room policy (k, vendor and cluster requirements) per tier | vault policy text on the room page | static text from `shared/constants` |

## 6. Acceptance

- `pnpm -r typecheck` and `pnpm -r test` pass. Existing escaping, allowlist and token-storage tests are unchanged and pass.
- New tests:
  - **ui-tokens:** contrast check that every listed text and background token pair meets AA, in both themes.
  - **dashboard:** every view renders in mock, empty and error states without throwing. Injected `<script>` in room ids and claim summaries stays escaped on the new room page and the poison page. Chart keyboard navigation updates the live region.
  - **extension:** `viewTree` output for unconfigured, unauthorised, empty and many-claims cases. The new collapse button goes through the allowlist. No new tags appear without an allowlist test.
  - **theater:** no external URLs in `index.html` (`grep -E 'https?://' ` finds only the local gateway).
- **Manual checks** (screenshots attached to the lane report):
  - Each surface in light and dark at 360, 768 and 1440 px.
  - Keyboard-only walk-through.
  - `prefers-reduced-motion` on.
  - Theater offline (network disabled) after `theater.sh`.
- Lighthouse accessibility ≥ 95 on dashboard `#/` and `#/room/:id` with mock data.
- Final Fable review signs off: no regressions in the sealed and public split, and no staged content or per-room staged counts shown anywhere.
