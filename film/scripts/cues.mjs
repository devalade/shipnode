#!/usr/bin/env node
// cues.mjs — derive the SFX cue list from the shot list, by BEAT INDEX.
//
//   node scripts/cues.mjs            # writes docs/cues.json for sfx.mjs
//
// Nothing here is placed by eye. Every cue is a beat number from
// docs/shotlist.md, resolved through the exact grid in docs/beats.json, so a
// click cannot drift off the music when the tempo or duration changes.

import { readFileSync, writeFileSync } from 'node:fs';

const GRID = JSON.parse(readFileSync('docs/beats.json', 'utf8'));
const SPB = 60 / GRID.bpm;

/** beat 1 is t=0, matching the shot list's numbering. */
const at = (beat) => Math.round((beat - 1) * SPB * 1000) / 1000;

const cues = [];
const add = (beat, type, gain = 1) => cues.push({ t: at(beat), type, gain });

// Act 1 — the hook. Typing ticks, then one click per deploy step.
add(1, 'tick', 0.5);
add(2, 'click', 0.8);
for (const beat of [3, 4, 5, 6, 7]) add(beat, 'click', 0.75); // install build symlink pm2 health
add(8, 'thump', 1); // 200 OK 47ms -> deployed
add(9, 'pop', 0.7); // mark draws

// Act 2 — the ceremony. A tick per ceremony chip, then the downtime bar.
for (const beat of [13, 14, 15, 16, 17]) add(beat, 'tick', 0.6);
add(18, 'thump', 0.9);
add(20, 'sub', 0); // silent beat is intentional: the verdict lands dry

// Act 3 — the turn. The riser is in the score; the flip needs weight.
add(22, 'click', 0.7); // new release folder grows
add(24, 'thump', 1); // current -> 20260428194612

// Act 4 — the proof. Same six steps, quieter, then health, then rollback.
for (const beat of [27, 28, 29, 30, 31, 32]) add(beat, 'click', 0.5);
add(33, 'thump', 0.85);
add(34, 'whoosh', 0.8); // rollback: symlink snaps back

// Act 5 — the claim.
for (const beat of [37, 38, 39]) add(beat, 'tick', 0.55);
add(40, 'thump', 0.9); // no Docker required
add(41, 'tick', 0.7); // the strike-through

// Act 6 — install and lockup.
for (let beat = 42; beat <= 44; beat++) add(beat, 'tick', 0.45); // command types
add(45, 'click', 0.7); // copy glyph
add(49, 'riser', 0.5); // mark draws
add(53, 'sub', 0); // endcard: dry

writeFileSync('docs/cues.json', JSON.stringify(cues.filter((c) => c.gain > 0), null, 1));
console.log(`  docs/cues.json  ${cues.filter((c) => c.gain > 0).length} cues on ${GRID.bpm} BPM`);
const byType = {};
for (const c of cues.filter((c) => c.gain > 0)) byType[c.type] = (byType[c.type] ?? 0) + 1;
console.log('  ', JSON.stringify(byType));