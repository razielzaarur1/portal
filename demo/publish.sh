#!/usr/bin/env bash
# Commits pending changes, pushes main, then builds the demo and pushes it to the gh-pages branch.
# Usage: demo/publish.sh
# GitHub asks once for a username and a token (kept in memory for 5 minutes).
set -euo pipefail
cd "$(git rev-parse --show-toplevel)"

AUTH=(-c 'credential.helper=cache --timeout=300')
REMOTE="$(git remote get-url origin)"
NAME="$(git config user.name || git log -1 --format=%an)"
EMAIL="$(git config user.email || git log -1 --format=%ae)"
ID=(-c "user.name=$NAME" -c "user.email=$EMAIL")

git add -A
if ! git diff --cached --quiet; then
  git "${ID[@]}" commit -q -m "Fix demo publishing: only ignore the top-level data folder" \
    -m "Co-Authored-By: Claude Sonnet 5.5 <noreply@anthropic.com>"
fi
git "${AUTH[@]}" push origin main

WORK="$(mktemp -d)"
demo/build.sh "$WORK/site"
cd "$WORK/site"
git init -q
git checkout -q -b gh-pages
git add -A -f   # publish everything the build produced, ignoring .gitignore
git "${ID[@]}" commit -q -m "Publish demo"
git "${AUTH[@]}" push --force "$REMOTE" gh-pages

echo
echo "Done. First time only: GitHub -> Settings -> Pages -> Deploy from a branch -> gh-pages / (root)"
