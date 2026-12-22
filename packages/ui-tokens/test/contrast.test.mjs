// WCAG AA contrast check over tokens.css, for both themes. Parses the CSS file; no dependencies.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const css = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../tokens.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");

function decls(body) {
  const out = {};
  for (const m of body.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) out[m[1]] = m[2].trim();
  return out;
}
/** Body of the first rule whose selector text (whitespace-collapsed) contains `selector` and that is not nested in @media. */
function block(src, selector) {
  const re = /([^{}]+)\{([^{}]*)\}/g;
  for (const m of src.matchAll(re)) if (m[1].replace(/\s+/g, " ").trim().endsWith(selector)) return decls(m[2]);
  throw new Error(`no rule for ${selector}`);
}

const light = block(css, ':root[data-theme="light"]');
const dark = block(css, ':root[data-theme="dark"]');
const darkMedia = block(css, ':root:not([data-theme="light"])');

const lum = (hex) => {
  const c = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
  return 0.2126 * c[0] + 0.7152 * c[1] + 0.0722 * c[2];
};
const ratio = (a, b) => {
  const [hi, lo] = [lum(a), lum(b)].sort((x, y) => y - x);
  return (hi + 0.05) / (lo + 0.05);
};

/** [foreground token, background tokens, minimum ratio] */
const pairs = [
  ...["--ink-1", "--ink-2", "--ink-3"].map((fg) => [fg, ["--surface-0", "--surface-1"], 4.5]),
  ...["--good", "--bad", "--warn"].map((fg) => [fg, ["--surface-0", "--surface-1"], 4.5]),
  ...[0, 1, 2, 3].map((i) => [`--series-${i}`, ["--surface-0", "--surface-1"], 3]),
  ...[1, 2, 3, 4, 5].map((i) => [`--org-${i}`, ["--surface-0", "--surface-1"], 3]),
  ["--vault-ink", ["--vault", "--vault-2"], 4.5],
  ["--vault-ink-2", ["--vault", "--vault-2"], 4.5],
  ["--vault-border", ["--surface-0", "--surface-1"], 3],
];

describe("token contrast (WCAG AA)", () => {
  it("dark set in the media query matches [data-theme=dark]", () => {
    const { ["color-scheme"]: _a, ...a } = darkMedia;
    expect(a).toEqual(dark);
  });
  for (const [name, theme] of [["light", light], ["dark", dark]]) {
    describe(name, () => {
      it("defines every token as a hex colour", () => {
        for (const [k, v] of Object.entries(theme)) expect(v, k).toMatch(/^#[0-9a-f]{6}$/i);
      });
      for (const [fg, bgs, min] of pairs) {
        for (const bg of bgs) {
          it(`${fg} on ${bg} >= ${min}:1`, () => {
            expect(theme[fg], fg).toBeTruthy();
            expect(theme[bg], bg).toBeTruthy();
            expect(ratio(theme[fg], theme[bg]), `${fg} ${theme[fg]} on ${bg} ${theme[bg]}`).toBeGreaterThanOrEqual(min);
          });
        }
      }
      if (name === "dark") {
        it("--vault-border on --vault >= 3:1", () => {
          expect(theme["--vault-border"], "--vault-border").toBeTruthy();
          expect(theme["--vault"], "--vault").toBeTruthy();
          expect(ratio(theme["--vault-border"], theme["--vault"]), `--vault-border ${theme["--vault-border"]} on --vault ${theme["--vault"]}`).toBeGreaterThanOrEqual(3);
        });
      }
    });
  }
});
