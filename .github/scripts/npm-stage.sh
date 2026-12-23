#!/usr/bin/env bash
# Puts a built package in npm's approval queue: npm-stage.sh <folder> <version>
# npm lets release.yml do that and nothing more. A version already in the queue, or already out, is
# left as it is, so a run that failed later can be run again.
set -euo pipefail
dir="$1" version="$2"
name="$(node -p "require('$PWD/$dir/package.json').name")"
if curl -fsS -o /dev/null "https://registry.npmjs.org/$name/$version" 2> /dev/null; then
  echo "npm already has $name $version"
  exit 0
fi
log="$(mktemp)"
# Only the verbose log says why npm refused to trust this workflow.
if (cd "$dir" && npm stage publish --access public --provenance --loglevel verbose) > "$log" 2>&1; then
  cat "$log"
  exit 0
fi
cat "$log"
if grep -qiE 'already (been )?staged|staged version|E409|EPUBLISHCONFLICT|previously published' "$log"; then
  echo "$name $version is already waiting for approval"
  exit 0
fi
echo "::error::npm did not take $name $version. For E403, check that npm trusts release.yml with the environment npm."
exit 1
