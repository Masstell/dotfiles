#!/usr/bin/env bash
set -euo pipefail
# Offline tests for the project-memory logic (extensions/memory-core.ts), run
# with the jiti that ships inside pi. No model calls, no keys needed.
_HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# PI_AGENT_HOME: a pi build other than the installed one (testing an upgrade).
PI_AGENT_HOME="${PI_AGENT_HOME:-${HOME}/.local/share/pi-agent/current}"
JITI="$(find "${PI_AGENT_HOME}/lib/node_modules/jiti/lib" -name 'jiti-cli.mjs' 2>/dev/null | head -1)"
[[ -n "$JITI" ]] || { echo "memory-eval: pi not installed (jiti not found) — run install.sh" >&2; exit 2; }
# NODE_PATH: pi's own packages (typebox), for the extension itself.
NODE_PATH="${PI_AGENT_HOME}/lib/node_modules" exec node "$JITI" "${_HERE}/memory-eval.ts" "$@"
