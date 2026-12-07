#!/usr/bin/env bash
set -e

PORT=7812
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT/fe" || exit 1

if ! command -v pm2 >/dev/null 2>&1; then
  echo "[-] Error: pm2 is not installed. Run: sudo npm install -g pm2"
  exit 1
fi

if [ ! -d "node_modules" ]; then
  echo "[*] Installing dependencies..."
  npm install --no-audit --no-fund
fi

# Free port 7812 if an unmanaged raw node process is holding it
if ! pm2 describe freespirit-fe >/dev/null 2>&1; then
  PID=$(lsof -ti :$PORT -sTCP:LISTEN || true)
  if [ -n "$PID" ]; then
    echo "[!] Killing unmanaged PID $PID on port $PORT..."
    kill -9 $PID 2>/dev/null || true
    sleep 1
  fi
fi

if [ "${1:-}" = "--restart" ]; then
  echo "[*] Performing zero-downtime PM2 reload..."
  pm2 reload ecosystem.config.cjs --update-env
else
  echo "[*] Starting/Reloading FrontEnd via PM2..."
  pm2 startOrReload ecosystem.config.cjs --update-env
fi

# Poll /raw endpoint until ready (up to 10s)
for i in $(seq 1 20); do
  if curl -fs --max-time 2 "http://127.0.0.1:$PORT/raw" >/dev/null; then
    echo "[+] FrontEnd is ONLINE under PM2 on port $PORT"
    exit 0
  fi
  sleep 0.5
done

echo "[-] Error: FrontEnd failed health check on port $PORT."
pm2 logs freespirit-fe --lines 20 --nostream || true
exit 1
