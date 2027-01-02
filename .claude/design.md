# Mirall Design System

The authoritative, implementation-true reference for the renderer's visual language: colors,
typography, spacing, radii, elevation, components, motion, and platform chrome. This documents
**what ships today**, not aspirations — every claim is traceable to a source file. Keep it in sync
when you change the UI; treat divergence between this doc and the code as a bug in whichever is
wrong.

The renderer is React 19 + Tailwind v4, bundled by esbuild (`src/renderer/` → `assets/dist/`). The
system is a Material Design 3 token model: CSS custom properties define the palette, Tailwind maps
them to `var()`-backed utility colors, and a `.dark` class on `<html>` swaps the theme.

**Source of truth — read these before changing tokens:**

| Concern | File |
|---|---|
| Color tokens (light + dark), fonts, base CSS | `src/renderer/styles/tailwind.css` |
| Token → Tailwind mapping, font families, radius scale | `tailwind.config.js` |
| Theme switch (light/dark/system), `color-scheme` | `src/renderer/platform/theme.ts`, `assets/theme-bootstrap.js` |
| Theme persistence (`appearance.theme`) | `src/renderer/platform/config-client.ts` (`config.json`) |
| Fonts (self-hosted woff2) | `assets/fonts/manrope.woff2`, `assets/fonts/plusjakarta.woff2` |
| Primitives | `src/renderer/components/primitives/` |
| Cards, layout, modals, toasts, widgets | `src/renderer/components/{activity,cards,folder,layout,modals,path,primitives,settings,share-drop,space,toast}/` |

---

## 1. Principles (as actually applied)

- **Tokens, never raw hex in components.** Use the semantic Tailwind colors
  (`bg-surface-container-low`, `text-on-surface-variant`, …). Raw `bg-[#…]` appears in exactly one
  curated place — the per-space icon palette (`gradientForSpaceId`, `src/renderer/format/utils.ts`).
- **Depth through surface tiers, not lines.** Sectioning is done by stepping the
  `surface-container-*` ramp, not by 1px borders. Borders are the rare exception (see §10), used
  deliberately, not for layout containment.
- **Soft, heavy rounding.** The UI reads as stacked rounded cards; corner radii climb with element
  size (§5).
- **App, not webpage.** Text is not user-selectable; copy is offered through an explicit
  `<CopyButton>` (`src/renderer/components/primitives/CopyButton.tsx`), or by a read-only field
  where the value is one (a fixed path).
- **Accessibility is a gate, not a finish.** Every interactive control carries a name/role/state;
  focus is always visible; motion respects the OS setting. See `.claude/testing.md`.
- **Desktop-first, fixed-width.** Almost no responsive breakpoints — this is a windowed Electron
  app, not a fluid web page (§4).

---

## 2. Color

Defined in `src/renderer/styles/tailwind.css` (`:root` = light, `.dark` = dark) for the default
Mirall family — the other families are in `themes.css`, see "Theme families" — and exposed as Tailwind
utilities in `tailwind.config.js`. Only the ramp steps a component reaches for are defined — a new
step is added with its consumer (see "Adding a new semantic token"), never ahead of it. The
most-used values:

### Brand & surfaces — light

| Token | Hex | Role |
|---|---|---|
| `accent` | `#33253b` | Twilight plum as **ink** — headings, key text, link-ish emphasis |
| `primary` / `-hover` | `#42304a` / `#52405b` | Twilight plum as **fill** — the primary button, resting dark and lightening on hover. Off the ramp floor on purpose: see Buttons |
| `on-primary` | `#ffffff` | Text/icon on primary |
| `secondary` | `#904d00` | Burnt amber — focus rings, links, secondary emphasis |
| `secondary-container` | `#fd9c42` | Signature orange (the "Mirall dot") |
| `on-secondary-container` | `#6b3800` | |
| `tertiary` | `#541116` | Deep rose — sparing high-emotion accents |
| `surface` | `#fbf9f5` | App background (warm cream) |
| `surface-container-lowest` | `#ffffff` | **File cards at rest (light)**; space cards; folder cards at rest (dark) — see folder/file note |
| `surface-container-low` | `#f5f3ef` | Section/setting cards; **folder cards at rest (light)**; file cards at rest (dark); text fields; `note` callouts |
| `surface-container` | `#efeeea` | |
| `surface-container-high` | `#eae8e4` | Neutral chips, toggle track, icon tiles. Never a content plate: in dark it is lighter than the panel |
| `surface-control` / `-hover` | `#eae8e4` / `#dcdad6` | **Every filled neutral control** — secondary buttons, ActionMenu triggers, PathRow, filter chips (dark: `#434955` / `#4f5561`) |
| `surface-container-highest` | `#e4e2de` | **Card hover lift** (folder & file rows); "remote" badge |
| `progress-track` | `#d0cec9` | Progress-bar tracks and every faceless avatar disc (initials, `+N`, the Activity Log actor) — see the note below |
| `on-surface` | `#1b1c1a` | Primary body text (near-black; **never** `#000`) |
| `on-surface-variant` | `#4a454b` | Muted/secondary text |
| `outline` | `#7c757c` | Badge border, dropzone idle border |
| `outline-variant` | `#ccc4cc` | |
| `background` | `#fbf9f5` | **Kept in sync with `BG_LIGHT` in `src/main/main.js`** so the native window edge doesn't flash a different color on resize |

### Semantic / status — light

| Token | Hex | Used for |
|---|---|---|
| `success` / `on-success` | `#c1ecc4` / `#0c4d20` | The green "it's on your device" state — shared-by-you + downloaded |
| `info` / `on-info` | `#d6e6f5` / `#1f4a78` | The blue "busy" state — transferring (downloading / verifying) or indexing (preparing / adding) |
| `online` / `offline` | `#0d8b80` / `#a0a4ac` | Member presence |
| `warning` / `on-warning` | `#fcd34d` / `#1b1c1a` | The yellow "needs attention" state — paused / folder missing on disk. **Solid chips only** |
| `warning-container` / `on-warning-container` | `#fdefc6` / `#6d4c00` (dark: `#4e4229` / `#fbe3a4`) | The tinted warning *surface* — `warning` callouts, the work strip's paused band |
| `info-container` / `on-info-container` | `#c9ddf1` / `#0f355c` (dark: `#2b4f70` / `#e1eefa`) | The tinted busy *surface* — the work strip's working band, the batch strip |
| `error` | `#ba1a1a` (dark: `#ec9199`) | Hard error text/icon. The dark value is the darkest that clears 4.5:1 on every ground error text is painted on, including a file row's `-highest` hover lift |
| `error-container` / `on-error-container` | `#f6c8c4` / `#93000a` | Danger button rest, error toast/badge, destructive row hover |
| `error-container-hover` | `#e8bab6` | Danger button hover (dark: `#7c3f43`) — see the hover-token table under Buttons |
| `icon-tile` / `on-icon-tile` | `#fec78a` / `#0a4742` | Reserved icon-tile pair (defined; most tiles render on `surface-container-high`) |

### Categorical series — `chart-1` … `chart-7`

One hue per category of a chart or meter, assigned in this fixed order and never cycled; never used
for status. Each theme has its own step, checked against its card surface for colour-blind
separation (worst adjacent ΔE 9.1 light / 8.4 dark). Several sit below 3:1 against the surface, so a
series always carries a visible label beside its colour (the Storage rows do).

| Token | Light | Dark |
|---|---|---|
| `chart-1` blue | `#2a78d6` | `#3987e5` |
| `chart-2` orange | `#eb6834` | `#d95926` |
| `chart-3` aqua | `#1baf7a` | `#199e70` |
| `chart-4` yellow | `#eda100` | `#c98500` |
| `chart-5` magenta | `#e87ba4` | `#d55181` |
| `chart-6` green | `#008300` | `#008300` |
| `chart-7` violet | `#6250d6` | `#9085e9` |

### Dark theme

Dark mode is a complete second palette (`.dark` block) and **inverts the brand relationship**:
`primary` becomes the orange `#fd9c42` and `accent` becomes warm cream `#fce8d2`, sitting on a cool
slate surface ramp. The dark surface tiers (authoritative in `tailwind.css` — easy to get subtly
wrong when hand-building a mockup): `surface` `#282c34`, `surface-container-lowest` `#21252b`,
`surface-container-low` `#2e3239`, `surface-container` `#2e323a`, `surface-container-high`
`#5c6068`, `surface-container-highest` `#393f4a`, `progress-track` `#4a5160`. **The ramp is not
monotonic by name in dark** — `surface-container-high` (`#5c6068`) is markedly *lighter* than
`-highest` (`#393f4a`), which is why the subtle icon triggers hover to `-high` and the card rows
lift to `-highest`, both a step *lighter*, and why secondary buttons no longer borrow from this ramp
at all: they sit on `surface-control` (`#434955`), a token of their own that flips per theme — see
Buttons. The `icon-tile` pair (`#fec78a` / `#0a4742`) is **not inverted** — it keeps its warm-peach
light values in dark. Every status token has a dark variant. `--color-background` syncs with
`BG_DARK` in `main.js`.

**Folder vs file card surfaces (two-tier — the folder is the darker card in both themes).** Folder
cards — folder shares (`ShareCard`) and folder-tree rows (`FolderTree`) — rest on
`surface-container-low` in light (`#f5f3ef`) and `surface-container-lowest` in dark (`#21252b`).
File rows — `FileRow`, on the space and folder screens — rest on `surface-container-lowest` in light (`#ffffff`)
and `surface-container-low` in dark (`#2e3239`). So the folder is always the darker surface and the
file the lighter one, in both themes (in dark: folder darker than the background, file lighter).
Both lift to `surface-container-highest` on hover — a single, clearly-visible step that never
collides with the `surface-container-high` icon tile. Spaces (`SpaceCard`) stay on
`surface-container-lowest` (the prominent card on the spaces home, not part of the folder/file
pair). The folder-tree disclosure chevron uses `text-on-surface-variant` (not `outline`, which fails
the contrast floor on these surfaces in dark).

**`progress-track` sits outside the ramp on purpose.** A progress bar is painted inside a row that
lifts to `surface-container-highest` on hover, inside the `PeerDownloadIndicator` toggle that lifts
to `surface-container-high` (white in light, under the row's lift), and inside modal panels on `surface-container-lowest`. Any ramp token
the track borrows therefore matches one of its own hosts in some state and the bar's total length
vanishes — which is what shipped twice: first as `surface-container-high` (lost under the toggle
hover), then as `surface-container-highest` (lost under the row hover). `progress-track` (`#d0cec9`
/ `#4a5160`) clears every host surface by at least 1.2:1 while keeping the `on-info` fill above 3:1
against the track. The same reasoning applies to every faceless avatar disc — the `+N` chip and the initials fallback both sat on `surface-container-highest`, the
very token `SpaceCard` lifts to, so a member with no photo dissolved into the card under the cursor
in both themes. A disc carrying a photo never showed it, which is why it survived this long. Pinned
by `test/invariants/progress-bar-contrast.test.js`; never re-point a track at a
`surface-container-*` token.

Theme is chosen via `theme.ts` (`light` | `dark` | `system`); `theme.ts` only **applies** the theme
— toggling the `.dark` class and setting `document.documentElement.style.colorScheme` so native UI
(scrollbars, form controls) matches. Persistence lives in `config.json` (`appearance.theme`) via
`src/renderer/platform/config-client.ts`; the legacy `mirall:theme` localStorage key is read once
for migration then deleted. `assets/theme-bootstrap.js` applies the stored theme before React mounts
to avoid a flash.

### A status surface pairs with its own foreground

`on-{status}` is the foreground for the **solid** chip, and nothing else. A tinted status surface
takes the `-container` pair: `bg-warning-container text-on-warning-container`, exactly as
`error-container` / `on-error-container` already worked. Two places had drifted from this, both
using a `bg-warning/20` alpha tint: the work strip paired it with `on-surface` (readable, but a
different rule from every other status surface), and the mirror modal's read-only notice paired it
with `on-warning` — a near-black glyph, which over the blended tint measured **1.92:1** in dark
mode, below the 3:1 floor for non-text contrast. The container pair is 7.79:1 dark and 6.83:1 light.
Note this is why "make it lighter" is not the fix on its own: in light mode the readable direction
is *darker*, and only a token pair can say that.

`info` had the same drift: a `bg-info/20` tint that sat **1.03:1** off the page in dark (1.04:1
light), so the work strip's working band and the batch strip all but vanished. It now has its pair,
`info-container` / `on-info-container`: 1.64:1 off the page in dark, 1.32:1 in light, text 7.3:1 and
9.0:1. The strip's button stays the standard secondary button, as on the paused band: it separates
by hue, and its label carries the contrast. A progress lane on that strip cannot use the shared
track (it sits near 1:1 on the blue), so `DownloadProgressLane host="info-container"` paints its
fill in `on-info-container` and its track in the same at 28%; pinned by
`progress-bar-contrast.test.js` (FIX-STRIP).

### Theme families

A theme is a **family** that comes in a light and a dark version; the mode (Light, System, Dark)
picks the version. Mirall is the default family and lives in `tailwind.css` (`:root`, `.dark`).
Every other family — Solarized, Catppuccin, Rosé Pine, Gruvbox, High contrast and the seasonal
Winter — is two blocks of the same tokens in `src/renderer/styles/themes.css`, selected by
`data-theme` on `<html>`. The list, each family's versions, its native window background and the
season rule are data in `src/shared/contract/themes.js`.

- **A theme is data, never code.** A family sets exactly the token names Mirall sets and nothing
  else; no component asks which family is on. A component that needs a different look in one family
  needs a token, not a branch. `test/invariants/theme-tokens.test.js` holds this.
- **Every family meets the same bar as Mirall** (`testing.md` → Accessibility): the named palettes
  are *tuned*, not copied. Where a palette's own value misses the bar or lacks a hue (Rosé Pine has
  no green), the value is moved until it passes, keeping the hue. Status colours stay in Mirall's
  hue so a status reads the same everywhere. Dracula and Nord are left out: both are dark-only by
  design and would be the only families with one version.
- **A family may come in one version.** The mode control then shows that version and locks the
  others, with a note; the stored mode is kept for the next family. No shipped family does this
  today; the state is built and tested with a family only the tests know.
- **A family may name one built-in effect.** Winter names `snow`: canvases at the app shell
  (`layout/SnowLayer.tsx`, numbers in `model/snow-field.js`), one for what falls and two for what
  has settled. Snow on what scrolls is on a canvas of its own that a scroll-driven animation moves
  with the element that scrolled, because a page hears of a scroll only after the frame that shows
  it: drawn from the page alone, that snow trails its controls. It is decoration: `aria-hidden`, takes no pointer event, lies still under reduced
  motion and stops while the window is hidden or minimised; a window in view keeps snowing without
  focus. Its whites are literal — snow is white in any family — which is the one place raw colour
  is right. Snow lies only where a flake came down: each leaves a mound where it hit, drawn as it
  lands, and nothing spreads along a ledge by itself. Snow that
  falls off a control (pressed, brushed, or gone) comes to rest on a control below it or on the
  ground; it does not fade out. While it snows the top bar's logo wears a Santa hat (`primitives/Logo.tsx`, `santaHat`).
- **What the snow costs, and the rules that keep it cheap.** Every frame of the fall makes the
  whole window be put together again, whatever is drawn, so the cost is the number of frames and
  what each one drags along, not the number of flakes. The fall runs at 30 frames a second; nothing
  drawn per frame has a blur or a shadow (settled snow is redrawn only when a flake adds to it or
  a ledge moves, and has a rim line instead); and nothing under the snow has a backdrop blur, because a blur is worked out
  again with each frame that passes over it — while it snows the top bar is solid and the dialog
  backdrop is a tint. A new surface with `backdrop-blur` needs the same answer.
- **The picker** (`cards/ThemePicker.tsx`, `cards/ThemeCard.tsx`) is a native radio group of
  preview cards on Appearance; a card previews its own family by carrying `data-theme` itself.
  Picking applies at once. Family names are proper names and stay untranslated; "High contrast"
  and "Winter" are ours and are translated.

### Adding a new semantic token (two edits, not one)

A new color takes **two** file edits — miss the second and it fails *silently*. It is also added to
**every family** in `src/renderer/styles/themes.css`, which the token test enforces.

1. Define `--color-{name}` (and its `--color-on-{name}` pair) in **both** the `:root` and `.dark`
   blocks of `src/renderer/styles/tailwind.css`.
2. Register `'{name}': 'var(--color-{name})'` (plus the `on-` variant) under the
   `theme.extend.colors` block in `tailwind.config.js` — the same block where `success`, `info`,
   `error-container`, `warning`, etc. already live.

Skip step 2 and Tailwind never emits the `bg-{name}` / `text-on-{name}` utility classes: the JSX
class becomes a no-op, the surface renders unstyled, and there's no dark-mode rule for the `.dark`
cascade to flow through. **The failure is silent at build time** — TypeScript and esbuild are happy;
only the pixels are wrong. Verify after `npm run build:css` with
`grep "bg-{name}" assets/dist/app.css` (the compiled, minified output).

---

## 3. Typography

Two self-hosted fonts (`@font-face` in `src/renderer/styles/tailwind.css`), mapped in
`tailwind.config.js`:

- **Plus Jakarta Sans** — `font-headline` / `.font-headline`. Only weights **700–800** are loaded.
  All headings, button labels, section/segment labels.
- **Manrope** — `font-label`, and the default on `<body>`. Weights **400–600**. All
  body and UI text.

There is **no named type scale** (no `display-lg`, `body-lg`, etc.). Headings use plain Tailwind
sizes + `font-headline`.

Two page-title treatments, and which one a screen takes is decided by whether the title is a
translated constant or a name someone typed. A settings page uses `PageHeader`. A screen *about
something* — a space, a folder — uses `EntityHeader`, which adds a back button, an eyebrow line, an
actions cluster, and the three classes a user-supplied name needs: `truncate`, plus `leading-tight`
and `pb-1.5` to keep the 800-weight descenders out of the clip that `truncate` introduces.

| Use | Classes | Where |
|---|---|---|
| Page title | `text-4xl font-headline font-extrabold text-accent tracking-tight` (`md:text-5xl` on onboarding) | `components/layout/PageHeader.tsx` |
| Entity title (a name someone typed) | `text-4xl font-headline font-extrabold text-accent tracking-tighter leading-tight truncate pb-1.5` | `components/layout/EntityHeader.tsx` |
| Modal title | `text-2xl font-headline font-extrabold text-accent tracking-tight` | modals, `keyboard/*` |
| Section heading | `text-xl font-headline font-bold text-accent mb-6` | `components/layout/SectionHeading.tsx` |
| Eyebrow / group label | `text-xs font-bold uppercase tracking-wide text-secondary` | `keyboard/ShortcutsHint.tsx`, `screens/ActivityLogScreen.tsx` day headings, what's-new |
| Body | default Manrope, muted via `text-on-surface-variant`; `leading-relaxed` on intros | everywhere |
| Metadata / fine print | `text-xs` / `text-sm text-on-surface-variant` | cards, badges |

---

## 4. Spacing & layout

- **Page shell.** Screens are a fixed-height scroll container with a centered inner column:
  `h-[calc(100vh-5.5rem-var(--banner-h,0px))] overflow-y-auto scrollbar-thin pb-8`, inner
  `pt-8 px-8 max-w-2xl mx-auto` (settings/account) or `max-w-(--breakpoint-2xl) mx-auto px-8`
  (1536 px: spaces list, space, folder views, the top nav). The window is never narrower than
  `MIN_WINDOW_WIDTH` (1024 px, `contract/limits.js`).
- **`--banner-h`** is a live CSS variable published by `UpdateBanner` via a ResizeObserver
  (`components/layout/UpdateBanner.tsx`); every screen subtracts it so content shifts when the
  update banner appears/disappears.
- **`px-8` (2rem / 32px) is the universal page gutter** — matched by the `TopNav` and `UpdateBanner`
  bars so their content aligns with the screens, and equal to the `pt-8` top / `pb-8` bottom
  breathing room (consistent 32px on all four sides).
- **Scrollbar gutter: `pr-4` (16px)** between a scroll pane's content and its own scrollbar — every
  pane, so two side-by-side panes sit off their bars by the same margin. Note `.scrollbar-thin` is
  `scrollbar-width: auto` (not thin, despite the name) and sets `scrollbar-color`, which opts
  Chromium out of overlay scrollbars — so the bar always takes real layout width, and a controls row
  *outside* the pane runs wider than the rows inside it.
- **Every scroll pane is `relative`.** `sr-only` is `position: absolute`, and an absolutely
  positioned box is clipped only from its *containing block* upwards — not by a scroll pane it
  merely sits inside in the DOM. An unpositioned pane therefore lets the `sr-only` spans of rows
  below the fold resolve against whatever is positioned above it (or the `<html>` block) and grow
  the **document**, which paints an OS scrollbar down the side of the window over a shell that is
  exactly `100vh`. Both `FolderView` and `SpaceView` carry it on their list pane;
  `npm run test:layout` and `npm run test:layout:spaceoverflow` measure it.
- **Dominant spacing increments:** `gap-4` and `gap-6` (flex/grid), `space-y-6`, `space-y-10`
  (between settings sections), `p-5` (card rows), `p-6` (toggles, section cards), `p-8` (large
  cards).
- **Section pattern:** `<SectionHeading>` followed by a `bg-surface-container-low rounded-xl p-6`
  card. All settings sub-pages share this shell.
- **Row-group pattern:** several short groups on one screen render as `<SectionHeading>` (the same
  label every settings sub-page uses) above a `bg-surface-container-low row-group` card of `p-6`
  rows — 40px icon tile, `font-semibold text-accent` label, `text-xs` description,
  trailing chevron, no dividers. Used by `screens/settings/SettingsScreen.tsx` (one unlabelled
  group) and `screens/AccountScreen.tsx`. A group the page title already names takes no heading —
  Account's profile card sits directly under the `<h1>`. The eyebrow label is **not** used for this
  job: it is for sub-labels inside a surface (shortcut groups, activity-log day headings).
- **Row focus:** `row-group` (`styles/tailwind.css`) is `rounded-xl overflow-hidden` plus the card's
  radius on its first and last child, so the row meeting an edge is rounded there. A row in it wears
  `row-focus` instead of `focus-ring`: an inset `ring-secondary` the clip cannot cut, plus the
  `bg-surface-container-high/50` hover fill. `ROW` (ActionRow), `Toggle` and the Appearance language
  rows carry it. Pinned by `npm run test:layout:case -- rowfocus`.
- **Sticky in-page headers:** `sticky top-0 z-10 bg-surface` for list titles.
- **Responsive:** no grid breakpoints. The content + sidebar split, `grid-cols-[1fr_300px] gap-8`
  (`screens/FolderScreen.tsx`, `space/SpaceContentPane.tsx`), always applies, since the window's
  minimum width already holds it; onboarding keeps a couple of `md:` tweaks. No `sm`/`lg`/`xl`
  grid system.

---

## 5. Border radius

Scale in `tailwind.config.js`: `DEFAULT 0.25rem`, `lg 0.5rem`, `xl 0.75rem`, `2xl 1.5rem`,
`3xl 2rem`, `full 9999px`. **There is no `md` token.**

In practice the system uses a "softness ladder" — radius grows with element size, always via the
named scale tokens above (no arbitrary `rounded-[…]` values). The two large-container tiers are kept
deliberately uniform: every big card uses `rounded-2xl` (1.5rem), and modal panels sit one step
above at `rounded-3xl` (2rem).

| Radius | Applied to |
|---|---|
| `rounded-xl` (0.75rem) | Buttons, inputs, file/share cards, section cards, command-palette rows |
| `rounded-2xl` (1.5rem) | SpaceCard, DropZone, CollapsibleCard, Onboarding card, FolderView sidebar tiles (People + Folder), CreateSpace preview card |
| `rounded-3xl` (2rem) | Modal panels (Modal default + per-modal overrides, command palette, shortcuts) |
| `rounded-full` | Avatars, badges, pills, toggle, segmented control, icon buttons |

---

## 6. Elevation, shadows & surface effects

- **Ambient, purple-tinted shadow** for floating chrome: `shadow-[0_12px_40px_rgba(74,59,82,0.06)]`
  (TopNav, Onboarding header); `0.04` variant on the Onboarding card. This is the system's signature
  soft lift. **Light mode only** — every use pairs it with `dark:shadow-none`: over a dark surface
  the mauve is lighter than what it falls on and paints a haze band instead of a shadow. Guarded by
  `test:layout:case -- darkshadow`.
- **Primary buttons** carry `shadow-lg shadow-primary/10`.
- **Modals** use `shadow-2xl shadow-black/30` (the one place a black-tinted shadow is used).
- **Glass / blur is narrow and deliberate:**
  - **TopNav & Onboarding header** are the only true glass surfaces:
    `bg-surface-container-lowest/70 backdrop-blur-xl` (the floating "atmospheric header").
  - **Modal backdrop** (`components/primitives/ModalBackdrop.tsx`): `bg-primary/10 backdrop-blur-sm`
    in light; `dark:bg-surface/60` plus an animated crystalline SVG pattern in dark mode.
  - **Modal panels are opaque.** The `.glass-modal` class is *not* glass — it is
    `background: var(--color-surface-container-lowest)`. The blur belongs to the backdrop, never the
    panel. (The name is legacy; a comment in `tailwind.css` flags this.)
- **No CSS gradients ship.** `gradientForSpaceId` (`src/renderer/format/utils.ts`) returns a single
  flat `bg-[#hex] dark:bg-[#hex]` from a curated 7-color palette hashed by space ID — the "gradient"
  name is historical.

---

## 7. Components

Most components live under `src/renderer/components/` (`keyboard/` is a sibling). Every interactive
control uses the universal focus ring — the **`focus-ring` utility**, declared once in
`styles/tailwind.css` as `focus:outline-none focus-visible:ring-2 focus-visible:ring-secondary`
(danger uses an opaque `ring-error`, still spelled out) — and `active:scale-95` press feedback
unless noted. The ring is opaque: only full `secondary` clears 3:1 on every control ground in both
themes (light ≥ 5.00, dark ≥ 3.62), pinned by `test/invariants/field-contrast.test.js`.
- **A ring is never the colour of the control it surrounds.** A `bg-secondary` button on a
  `secondary-container` banner (`UpdateBanner`, `RestoreBanner`) wears `focus-ring-on-secondary`:
  the banner's text colour, held off the button by a 2px gap of banner.
- **`RadioCard` separates focus from selection by shape.** Selection is the 2px ring on the card's
  edge; focus is a 2px outline inset 6px within it. Both are opaque `secondary`, and a focused
  selected card shows both.

The ring is painted **outside** the border box, so it needs 2px of clearance inside every clipping
ancestor — a scroll pane or an `overflow-hidden` wrapper sitting flush against a control shaves it
off, and an `overflow-y-auto` pane clips *both* axes. Where a list or a column has to clip, give it
that room as padding and cancel it with an equal negative margin, so nothing moves:
`-mx-1 -mt-1 pl-1 pt-1` on the pane (see `screens/FolderScreen.tsx`, `screens/SpaceScreen.tsx`).
`npm run test:layout:focusring` measures the invariant against the real screen.

### Buttons — `primitives/Button.tsx`
Three variants — `primary`, `secondary` and `danger` (the last is described after the hover rules
below):
- **`primary`** — `bg-primary text-on-primary shadow-lg shadow-primary/10 hover:bg-primary-hover`
- **`secondary`** — neutral surface `bg-surface-control` → `hover:bg-surface-control-hover`. Used
  for Cancel/dismiss and for an action that is not the screen's main one.

**Every variant names its hover colour; none of them blends.** `hover:opacity-90` reads as "darken"
but means "mix in 10% of whatever is behind me", so its size and even its *direction* depend on the
backdrop: it darkened the orange by 5.1 L\* in dark mode and **lightened** the plum by 9.3 L\* in
light mode. Meanwhile the neutral swapped ramp tokens and landed 2.8 L\* from the page it sits on,
so the button dissolved into its own background on hover — which reads as "too dark" even though the
step was the same size as primary's.

**On hover a control steps AWAY from the page behind it** — *darker* in light mode, where the page
is the lightest thing on screen, *lighter* in dark mode, where it is the darkest — **unless it
already sits at an end of the ramp, where outward has nothing left; then it steps inward.** Both
brand fills are in that second case, and both are so far from the page that moving toward it costs
them nothing. One rule, one gesture, every interactive surface in the app:

**Why "away from the page" and not "always darker".** A hover that darkens in *both* themes moves
half the palette toward its own label, so contrast pays for every step and the ceiling arrives
early: the dark orange stopped at 4.75:1, and the light neutral needed 8× its old step to be felt at
all — one gesture that looked like six. Stepping away from the page moves a fill away from its label
in exactly one theme, never both, so nothing has to spend AA headroom to be noticed, and the control
always grows *more* distinct from its background under the pointer, which is what a hover means. It
is also what the app already did everywhere else: rows and cards lift to
`surface-container-highest`, subtle icon triggers to `surface-container-high`, menu items to
`surface-container-low` — all of them away from the page. The filled variants were the outliers.

**Inside a row that lifts, the lifted row is the page.** A control in a file or share row is only
ever hovered while the row is, so it steps off `surface-container-highest`, not off the background
— and `surface-container-high` sits *lighter* than that in light mode, 1.06:1, which read as no
hover at all. Transparent controls therefore hover through the `control-hover` utility, which
paints `var(--control-hover, surface-container-high)`, and the lifting rows (`FileRow`,
`ShareCard`) set `hover:[--control-hover:var(--lifted-control-hover)]` — the same
host override as `--avatar-ring`. `--lifted-control-hover` flips per theme: `surface-container-lowest`
in light (+10 L\* off the lifted row), `surface-container-high` in dark (+14) — the pair the dropdown
pills already take under the same lift. Off a row nothing changes. Covers `IconButton` (and so every
non-destructive file-row action; a destructive one is the `danger` variant and hovers to
`bg-error-container`), the `ActionMenu` `subtle` trigger and the three cluster toggles (download,
waiting, recipients); pinned by `test/invariants/control-hover-tokens.test.js` (FIX-4).

**How big the step has to be depends on how far the fill sits from the page**, because the page is
what the eye is adapted to. Near it, a little goes a long way: the light neutral is felt at 4.9 L\*,
the dark neutral and dark danger at ~5. Far from it, small differences compress and the same step
disappears — the plum used to rest at `#33253b`, 81 L\* below a near-white page, where 4.9 L\* was
*invisible to the person using it*. The two brand fills are the far ones (68 L\* below in light, 55
above in dark) and both owe ~7–9 L\*.

**`primary` in light rests dark and lightens** (`#42304a` → `#52405b`). Outward here means darker,
and the fill was already on the floor of the ramp at `#33253b` — 81 L\* below the page, where 4.9
L\* of extra black was *invisible to the person using it*. The pair moved up until the step had
somewhere to live and then turned around: the button still reads as the near-black plum at rest, and
the pointer lifts it. `accent` keeps `#33253b` and the two tokens have parted ways — the ink wants
to be as dark as it can, the fill needs headroom. `primary` is only ever a `bg-`, never a text
colour, so nothing lost contrast in the move; the label actually gains it (11.98:1 at rest).

**`primary` in dark is the same story at the other end** (`#fd9c42` → `#dd8837`). Outward there
means lighter, and that orange is close enough to the sRGB edge that +3.3 L\* was the whole budget
at full chroma — it read as no hover at all, and buying more costs 22% of the chroma, which is the
brand. So it steps down. The resting orange itself never moves.

The tonal red is also the one fill that gets painted under a foreign ink — a destructive menu item
or card action is `text-error` at rest and only meets the fill on hover, where `error` on
`error-container` is **2.94:1** in dark, under even the 3:1 non-text floor. Every
`hover:bg-error-container` therefore carries `hover:text-on-error-container` with it.
`test/invariants/control-hover-tokens.test.js` holds all of it: the direction per theme and the two
documented ramp-end exceptions, the step floor as a function of distance from the page, AA on every
label over *both* states, the neutral's clearance, and that pairing.

**The neutral base is one token, not a `dark:` variant, and that is load-bearing.** A `dark:bg-…`
utility compiles to `.dark\:bg-x:is(.dark *)` — specificity (0,2,0), the same as a `hover:` utility
— so the two are decided by source order, and the dark base happened to come later: the hover simply
never applied in dark mode. The old code only worked because `dark:hover:…` is a *combined* variant
at (0,3,0). `surface-control` flips per theme instead, so the base is (0,1,0) and hover always wins.
Prefer a theme-flipping token over a `dark:` variant on anything that also has interactive states.

The neutral is the row with the least room: a plain surface with no hue of its own, a few L\* off
the page in either direction, so both of its states have to stay a visible object — 5.9 L\* of
clearance at rest in light, 13.0 in dark, and more on hover, never less. Its dark rest was `#393f4a`
and sat too close to the page to read as a control at all; `#434955` is the same slate lifted until
the button has an edge. Same tokens for the `ActionMenu` triggers, `PathRow`'s button, and the
*unselected* All/Favorites tab on the spaces list, which are filled neutral chips and not the *lift*
pattern below. The **selected** tab wears the primary pair, hover included, so both states of that
row answer the pointer the way the Create/Join buttons beside them do; it once carried `bg-primary`
with no hover class at all, which read as the orange chip going dead under the cursor. (A
transparent control that *lifts* into a visible surface on hover — `IconButton`, list rows — is the
opposite pattern and still brightens.)
- **`danger`** — tonal `bg-error-container text-on-error-container` →
  `hover:bg-error-container-hover` (stays in the red family, never jumps to neutral).

Base: `rounded-xl font-headline font-bold transition-all active:scale-95 disabled:opacity-50`.
Sizes: `sm` (`px-5 py-2.5 text-sm`, default), `lg` (`h-14 px-5 text-lg`). Optional leading icon at
`size={20}`. `fullWidth` available; `ref` and `ariaDescribedBy` pass through for focus management
and field wiring. `ariaDisabled` is the in-flight state: it looks like `disabled` but keeps the
button focusable, so a failed save leaves focus where it was.

**Never hand-roll these classes.** Settings/list action buttons ("Export", "Load more", "Clear
filters") are all `variant="secondary"` + `className="shrink-0"`, not a local
copy of the class string — four screens once kept their own `ACTION_BUTTON` constant, and the copy
that lost its `bg-*` pair is exactly how an unfilled Cancel button shipped. The one deliberate
exception is `PathRow`'s button: it wears the same `surface-control` pair but is sized to the 48px
field beside it (`py-3.5`, not `sm`'s `py-2.5`) and carries `text-accent`, so it belongs to the path
field rather than to this primitive. Re-picking a path is that control's job — never a bare
`secondary` button next to a line of text.

### Text button — `primitives/TextButton.tsx`
The low-emphasis action: `text-sm font-bold text-secondary hover:underline`, no fill, no border. For
the places a filled `Button` would outweigh what it does — the "Show all / Show fewer" toggles in
the 300px sidebar tiles, where a `px-5 py-2.5` pill would dominate the roster it reveals.

`-m-1 p-1 rounded-lg` is the focus-ring gutter: the padding gives the ring room off the glyphs, the
equal negative margin takes it back, so the label occupies exactly the box it would with no padding
and nothing around it shifts.

**Right-align it from the parent** (`justify-end` / `justify-between`), never with `ml-auto` on the
button — `ml-auto` and `-m-1` set the same property and stylesheet order, not class order, decides
the winner.

**A sidebar toggle sits at the card's right content edge, in every state.** Left-aligned it lands in
the eyebrow column (`text-xs font-bold uppercase text-secondary`) wearing the same amber and weight,
and reads as another heading rather than the one pressable thing in the tile.
`npm run test:layout:mirrorers` measures the flush right edge on the People tile.

Still hand-rolled elsewhere: Activity Log's "Clear all" (`font-semibold`, its own padding) and
`primitives/DocsLink.tsx` (an anchor with leading/trailing glyphs, not this primitive).

### Icon button — `primitives/IconButton.tsx`
`w-10 h-10 rounded-full control-hover` — `surface-container-high`, or the lifted fill inside a file
or share row (see the hover rules under Buttons). Requires `ariaLabel`. The icon paints
`iconClassName`, `text-accent` unless given (file-row actions pass `text-secondary`).
`variant="danger"` is a destructive control: `text-error` on the button, hovering to
`bg-error-container text-on-error-container`; the icon drops any `text-*` ink and inherits —
`error` on `error-container` is under 3:1 in dark (pinned by `control-hover-tokens.test.js`,
FIX-B4-1). `ariaCurrent="page"` marks a control that leads to the screen the user is on.

**The header's controls are icon buttons**, in this order: Transfers (`layout/TransfersButton.tsx`,
`swap_vert`, opens the transfers page from any screen and wears the `surface-container-high` fill
while that page is current), Send Feedback (`feedback`), Settings, then the profile avatar. All
three glyphs are outlined at the default 24 px, so none outweighs its neighbours. Each is named by
its `aria-label` and repeats it as the tooltip.

### Checkbox — `primitives/Checkbox.tsx`
The app's one checkbox: a 20 px `rounded` box drawn over an `sr-only` native input, inside a round
hit area that hovers through `control-hover` like an `IconButton` (`md` 40 px for a row control and
the top box, `sm` 32 px for a dialog row). Unchecked it is `border-2 border-on-surface-variant`,
not `border-outline`: outline measures about 2.3:1 on a dark file row, under the 3:1 non-text
floor. Checked or mixed it is `bg-primary` with an `on-primary` check or dash; `mixed` sets the
input's `indeterminate` flag, which reaches the AX tree as a mixed state. The focus ring is drawn on
the box (`peer-focus-visible:ring-2 ring-secondary`). `showLabel` renders the name beside the
box as the label's own text (the Feedback dialog); otherwise the name is the input's `aria-label`
(the approval list, every selection box). The change handler is backed by the click, so it carries
the shift key a range needs.

### Selection column — `batch/SelectBox.tsx`, `listing/ListControlsRow.tsx`, `batch/SelectionBar.tsx`
At rest a listing that offers selection shows one extra control ahead of the filter in the controls
row: an `IconButton` (`checklist`, `on-surface-variant`, named "Select files"). It opens the column
with nothing selected, because a box that ticked every file on its first click selected more than
the user asked for. While the column is open the top box takes its place, an ordinary tri-state
select-all, and takes the focus the button held. While the column is open the scroll pane's left padding grows
from `pl-1` to `pl-14` (the box's 40 px plus the row gap of 12 px, `SELECTION_GUTTER`), so every
row slides right and its `SelectBox` sits in the gutter at one x whatever the tree depth
(`left: -(52 + depth × 24)`, each `FolderTree` level being `pl-6`). A folder row's box is a sibling
of its disclosure button, never inside it. A selected row keeps the lift fill
(`bg-surface-container-highest`), so the state is not carried by the box alone. A row with no
batch verb and no copy on this device draws no box. An offline owner's file is the one row whose
batch verb outruns its own button: its Download is disabled on the row, but it takes part in a
batch Download, which keeps the request until the owner is back and says so in a toast. The selection strip under the controls row is
`FolderWorkStrip`'s anatomy in the neutral tone (`bg-surface-container-low text-on-surface-variant`,
`pl-4 pr-1 py-1.5 rounded-lg`), inset `ml-13` (52 px, the top box and the row gap) so it starts
where the filter field and the shifted rows start: the count, the size, how many are already on the device and how
many the filter hides, then "Deselect hidden", `Unshare N` (danger, space only), the Download split
button and `Done`. There is no Cancel: a file under way is cancelled from its row, a running batch
from the batch strip's Cancel All. A verb with nothing to act on is not shown. The count is
announced from one always-mounted polite region, which also announces the end of a selection.

**Split Download** (`SplitDownload` in `SelectionBar.tsx`, a `role="group"` named "Download"): the
main half is a primary `Button` with `splitStart` (right corners squared) and `pr-4`, reading `Download N` and, in
`font-medium opacity-80 truncate max-w-[11rem]`, "to <folder>"; its accessible name is that visible
text, "Download N to <folder>" (a voice-control user says what they see), and its tooltip the
folder's path. The chevron half is an `ActionMenu` `split-end` trigger. When the space's folder is
on a drive that is not connected, the main half is `aria-disabled` (it keeps focus and its name) and
the sentence adds "<folder>: drive not connected"; a click on it re-probes the drive (a re-plugged
one enables it at once), and the chevron's menu still works. Each half highlights on its own on hover, but neither shrinks on
press (`active:scale-95` is left out of both), so the pair presses as one shape.

### Batch strip — `batch/BatchProgressStrip.tsx`
One strip for the downloads under way in a listing (a browse folder, or the space's loose files),
in the folder band (after the derived strips) or the space's pinned slot above its list: the info
tone (`bg-info-container text-on-info-container`), a `download` icon that pulses while something
moves, "Downloading N files · M done · S left" ("N downloads paused" when every one is paused), a
`DownloadProgressLane` named "Batch download progress", and `Cancel All` (secondary), which cancels
every download the strip counts. It is derived from the rows (`model/batch-progress.js`), not from
what was clicked: it shows whenever two or more files are downloading, waiting, verifying or
paused, or for any batch the user started here, so it survives a restart, an owner going offline,
and files started one click at a time. A batch adds its finished files ("M done") while it runs.
Not a live region: its counts change twice a second, so `batch/BatchAnnouncement.tsx`, an
always-mounted polite region of its own beside the strip, says "Batch download started" once and
"Batch download finished" once.

### Toggle — `primitives/Toggle.tsx`
Full-width `role="switch"` row, `p-6`, label + optional description on the left, a 48×28 pill track
on the right with a 16px translating knob. Hover lifts to `bg-surface-container-high/50`; focus
wears `row-focus` (see the row-group pattern).

- **On** is a `primary` track with an `on-primary` knob. **Off** is a 2px `on-surface-variant`
  outline and an `on-surface-variant` knob, with no fill — the same rule `Checkbox` applies to its
  unchecked box. A fill would have to clear 3:1 against the card, and no surface tier does.
- The pill is `ToggleSwitch`, exported for the one switch that cannot be a full-width row: the
  Activity Log recording switch (`AuditRecordingCard`) sits beside the retention segments and keeps
  its own `<button role="switch">`, because it uses `aria-disabled` to keep focus through its write
  and `Toggle` uses `disabled`. It paints with `ToggleSwitch`; there is no second track.
- **Locked** (`locked` + `describedBy`, the `Lockable` props `Toggle` and `Segment` take): a value an
  organization sets. It reads like `disabled` (50% opacity, `cursor-not-allowed`) but is
  `aria-disabled`, so it stays in the tab order and its `aria-describedby` names the "Set by {org}"
  note (`ManagedNote`, a lock icon in `secondary` beside `text-sm` semibold `on-surface-variant` text)
  that follows it. Native `disabled` would drop it from the keyboard and hide the reason.

**A control's supporting text belongs on the control**, in that `description` — not in a separate
advisory block near it. A box that explains a switch two elements further down describes something
the reader has not reached yet, and if the box only appears once the switch is on it explains a
decision already made.

### Settings section composition
`SectionHeading` → **one** `bg-surface-container-low row-group` surface, and
everything the section says or offers lives on it: intro prose (`px-6 pt-6 pb-5`), then the controls
as rows, then the trailing note (`px-6 pt-5 pb-6 text-xs`). Rows own their padding — `p-6` for a
`Toggle`, `px-6 py-5` for a row with a control on the right — and carry
`border-t border-outline-variant/40` between them. `NetworkSettings` is the reference: both its
sections keep their note inside the card.

Prose does **not** float on the page between the heading and the card, and a control does **not**
get a tinted card of its own inside the section's card: a second surface nested in the first reads
as a grouping that means nothing, and `surface-container-high/40` on `surface-container-low` is the
combination that shows it. Tinted blocks are for modal panels and status banners, which sit on a
different ground. (`ActivityLogSettings` uses the same one surface but hangs its note outside as
`mt-3 text-xs`; prefer the note inside.)

**A row whose control is switched off dims with it** — `opacity-50` on the row's identity and its
badges, and a status badge that says so rather than one still claiming a verdict that is no longer
being applied. Whatever *manages* the row — its overflow menu — stays at full strength: dimming is a
statement about the setting, never a reason to strip the only way to change it.

### Dropdown button — `primitives/ActionMenu.tsx`
The one dropdown primitive; react-aria `useMenuTrigger` with a portalled popup that tracks the
trigger on scroll/resize. Four trigger variants, and a labelled trigger always carries a trailing
`keyboard_arrow_down` that rotates 180° when open:
- **`primary`** (default) — the labelled `bg-primary` key action ("More" in Space/Folder View).
- **`subtle`** — the icon-only `w-10 h-10 rounded-full` trigger: the three-dot menu (`ShareCard`)
  and a file row's Download ("Download to…").
- **`neutral`** — the labelled trigger wearing the **secondary-button** tokens (`surface-control` →
  `surface-control-hover`, `text-on-surface-variant`). For a row of sibling menus where none is the
  screen's main action — the Activity Log filter bar — and the controls row's Downloads-to button.
  Three `primary` triggers side by side would read as three CTAs. `triggerTone="warning"` swaps the
  fill for `bg-warning-container text-on-warning-container` (a folder whose drive is not
  connected), and `maxWidthClass` truncates the label inside a bounded trigger.
- **`split-end`** — the chevron-only half of a split button: `bg-primary rounded-l-none px-2.5`
  with the `split-divider` utility, a 1 px hairline in `on-primary` at 28 % that reads in both themes;
  it does not shrink on press, like the `splitStart` Button it pairs with.

Menu items may omit `icon`; a fixed-size blank keeps labels aligned. An item may carry a second line
(`description`, `text-xs text-on-surface-variant`, linked as the item's description) and a rule above
it (`separatorBefore`; a `danger` item always gets one). A popup may open with a `heading`
(`text-xs font-bold uppercase tracking-wide text-secondary`, not focusable). An item that carries
`checked` is a choice: it renders as `menuitemradio` with `aria-checked`, the chosen one marked by its
`check` icon; an item without it (an action such as "Choose Folder…") stays a `menuitem`. The menu
keeps no selection of its own — picking any item is an action. `onOpen` runs when the popup opens.

**The Download-to menu** (`hooks/useDownloadTo.ts` `menu(onPick)` builds it — heading, width and
items — for every surface): heading "Download to", the space's folder first and checked, then every
other recent folder (`folder` icon), each with its path (home as `~`) on the second line; a folder
whose drive is not connected stays in place, disabled, with "· drive not connected", and opening the
menu then re-probes the drives; then a rule and "Choose Folder…" (`folder_open`), which opens the
system picker at the current folder. The popup is `min-w-[17rem] max-w-[22rem]`. A row's Download,
the split button's chevron and the controls-row button all open it; a pick from the first two
downloads there and makes the folder the space's, a pick from the controls row only changes the
folder.

### Segmented control — `primitives/SegmentedControl.tsx`
A pill `bg-surface-container-high p-1 rounded-full` of `aria-pressed` `<Segment>` buttons (no
`role="group"`, no description line); the selected one lifts to
`bg-surface-container-lowest shadow-sm font-semibold`, the others stay
`text-on-surface-variant font-medium`. Used by Appearance (theme + zoom), Network (transfer caps,
relay mode), Activity Log settings (retention) and the Activity Log category filters — the last
through `wrap`, which softens the track to `rounded-3xl` because `rounded-full` on a two-row group
reads as a lozenge.

**A segment reserves its selected width in every state.** The weight change is the whole reason this
is a primitive: sized to the weight it is currently painting, each press widened one label and
narrowed its neighbour, so the whole track resized under the pointer. Each label therefore renders
twice in one grid cell — the visible copy and an `invisible font-semibold` ghost that fixes the
width (and, being `visibility: hidden`, stays out of the accessibility tree).
`npm run test:layout:segments` pins it in real Chromium.

`components/modals/InviteModal.tsx` keeps its own expiry group: `flex-1` equal-width segments in a
`rounded-xl` track, `font-bold` in both states — a different shape that cannot jitter.

### Text field — `primitives/TextField.tsx`
Label, input, help line and error message as one control. It owns the association a hand-rolled
field keeps getting wrong: `aria-invalid` when it fails, and an `aria-describedby` that resolves to
its help text and its error together. The surface is `fieldSurface(fill)` —
`border-none rounded-xl px-6 py-4 text-accent font-medium` with the `focus-ring` (a **ring**, not a
border) — exported so a `<textarea>` is the same box with a height (`FeedbackModal`) and the Command
Palette's combobox the same box with no label.
- **The fill follows the ground, never the caller** (`primitives/FieldGround.tsx`): a field in a
  modal panel (`-lowest`) is filled `-low`, because `Modal` wraps its contents in
  `<FieldGround fill="low">`; every field outside a modal sits on a `-low` card and takes the default,
  `-lowest`. `TextField`, `SearchField` and `PathRow` read it with `useFieldFill()`.
  `fieldSurface(fill)` takes it explicitly, since its callers render the `Modal` themselves.
- **The placeholder is `FIELD_PLACEHOLDER`** (`on-surface-variant/85`): the lowest step that clears
  4.5:1 on every field fill in both themes. Never a border token (`outline`, `outline-variant`).
- **Fields have no boundary, by design** (§1, depth through tiers, not lines): a field's edge against
  its host is 1.1–1.2:1. The label identifies it; for a search field, the glyph and placeholder.
- `error` renders an `InlineError` and marks the field invalid; `help` stays put beneath it, because
  the two say different things. `invalid` + `describedBy` are for a field whose failure is reported
  elsewhere on the form (`JoinSpaceModal`: one message under both boxes).
- `mono` for a pasted key or invite code; `tabular` for a number edited in place (the Network
  transfer limit).
- Account, Onboarding and the Network transfer limit are `TextField`s on `-low` cards.
- Pinned by `test/invariants/field-contrast.test.js` (the arithmetic) and
  `npm run test:layout:case -- fields` (the painted colours).

### Search field — `primitives/SearchField.tsx`
A search glyph inset on the left (`text-on-surface-variant`), `pl-11`, `text-sm`, an `on-surface`
value and `FIELD_PLACEHOLDER`, named by `aria-label`; the glyph and placeholder stand in for a label.
Its fill follows the ground like every field: `-lowest` on the Activity Log's `-low` card and on the
screen background under the list filter, where it is as far off the page as `-low` would be
(1.05 light, 1.10 dark) and, unlike `-low`, never the fill of the dark file rows beneath it.
`compact` is the list filter's `py-2.5` (`ListControlsRow`). `endInset` keeps the text clear of overlays the caller
places at the right end (the filter's count and clear button).

### Field label — `primitives/FieldLabel.tsx`
`font-headline text-sm font-bold text-accent px-1`, and the element is the point: `htmlFor` renders
a `<label>` for a real form control (a `PathRow` field included), `id` renders a `<span>` for
something that is not one (the icon picker), which points `aria-labelledby` back at it.

### Inline error — `primitives/InlineError.tsx`
The `text-error` sentence under the thing that failed, with `role="alert"` so it is announced when
it appears. `size="sm"` under a field, `xs` in a dense row. `FileRow` is the one exception: its
error rides inside the meta paragraph as a `<span>` so a failed row keeps its resting height.

### Callout — `primitives/Callout.tsx`
A boxed sentence inside content that the reader should not skim past: `rounded-xl p-4 flex
items-start gap-3`, a 20px icon (`shrink-0 mt-0.5`), an optional bold title, a `text-sm
leading-relaxed` body. Pick the tone by what the text says, not by how loud it should look:

| Tone | Says | Surface | Icon / text | Default icon |
|---|---|---|---|---|
| `note` | context, or a caution about an action the reader is about to take | `surface-container-low` — the text-field gray | `text-secondary` / title `on-surface`, body `on-surface-variant` | `info` (`warning` for a caution) |
| `warning` | a condition that holds right now and limits what the reader can do | `warning-container` | `on-warning-container` throughout | `warning` (a role icon such as `lock` where it reads better) |

- A warning icon on the gray `note` reads "take care"; amber means "limited right now". Amber in a
  dialog where nothing is wrong yet spends the colour that a real condition needs.
- **Never** `surface-container-high` (lighter than the panel in dark, so the plate outshouts the
  dialog) and **never** solid `warning` (chips only).
- The icon is `aria-hidden`; the words carry the kind. `role="status"` only when the callout appears
  in response to input (the below-floor limit, the relay-removal confirm); `id` when a field points
  `aria-describedby` at it.
- Callers: recovery-key backup ("Keep this safe"), invite notes, the connection-problem "still
  works" line, the space file list's may-be-incomplete line, the partial-count line in the mirror
  dialog and the mount preview (`note`); mirror read-only, relay removal, the below-floor transfer
  limit (`warning`).
- Not a callout: error boxes (`error-container`), toasts, the update banner, the folder work strip,
  and any note inside a `surface-container-low` card. The `note` plate is that same token, so it
  would vanish into the card (the field-fill problem under Text field); the storage card's
  partial-total line is a plain `text-sm text-on-surface-variant` sentence instead.

### Path field — `path/PathRow.tsx`
**Every** filesystem path the user can act on, in a modal or on a settings screen, always the same
shape: a filled `px-5 py-3.5 rounded-xl` **text input** in `font-mono text-sm text-accent`, on the
fill its ground gives (`useFieldFill()`). There is no second form — a bare line of path text next to
a `secondary` button is the drift this replaced.

- **Editable** — the `surface-control` Browse…/Change button sits beside the field, and the field
  takes a typed or pasted path on **Enter or blur**, never per keystroke: every take runs a
  filesystem check or applies a setting, and the caller checks a typed path exactly as it checks a
  picked one. While an edit is pending, Enter takes it and Escape reverts it rather than confirming
  or dismissing the dialog. The props pair `onAction` with `onCommit`, so a picker never comes
  without a typed path.
- **Fixed** (an organization's folder, a source that cannot move, a locked setting) — the same field
  `readOnly`, with the `CopyButton` icon inside its end. No button: its absence is what says the path
  cannot change. Selectable, and announced as read-only text with the whole path.
- **No placeholder.** The label above says what goes in, as platform path fields do. A path still
  loading reads "Loading…" in the placeholder's muted text.
- **Long paths** — an input cannot middle-truncate, so a field without focus is scrolled to its
  end (re-applied on resize and once fonts land): the folder's own name stays visible. `title`
  carries the whole path.

The field is a form control, so it is named by a `<label htmlFor>` (`FieldLabel htmlFor`), or by
`aria-labelledby` on a section heading where there is no label. The two mount wizards reach it
through **`path/MountPathField.tsx`**, which adds the label and its `role="alert"` validation line.

`FilePath` renders path text where a field would be wrong — rows of a file list, the data folder on
the storage card beside its own Copy. It keeps **exactly one flexible run** next to its pinned
final segment: ranking two shrinkable spans by `flex-shrink` does not work — once the first freezes
at zero width Chromium leaves the rest overflowing.

**Names are middle-truncated, never cut at the end or before the extension.** File, folder and
share names on cards, folder rows and the Mirror to Disk owner line go through
`primitives/FileName.tsx`, and a confirm-modal title through `FilenameTitle`; both measure against
the real font (`hooks/useFittedName.ts`) and render one text node that keeps the beginning and at
least half of the ending (`XXX-X002_T001…_01_part01.mov`). A file's extension (a short final dot
segment with no spaces) stays whole; a dot earlier in a name is just text. Cuts fall on whole
characters. `FileName` keeps an invisible full-length sizer so its intrinsic width is the whole
name's — the row's lane never gains room from a cut.

The full name is the hover `title`: on `FileName` itself, and on a wider `role="none"` block where
the tooltip should cover more than the name — a file card's icon-and-name block, a folder row's
button wrapper, a share card's nav-button wrapper. Never on a button that has an `aria-label` (it
would become a duplicate description), and never on a block holding the lane, the actions or the
download list (their controls would show the file name). A file row inside a folder shows its path
within the share. `npm run test:layout:case -- truncation` pins the cards, `-- modaltitle` the
dialog titles.

- **The label follows the state, not the caller.** No path yet → `pathField.browse` ("Browse…"); a
  path in the field, **or one still loading** → `actions.change` ("Change"). Callers used to pass it
  and had picked four different strings for the one action. There is no override: the one that
  replaced those four was forbidden to every caller by the same test that introduced it.
- **`loading` is a third state, not an empty path.** The folder for new spaces always resolves to
  something — the stored one, else the host's downloads folder — so a read still in flight is a path
  whose text has not arrived, not the absence of one. Conflating them offered a first pick for a folder that
  already exists and flipped the button label when the read landed. The field says
  `pathField.loading` and the button already reads "Change".
- **The empty-state text is `text-on-surface-variant` italic, never `text-outline`.** It is a span,
  not an input placeholder, so it takes full opacity rather than `FIELD_PLACEHOLDER`. `outline` is the
  badge/dropzone *border* token; as the field's only content it measures 2.63:1 (light) and 1.90:1
  (dark) at 70% opacity, well under the 4.5:1 AA floor. The muted-text token clears it in both
  themes (8.4–12:1), and italic is what still reads it as a hint.
- **The fill follows the ground**, the same `FieldGround` rule as Text field: `-low` in a modal
  panel, `-lowest` on a settings card, which is itself `-low` and would swallow a `-low` field.
- **Omit `onAction` for a display-only row** — the field stays and the **absent button** is what
  says the path is fixed. That is how Edit Folder shows a healthy owned source, which must not be
  re-pointed outside the Locate flow.
- `actionRef` forwards to the button, for `EditSpaceModal`, which hands focus back to it after "Use
  default folder" unmounts itself.
- Pass `ariaDescribedBy` with the ids of the field's label and description: the button's own name is
  just the verb, so on its own it announces as a bare "Change".

### Modal — `primitives/Modal.tsx`
react-aria `useDialog` + `<FocusScope contain restoreFocus>`; `role="dialog" aria-modal="true"`.
**The dialog owns Enter and Escape — no modal binds a key on its own field.** The decision is one
pure function, `primitives/modalKeys.ts`, unit-tested in `test/invariants/modal-keys.test.js`:
- **Escape** dismisses, and so does a backdrop click — both only when `isDismissable`, and so does
  the global `CLOSE_MODALS_EVENT`, so a hotkey cannot tear down a dialog holding a running
  operation.
- **Enter** fires `onConfirm`, unless the focused control owns Enter itself (a textarea, a button, a
  link, a select, anything contenteditable, or a widget role that binds it — the command palette).
- **Cmd/Ctrl+Enter** fires `onConfirm` from anywhere, including a textarea. It is the only way to
  send Feedback from the keyboard, and it is in the cheatsheet like every other chord.
- **No `onConfirm` means no keyboard confirm.** The destructive confirms deliberately pass none,
  declare `role="alertdialog"` with `ariaDescribedBy` pointing at their body text, and put
  `autoFocus` on Cancel: an alert dialog rests on its least destructive action. All of that is
  **`modals/ConfirmDestructiveModal.tsx`** (Remove file, Delete folder, Leave space, Delete activity
  log, relay removal) — the role and the described body are one contract, so neither is a prop.
- **Initial focus** is the first field with `autoFocus`, else the panel itself — never the header ✕.
  (`FocusScope`'s own `autoFocus` takes the first *tabbable* element, which is that ✕, which is why
  Enter used to cancel dialogs that wired no confirm.)
- Enter should reach the **primary button of the current step**: a wizard wires its "Next" as well
  as its final action, and a two-state dialog wires the "Done" of its second state.
- Panel default:
  `glass-modal w-full max-w-xl rounded-3xl shadow-2xl shadow-black/30 overflow-hidden` (override
  `max-w-*` per modal; `max-w-md` for compact/confirm, `max-w-2xl max-h-[80vh]` for What's New).
- Anatomy: header `px-10 pt-10 pb-6` (title + close `IconButton`) — **one component,
  `components/primitives/ModalHeader.tsx`**, used by every dialog including the purge confirm that
  `screens/settings/ActivityLogSettings.tsx` mounts inline; `keyboard/ShortcutsHint.tsx` and
  `keyboard/CommandPalette.tsx` are the two `<Modal>` consumers with no header row. It takes either
  a `title` string or a `titleNode` (a `<FilenameTitle>`), an optional `description` in one of two
  sizes, and a close button that can be disabled or omitted. Body: `px-10 pb-10 space-y-{4–8}`.
  Footer: **`components/layout/ModalFooter.tsx`**, one layout for every dialog — `lg` buttons
  (`h-14`) sharing the row equally (`gap-4`, each `flex-1`), the secondary answer first and the
  primary last; a single button fills the row. The shapes it carries:
  1. A single full-width `lg` button (Done, Join, Save).
  2. **Confirm/destructive** — Cancel(`secondary`) + Action(`danger`).
  3. **Wizard step** — Cancel(`secondary`) + Action(`primary`), the action carrying a trailing
     `arrow_forward`. Owned by **`modals/MountWizardStep.tsx`** (header + body slot + this footer),
     which Add Folder and Mirror to Disk both render; their shared second step is
     `modals/ScanPreviewModal.tsx`, and the state machine behind both — validate, scan, commit — is
     `hooks/useMountWizard.ts`.
  A note that belongs with the buttons (the diagnostics file's size) sits above the footer, never
  in it.
- **Headings are Title Case** in English: screen titles, section headings, dialog titles that name
  the dialog, and a screen's name wherever it is quoted ("Settings → Activity Log Settings", "Open
  Network Status"). A heading that is a sentence — an empty state, a question, a status ("No spaces
  yet", "Start fresh?", "Backup is on") — stays sentence case, as do row labels, buttons and body
  text. Other locales follow their own language's rules.
- **Destructive intent is carried only by the `danger` button** — titles and body text stay in
  normal `text-accent` / `text-on-surface-variant`.

### Transfer Details — `activity/TransferDetailsModal.tsx`
Opened from an Activity Log transfer row that carries timing, by an `info` `IconButton` at the row's
right edge named "Transfer Details: <file>" (an `info` icon, as everywhere a control opens details;
never a chevron, which would read as navigation). Default panel, one `dl` of figure tiles
(`grid-cols-3 gap-3`, each `bg-surface-container-low rounded-xl p-4`: a `secondary` caps label, an
`accent` headline value, an `on-surface-variant` note), the speed curve in `chart-1` with a dashed
average line and the pauses as `surface-container-high` bands, the `VerifiedCheck` beside its own
label (the same mark and string as the file row) with Check a File as a `TextButton`, and footer
shape 1 (Done). The curve is described to assistive tech by its caption; the SVG is hidden.

### Toasts — `components/toast/`
Bottom-center stack: `fixed inset-x-0 bottom-6 z-[60] flex flex-col items-center gap-2`,
`role="region"`, scrolling inside the window (`max-h-[calc(100vh-3rem)] overflow-y-auto`) with the
newest toast kept in view. Four visible: past that the oldest auto-dismissing toast makes room,
never a sticky one and never one under the pointer or focus, so the stack grows only when nothing
else can go (`toastStack.js`). Default 5s, **pause on hover/focus** with a circular SVG progress
ring on the close button. Each toast: `rounded-lg px-4 py-3 shadow-lg`, icon + message + optional
action, slide+fade (`translate-y-2`). Variant **backgrounds** map to tokens —
`error`→`error-container`, `warning`→`warning`, `success`→`success`, `info`→`info` — but the **body
text** is always the regular foreground `on-surface-variant` (`#4a454b` light / `#ebe2d2` dark), not
a status tint; the status hue lives only on the **icon** (`iconColor`). Exception: `warning` keeps
dark `on-warning` text because its container stays bright yellow in dark mode. A11y: error =
`role="alert" aria-live="assertive"`, others = `status` / `polite`.

**Identical text collapses by itself.** A toast with no `id` derives one from its variant and its
message (`toastKey`), so the same sentence said twice replaces rather than stacks — a user retrying
a failing action sees one banner, not one per attempt. Every replacement remounts its toast: the
countdown restarts from the full duration and the `role="alert"` node is new, so the repeat is both
seen (it re-pops) and announced. Pass an explicit `id` only when *different* text has to replace
what is on screen — the fault bridges below — or when two same-worded toasts really must coexist.

**Toast vs. banner — when to use which.** A **persistent, app-wide fault that blocks one subsystem**
(network down, download folder unreachable) is a **sticky toast**, not a banner: `duration: 0`, a
stable `id` so re-detection replaces rather than stacks, an `action` pointing at the screen that
fixes it, and a `success` toast on recovery. Drive it from a renderless *bridge* component that
watches the state and emits transitions — `toast/bridges/ConnectivityToastBridge.tsx` and
`toast/bridges/DownloadFolderToastBridge.tsx` are the two worked examples; copy their shape rather
than inventing a surface. Toasting only on a **transition** is what lets a dismissed toast stay
dismissed while the fault persists. The download-folder one names the first joined space whose
folder cannot be reached (`model/download-folder-toast.js` decides), and its action ("Choose another
folder") opens that space, whose controls row then shows the Downloads-to button in the warning tone.
When no space uses that folder any more while it is still gone (the space moved off it, or was
left), the toast is dismissed; "available again" shows only when the folder actually came back.

**A space's download folder changing is one info toast**, "Downloads from <space> now go to
<folder>", from `toast/bridges/DownloadToToastBridge.tsx` whatever changed it, keyed per space. A
batch toasts only what it has to add — its counts ("2 already on your device") — and leads them
with the same sentence only when the worker reports the folder moved (`folderChanged`,
`model/batch-toast.js`), under the same id, so it replaces the bridge's toast rather than stacking;
a batch with nothing to add, or whose every request was refused, says nothing. A download into the
folder the space already uses raises none.

The **top-nav banner slot is reserved for `UpdateBanner`** — an informational notice that cannot
resolve itself (the update is staged until the app restarts) and so needs manual dismissal. When
the update mode is not automatic, the same banner announces a version waiting for the go-ahead with
two actions instead of one: Later (dismisses it for that version) and Update, the filled
`bg-secondary` action. It is
the only banner, and it owns `--banner-h`; adding a second one means reworking that variable's
ownership and every screen's scroll-height math, so reach for a toast first. Per-*screen*
affordances that are neither (a pending join request inside a space) are ordinary in-screen cards —
see `cards/JoinRequestCard.tsx`, which despite its name is a card, not a banner.

**The Spaces screen has one notice slot**, between the header and the list, and it holds one card:
the backup question (`backup/BackupPromptCard.tsx`) while one is due, otherwise at most one feature
tip (`tips/TipCard.tsx`). Both are a `bg-surface-container-low rounded-xl p-6` section named by its
title, with a 40px icon tile, a headline, one or two sentences and the actions. A tip's actions are a
`secondary` `Button` that leads to the feature and one `TextButton`, "Got it"; a tip with nothing to
open (a fact about how Mirall works) has "Got it" alone. It never carries a `primary` button, so it
cannot outweigh Create Space.

### Cards — `components/cards/`
Folder rows (`ShareCard`, `folder/FolderTree`) rest on
`bg-surface-container-low dark:bg-surface-container-lowest`; file rows (`FileRow`)
on `bg-surface-container-lowest dark:bg-surface-container-low`; `SpaceCard` on
`bg-surface-container-lowest`. All lift to `hover:bg-surface-container-highest` in both themes (the
two-tier rule in §2), `transition-colors`, **no border, no shadow**:
- **SpaceCard** — `p-5 rounded-2xl`; flat-color icon tile (`gradientForSpaceId`) + an `AvatarStack`.
- **ShareCard** — `rounded-xl`, row layout, action buttons revealed on hover
  (`opacity-0 group-hover:opacity-100`).
- **FileRow** — one component for a file on the space screen (`kind="loose"`) and in a folder's
  tree (`kind="share"`): `rounded-xl p-5`, icon tile, name, one meta line (size; a loose file adds
  "Shared by …"; a copy downloaded outside the space's folder adds "In <folder>", this file's copy on
  a drive that is not connected "Saved to <folder>" (a drive root reads as the menu names it, `E:\`;
  nothing is said before the worker's path rules arrive); a failed row's `role="alert"` error rides
  the line so the row keeps its height),
  `RowLane`, then `ActionLane`. A folder row adds a leading gutter and indents its dropdown to match.
  `@container/row` lets the lane shed the status badge when narrow.
- **ActionLane** — a file row's right edge, two `IconButton` slots at a constant width so the pills
  line up down a list. Which button sits where is `model/file-row-action.js`'s one table for both
  screens: the primary (right) always shows; the secondary (left, the destructive half of a pair —
  Cancel, Discard Partial, Dismiss, Unshare) shows on row hover or keyboard focus
  (`opacity-0 group-hover:opacity-100 focus:opacity-100`) and stays in the Tab order. Destructive
  controls are the `danger` variant; an empty slot is a `w-10 h-10` spacer; a busy row shows a
  pulsing `update` icon as `role="status"` with an `sr-only` label; an offline owner's file shows a
  disabled Download named "Owner offline — download unavailable". Download itself ("Download to…",
  on an Available row and on a Drive not connected one) opens the Download-to menu; Resume acts at
  once into the row's own folder, Retry into the space's current folder for a row that failed before
  its first byte. When a status change swaps the primary control (the menu trigger for Pause, Discard
  back to Download), keyboard focus moves to the new control instead of falling to the page
  (`hooks/useKeepFocus.ts`); the lane itself is focusable (`tabIndex={-1}`, `focus-ring`) as the
  last resort.
- **MemberCard** — `flex items-center justify-between`, no hover lift; presence is a 12 px
  `bg-online` / `bg-offline` dot overlaid on the avatar's bottom-right corner
  (`border-2 border-surface-container-low` to cut it out of the image), not `Avatar`'s status ring.
  A role is text in the presence line ("Owner · Online"), never a pill or a colour: beside the row
  menu a pill leaves no room for the name in the 300 px sidebar. An owner sees an `ActionMenu`
  (`subtle` trigger, named "Actions for <name>") on every row in place of the presence tick; a
  member sees no menus. An action the owner cannot take stays in the menu, `aria-disabled`, with
  its reason as the item's second line, which wraps (`max-w-[15rem]`) where an ordinary description
  truncates. The same form switches off "Leave Space" for a space's only owner.
- **Member order** (`model/member-order.js`) — one order for the member list and every row of
  member faces (the space card, the folded Members card): online owners, everyone else online,
  offline owners, everyone else offline; by name inside a group. The viewer has no place of their
  own and can fall into the "+N". The order follows presence live; on the spaces list the faces
  hold still with the cards while the pointer or the focus is in the list. Two members with the
  same name and picture are two rows, each as they named themselves: no device label, no grouping
  or merging by name, because a name is the user's choice and proves nothing, so nothing may link
  rows by it.
- **RemovedSpaceHero** (`components/space/RemovedSpaceHero.tsx`) — what a space shows to the
  person removed from it: `PendingSpaceHero`'s layout (the remover's `Avatar` `xl`, heading and one
  paragraph in a `role="status"` region), with no header actions and no button. In the spaces list
  the space is a `RemovedSpaceCard`: `SpaceCard`'s geometry, the icon tile at `opacity-60`, and the
  waiting pill's form reading "Removed". It leaves the list once the screen was seen.
- **Navigation rows** (`components/layout/ActionRow.tsx`) — a row that leads to another screen: a
  `Tile` (`w-10 h-10 rounded-full bg-icon-tile`), label + description, `chevron_right` in
  `text-secondary`, grouped in `ROW_GROUP`. Used by Account → This device and by Network status →
  Troubleshooting (Diagnostics, Advanced details). The label is the row's `aria-label`; the tile and
  chevron are decoration. On Account, the Connection row's tile (`hub`) carries the connectivity
  state as `StatusDot`, the same 12 px bottom-right dot MemberCard uses, so state is a mark on the
  tile rather than a lamp in place of it. While the connection is not healthy the tile also wears
  the top bar's pulsing ring (`avatar-issue-pulse-warning` / `-error`) and the description becomes
  the Network status headline in `text-xs font-semibold`, `text-on-warning-container` or
  `text-error`, so the row the ring pointed at is found and says what is wrong
  (`model/profile-rows.js` → `connectionProblem`). Backup (`ProtectionDot`) and About (`about/UpdateDot`:
  `bg-online` only after a confirmed check, `bg-secondary-container` for a staged or waiting update,
  no dot otherwise) follow the same rule. `LinkRow` is the external twin: same anatomy, `open_in_new`
  instead of the chevron, and "(opens in browser)" in its name.
- **Verdict banners** — Backup, Network status and About open with one: `bg-surface-container-low
  rounded-xl p-6`, a 16 px lamp with a `ring-4` halo (`aria-hidden`), a `text-2xl` headline and a
  body inside `role="status" aria-live="polite"`, and at most one `Button` (secondary while all is
  well, primary when it is the fix).
- Lists rely on spacing + surface tiers, **not dividers** — the one exception is
  `screens/settings/StorageSettings.tsx` (`divide-y divide-surface-container-high/30`).

### Avatar — `primitives/Avatar.tsx`
Sizes `xs 20 / sm 32 / md 36 / lg 48 / xl 80` px, always `rounded-full`. Image (`object-cover`),
initials fallback on `progress-track` (the hover-proof neutral — see the token note above), or a
silhouette SVG on `surface`. Status ring via `box-shadow: 0 0 0 2px …`; offline/connecting states
animate `avatar-issue-pulse-error` / `-warning` (2.4s pulse, CSS in `tailwind.css`).

**Every avatar is recessed**, on every screen: a face is set INTO the surface rather than laid on
one, so `.avatar-recess` adds `inset 0 1px 2px var(--avatar-recess)` (`0.36` alpha light, `0.62`
dark — a deeper shadow is what makes the lip read at all on a dark surface) as an `::after` overlay.
The depth flips per theme from `:root`/`.dark` like a token, but it is deliberately not a
`--color-*` one: nothing paints with it, and every `--color-*` owes `tailwind.config.js` a utility
(`test/invariants/unused-color-tokens.test.js` holds both halves of that contract). It is a property
of the disc and not of any ring: a surface ring is the hole the disc sits in, a `status` ring is a
signal painted around it, `ring='none'` is a host that draws neither, and the lip is identical in
all three — that sameness is what makes a face read as one object across the facepiles, the member
rows, the top bar and the pickers.

The overlay is an `::after` because an inset shadow on an `<img>` is painted *under* the image
content and is never seen; that is also why an image avatar is wrapped in a span, which then carries
the box, the ring and the caller's `className`. `MemberCard`'s presence dot is positioned against
that box, so the wrapper is pinned there too. The Activity Log's actor disc
(`activity/ActivityFeed.tsx`) is the primitive when the actor has a face — your own profile avatar,
or a peer's while the row's space still lists them with one (`actorAvatar` in `model/audit-row.js`)
— and otherwise an avatar in everything but the primitive: it carries an icon, "You" or initials,
so it wears the same fill and the same class by hand. Pinned by
`npm run test:layout:case -- avatars`, which mounts the primitive in all nine shapes plus the real
hosts and sweeps the tree for a round, avatar-sized disc that is not recessed.

### Avatar stack — `primitives/AvatarStack.tsx`
Overlapping faces (`-space-x-3`) with a `+N` disc for the rest. The ring around each face is a hole
cut in the surface BEHIND the strip, so it carries that surface's **current** fill: the `surface`
prop is the resting default and a host that repaints itself under the cursor hands the lifted fill
over in `--avatar-ring` (`SpaceCard`, `PeerDownloadIndicator`, `PeerWaitingIndicator`), which is why
the prop and the variable are one contract rather than two spellings. The ring also carries
`transition-shadow`, because it rides a host's `transition-colors` fill and `box-shadow` is not in
that utility's property list — without it the hole snaps to the lifted colour while the surface it
is cut from is still fading, and reads as a rim for those 150ms. Pinned — colour in both themes and
both states, the two fades in step, and every disc recessed — by
`npm run test:layout:case -- facepile`. The `+N` disc is a fill rather than a hole, so it takes the
hover-proof `progress-track` neutral instead (see the token note above). `announce` is the choice
each site makes: `hidden` where the control around it already says who is there, `group` where the
strip is one named thing, `each` where every face reads its own name and the chip carries the
remainder.

**The strip owns its cap, and a `+1` chip is never drawn.** Call sites pass every face they HAVE
plus `max` (and `total`, when the people outnumber the avatars on hand), and `facepileSlice` in
`model/member-summary.js` decides: a lone overflow is absorbed and the strip shows one past its cap,
so the chip starts at `+2`. A `+1` occupies exactly the disc the face it hides would have — it costs
a face and buys nothing. The one case it survives is a slim roster that shipped names without
avatars: a face we do not have cannot be shown, so the remainder is still counted. Putting the rule
in the strip rather than at each call site is the point — six call sites each sliced their own list
before this, and a seventh would have sliced it a seventh way. `test/unit/member-summary.test.js`
holds the rule; the `facepile` layout case holds it in the DOM.

### Badges & status pills — `primitives/Badge.tsx`, `src/renderer/model/status-badge.js`
Pill: `rounded-full px-3 text-[10px] font-bold uppercase tracking-wider` and **always
`border border-outline`** (a deliberate border). A file row's pill also carries `srLabel` —
`"<filename>: <status>"` — because it sits apart from the name it describes and announces a bare
state without it; `cards/RowLane.tsx` renders every one of them. `model/status-badge.js` maps
every file status onto a **fixed 5-token palette**, each token one fixed meaning: 🟢 `bg-success` (on
your device — `downloaded`/`synced`, and `synced` on your own file reads `mine`, "Shared by you",
from `isOwn`), 🔵 `bg-info` (busy — `downloading` / `verifying`
(`animate-pulse`) moving bytes, `preparing` (`animate-pulse`) / `publishing` indexing them;
`waiting` is NOT busy: a download the engine holds parked behind its concurrency limit wears the
passive pill, "Waiting", with `status.waitingHint` under the name and no bar;
`publishing` is the OWNER hashing its own file ("Adding"), `preparing` a member waiting on that
hash, and neither is a transfer — the folder roll-up counts them apart from downloads), 🟡
`bg-warning` (needs attention — `paused-interrupted`, `modified` "Edited locally" (a copy changed on
this disk since it was verified; the row prints what happens next as secondary text under the file
name, `rowView.statusHintKey`), folder `missing`/`mount-point-gone`), 🔴 `bg-error-container`
(`error` only), ⚪ `bg-surface-container-highest` (passive / not-here / **all folder roles** —
`mine`/`browse`/`mirrored` — and `available`/`owner-offline`/`unavailable`, plus `queued` — an
add waiting for a publish slot, "Queued", with `status.queuedHint` under the name; no bar until its
hash starts and it turns `publishing`). Roles carry meaning by
label, not color. The `*-fixed` ramps (`secondary-fixed`, `primary-fixed`) are no longer used by
pills.

### Waiting peers on the owner's row — `cards/PeerWaitingIndicator.tsx`
While the owner hashes its own file the row is in the publish lane, and a member waiting on that
hash rides BESIDE the owner's indexing bar rather than replacing it: an `sm` avatar stack
(`announce="group"`, named "Waiting for this file: <names>", rings following the row's hover lift
through `--avatar-ring`) and a small `text-[11px] text-on-surface-variant` toggle reading "N
waiting" with the standard chevron. The toggle is named by its visible text and carries
`aria-expanded`; it opens the same `PeerDownloadDropdown` the sending indicator does, whose waiting
pills show the avatar, presence dot and name with "Waiting for indexing" in place of the bar and
percentage (an offline downloader's plain "Waiting" is a different state). The dropdown region is named
for what it lists — waiting, downloading, or both. The cluster yields width before the hash bar:
`shrink` down to a 72px floor with the count truncating, and a row under 440px sheds the stack. A
waiter never shows the `Sending` pill and never feeds the aggregate bar. Layout pinned by
`npm run test:layout:case -- waiting`.

### Who has the file on the owner's row — `cards/RecipientsIndicator.tsx`
Once a member holds the current version of a file we own, the resting row carries the same cluster
anatomy as the waiting indicator, beside the status pill: up to three of the latest recipients as an
`sm` avatar stack (`announce="group"`, named "Recently received by: <names>") with **no `+N` chip**,
and a `text-[11px]` toggle reading "15 of 19 have it" (hovering through `control-hover`) — counted against the space's admitted members
other than the owner (`model/file-recipients.js`). In a folder, a member who mirrors it is counted by
the mirror alone (`withMirrors`): they have every file, at the mirror's last update, in any sync
state — the record is one state for the whole folder, so a syncing or paused mirror still holds what
it fetched, and a file it is fetching shows as a live download. Their one-by-one downloads count
again once they stop mirroring.
Nobody yet shows nothing, so a fresh share looks as it always did. Everyone shows "All 19 have it" behind a `check_circle` in `text-on-success`,
without faces; with one other member it names them ("Bob has it"). The row sheds so the name keeps
its width: the faces show only from 680px, the sentence gives way to "15/19" under 560px, and under
520px the pill steps aside as it does beside a progress lane. The visible text never wraps; the
toggle's name is the whole sentence in one `sr-only` node, the visible copies `aria-hidden`. Pinned
by `npm run test:layout:case -- recipients`. While
downloads run, the Sending lane keeps the row and adds "15 have it" as the first meta token to
shed. The toggle opens `PeerDownloadDropdown`, which lists everyone in groups — Downloading (moving
or paused), Waiting (waiting for indexing, or offline), Have it (newest first), Not yet (online first;
an earlier version is said so) — and leaves out a group with nobody in it. A live peer sits in the
group its pill's own label names (`liveGroups` in `model/file-recipients.js`). The list is a two-column grid (`grid-cols-[3rem_1fr]`): each group
is one wrapping line of `h-7 rounded-full` pills, groups `gap-y-2` apart and never divided, and the gutter is the row's icon tile (`3rem`, then `gap-x-4`, with folder rows passing their
leading-gutter indent) so each group's 16px status icon lines up with the file icon's right edge and its pills
start under the file name. The icon stands in for a word — the
`check_circle` in `text-on-success` for Have it, `download` in `text-on-info` for Downloading,
`schedule` in `text-on-surface-variant` for Waiting, and a drawn empty ring (`border-2 border-outline`) for Not yet. The icon is not the only cue: the group's
`h4` carries its name as `sr-only` text and as the icon's `title`. A pill is an `xs` avatar with its
presence dot, the name (the part that truncates) and the state — the time it arrived
(`cards/RecipientRow.tsx`), a `w-12` bar and its percentage (`cards/PeerDownloadRow.tsx`), or the
`history` icon for an earlier version — all in `text-on-surface-variant`, the toast body text;
presence lives on the dot, never on the text colour. The pill is filled so it stands off the card in
every state: `surface-container-high` at rest (and always in dark, where it clears the hover lift by
1.68:1), swapping to `surface-container-lowest` under the card's light hover lift, where `high` would
sit at 1.06:1; the presence dot's border swaps with it. Pinned by
`test/invariants/progress-bar-contrast.test.js`. A pill's full state is its `title` and its sentence
(`sr-only`, or the bar's `aria-valuetext` with the speed · ETA the pill leaves out). Before anyone
holds the file the live pills stand alone, without a gutter. The list grows to `max-h-80`, then
scrolls.

### Transfers page — `screens/TransfersScreen.tsx`, `components/transfers/`
Every transfer on this device, grouped by space, reached from the header's Transfers control.
`PageHeader` with one secondary `Button` beside it: `Pause Downloads` while a download or a
mirrored folder is moving, `Resume Downloads` once none is and one is paused, absent otherwise. The label names downloads
because files being sent to others are not paused. Under it a `SegmentedControl` filter whose
segments carry their count (All, Downloading, Sending, Needs attention; named "Downloading, 4").
Each space is a `section` named by its `h2` (`text-lg font-headline font-bold`), led by a 40 px
`rounded-lg` tile in the space's colour and closed by an `Open Space` `TextButton`; under the name a
`text-xs` line counts its transfers and what is paused or failed. The rows are `FileRow`s with
their shipped lanes, pills and buttons: a download is its listing's row, a file being sent is the
owner's row with the Sending lane and Reveal in Folder. A folder file passes `flat`, which drops the
tree's leading gutter so every row starts on one edge. A folder this device mirrors that is not
complete here is one row (`transfers/TransferMirrorRow.tsx`), above the space's downloads: the
`ShareCard` folder tile with the mirror's lock, the folder's name, a `text-xs` line saying how many
files are to come and from whom, a `DownloadProgressLane` showing the share of the folder that is
here as a percentage (never a speed or a time; indeterminate until the count is read), a `Badge`,
and two `IconButton`s: the folder's verb and a chevron that opens the folder. Its four states use
the file pills' tones and count as a file in that state does: Syncing (`bg-info`, Downloading,
Pause), Owner offline (`surface-container-highest`, Needs attention, Pause), Paused (`bg-warning`,
Needs attention, Resume), Problem (`bg-error-container`, Needs attention, Try again). A Problem
row leads its line with the reason as an `InlineError` of size `xs`. Spaces that need the user come
first. With
nothing to show the page is one sentence; a filter that matches nothing says so in a `role="status"`
line.

The header control (`layout/TransfersButton.tsx`) is named for what is under way: "Transfers",
"Transfers — 3 active", or "Transfers — 1 needs attention". The last state also paints a 12 px
`bg-warning` dot at the icon's bottom right (the `StatusDot` anatomy, `aria-hidden`), shown only
while nothing is moving: it marks the one state the plain icon would hide. While bytes move the
icon button becomes a pill on the secondary-button fill (`surface-control`, `h-10 rounded-full`,
`text-sm font-semibold tabular-nums`) with the rate beside the icon: download, or upload when only
sending. The rate counts all transfer traffic, a mirrored folder's included. The pill reserves the
width of "999.9 MB/s" with an invisible ghost, as `Segment` reserves its bold width, so the header
does not shift while the number counts. The rate is `aria-hidden` and never in the name: it changes
every second.

**Speed tile** (`transfers/SpeedCard.tsx`, the sidebar tile anatomy): the two current rates, one
per line: a `w-2.5` dot in its series colour (`chart-1` download, `chart-2` upload) and the label
left, the figure right, since two figures as wide as "999.9 MB/s" do not fit side by side; then one 236 px chart drawing download upward and upload downward from a shared zero
line on one scale, so a small upload stays readable under a large download and the two never cross.
Lines are 2 px in the series colour over a 22 % fill of the same; grid lines are `outline-variant`,
the zero line `outline`; the two ends of the scale are labelled in `on-surface-variant` `text-[10px]`.
A direction with no traffic keeps a quarter of the other's height. The chart is `role="img"`, named
with the window and both rates; the figures are the readable source. Hover shows a crosshair and a
`surface-container-lowest` tooltip with the time and both rates. A `SegmentedControl` picks the
window (5 min, 1 hour, Today).

**Transfer Limits tile** (`transfers/TransferLimitsCard.tsx`, the sidebar tile anatomy): one row per
direction, the label (`font-semibold text-accent`) left and an `ActionMenu` `neutral` trigger right
that shows the current limit and is named "Download limit: 5 MB/s". The menu holds the presets of
Network settings as radio items with the current one checked, then "Custom…" under a rule, which
opens Settings → Network: a typed limit has one home. A limit that is no preset shows in KB/s with
nothing checked. A `TextButton` "Network Settings" sits right-aligned below. With no limit read yet
the tile shows the loading line, never "Unlimited". Both screens write through
`hooks/useBandwidthLimits.ts`, so there is one stored pair of limits.

### Folder screen bands — `screens/FolderScreen.tsx`
Three slots, one rule: **tiles state, the header acts, the strip acts for now.**
- **Header** — back · title · role line · one primary button + `More ▾`, the same pair for an owned
  and a mirrored folder (browse has the primary alone). No owner avatar: the People tile names them.
- **Work strip** (`folder/FolderWorkStrip.tsx`) — a full-width band *outside* the scroll pane,
  present only while the folder is working, paused or broken, so its height returns to the file pane
  when it clears. One tone per condition (`bg-info-container` busy, `bg-warning-container` paused — the
  container pair, per §2 — `bg-error-container` broken, `bg-surface-container-low` informational)
  and at most one verb.
- **Controls row** (`listing/ListControlsRow.tsx`, shared with the space screen) — pinned directly
  above the first file row and never scrolling with it: the Select files button (the top selection box while the column is open) on a browse folder,
  the filter field (count and clear *inside* the field), the Downloads-to button, then Expand all.
  The Downloads-to button (`listing/DownloadsToButton.tsx`, a `neutral` `ActionMenu` bounded to
  `max-w-[16rem]`) names the space's folder with a `download` icon; with the drive not connected it
  turns `warning` and reads "<folder> · not connected" (its accessible name contains that text). It
  shows where something can be downloaded (a browse folder, a space with another member's file) and,
  on the space screen, while the space's folder is not connected (`model/download-folders.js`
  `downloadsToShown`); it steps back while selecting, when the split button names the folder, and
  focus it held then moves to the row's first control (the top box) rather than the page. The
  selection strip sits under the row, the batch strip
  rides in the band above.
- **Tiles** — `cards/FolderPeopleCard.tsx` (owner + `Mirroring · N`, the section absent at zero) and
  `cards/FolderStatsCard.tsx` (size, file count, and a status pill top-right drawn from the same
  five-token `model/status-badge.js` palette the file rows use). Neither carries an action — the
  only control in either is People's *Show all*, which reveals more of the same status.

### Progress bar — `primitives/ProgressBar.tsx`
`h-1.5 bg-progress-track rounded-full` track, `bg-on-info` fill,
`transition-all motion-reduce:transition-none`, `role="progressbar"` (no `aria-live` — frequent
updates would spam screen readers). Every bar — this primitive, `DownloadProgressLane`,
`PeerDownloadIndicator` and `PeerDownloadRow` — shares that track/fill pair, except a lane on the
info strip (`host="info-container"`), which takes the strip's own foreground for both (§2).

About's update card (`about/UpdateVerdictBanner.tsx`) shows a `DownloadProgressLane` under its
sentence while an update downloads: the percentage once the download is sized, the indeterminate
sweep before that, and a standing bar while no peer is left. The lane sits outside the card's
`role="status"` region, so progress is never announced per change. The update mode is
set in Settings → General, in `screens/settings/UpdateModeCard.tsx`: the
card surface with a label and a `SegmentedControl` (Automatically · Notify me), and one sentence
below that says what the shown mode does; every segment is described by it. Each sentence fits one
line in every language, so the card keeps its height when the mode changes. On a copy that does not
update itself the segments are locked, none is pressed, and the sentence says why.
`npm run test:layout:case -- updatemode` pins it in real Chromium.

The transfer-row variant — `primitives/DownloadProgressLane.tsx` — adds a meta line (speed · ETA,
ETA alone, or downloaded-so-far) and an **indeterminate** mode used while the ETA is still warming
up (no stable rate yet). Indeterminate renders a 40%-wide `on-info` segment that sweeps the track
(`.progress-indeterminate`, keyframe below) and, per the ARIA progressbar contract, **drops
`aria-valuenow`** while carrying the state in `aria-valuetext` — the ETA token when one is warming
up (`format.etaEstimating`, "Estimating…"), else the caller's `indeterminateText`
(`format.progressUnknown` for a strip that has no rate to estimate from, as `FolderWorkStrip` does).
Determinate mode keeps `aria-valuenow` + the width fill.

### Storage meter and category rows — `components/storage/`
`StorageMeter` is a full stacked bar, `h-2 rounded-full overflow-hidden flex gap-0.5`, with no track:
every byte belongs to a category, so an empty-looking stretch would read as free space. Segments
split the width by size (`flex-grow` = bytes, `basis-0`, never narrower than 3px), with a 2px gap of
card surface between them. It is `role="img"` with one `aria-label` naming every category and its
size; the segments are `aria-hidden`, so the rows stay the readable source. `StorageCategoryRow` is
a list item named "heading, size", with a leading `w-2.5 h-2.5` dot in its segment's colour, a
description of what the data is (how it is freed is said once, in the card's intro), an optional
text action under it (Open, which goes to the space; Manage Activity Log) and the size on the right. A space's row is
titled "Space: name". Each category keeps its slot: spaces `chart-1`, index `chart-2`, Activity Log
`chart-3`, download history `chart-4`, installed version `chart-7`, app updates `chart-5`, other
`chart-6` (which also holds old versions of Mirall's own records), in that meter order. The installed
version is the update store's copy of the running build, kept so the next update downloads only what
changed; app updates are a downloaded update not installed yet and older versions a prune clears. The "Free up" row keeps its
status text in a polite live region and runs the shared `ProgressBar` while it works.

### Collapsible card — `primitives/CollapsibleCard.tsx`
`bg-surface-container-low rounded-2xl p-8`; header is a disclosure button carrying the standard
chevron (below), wrapped in a real `<h3>` — a card that folds must not drop out of the heading
order, and its non-folding siblings all title themselves with an `<h3>`. Open by default, and
uncontrolled unless the caller passes `open` + `onOpenChange`.

**Which sidebar tiles fold, and why.** The rule is by kind, not by screen:

| | Folder view | Space view |
|---|---|---|
| **People** — folds, header count | `cards/FolderPeopleCard.tsx` | `cards/SpaceMembersCard.tsx` |
| **Size** — never folds | `cards/FolderStatsCard.tsx` | `cards/SpaceStorageCard.tsx` |

The size tile can't fold because `FolderStatsCard`'s top-right corner is taken by the status badge,
which is exactly where the chevron would go; Space Storage gave up its fold to match rather than
leave one of the pair odd. The people tile is the one worth folding — it is the tall one, and its
roster is the part you dismiss once you've read it.

Both people tiles keep their fold per space for the session (`hooks/useSpaceCardState.ts`), as does
the Members card's avatar-stack-vs-list choice, so leaving and coming back restores what you left.
Fold and stack-vs-list are independent — a collapsed Members card still holds an expanded list
underneath — and a space you have not touched opens at the defaults. The People fold is keyed per
**space**, not per folder: the store is pruned against the live space list, so a shareId key would
read as a dead space and be swept.

### Disclosure chevron (expand / collapse affordance)
Every expand/collapse control — `CollapsibleCard`, the `NetworkStatus` sections, the Storage
Settings "Show details" row — points **right when collapsed, down when expanded** (never up), in the
muted affordance color **`text-outline`** (not `text-on-surface-variant`). Two equivalent
implementations ship; either is fine, but match the surrounding screen:
- **Rotate** — a single `chevron_right` with `transition-transform duration-200` and `rotate-90`
  when open (animates right → down). Used by `CollapsibleCard`.
- **Swap** — `name={open ? 'expand_more' : 'chevron_right'}`, no animation. Used by `NetworkStatus`
  and `StorageSettings`. Never use `expand_more` + `rotate-180` (a down → up flip): the resting
  state must be a right-pointing chevron, so a closed row reads as "opens downward."

### Drop zone — `components/share-drop/DropZone.tsx` + `DropOverlay.tsx`
Resting zone: `border-2 border-dashed border-outline bg-surface-container-low rounded-2xl` — the
"Drop to Share" title + "Share…" picker. A drag anywhere over the space-view content grid promotes
it to a full-bleed **`DropOverlay`** (`absolute inset-x-0 bottom-8 top-4 z-20 rounded-2xl`: its top edge is
the resting zone's, the grid's `pt-4`, so the crossfade does not jump; same
dashed `border-secondary` + `bg-surface-container-high/90` tint as the legacy drag-over state,
scaled up, with the file/folder icon + "Release to share …" subline). The resting zone crossfades
out (`transition-opacity`) as the overlay fades in. While it fades out the overlay keeps the icon
and subline of the drag that just ended, so it never shows an empty "0 files" state. Detection lives at the grid root
(`useDragShare`, `hooks/`); the overlay is `aria-hidden` (pointer-only — keyboard/AT use the
"Share…" menu). Crossfade respects `prefers-reduced-motion`.

### Icons — `primitives/Icon.tsx`
Inline **Material Symbols** SVG paths (`viewBox="0 -960 960 960"`, `fill="currentColor"`); the
`IconName` union in `Icon.tsx` is the inventory. Default size 24. Every glyph is the same export,
Outlined at weight 400 and optical size 48 (a 1.5 px line at 24 px): a glyph taken from the 24 px
optical size draws a 2 px line and looks heavier beside its neighbours. **Outline is the resting
form everywhere; fill means "on"** (the favourite star) and is never used for emphasis, so a filled
glyph always says something.

**Sizes are a ladder of six, each with one job** (`IconSize` in `Icon.tsx`; any other number fails
the typecheck). A glyph is one outline scaled, so its line is 1/16 of its size and every extra step
is a line weight of its own.

| Size | Line | Job |
|---|---|---|
| 12 | 0.75 px | Inside a 20 px badge or chip button, or beside `text-[11px]` |
| 16 | 1 px | In line with `text-sm` and `text-xs`: disclosure chevrons, status marks, banners |
| 20 | 1.25 px | Inside a button, menu item, callout or toast, and on a 40 px tile |
| 24 | 1.5 px | A control of its own (`IconButton`, the three-dot trigger), a section heading, a 48 px tile |
| 32 | 2 px | On a 64 px tile; an error state |
| 48 | 3 px | Illustration: the drop overlay, a confirmation |

**On a tile the glyph is half the tile**: 64 / 32 (space card), 48 / 24 (file row, empty state),
40 / 20 (settings and action rows, docs card, the transfers page's space tile), 32 / 16 (activity
entry).
`aria-hidden` unless `ariaLabel` is provided. No icon font, no sprite sheet. File-type icon mapping
lives in `src/renderer/model/file-icon.js`.

### Logo — `primitives/Logo.tsx`
The Mirall wordmark, inline SVG (`viewBox="0 0 2835 844"`, so height drives width — default
`h-5 w-auto`; the top bar sets `h-[26px]`). Lettering is `currentColor`, so the caller sets the theme with a text colour
(`text-black dark:text-white` in TopNav, `text-on-surface` in Onboarding) and one component covers
both the black and white brand exports. The dot is a literal `#fd9c42`, **not**
`secondary-container` — that token goes muted brown in dark, and the signature orange must not.
`aria-hidden` unless a `label` is passed, since the top bar already names its home button. Source of
truth: `resources/brand/mirall-logo.svg`.

**No hover treatment.** The logo button carries `active:scale-95` and the focus ring only. A hover
fade reads as a *colour* change on a wordmark painted in the surface's own text colour — white
lettering at 80% over the dark bar is a grey logo. Pinned by `npm run test:layout:logohover`.

### Start screen — `assets/index.html`, `screens/BootScreen.tsx`
The wordmark in the exact middle of the window, 720px wide and never more than 70% of the window, so
a small window keeps a margin; there is no text. Its orange dot is still for the first second, so a
quick start shows no movement, then turns on the spot like the dial of a combination lock
(`boot-dot-lock`, 1.9s): a click to the right, another, a long turn back to the left, and it snaps
in, then rests. It never stretches, travels or changes colour. After ten seconds "Mirall is taking
longer than usual to start." and a `DocsLink` to the support page appear 40px below the logo, which
does not move. The page draws it outside `#root`, so it is there from the first paint and React
never draws it again; it shows for as long as `#root` is empty, and the app adds only the texts. The
ten seconds are a CSS delay (`.boot-late`), counted from when the screen appears. Its copy of the
lettering is held to `Logo.tsx` by `test/invariants/boot-screen-markup.test.js`. No Santa hat here.

---

## 8. Motion & accessibility

- Global `@media (prefers-reduced-motion: reduce)` neutralizes all animations/transitions
  (`tailwind.css`).
- Universal visible focus ring (see §7).
- Keyframes: `avatar-issue-pulse` (2.4s), `boot-dot-lock` (1.9s; the start screen's dot),
  `progress-indeterminate-sweep` (1.4s; the warmup sweep on `DownloadProgressLane`, reduced to a
  static 40%-opacity fill under `prefers-reduced-motion`) and `select-box-in` (200ms fade of the selection column's boxes).
- Selection column: the rows slide 52 px right through a `padding-left` transition, 200ms
  `cubic-bezier(.2,0,0,1)`, and back when the column closes; the boxes fade in over 200ms. Both are
  off under reduced motion.
- Standardized thin scrollbar (`.scrollbar-thin`), resolving against `color-scheme`.
- Accessibility is CI/locally gated — see `.claude/testing.md`. Every control must be reachable and
  identifiable by name/role/state.

---

## 9. Platform chrome

The window is frameless (`frame: false`); the app draws its own chrome. `pear-ctrl` (a Pear-runtime
shadow-DOM custom element) is themed per platform purely in CSS via a `--mirall-ctrl-color` custom
property on `[data-platform] pear-ctrl` rules in `tailwind.css` (no JS stylesheet injection): macOS
shows native traffic lights via Electron's overlay; Windows/Linux render custom min/max/close cells.
TopNav is a drag region (`WebkitAppRegion: 'drag'`) with `no-drag` islands for controls; a
`data-platform` attribute on the root drives platform-specific CSS.

---

## 10. Conventions

**Do**
- Use semantic tokens; lean on the `surface-container-*` ramp for hierarchy.
- Match the radius to element size (the §5 ladder).
- Carry destructive intent with the `danger` button, not red titles.
- Give every control a name/role/state and rely on the universal focus ring.
- Keep ambient shadows purple-tinted (`rgba(74,59,82,…)`).
- Report the outcome of something the user just did with a toast (`useRunAction` inside
  `ToastProvider`, `InlineError` outside it); OS notifications are for background events the user
  may not be watching.
- Write German UI copy in the generic masculine — no `Kolleg:innen`-style forms.

**Don't**
- Don't introduce CSS gradients or new glass surfaces — glass is limited to the nav/onboarding
  header and the modal backdrop; panels are opaque.
- Don't use `#000` for text or pure-black shadows outside the modal panel.
- Don't add 1px layout borders. Borders are reserved for the few intentional cases (badge outline,
  dashed dropzone, the storage divider).
- Don't invent a named type scale — use Tailwind sizes + `font-headline`.
- Don't hardcode hex in components (the space-icon palette is the only exception).
