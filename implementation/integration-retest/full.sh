#!/bin/zsh
# Full batched integrated retest, run from the integration worktree root:
#   zsh <repo>/implementation/integration-retest/full.sh
# The last two steps need the container engine stopped; it is restarted afterwards.
here=${0:A:h}
"$here/retest.sh" "$here/specs.txt" || exit $?
container system stop >/dev/null 2>&1
"$here/retest.sh" "$here/specs-stopped.txt"; code=$?
container system start >/dev/null 2>&1
exit $code
