#!/usr/bin/env bash
set -euo pipefail
# Tests for the published pi packages and our shims around them (subagents
# child guard, fetch gate, config): fakes, then the real pi from PI_AGENT_HOME
# against a fake arbiter. No model calls, no keys needed.
_HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
# PI_AGENT_HOME: a pi build other than the installed one (testing an upgrade).
export PI_AGENT_HOME="${PI_AGENT_HOME:-${HOME}/.local/share/pi-agent/current}"
JITI="$(find "${PI_AGENT_HOME}/lib/node_modules/jiti/lib" "${PI_AGENT_HOME}/lib/node_modules/@earendil-works/pi-coding-agent/node_modules/jiti/lib" -name 'jiti-cli.mjs' 2>/dev/null | head -1 || true)"
[[ -n "$JITI" ]] || { echo "packages-eval: pi not installed (jiti not found) — run install.sh" >&2; exit 2; }
NODE_PATH="${PI_AGENT_HOME}/lib/node_modules" exec node "$JITI" "${_HERE}/packages-eval.ts" "$@"
