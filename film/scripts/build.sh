#!/usr/bin/env bash
# build.sh — the whole film, every format, from a clean out/.
#
#   ./scripts/build.sh            # all three formats
#   ./scripts/build.sh 9x16       # just the vertical cut
#
# Each format is a separate render off the same timeline: index.html picks its
# composition from the render size, so nothing is ever cropped.
set -euo pipefail
cd "$(dirname "$0")/.."

DUR=28
ONLY=${1:-all}
FORMATS=("9x16:1080:1920" "16x9:1920:1080" "1x1:1080:1080")

echo "==> audio"
node scripts/score.mjs out/score.wav "$DUR" docs/beats.json
node scripts/cues.mjs
node scripts/sfx.mjs docs/cues.json out/sfx.wav
bash scripts/mix.sh out/score.wav out/sfx.wav out/mix.wav

for f in "${FORMATS[@]}"; do
  name="${f%%:*}"; rest="${f#*:}"; w="${rest%%:*}"; h="${rest##*:}"
  [ "$ONLY" != all ] && [ "$ONLY" != "$name" ] && continue

  echo "==> render $name (${w}x${h})"
  # --probe re-seeks probe frames in a second browser load and fails if any byte
  # differs. It is the check that makes a partial re-render safe.
  node scripts/render.mjs --w "$w" --h "$h" --dur "$DUR" --fps 60 --sub 4 \
    --out "out/picture-$name.mp4" --probe

  echo "==> mux $name"
  ffmpeg -v error -y -i "out/picture-$name.mp4" -i out/mix.wav \
    -c:v copy -c:a aac -b:a 192k -ar 48000 -movflags +faststart \
    "out/shipnode-$name.mp4"
done

echo "==> poster frame (the flip, 11.5s)"
node scripts/render.mjs --w 1080 --h 1920 --at 11.55 --out out/poster.png

echo "==> QA sheets"
bash scripts/qa.sh out/shipnode-9x16.mp4 out/qa 11.6 14.0

echo
echo "Deliverables:"
ls -1 out/shipnode-*.mp4 out/poster.png out/qa/contact*.png 2>/dev/null | sed 's/^/  /'
echo
echo "Now open the sheets and score them. Do not ship the render you have not looked at."