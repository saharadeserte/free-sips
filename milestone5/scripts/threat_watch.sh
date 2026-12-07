#!/usr/bin/env bash
# threat-watch.sh: follows BE-DB's log and flags accounts with repeated failed logins.
# Counts login_result messages with success=false per user_id.
# Run on pabloserver:  ./threat-watch.sh
# Stop with Ctrl+C. Counts reset when the script restarts.

LOG="${LOG:-/tmp/be-db.log}"
THRESHOLD="${THRESHOLD:-5}"

declare -A COUNTS

echo "[threat-watch] following $LOG (alert at $THRESHOLD failures per user_id)"

tail -n 0 -F "$LOG" | while IFS= read -r line; do
  if [[ "$line" == *'"action":"login_result"'* && "$line" == *'"success":false'* ]]; then
    uid=$(sed -n 's/.*"user_id":\([0-9]*\).*/\1/p' <<< "$line")
    [[ -z "$uid" ]] && continue
    COUNTS[$uid]=$(( ${COUNTS[$uid]:-0} + 1 ))
    echo "$(date +%T) failed login user_id=$uid (count ${COUNTS[$uid]})"
    if (( COUNTS[$uid] >= THRESHOLD )); then
      echo "$(date +%T) ALERT user_id=$uid: ${COUNTS[$uid]} failed logins"
    fi
  fi
done