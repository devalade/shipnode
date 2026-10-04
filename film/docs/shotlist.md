# ShipNode film — shot list

28.0s · 9:16 · 120 BPM · 56 beats · 14 bars of 4/4 · one beat = 0.5s.

Every state change below is on a beat. Copy is taken from `Hero.astro`,
`docs.css` and the README — nothing invented. Nothing here is a "feature tour":
one before-and-after, and the flip is the turn.

## Act 1 — the payoff first (0.0–5.6s)

Hook has to work muted, before any context, in the first 2 seconds.

| Beat | Time | State | What moves | On screen | Sound |
| --- | --- | --- | --- | --- | --- |
| 1 | 0.00 | terminal | window wipes down from top edge, cursor blinks | `$ shipnode deploy` typing | tick |
| 2–6 | 0.50–2.50 | trace | six step labels snap in, one per beat, gold on the active one | `rsync` `install` `build` `symlink` `pm2` `health` | click per step |
| 7 | 3.00 | health | `200 OK` + `47ms` in green, then `deployed` | `GET /health 200 OK 47ms` | thump |
| 8 | 3.50 | lockup | mark draws itself (chevron, underscore, green dot) | `shipnode.dev` | riser resolves |
| 9–10 | 4.00–4.50 | rewind | everything collapses back into a single line, blur in | `one command` full-frame | sub drop |
| 11–12 | 5.00–5.50 | hold | still, one beat of air | — | tail |

## Act 2 — the ceremony (5.6–10.0s)

| Beat | Time | State | What moves | On screen | Sound |
| --- | --- | --- | --- | --- | --- |
| 13–17 | 6.00–8.00 | chips | five mono chips arrive one per beat, dim | `ssh` `rsync` `pm2 reload` `caddy` `restart` | tick per chip |
| 18 | 8.50 | downtime | amber→dim bar fills the width under the chips | `one window of downtime` | thump |
| 19–20 | 9.00–9.50 | verdict | chips grey out, one by one | `that was the old way` | sub |

## Act 3 — the turn (10.0–13.0s)

| Beat | Time | State | What moves | On screen | Sound |
| --- | --- | --- | --- | --- | --- |
| 21 | 10.00 | releases | panel rises, two timestamped folders | `releases/` + two blocks | riser in |
| 22–23 | 10.50–11.00 | build | new folder's height grows 0 → full, contents fade after | `20260428194612` | click |
| 24 | 11.50 | **flip** | gold symlink indicator slides old → new, stretching; health dot turns green | `current → 20260428194612` | thump + riser resolve |
| 25–26 | 12.00–12.50 | air | one beat of stillness, dot pulsing | — | tail |

## Act 4 — the proof (13.0–17.5s)

| Beat | Time | State | What moves | On screen | Sound |
| --- | --- | --- | --- | --- | --- |
| 27–32 | 13.00–15.50 | trace | the six steps re-run with timings, one per beat | `pnpm install --frozen-lockfile` … `reload api --update-env` | click per step |
| 33 | 16.00 | health | `200 OK` `47ms` | `GET /health` | thump |
| 34 | 16.50 | rollback | `rollback` chip appears; the symlink snaps back one release, no hesitation | `shipnode rollback` | whoosh |
| 35–36 | 17.00–17.50 | verdict | rollback chip holds, monospace, no fanfare | `rollback --steps 3` | sub |

## Act 5 — the claim (17.5–20.5s)

| Beat | Time | State | What moves | On screen | Sound |
| --- | --- | --- | --- | --- | --- |
| 37–40 | 18.00–19.50 | stack | three mono words arrive on the beat | `PM2` `CADDY` `SSH` | tick |
| 41 | 20.00 | negation | `no Docker required` full-frame, blur in; `Docker` struck through once | `no Docker required` | thump |

## Act 6 — install and lockup (20.5–28.0s)

| Beat | Time | State | What moves | On screen | Sound |
| --- | --- | --- | --- | --- | --- |
| 42–43 | 21.00–21.50 | install | command types on, 18ms/char, terminal panel | `npm i -D @devalade/shipnode` | tick per 3 chars |
| 44 | 22.00 | copy | a copy glyph fills in at the end of the line | `⧉` | click |
| 45–48 | 22.50–23.50 | cta | CTA type rises on a soft spring, one line per beat | `shipnode.dev/docs` | sub |
| 49–52 | 24.00–25.50 | mark | favicon mark draws: chevron, underscore, green dot; grid brightens 6% | — | riser resolve |
| 53–56 | 26.00–27.50 | endcard | wordmark + version strip, still | `ShipNode` · `v3.2.0` · `@devalade/shipnode` | tail, sub |

## Check before code

- [x] Real copy only — every string exists in `Hero.astro`, `docs.css`, `package.json` or the README
- [x] Something new on screen every 1–2s, never a still longer than one beat except 25–26 (deliberate air)
- [x] The turn is a single physical move (the symlink slide), used twice: 24 and 34
- [x] Not a loop — it ends on the CTA endcard, which is what a feed wants. Cutting
      the endcard back to the hook is a separate cut, not an accident of the last frame
- [x] 3 beats of type-only scenes max, so the phone sheet stays legible
- [x] Approved by Alade before code