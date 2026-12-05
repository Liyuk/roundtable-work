#!/usr/bin/env bash
# link-home.sh <RT_HOME>: links the loop home's deployed scripts to this repo's host/ files (#768).
# Refuses, changing nothing, if a target is a real file (not a link).
set -eu
HOST="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
home="$(cd "${1:?usage: link-home.sh <RT_HOME>}" && pwd -P)"
cd "$HOST"
rels=(bin/* rt-sched.py rt-work.sh drift.py idle_source.py outbox-bridge.mjs chief-prompt.md policy.md)
bad=0
for rel in "${rels[@]}"; do
  if [ -e "$home/$rel" ] && [ ! -L "$home/$rel" ]; then
    echo "refused: \$RT_HOME/$rel is a real file, not a link; left unchanged" >&2
    bad=1
  fi
done
[ "$bad" = 0 ] || exit 1
mkdir -p "$home/bin"
for rel in "${rels[@]}"; do
  ln -sfn "$HOST/$rel" "$home/$rel"
done
echo "linked ${#rels[@]} files into \$RT_HOME"
