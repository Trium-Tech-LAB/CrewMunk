#!/bin/zsh
# Runs one spec list in order from the current directory (the integration worktree).
# Each line is "name::command". Stops at the first failure. Refuses to start a step while any
# non-buildkit container runs (one container suite at a time). Moves untracked files a step
# leaves behind into the log folder so the next step starts from a clean tree. The list is read on
# fd 3 so a step or `container ls` reading stdin cannot swallow the next line.
# Usage: implementation/integration-retest/retest.sh <spec-list>
export PATH=$HOME/.nvm/versions/node/v26.14.0/bin:$PATH
LOG=.cache/agent-logs
mkdir -p $LOG
while IFS= read -r spec <&3; do
  [ -z "$spec" ] && continue
  name=${spec%%::*}; cmd=${spec#*::}
  busy=$(container ls </dev/null 2>/dev/null | awk 'NR>1 && $1!="buildkit"' | wc -l | tr -d ' ')
  if [ "$busy" != "0" ]; then echo "ABORT $name: $busy containers running" | tee -a $LOG/seq.out; exit 9; fi
  start=$(date -u +%FT%TZ)
  zsh -fc "$cmd" > $LOG/$name.log 2>&1 < /dev/null; code=$?
  end=$(date -u +%FT%TZ)
  jq -cn --arg n "$name" --arg c "$cmd" --argjson e $code --arg s "$start" --arg t "$end" \
    '{name:$n,command:$c,exitCode:$e,startUtc:$s,endUtc:$t}' >> $LOG/results.jsonl
  echo "$name exit=$code $start -> $end" | tee -a $LOG/seq.out
  git status --porcelain | awk '$1=="??"{print $2}' | while read p; do
    mkdir -p $LOG/evidence/$name
    mv "$p" "$LOG/evidence/$name/$(echo ${p%/} | tr / _)"
  done
  [ $code -ne 0 ] && exit $code
done 3< "$1"
echo DONE | tee -a $LOG/seq.out
