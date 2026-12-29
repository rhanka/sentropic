#!/bin/sh
# desk.sh <exchange folder> <step> <command...>
# Runs one command of the workstation side and tells the walk of the phone when it began and ended (<exchange>/done-<step>).
exchange=$1
step=$2
shift 2
from=$(date +%s%3N)
code=0
"$@" || code=$?
printf '{"from":%s,"to":%s,"exit":%s}\n' "$from" "$(date +%s%3N)" "$code" > "$exchange/.done-$step"
mv "$exchange/.done-$step" "$exchange/done-$step"
exit "$code"
