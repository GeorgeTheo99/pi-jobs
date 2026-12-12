#!/bin/sh
# Builds pi-jobs and installs (or reinstalls) it as a LaunchAgent serving this checkout on
# 127.0.0.1:8790, links the pi-jobs CLI into ~/.local/bin, and points this machine's Pi tools at
# the local server. Safe to re-run after pulling changes.
#
#   PI_JOBS_ALLOWED_HOSTS  extra Host names for a reverse proxy (comma-separated)
#   PI_JOBS_STATE_DIR      state directory (default ~/.local/state/pi-jobs)
#                          When unset, both keep the value of an existing install.
#   PI_JOBS_SKIP_BUILD=1   reuse existing node_modules and ui/dist
#   PI_JOBS_NO_CLIENT=1    leave ~/.config/pi-jobs/client.json alone
#
# A LaunchAgent, not a LaunchDaemon: agents need the owner's GUI session for keychain sign-ins.
set -eu

repo=$(cd "$(dirname "$0")" && pwd)
[ "$(uname -s)" = Darwin ] || { echo "pi-jobs install.sh supports macOS (launchd) only" >&2; exit 1; }
node=$(command -v node) || { echo "pi-jobs needs Node 24 or newer on PATH" >&2; exit 1; }
"$node" -e 'process.exit(Number(process.versions.node.split(".")[0]) >= 24 ? 0 : 1)' ||
    { echo "pi-jobs needs Node 24 or newer (found $("$node" --version))" >&2; exit 1; }

if [ "${PI_JOBS_SKIP_BUILD:-}" != 1 ]; then
    echo "Building pi-jobs…"
    (cd "$repo" && npm ci --no-audit --no-fund --ignore-scripts --loglevel=error)
    (cd "$repo/ui" && npm ci --no-audit --no-fund --ignore-scripts --loglevel=error && npm run --silent build >/dev/null)
fi
[ -f "$repo/ui/dist/index.html" ] || { echo "The UI build is missing: $repo/ui/dist" >&2; exit 1; }

# Keep the exact command -v path (not process.execPath) for pi-setup's service identity.
state=$("$node" "$repo/src/install-agent.ts" "$node" "$repo")

mkdir -p "$HOME/.local/bin"
ln -sf "$repo/bin/pi-jobs" "$HOME/.local/bin/pi-jobs"
[ "${PI_JOBS_NO_CLIENT:-}" = 1 ] || PI_JOBS_STATE_DIR="$state" "$node" "$repo/src/cli.ts" connect-local

echo "pi-jobs is running: http://127.0.0.1:8790 (log: $state/server.log)"
echo "Sign in to the UI with a token from: pi-jobs token create <name>"
