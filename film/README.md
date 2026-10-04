# ShipNode launch film

A 28-second vertical film for ShipNode, rendered from code. Every frame is a pure
function of time: `window.seek(t)` paints frame `t`, Playwright walks time, ffmpeg
encodes. Nothing depends on a timer, so a change is one line plus a re-render.

Built with the `motion-seek-engine` skill. Read `docs/style_guide.md` for the look
and `docs/shotlist.md` for the beat-by-beat plan before changing anything.

## Run it

```bash
npm install                                # playwright
npx playwright install chromium

node scripts/score.mjs out/score.wav 28 docs/beats.json   # the score, and the exact grid
node scripts/cues.mjs                                    # SFX cues, by beat index
node scripts/sfx.mjs docs/cues.json out/sfx.wav
bash  scripts/mix.sh out/score.wav out/sfx.wav out/mix.wav

node scripts/render.mjs --w 1080 --h 1920 --dur 28 --fps 60 --sub 4 \
     --out out/picture-9x16.mp4 --probe
ffmpeg -v error -y -i out/picture-9x16.mp4 -i out/mix.wav -c:v copy \
     -c:a aac -b:a 192k -movflags +faststart out/shipnode-9x16.mp4

bash scripts/qa.sh out/shipnode-9x16.mp4 out/qa 11.6 14.0   # then LOOK at the sheets
```

Other formats come off the same timeline — the page picks its composition from the
render size, so nothing is cropped:

```bash
node scripts/render.mjs --w 1920 --h 1080 --out out/picture-16x9.mp4   # side-by-side
node scripts/render.mjs --w 1080 --h 1080 --out out/picture-1x1.mp4
```

## How it fits together

| File | What it does |
| --- | --- |
| `index.html` | the whole film: tokens, the terminal, the mark, 8 scenes |
| `docs/style_guide.md` | palette, type, motion, sound — all copied from the repo |
| `docs/shotlist.md` | 56 beats, one state change each |
| `docs/beats.json` | the exact 120 BPM grid, written by `score.mjs` |
| `docs/cues.json` | SFX cues, placed by beat number so they cannot drift |
| `scripts/render.mjs` | `seek(t)` walker, Playwright → ffmpeg, `--probe` purity check |
| `scripts/motion.js` | closed-form springs (`M.spring`, `M.track`, `M.indicator`) |
| `scripts/score.mjs` | the score, and the grid it lives on |
| `scripts/sfx.mjs` | synthesized clicks, pops, thumps, whooshes |
| `scripts/mix.sh` | two-pass loudnorm to −14 LUFS, verified |
| `scripts/qa.sh` | contact sheets, action strip, phone sheet, loop seam |

## Rules this film follows

The render contract is not optional:

- `window.seek(t)` paints frame `t`. Nothing else drives time.
- No `Math.random`, no `Date`, no `setTimeout`, no `requestAnimationFrame` under
  render, and no state carried between frames. Seeded noise via `M.rng`.
- Animate with the closed-form springs in `scripts/motion.js`. A tween library
  would need the previous frame, which `seek(t)` never has.
- Run `--probe` after every change. It re-seeks a dozen frames in a second browser
  load and fails if a single byte differs. That is what makes "re-render only the
  seconds you touched" a safe thing to do.

Copy on screen comes from the product's own files — `Hero.astro`, `docs.css`,
`package.json`, the README. Nothing was invented, and no product UI was
screenshotted or redrawn from imagination.

## Deliverables

`out/shipnode-9x16.mp4` · `out/shipnode-16x9.mp4` · `out/shipnode-1x1.mp4` ·
`out/qa/contact*.png` · `out/poster.png` · `out/loop_check.mp4`

Renders are gitignored (`out/`). The source, the docs and the scripts are not.

## Known limits

- The score is four-on-the-floor plus a sub and some plucks. It is not a track, and
  it is not trying to be one — it exists so the picture can be cut to an exact grid.
- `docs/beats.json` is written by the generator rather than measured with
  `beats.py`, because the grid here is exact by construction. `beats.py` on
  `out/score.wav` reports 119.7 BPM with a beat at t=0.000, which is the check that
  the score lands where intended; it also misses the four beats whose kick is
  deliberately thin, which is why an estimator is the wrong source for this file.
- Act 3's `current` indicator and act 4's rollback use the same move twice on
  purpose: the flip is the film's one idea, and the rollback proves it.