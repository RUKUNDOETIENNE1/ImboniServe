# ImboniServe Homepage Phase A R2 CTA Correction

Date: 2026-12-28

## Result

The confirmed minimal CTA correction is complete on `feat/homepage-improvement`.
The primary hero CTA now uses a dedicated translation key, displays the
approved localized label, and keeps the existing `/experience` destination.

No Phase B work, homepage redesign, production action, merge, push, or
unrelated workstream change was performed.

## Files changed

- `src/pages/index.tsx`
- `src/locales/en.json`
- `src/locales/fr.json`
- `src/locales/rw.json`
- `IMBONISERVE-HOMEPAGE-R2-CTA-CORRECTION-REPORT.md`

The first four files contain the implementation change. This report is the
only additional file created for this task.

## Translation-key correction

Before the correction, the leading hero source used:

```text
homepage.hero.cta_explore
```

That existing key resolves to the old homepage copy and therefore overrode
the source fallback:

| Locale | Existing old value |
|---|---|
| English | `Explore Businesses Near You` |
| French | `Découvrir les Entreprises Près de Vous` |
| Kinyarwanda | `Shakisha ubucuruzi hafi yawe` |

The leading hero now uses the dedicated key:

```text
homepage.hero.cta_explore_3d
```

The old key remains unchanged so existing functionality that uses it is
preserved. Source search found no remaining component reference to the old
fully-qualified hero key after the correction. Other `cta_explore` values in
the locale files belong to separate namespaces and were not changed.

## Approved localized values

| Locale | Value |
|---|---|
| English | `Explore 3D Demo` |
| French | `Découvrir la démo 3D` |
| Kinyarwanda | `Sura Iyerekwa rya 3D` |

The primary CTA remains:

```text
href="/experience"
```

The secondary CTA remains `See How It Works` with destination
`/#how-it-works`. No other CTA labels or destinations were changed.

## Runtime verification

After the rebuilt local runtime was started on port `3101`, browser checks
confirmed:

| Locale | Rendered primary CTA | Destination |
|---|---|---|
| English | `Explore 3D Demo` | `/experience` |
| French | `Découvrir la démo 3D` | `/fr/experience` |
| Kinyarwanda | `Sura Iyerekwa rya 3D` | `/rw/experience` |

The root page and `/experience` both returned HTTP 200. The leading slide
still renders the approved platform message and the existing supporting
carousel slides remain present.

The current server process is the homepage worktree:

```text
"node" "D:\Dev\ImboniResto__homepage\node_modules\.bin\\..\next\dist\bin\next" start -p 3101
```

The prior process was restarted only after reporting the proposed restart.
The current listener is PID `15864`. No other process was terminated.

## Validation

- Focused platform consistency test: **passed, 14/14**.
- JSON parsing and locale-value check: **passed** for English, French, and
  Kinyarwanda.
- `git diff --check`: **passed**.
- TypeScript: repository-wide `npx tsc --noEmit --skipLibCheck` could not
  complete because the Node process exhausted its heap. This is a repository
  resource limitation, not a reported TypeScript diagnostic.
- First `npm run build:local` attempt: environment validation correctly
  rejected missing `DATABASE_URL` and `NEXTAUTH_SECRET`.
- Retried with local-only, non-production placeholder environment values:
  compilation passed and the full page generation/build completed after a
  direct `npx next build` retry. The first retry had a Node segmentation fault
  during page-data collection; the direct retry completed successfully.
- Runtime logs still report the existing standalone/image-optimization
  warning that `sharp` is unavailable, and the server warns that
  `next start` is not the preferred command for the standalone output. This
  was not changed because image optimization work was explicitly outside
  this task.

## Carousel findings

The carousel architecture and autoplay timing were not modified. The source
continues to advance slides every `10000` ms and retains the approved leading
slide at initial load.

Recommendation for a separate founder decision: keep the leading platform
slide visible longer, or pause autoplay while the hero is in view, because a
visitor or screenshot taken after approximately 10 seconds can see a
supporting feature message instead of the primary platform message. This
recommendation is intentionally not implemented in this correction.

## Commit and scope

- Starting implementation commit: `bd00fec9e839a919e344d02ea5043e7cfe48fe8b`
- Correction commit: `87838df` (`fix(homepage): isolate hero 3d demo CTA translation`)
- Report commit: follows this implementation commit and contains this evidence
  report.
- No merge or push performed.
- No `/experience` source or Three.js implementation was modified.
- No unrelated worktree, branch, pricing, subscription, supplier, backup,
  production, or deployment work was modified.
