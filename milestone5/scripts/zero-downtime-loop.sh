#!/usr/bin/env bash
# zero-downtime-loop.sh: runs the BE-DB sender repeatedly while you restart nodes,
# and counts rounds that show a failure.
#
# A round PASSES when all of these hold:
#   - the sender exits 0
#   - no request printed NO REPLY
#   - no request came back as database_timeout
#   - test 3 (login alice) returned success:true
#
# The deliberately rejected tests (5 to 11) are expected to return errors, so they don't count.
#
# Usage (run on pabloserver, from any directory):
#   ./zero-downtime-loop.sh [rounds] [pause_seconds]
#   ./zero-downtime-loop.sh 200 1
#
# Stop early with Ctrl+C. The summary and per-round logs are kept in ~/zero-downtime-<timestamp>/.

set -u

ROUNDS="${1:-200}"
PAUSE="${2:-1}"
APP_DIR="$HOME/Capstone-Group-01/milestone5/BackendDatabase"
OUT_DIR="$HOME/zero-downtime-$(date +%Y%m%d-%H%M%S)"
LOG="$OUT_DIR/rounds.log"

mkdir -p "$OUT_DIR" || exit 1
cd "$APP_DIR" || { echo "[!] Cannot cd to $APP_DIR"; exit 1; }

# Build once, so each round only starts the sender, not the compiler.
if ! dotnet build -v q > "$OUT_DIR/build.txt" 2>&1; then
  echo "[!] Build failed, see $OUT_DIR/build.txt"
  exit 1
fi

echo "[*] $ROUNDS rounds, ${PAUSE}s apart. Logs: $OUT_DIR" | tee -a "$LOG"

passed=0
failed=0

trap 'echo; echo "[*] Stopped early." | tee -a "$LOG"' INT

for i in $(seq 1 "$ROUNDS"); do
  out="$OUT_DIR/round-$i.txt"

  DOTNET_ENVIRONMENT=Development dotnet run --no-build -- --send-tests > "$out" 2>&1
  code=$?

  noreply=$(grep -c "NO REPLY" "$out")
  timeouts=$(grep -c "database_timeout" "$out")
  login_ok=$(grep -A1 "^3\. login alice" "$out" | grep -c '"success":true')

  if [ "$code" -eq 0 ] && [ "$noreply" -eq 0 ] && [ "$timeouts" -eq 0 ] && [ "$login_ok" -eq 1 ]; then
    passed=$((passed + 1))
    status=PASS
  else
    failed=$((failed + 1))
    status=FAIL
  fi

  echo "$(date +%T) round $i $status exit=$code noreply=$noreply timeout=$timeouts login_ok=$login_ok" | tee -a "$LOG"

  sleep "$PAUSE"
done

echo "[*] Done: $passed passed, $failed failed of $((passed + failed)) rounds." | tee -a "$LOG"
echo "[*] Failed rounds are listed above. Full output for each round is in $OUT_DIR" | tee -a "$LOG"

[ "$failed" -eq 0 ]