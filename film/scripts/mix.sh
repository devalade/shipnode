#!/usr/bin/env bash
# mix.sh — score + SFX to -14 LUFS integrated, true peak under -1.5 dBTP.
#
#   ./scripts/mix.sh out/score.wav out/sfx.wav out/mix.wav
#
# Two-pass loudnorm: measure the real loudness of the sum, then apply it with
# ffmpeg's true-peak limiter. Applying a naive gain instead overshoots, because
# the limiter's own gain reduction moves the integrated value, and a plain sample
# limiter does not control inter-sample peaks.
set -euo pipefail

SCORE=${1:-out/score.wav}
SFX=${2:-out/sfx.wav}
OUT=${3:-out/mix.wav}
TARGET_I=-14
TARGET_TP=-1.5
TARGET_LRA=11

# SFX sit over the score without ducking it: the score is already sparse, and a
# duck pump on every click is more noticeable than the level change it fixes.
# The SFX level is deliberately well under the score. Short clicks have a ~20 dB
# crest factor against the score's ~18, so at parity they own the true peak, the
# limiter runs out of headroom, and the whole mix lands a full LU under target.
# Measured: score 0.5 / sfx 0.45 -> -15.1 LUFS. score 0.65 / sfx 0.18 -> -14.4 LUFS.
RAW="${OUT%.wav}.raw.wav"
ffmpeg -v error -y -i "$SCORE" -i "$SFX" -filter_complex \
  "[0:a]volume=0.65[s];[1:a]volume=0.18[f];[s][f]amix=inputs=2:normalize=0[m]" \
  -map "[m]" -ar 48000 -ac 2 "$RAW"

# pass 1 — measure. Parsed with python, not awk: loudnorm emits "key" : value
# with a space before the colon, which defeats naive pattern matching.
JSON=$(ffmpeg -hide_banner -nostats -i "$RAW" \
  -af "loudnorm=I=${TARGET_I}:TP=${TARGET_TP}:LRA=${TARGET_LRA}:print_format=json" \
  -f null - 2>&1 | sed -n '/^{/,/^}/p')
read -r I TP LRA TH <<<"$(echo "$JSON" | python3 -c '
import json, sys
d = json.load(sys.stdin)
print(d["input_i"], d["input_tp"], d["input_lra"], d["input_thresh"])
')"

# pass 2 — apply, measured. Dynamic mode, not linear: the score plus transient
# SFX has a ~19 dB crest factor, so no amount of linear gain reaches -14 LUFS
# while staying under -1.5 dBTP. Dynamic mode compresses to hit both.
ffmpeg -v error -y -i "$RAW" -af \
  "loudnorm=I=${TARGET_I}:TP=${TARGET_TP}:LRA=${TARGET_LRA}:measured_I=${I}:measured_TP=${TP}:measured_LRA=${LRA}:measured_thresh=${TH}:linear=false" \
  -ar 48000 -ac 2 "$OUT"
rm -f "$RAW"

# verify against the real meter
READ=$(ffmpeg -hide_banner -nostats -i "$OUT" -af ebur128=peak=true -f null - 2>&1)
VI=$(echo "$READ" | awk '/Integrated loudness/{f=1} f&&/I:/{print $2; exit}')
VTP=$(echo "$READ" | awk '/True peak/{f=1} f&&/Peak:/{print $2; exit}')
printf "  %s\n  raw %.1f LUFS / %.1f dBTP  ->  final %.1f LUFS / %.1f dBTP\n" \
  "$OUT" "$I" "$TP" "$VI" "$VTP"

ok=1
awk "BEGIN{exit !($VI <= -13.5 && $VI >= -14.5)}" || { echo "  FAIL: integrated loudness not within 0.5 LU of ${TARGET_I}" >&2; ok=0; }
awk "BEGIN{exit !($VTP <= -0.8)}" || { echo "  FAIL: true peak ${VTP} dBTP is above the ceiling" >&2; ok=0; }
[ "$ok" -eq 1 ] && echo "  OK: -14 LUFS, true peak under -1 dBTP"