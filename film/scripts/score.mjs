#!/usr/bin/env node
// score.mjs — the film's score, synthesized in code on an exact 120 BPM grid.
//
//   node scripts/score.mjs out/score.wav 28
//
// Writes docs/beats.json next to the WAV. Why the generator emits the grid
// instead of beats.py measuring it: the grid here is exact by construction
// (integer beats of 0.5s), and an estimator can only ever approximate it — it
// reported 119.68 BPM and missed the 4 beats whose kick is deliberately thin.
// For a supplied track, measure with beats.py. For a generated one, ask the
// generator. beats.py on this file is still a useful check: it found 120 BPM
// and a beat at t=0.000.
//
// Palette: four-on-the-floor kick, offbeat hats, a sub that moves once a bar,
// sparse plucks, and one riser into the symlink flip at beat 21.

import { writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';

const OUT = resolve(process.argv[2] ?? 'out/score.wav');
const DUR = Number(process.argv[3] ?? 28);

const SR = 48000;
const BPM = 120;
const SPB = 60 / BPM; // 0.5s per beat
const BEATS = Math.round(DUR / SPB);

// A minor: i - i - VI - VII, then the same two bars twice with a lift.
const ROOT = [55.0, 55.0, 43.65, 49.0]; // A1 A1 F1 G1
const BAR = 4;

// --- deterministic noise --------------------------------------------------
let s = 1337;
const noise = () => ((s = (s * 1664525 + 1013904223) >>> 0) / 2147483648 - 1);

// --- voices ---------------------------------------------------------------
const voices = [];

const add = (t, len, fn) => voices.push({ t, len, fn });

// Kick: pitch drop 120 -> 44 Hz, fast decay. The spine of the whole score.
for (let b = 0; b < BEATS; b++) {
  if (b >= 50 && b % 2 === 1) continue; // thin out under the endcard
  const bar = Math.floor(b / BAR);
  const heavy = b % BAR === 0 ? 1 : 0.82;
  add(b * SPB, 0.42, (x) => {
    const f = 44 + 76 * Math.exp(-x * 34);
    const env = Math.exp(-x * 7.5);
    const click = Math.exp(-x * 260) * 0.25;
    return (Math.sin(2 * Math.PI * f * x) * env + click) * 0.62 * heavy * (bar >= 6 ? 1 : 0.92);
  });
}

// Hats on the offbeat (the "and" of each beat), short and dark.
for (let b = 0; b < BEATS; b++) {
  if (b < 12) continue; // Act 1 opens with kick alone
  if (b >= 50) continue;
  const off = b * SPB + SPB / 2;
  add(off, 0.09, (x) => {
    const env = Math.exp(-x * 62);
    const lp = noise() * 0.5 + noise() * 0.25; // cheap darkening
    return lp * env * 0.15 * (b % 4 === 3 ? 1.15 : 1);
  });
}

// Sub: root note per bar, one long note with a soft attack.
for (let bar = 0; bar * BAR < BEATS; bar++) {
  const t = bar * BAR * SPB;
  const f = ROOT[bar % ROOT.length];
  add(t, SPB * 3.4, (x) => {
    const env = Math.min(1, x * 40) * Math.exp(-x * 1.1);
    const f2 = bar >= 8 ? f * 2 : f; // lift an octave for the last third
    return (Math.sin(2 * Math.PI * f * x) * 0.5 + Math.sin(2 * Math.PI * f2 * x) * 0.22) * env * 0.34;
  });
}

// Sparse plucks on selected beats — the "typing" texture, kept off the SFX hits.
const PLUCKS = new Set([4, 14, 18, 22, 26, 30, 34, 38, 42, 46]);
for (const b of PLUCKS) {
  if (b >= BEATS) continue;
  const f = ROOT[Math.floor(b / BAR) % ROOT.length] * (b % 8 < 4 ? 8 : 6);
  add(b * SPB, 0.3, (x) => {
    const env = Math.exp(-x * 11) * Math.min(1, x * 120);
    return (Math.sin(2 * Math.PI * f * x) + 0.3 * Math.sin(2 * Math.PI * f * 2 * x)) * env * 0.1;
  });
}

// Riser into the symlink flip, and the impact on it. The flip is beat 24
// (t = 11.5s, see docs/shotlist.md), so the riser starts two bars earlier.
add(23 * SPB - 2.0, 2.0, (x) => {
  const k = x / 2.0;
  return noise() * k * k * 0.2;
});
add(23 * SPB, 1.1, (x) => {
  const f = 90 - 45 * x;
  return Math.sin(2 * Math.PI * f * x) * Math.exp(-x * 5) * 0.4;
});

// --- mix ------------------------------------------------------------------
const total = Math.ceil((DUR + 0.6) * SR);
const buf = new Float32Array(total);
for (const v of voices) {
  const start = Math.floor(v.t * SR);
  for (let i = 0; i < v.len * SR && start + i < total; i++) {
    buf[start + i] += v.fn(i / SR);
  }
}

// Soft-clip, then normalize to -1.5 dBFS; the final mix stage sets -14 LUFS.
for (let i = 0; i < total; i++) buf[i] = Math.tanh(buf[i] * 1.15) * 0.86;
let peak = 0;
for (const v of buf) peak = Math.max(peak, Math.abs(v));
const norm = peak > 0 ? 0.84 / peak : 1;

const n = buf.length;
const b = Buffer.alloc(44 + n * 2);
b.write('RIFF', 0);
b.writeUInt32LE(36 + n * 2, 4);
b.write('WAVEfmt ', 8);
b.writeUInt32LE(16, 16);
b.writeUInt16LE(1, 20);
b.writeUInt16LE(1, 22);
b.writeUInt32LE(SR, 24);
b.writeUInt32LE(SR * 2, 28);
b.writeUInt16LE(2, 32);
b.writeUInt16LE(16, 34);
b.write('data', 36);
b.writeUInt32LE(n * 2, 40);
for (let i = 0; i < n; i++) {
  const v = Math.max(-1, Math.min(1, buf[i] * norm));
  b.writeInt16LE(Math.round(v * 32767), 44 + i * 2);
}

mkdirSync(dirname(OUT), { recursive: true });
writeFileSync(OUT, b);
console.log(`  ${OUT}  ${DUR}s @ ${BPM} BPM, ${BEATS} beats, ${voices.length} voices, ${SR}Hz`);

// --- the exact grid, for cutting picture to -------------------------------
// `hits` are the accents the film can hang SFX on: every kick, plus the riser
// into the flip. `downbeats` is phase-locked to bar starts from t=0.
const round3 = (n) => Math.round(n * 1000) / 1000;
const beats = [];
for (let b = 0; b < BEATS; b++) beats.push(round3(b * SPB));
const hits = [];
for (let b = 0; b < BEATS; b++) {
  const thin = b >= 50 && b % 2 === 1;
  if (!thin) hits.push(round3(b * SPB));
}
hits.push(round3(23 * SPB - 2.0)); // riser into the flip
const GRID = resolve(process.argv[4] ?? 'docs/beats.json');
mkdirSync(dirname(GRID), { recursive: true });
writeFileSync(
  GRID,
  JSON.stringify(
    {
      bpm: BPM,
      source: 'generated by scripts/score.mjs (exact grid, not estimated)',
      beats,
      downbeats: beats.filter((_, i) => i % BAR === 0),
      hits: hits.sort((a, b) => a - b),
      duration: DUR,
    },
    null,
    1
  )
);
console.log(`  ${GRID}  ${beats.length} beats, ${hits.length} hits, downbeat every ${BAR}`);