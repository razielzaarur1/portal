#!/usr/bin/env bash
# Builds the static GitHub Pages demo of the portal into OUT_DIR.
# Usage: demo/build.sh OUT_DIR   (run from the repository root)
#
# Takes the files git knows about (tracked + new, never ignored ones like data/), drops the
# server-only files, and loads demo/demo-backend.js first in every app page.
set -euo pipefail

OUT="${1:?usage: demo/build.sh OUT_DIR}"
ROOT="$(git rev-parse --show-toplevel)"
rm -rf "$OUT"
mkdir -p "$OUT"
(cd "$ROOT" && git ls-files -z --cached --others --exclude-standard | xargs -0 cp --parents -t "$OUT")

# Server-side / tooling files that are not part of the static site
cd "$OUT"
rm -f server.js recordings.js temp.js miluim.js add_course_buttons.js update*.js inject_*.js \
      Dockerfile docker-compose*.yml Caddyfile .dockerignore package.json package-lock.json \
      MoodleDownloader_Setup.exe demo/build.sh demo/publish.sh admin.html \
      verilog_app/server.js verilog_app/Dockerfile verilog_app/docker-compose.yml
touch .nojekyll

# Inject the fake backend as the first script of every page (not the static notes site)
find . -name '*.html' -not -path './Year_1/Semester_A/Linear_Algebra/notes/*' -not -path './demo/*' -print0 |
while IFS= read -r -d '' f; do
  depth=$(( $(tr -cd '/' <<<"${f#./}" | wc -c) ))
  prefix=""
  for ((i = 0; i < depth; i++)); do prefix+="../"; done
  tag="<script src=\"${prefix}demo/demo-backend.js\"></script>"
  if grep -qi '<head[^>]*>' "$f"; then
    perl -0pi -e "s#(<head[^>]*>)#\$1\n    ${tag//\//\\/}#i" "$f"
  fi
done

echo "Demo built in $OUT"
