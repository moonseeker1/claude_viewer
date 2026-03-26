#!/bin/bash
# One-click deployment for claude-devtools
# Only depends on Node.js (no Docker required)
#
# Usage:
#   ./deploy.sh              # Install + build + start (production)
#   ./deploy.sh --build      # Only build
#   ./deploy.sh --start      # Only start (after build)
#   ./deploy.sh --stop       # Stop the running server
#   ./deploy.sh --install     # Only install dependencies

set -e

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$SCRIPT_DIR"

# Configuration
PORT="${PORT:-3000}"
HOST="${HOST:-0.0.0.0}"
NODE_ENV="production"

# Colors for output
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m'

log_info()  { echo -e "${GREEN}[INFO]${NC} $1"; }
log_warn()  { echo -e "${YELLOW}[WARN]${NC} $1"; }
log_error() { echo -e "${RED}[ERROR]${NC} $1"; }

check_node() {
  if ! command -v node &> /dev/null; then
    log_error "Node.js is not installed. Please install Node.js >= 18."
    exit 1
  fi
  local version
  version=$(node -v 2>/dev/null | sed 's/v//' | cut -d. -f1)
  if [ "$version" -lt 18 ]; then
    log_error "Node.js >= 18 required, found $(node -v)"
    exit 1
  fi
  log_info "Node.js $(node -v) detected"
}

do_install() {
  log_info "Installing dependencies..."
  # Try pnpm first, fall back to npm
  if command -v pnpm &> /dev/null; then
    pnpm install --frozen-lockfile 2>&1 | tail -5
  else
    log_warn "pnpm not found, using npm instead"
    npm install 2>&1 | tail -5
  fi
  log_info "Dependencies installed."
}

do_build() {
  log_info "Building frontend..."
  # Use vite directly - only builds the renderer
  npx vite build --config vite.config.ts 2>&1 | tail -10
  log_info "Frontend built to out/renderer/"
}

do_start() {
  # Check if already running
  local pid_file="$SCRIPT_DIR/.server.pid"
  if [ -f "$pid_file" ]; then
    local old_pid
    old_pid=$(cat "$pid_file")
    if kill -0 "$old_pid" 2>/dev/null; then
      log_warn "Server already running (PID $old_pid). Use --stop first or --start to restart."
      return
    else
      rm -f "$pid_file"
    fi
  fi

  log_info "Starting server on http://${HOST}:${PORT} ..."
  export NODE_ENV="$NODE_ENV"
  export PORT="$PORT"
  export HOST="$HOST"

  # Use nohup to keep running after terminal closes
  nohup npx tsx src/server/index.ts > server.log 2>&1 &
  local pid=$!
  echo "$pid" > "$pid_file"

  # Wait briefly and check if process is alive
  sleep 2
  if kill -0 "$pid" 2>/dev/null; then
    log_info "Server started (PID: $pid)"
    log_info "Logs: $SCRIPT_DIR/server.log"
    log_info "URL:   http://0.0.0.0:${PORT}"
  else
    log_error "Server failed to start. Check server.log"
    cat server.log | tail -20
    rm -f "$pid_file"
    exit 1
  fi
}

do_stop() {
  local pid_file="$SCRIPT_DIR/.server.pid"
  if [ ! -f "$pid_file" ]; then
    log_warn "No PID file found. Trying to kill by port..."
    lsof -ti:"$PORT" 2>/dev/null | xargs kill 2>/dev/null && log_info "Stopped." || log_warn "Nothing running on port $PORT."
    return
  fi

  local pid
  pid=$(cat "$pid_file")
  if kill -0 "$pid" 2>/dev/null; then
    kill "$pid"
    sleep 1
    # Force kill if still running
    kill -9 "$pid" 2>/dev/null || true
    log_info "Server stopped (PID: $pid)"
  else
    log_warn "Process $pid not found."
  fi
  rm -f "$pid_file"
  # Also kill any leftover processes on the port
  lsof -ti:"$PORT" 2>/dev/null | xargs kill -9 2>/dev/null || true
}

# Main
case "${1:-}" in
  --install)
    check_node
    do_install
    ;;
  --build)
    check_node
    do_install
    do_build
    ;;
  --start)
    check_node
    do_start
    ;;
  --stop)
    do_stop
    ;;
  --restart)
    do_stop
    sleep 1
    do_start
    ;;
  "")
    check_node
    do_install
    do_build
    do_start
    ;;
  *)
    echo "Usage: $0 [--install|--build|--start|--stop|--restart]"
    echo ""
    echo "  (no args)  Full deploy: install + build + start"
    echo "  --install  Install dependencies only"
    echo "  --build    Install + build frontend only"
    echo "  --start    Start server (requires build first)"
    echo "  --stop     Stop running server"
    echo "  --restart  Stop + start server"
    echo ""
    echo "Environment variables:"
    echo "  PORT    Server port (default: 3000)"
    echo "  HOST    Server bind address (default: 0.0.0.0)"
    exit 1
    ;;
esac
