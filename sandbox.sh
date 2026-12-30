#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")"
export PORT="${PORT:-10000}" HOST=0.0.0.0
export NODE_ENV=production

# Render Free has no persistent disk. Only disposable, isolated demos live here.
export DEMO=1 ENCRYPTION_KEY="$(node -p "require('crypto').randomBytes(32).toString('hex')")"
umask 077
work=$(mktemp -d)
db="$work/data"
cleanup() {
  if [[ -n "${api:-}" ]]; then kill "$api" 2>/dev/null || true; wait "$api" || true; fi
  if [[ -f "$db/postmaster.pid" ]]; then pg_ctl -D "$db" -m fast -w stop || true; fi
  rm -rf -- "$work"
}
trap cleanup EXIT
trap 'exit 0' INT TERM
node -e 'console.log(require("node:crypto").randomBytes(32).toString("hex"))' > "$work/pw"
initdb -U hook -D "$db" --no-locale -E UTF8 --auth=scram-sha-256 --pwfile="$work/pw" >/dev/null
pg_ctl -D "$db" -o "-k '' -h 127.0.0.1 -p 56439 -c shared_buffers=16MB -c max_connections=16 -c work_mem=1MB -c jit=off" -w start
export DATABASE_URL="postgresql://hook:$(cat "$work/pw")@127.0.0.1:56439/postgres"
rm "$work/pw"
node dist/main.js &
api=$!
wait "$api"
