#!/usr/bin/env bash
set -u

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT/db" || exit 1

# Load consumer credentials (gitignored)
if [ -f .env ]; then
  set -a
  . ./.env
  set +a
fi

echo "Starting MariaDB"
sudo -n systemctl start mariadb || { echo "[!] MariaDB failed to start"; exit 1; }

# Stop any old consumer so starting twice doesn't create two
pkill -f '[a]mqp_co[nm]s' 2>/dev/null || true
sleep 1

echo "Starting AMQP consumers"
# bedb.rpc auth worker
nohup php amqp_comsumer.php > /tmp/auth_worker.log 2>&1 < /dev/null &
AUTH_PID=$!

# q_central_logging
nohup php amqp_consumer.php > /tmp/amqp.log 2>&1 < /dev/null &
LOG_PID=$!

# Give both workers time to fail on startup errors before checking PIDs
sleep 2

FAILED=0
if ! kill -0 "$AUTH_PID" 2>/dev/null; then
  echo "[!] amqp_comsumer.php exited immediately. Last log lines:"
  tail -n 10 /tmp/auth_worker.log 2>/dev/null || true
  FAILED=1
fi

if ! kill -0 "$LOG_PID" 2>/dev/null; then
  echo "[!] amqp_consumer.php exited immediately. Last log lines:"
  tail -n 10 /tmp/amqp.log 2>/dev/null || true
  FAILED=1
fi

if [ "$FAILED" -ne 0 ]; then
  exit 1
fi

echo "[+] All services are running (MariaDB, auth PID $AUTH_PID, log PID $LOG_PID)"