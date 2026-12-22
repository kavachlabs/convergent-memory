# @cm/ui-tokens

Shared design tokens, a few CSS components and self-hosted fonts for the dashboard, extension and theater. CSS and font files only: no runtime JS, no network requests. Spec: `docs/SPEC-FRONTEND.md` section 2.

- `tokens.css`: colours (light default, dark via `prefers-color-scheme`, force with `<html data-theme="dark|light">`), type, spacing, radii.
- `components.css`: `.sr-only`, `.btn`/`.btn--primary`/`.btn--secondary`/`.btn--quiet`, `.badge`, `.stat`/`.stat--big`, `.claim-card`, `.vault`, `.seal`, `.proof-link`, `.banner--*`, `.empty`, `.skeleton`. Expected markup is documented in comments above each rule.
- `fonts.css` + `fonts/`: Gloock, Hanken Grotesk 400/500/600/700, IBM Plex Mono 400/500 (Latin WOFF2, SIL OFL; licences in `fonts/`).
- `index.css`: imports fonts, tokens, components in that order.

## Rules

1. **Vault is reserved for sealed content.** `--vault`, `--vault-2`, `--vault-border`, `--vault-ink` and `--vault-ink-2` appear only inside `.vault` (counts, policy text, the envelope glyph; never claim text). Nothing public may use them, and nothing sealed may use paper.
2. **Colour is never alone.** Every state colour (`--good`, `--bad`, `--warn`, org and series colours) is paired with a text label or icon.
3. **Contrast is tested.** `pnpm --filter @cm/ui-tokens test` checks WCAG AA in both themes: 4.5:1 for `--ink-1/2/3` and verdicts (`--good`, `--bad`, `--warn`) on surfaces, and `--vault-ink`/`--vault-ink-2` on vault backgrounds; 3:1 for `--vault-border` against surfaces (and dark `--vault`), series and org colours.
4. **Only this package edits token values.** Other lanes request changes instead of overriding locally.
5. Motion elsewhere than the theater is 150 ms opacity/colour only, and off under `prefers-reduced-motion`.

## Using it

Builds copy the stylesheet set into `dist/ui/` (`node packages/ui-tokens/scripts/copy-to.mjs <dest>`). Then:

```html
<link rel="stylesheet" href="ui/index.css">
```

Add `class="cm-base"` to `<body>` for the page background, text colour and focus ring. Font paths in `fonts.css` are relative, so keep `index.css`, `fonts.css` and `fonts/` together.

## Fonts

`pnpm --filter @cm/ui-tokens sync-fonts` re-copies the Latin WOFF2 files and licences from the `@fontsource/*` devDependencies. The copied files are committed; builds do not need the devDependencies.
