#!/bin/sh
# Runs the app on a Synology NAS. Usage: synology.sh update|start|stop|status
set -eu
cd "$(dirname "$0")"

RELEASE=https://github.com/MahitMehta/synology-glass-photos/releases/latest/download/app.tar.gz

running() { [ -f app.pid ] && grep -q glass-photos "/proc/$(cat app.pid)/cmdline" 2>/dev/null; }

stop() {
  if running; then
    kill "$(cat app.pid)"
    while running; do sleep 1; done
  fi
  rm -f app.pid
}

start() {
  if running; then echo "Already running."; return; fi
  if [ -f .env ]; then set -a; . ./.env; set +a; fi
  # Lower priority leaves the NAS's own services first in line.
  nohup nice -n 5 app/glass-photos >app.log 2>&1 </dev/null &
  echo $! >app.pid
  sleep 1
  status
}

status() {
  if running; then
    echo "Running, using $(awk '/^VmRSS/ { print int($2 / 1024) }' "/proc/$(cat app.pid)/status") MB."
  else
    echo "Not running."
    [ ! -f app.log ] || tail -5 app.log
    return 1
  fi
}

update() {
  rm -rf app.new
  mkdir app.new
  curl -fsSL "$RELEASE" -o app.tar.gz
  tar -xzf app.tar.gz -C app.new
  rm app.tar.gz
  stop
  rm -rf app
  mv app.new app
  start
}

case "${1:-}" in
  update | start | stop | status) "$1" ;;
  *) echo "Usage: $0 update|start|stop|status" >&2; exit 2 ;;
esac
