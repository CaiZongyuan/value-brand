#!/bin/sh
# Docker cgroup v2, sampled inside each service. Exclude this short-lived probe from PSS.
set -eu
cd /sys/fs/cgroup
cat memory.current memory.peak memory.swap.current
awk '$1 == "inactive_file" {print $2}' memory.stat
awk '$1 == "oom_kill" {print $2}' memory.events
awk '$1 == "usage_usec" {print $2}' cpu.stat
for path in /proc/[0-9]*; do
  if [ "$path" = "/proc/$$" ] || [ ! -r "$path/smaps_rollup" ]; then continue; fi
  name=$(cat "$path/comm" 2>/dev/null) || continue
  awk -v name="$name" '/^Rss:/ {rss=$2} /^Pss:/ {pss=$2} END {if(rss) print name,rss,pss}' "$path/smaps_rollup" 2>/dev/null || true
done
