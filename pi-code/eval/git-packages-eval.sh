#!/usr/bin/env bash
set -euo pipefail
# Tests for the git-pinned packages (pi-code/git-packages.json):
#   1. install.sh's pi_git_packages: a correct pin installs read-only at the
#      pinned commit and lands in settings.json; a tag that doesn't point at the
#      pinned commit is refused; a tampered checkout is fetched again (network:
#      fetches mattpocock/skills, the smallest pin, into a temp folder);
#   2. git-packages-eval.ts: adapter, skills loading through pi, the GH_TOKEN seam,
#      project trust (offline, against the pins installed under PI_GIT_ROOT);
#   3. git-packages-eval.ts --sandbox inside bwrap: the classifier's pinned-script
#      rule with home read-only, then again with the checkout bound writable.
# No model calls, no keys.
_HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
DOT="$(cd "$_HERE/../.." && pwd)"
PI_AGENT_HOME="${PI_AGENT_HOME:-${HOME}/.local/share/pi-agent/current}"
JITI="$(find "${PI_AGENT_HOME}/lib/node_modules/jiti/lib" "${PI_AGENT_HOME}/lib/node_modules/@earendil-works/pi-coding-agent/node_modules/jiti/lib" -name 'jiti-cli.mjs' 2>/dev/null | head -1 || true)"
[[ -n "$JITI" ]] || { echo "git-packages-eval: pi not installed (jiti not found) — run install.sh" >&2; exit 2; }
export PI_GIT_ROOT="${PI_GIT_ROOT:-${HOME}/.local/share/pi-git}"
export PI_CODE_DIR="$DOT/pi-code"

pass=0 fail=0
check() {
    if eval "$2"; then pass=$((pass + 1)); echo "PASS  $1"; else fail=$((fail + 1)); echo "FAIL  $1"; fi
}

tmp="$(mktemp -d)"
trap 'chmod -R u+w "$tmp" 2>/dev/null; rm -rf -- "$tmp"' EXIT

# --- 1. install.sh's fetch and pin checks ------------------------------------------------
eval "$(sed -n '/^pi_git_packages() {/,/^}/p' "$DOT/install.sh")"
mkdir -p "$tmp/dot/pi-code" "$tmp/home"
cp "$DOT/pi-code/git-packages.mjs" "$tmp/dot/pi-code/"
pin_file() {   # <commit>: just the mattpocock-skills pin, with this commit
    node -e '
      const fs = require("fs");
      const j = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      j.packages = j.packages.filter((p) => p.name === "mattpocock-skills");
      if (process.argv[2]) j.packages[0].commit = process.argv[2];
      fs.writeFileSync(process.argv[3], JSON.stringify(j, null, 2));
    ' "$DOT/pi-code/git-packages.json" "${1:-}" "$tmp/dot/pi-code/git-packages.json"
}
run_install() { DOTFILES_DIR="$tmp/dot" HOME="$tmp/home" PI_GIT_ROOT="$tmp/git" pi_git_packages >"$tmp/log" 2>&1 || true; }
settings="$tmp/home/.pi/agent/settings.json"

# v1.3.1's commit under the v1.3.2 tag: the tag doesn't point at it.
pin_file 24fe0ef7737efae15c87225755e9f6f5965e4888
run_install
check "wrong commit for the tag: refused" 'grep -q "REFUSED mattpocock-skills" "$tmp/log"'
check "wrong commit: nothing installed" '! compgen -G "$tmp/git/mattpocock-skills@*" >/dev/null'
check "wrong commit: no settings entry" '[[ "$(jq ".packages | length" "$settings")" == 0 ]]'
check "wrong commit: no fetch leftovers" '! compgen -G "$tmp/git/.fetch-*" >/dev/null'

pin_file ""
run_install
dir="$tmp/git/mattpocock-skills@v1.3.2-d1478fcb140d"
check "correct pin: installed in its versioned folder" '[[ -d "$dir" ]]'
check "correct pin: HEAD is the pinned commit" '[[ "$(git -C "$dir" rev-parse HEAD)" == d1478fcb140db0b93c0c8df17bcfd311844749d0 ]]'
check "correct pin: worktree clean" '[[ -z "$(git -C "$dir" status --porcelain)" ]]'
check "correct pin: read-only (no write bit anywhere)" '[[ -z "$(find "$dir" -not -type l -perm /222 | head -1)" ]]'
check "correct pin: settings entry with 26 skills, ask-matt left out" '[[ "$(jq "[.packages[] | select(.source == \"$dir\") | .skills | length] | .[0]" "$settings")" == 26 ]] && ! grep -q ask-matt "$settings"'
check "correct pin: settings say load no extensions/prompts/themes from it" '[[ "$(jq -c "[.packages[0].extensions, .packages[0].prompts, .packages[0].themes]" "$settings")" == "[[],[],[]]" ]]'

# install.sh's two blocks share settings.json `packages`: each keeps the other's
# entries, whichever runs first, and re-runs don't duplicate them.
eval "$(sed -n '/^pi_npm_packages() {/,/^}/p' "$DOT/install.sh")"
nm="$tmp/nm"
both_kept() {   # <settings.json>: the 5 npm entries and the git pin, once each, and both blocks' subagents settings
    jq -e --arg nm "$nm/" --arg git "$tmp/git/" '
        [.packages[] | (.source? // .)] as $s
        | ([$s[] | select(startswith($nm))] | length) == 5
          and ([$s[] | select(startswith($git))] | length) == 1
          and ($s | length) == 6
          and (.subagents.agentScanDirs | type) == "array"
          and .subagents.defaultProvider == "arbiter"' "$1" >/dev/null
}
# pi_npm_packages copies the package configs from ~/.dotfiles (no longer links them).
npm_install() { ln -sfn "$DOT" "$1/.dotfiles"; HOME="$1" pi_npm_packages "$nm" >/dev/null 2>&1; }
npm_install "$tmp/home"
check "git block first, then npm block: both kept" 'both_kept "$settings"'
run_install
check "...git block again: both kept" 'both_kept "$settings"'
npm_install "$tmp/home"
check "...npm block again: both kept" 'both_kept "$settings"'
mkdir -p "$tmp/home2"
npm_install "$tmp/home2"
DOTFILES_DIR="$tmp/dot" HOME="$tmp/home2" PI_GIT_ROOT="$tmp/git" pi_git_packages >/dev/null 2>&1 || true
check "npm block first, then git block: both kept" 'both_kept "$tmp/home2/.pi/agent/settings.json"'

# A checkout whose HEAD no longer says the pinned commit is fetched again.
chmod u+w "$dir/.git" "$dir/.git/HEAD"; echo 0000000000000000000000000000000000000000 >"$dir/.git/HEAD"
run_install
check "tampered checkout: fetched again" '[[ "$(cat "$dir/.git/HEAD")" == d1478fcb140db0b93c0c8df17bcfd311844749d0 ]]'
# A pin that is gone from the file is removed.
node -e 'const fs=require("fs");const f=process.argv[1];const j=JSON.parse(fs.readFileSync(f));j.packages=[];fs.writeFileSync(f,JSON.stringify(j))' "$tmp/dot/pi-code/git-packages.json"
run_install
check "unpinned: folder removed, its settings entry dropped, the npm ones kept" '[[ ! -e "$dir" && "$(jq ".packages | length" "$settings")" == 5 ]]'

# --- 2. offline checks ------------------------------------------------------------------------
NODE_PATH="${PI_AGENT_HOME}/lib/node_modules" node "$JITI" "$_HERE/git-packages-eval.ts" || fail=$((fail + 1))

# --- 3. the classifier inside a sandbox --------------------------------------------------------
if command -v bwrap >/dev/null 2>&1; then
    base=(--ro-bind / / --dev /dev --proc /proc --tmpfs /tmp --unshare-pid --die-with-parent
          --setenv PI_GIT_ROOT "$PI_GIT_ROOT" --setenv PI_CODE_DIR "$PI_CODE_DIR" --setenv NODE_PATH "${PI_AGENT_HOME}/lib/node_modules")
    bwrap "${base[@]}" -- node "$JITI" "$_HERE/git-packages-eval.ts" --sandbox || fail=$((fail + 1))
    co="$(readlink -f "$PI_GIT_ROOT")/$(node -e 'const j=require(process.argv[1]);const p=j.packages.find(p=>p.name==="prflow");console.log(`${p.name}@${p.tag}-${p.commit.slice(0,12)}`)' "$DOT/pi-code/git-packages.json")"
    bwrap "${base[@]}" --bind "$co" "$co" --setenv PKG_EVAL_RW_BIND 1 -- node "$JITI" "$_HERE/git-packages-eval.ts" --sandbox || fail=$((fail + 1))
else
    echo "FAIL  bwrap missing: sandbox half not run"; fail=$((fail + 1))
fi

echo
echo "git-packages-eval.sh (install checks): $pass passed, $fail failed (a failed .ts half counts once)"
exit $(( fail > 0 ))
