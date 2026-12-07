#!/usr/bin/env bash
# Speed 1 (D77): runs named steps of the integrated retest's specs.txt, in the given order, from
# the repository root. The commands come from specs.txt, so a step runs here exactly as in the full
# retest (Speed 2). Stops at the first failure; one log per step under .cache/speed1/.
# Usage: implementation/integration-retest/speed1.sh <step-name>...
set -u
here=$(cd "$(dirname "$0")" && pwd)
log=.cache/speed1
mkdir -p "$log"
for name in "$@"; do
  line=$(grep -m1 -- "^${name}::" "$here/specs.txt") || { echo "unknown step: $name" >&2; exit 2; }
  cmd=${line#*::}
  start=$(date +%s)
  echo "::group::$name"
  bash -c "$cmd" < /dev/null 2>&1 | tee "$log/$name.log"
  code=${PIPESTATUS[0]}
  echo "::endgroup::"
  echo "$name exit=$code $(( $(date +%s) - start ))s" | tee -a "$log/summary.txt"
  [ "$code" -ne 0 ] && { echo "::error title=$name::exit $code"; exit "$code"; }
done
exit 0
