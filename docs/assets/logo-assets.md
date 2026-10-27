# Logo Assets

Two Imboni Serve logo variants live in `public/imgs/`. They are not
interchangeable — pick by background, not by which file happens to exist.

## Variants

| File | Background | Artwork | Intended surfaces |
|---|---|---|---|
| `imboni-serve2-logo.png` | **Transparent** | White + orange (`#FFF`, `#FF6300`) | Dark surfaces only: public nav (`bg-imboni-blue`/`gray-800`), public footer (`bg-imboni-dark`), dashboard sidebar (navy/dark gradients) |
| `imboni-serve-logo-2.png` | Opaque white | Navy + orange | Light surfaces only: auth cards, admin/portal sidebars (`bg-white`), and the Open Graph share image |

Both files are `1893 x 777` PNGs. Do not change artwork, colours,
proportions, or dimensions outside a deliberate rebrand.

## Rules

- `imboni-serve2-logo.png` must stay transparent. An opaque replacement
  re-introduces the visible navy rectangle that appeared against the nav
  bar (the nav renders `bg-imboni-blue` at 95% opacity, so even an
  exact-`#1B2D65` background showed a seam).
- Do **not** place `imboni-serve2-logo.png` on light backgrounds — the
  artwork is white and will disappear.
- Do **not** add a solid `bg-*` class or CSS background to the transparent
  logo unless a design decision explicitly requires it.
- `imboni-serve-logo-2.png` must stay opaque. It is the `og:image`, where
  transparent artwork degrades unpredictably on dark social previews.
- Needing the logo on a new surface? Check this table first. A placement
  on a surface neither variant suits needs a separately designed variant —
  not a CSS workaround.

### Known limitation

`imboni-serve-logo-2.png` renders a faint white rectangle when placed
directly on `bg-imboni-light` (`#F5F7FA`), e.g. the auth-page headers on
`login`/`signup`. It is seamless on `bg-white` (welcome card, admin/portal
sidebars). Fixing this needs either a transparent light-surface variant or
a markup change — a design decision, since the same file is the OG image
and must stay opaque for social previews.

## Quality check

`tests/unit/assets/logo-assets.test.ts` (run via `npm test`) verifies both
files exist, remain `1893 x 777`, and that the transparent variant keeps a
real alpha channel with no leftover opaque `#1B2D65` pixels.
