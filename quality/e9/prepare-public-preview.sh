#!/usr/bin/env bash
# Export the reviewed gallery exercise from one committed tree for private rehearsal.
set -euo pipefail
umask 077
cd "$(git rev-parse --show-toplevel)"
revision=$(git rev-parse HEAD)
preview=$(mktemp -d "${TMPDIR:-/tmp}/crewmunk-gallery.XXXXXXXX")
git archive "$revision" -- \
  LICENSE NOTICE apps/desktop/THIRD_PARTY_NOTICES \
  site/preview/{README.md,README.fr.md,CONTRIBUTING.md,SECURITY.md} \
  site/public/{index.html,fr/index.html,site.css,site.js} \
  site/public/assets/{bricolage-OFL.txt,bricolage-latin.woff2,crewmunk-workspace.webp,crewmunk.svg,gallery.webp,instrument-OFL.txt,instrument-italic-latin.woff2,request.webp} \
  quality/e5/gallery/{base.html,sources.bundle} quality/e6/gallery/candidate.html \
  quality/e9/{create-exercise-repository.mjs,create-exercise-repository.test.mjs} |
  tar -x -C "$preview"
mv "$preview"/site/preview/*.md "$preview/"
rmdir "$preview/site/preview"
printf '%s\n' "$preview"
