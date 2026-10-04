# ShipNode film — style guide

Derived from the product's own code, not from a mood board. Every value below is
copied from the repo so the film cannot drift from the brand:

- `website/src/styles/docs.css` — palette, type, radii, grid, shadows
- `website/src/components/Hero.astro` — the real console copy and deploy trace
- `website/public/favicon.svg` — the mark, and the green health dot
- `website/public/og-image.png` — the reference frame for composition

## Format

9:16 primary, 1080×1920, 60 fps, 4 subframes. 16:9 and 1:1 render from the same
timeline via a layout function — never a crop.

## Palette

| Token | Hex | Use |
| --- | --- | --- |
| `ink` | `#0d0e0b` | canvas. The OG background |
| `ink-raised` | `#16170f` | terminal body, chips |
| `ink-panel` | `#1f201a` | the release folder blocks |
| `paper` | `#f3f1e7` | primary type, terminal body text |
| `paper-dim` | `#bab6a6` | secondary type, muted prompt `$` |
| `paper-faint` | `#807c70` | timestamps, inactive releases |
| `gold` | `#d6a85d` | the one accent: active step, rule, the symlink |
| `gold-hi` | `#f0c87a` | accent at full strength, hover/active states |
| `green` | `#7bc38a` | health OK, deployed, success only |

One accent (gold) plus a single semantic green. No other hue appears anywhere,
including no red — a failing deploy is shown as `paper-faint`, not red.

## Type

| Role | Face | Spec |
| --- | --- | --- |
| Display | Geist 700 | `letter-spacing: -0.025em`, line-height 1.02, ragged right |
| UI / body | Geist 500 | `-0.01em` |
| Mono | JetBrains Mono 500 | `0.74rem`-equivalent, `letter-spacing: 0.04em`, uppercase for labels |

Sizes are set for phone legibility first, because the primary cut is vertical:
display 86–116px, terminal body 28px, mono label and chrome 26px. Nothing
important below 26px — the `qa.sh` phone sheet renders at 360px wide and must stay
readable.

The terminal body lands on 28px rather than larger for one reason: the longest real
trace line is `./  ->  /var/www/api/releases/20260428194612`, which is 44 characters,
and the label column needs 10 characters (`deployed` is 8, plus a 2-character gap).
At JetBrains Mono's 0.6em advance that only clears the panel edge at 28px. The
line is real copy, so the type gave way rather than the copy.

Mono labels are always uppercase with a gold leading rule, as on the site.

## Shape and depth

- **Radius 0 everywhere.** The site forces this on every element; a rounded
  rectangle in this film is a bug.
- Borders are hairlines: `rgba(237,237,223,0.13)`, 1px.
- The one shadow in the system, for floating surfaces only:
  `0 18px 50px rgba(5,6,4,0.32)`.

## Texture

The site's 88px grid, kept exactly: 1px lines at `rgba(237,237,223,0.04)`
vertical and `0.025` horizontal, masked to fade out by 90% height. On a moving
canvas it is the only thing that keeps large black areas from reading as flat
video. It never moves, never parallaxes more than 8px, and never draws attention.

## Camera

Slow pushes only — 1.0 to 1.06 over a shot — plus hard cuts on downbeats. No
orbit, no rotate, no handheld. Every push lands on a downbeat so the motion and
the score agree.

## How things enter and leave

| Element | In | Out |
| --- | --- | --- |
| Terminal line | types on, one line per beat, 18ms/char | never scrolls away — the list grows |
| Terminal window | wipes down from the top edge, 0.28s | hard cut on a downbeat |
| Big type | blur 12px → 0, y 28px → 0, springs to rest | blur out, 0.18s |
| Chip / step label | scale 0.94 → 1 on a stiff spring (k 340, d 30) | scale to 0.96 + fade |
| Release folder | height 0 → full, contents fade in after | collapses to a hairline |
| Symlink indicator | stretches between stops (lead k 320 / trail k 140) | — |

Text inside a morphing container always uses `M.swapAlpha`, so type never
overlaps the shape mid-flight.

## Transitions

1. **Match cut** on the terminal: the window that fills the frame becomes the
   window in the next shot.
2. **The symlink slide** — the film's signature move, used twice.
3. Hard cut on a downbeat, always. No fades to black, no flashes, no wipes that
   don't come from the terminal.

## Banned

Centered title on a gradient · everything fading in · corner brackets and frame
borders (the OG image uses them; in motion they read as decoration, so they are
cut — grid and mono chrome stay) · glow on UI chrome · particle bursts · bouncy
easing on UI · any rounded corner · any hue outside the table above · a
screenshot of a docs page.

## Sound

Synthesized in code at 120 BPM, so the grid is exact. Kick on 1 and 3, hats on
eighths, a sub note under each downbeat, and one riser into the symlink flip.
SFX land on measured hits only. Mixed to −14 LUFS integrated, true peak ≤ −1 dBTP.

## The score of a frame

One idea, one focus, generous empty space. On a phone the eye lands on the gold
element first, then the type, then the supporting chrome. If two things are gold,
one of them is wrong.