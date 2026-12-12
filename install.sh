#!/bin/bash
set -euo pipefail

# --claude-only: just the Claude Code baseline (status line, claude-status, global CLAUDE.md,
# guard hook, settings.json incl. attribution off) plus the attribution-stripping git hooks.
# For machines whose shell config isn't ours to replace, e.g. root on the Proxmox host.
CLAUDE_ONLY=0
case "${1:-}" in
    --claude-only) CLAUDE_ONLY=1 ;;
    "") ;;
    *) echo "usage: $0 [--claude-only]" >&2; exit 2 ;;
esac

# Shell configuration and launchers use this stable path, even when the checkout
# was cloned elsewhere (for example, ~/dotfiles).
DOTFILES_DIR="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd -P)"
if [ "$DOTFILES_DIR" != "$HOME/.dotfiles" ]; then
    if [ -e "$HOME/.dotfiles" ] || [ -L "$HOME/.dotfiles" ]; then
        if [ "$(cd -- "$HOME/.dotfiles" && pwd -P)" != "$DOTFILES_DIR" ]; then
            echo "~/.dotfiles already points to another checkout; run its installer or move it first." >&2
            exit 1
        fi
    else
        ln -sv "$DOTFILES_DIR" "$HOME/.dotfiles"
    fi
fi

mkdir -p "$HOME/.local/bin"
export PATH="$HOME/.local/bin:$PATH"

# Global git hooks (git-hooks/): every hook name dispatches to hooks.d/<name>
# then the repo's own .git/hooks/<name>. Currently strips Co-authored-by
# trailers from all commit messages so no harness can add bot attribution.
git config --global core.hooksPath ~/.dotfiles/git-hooks

if [ "$CLAUDE_ONLY" = 0 ]; then   # ---- shell, editor, prompt (skipped with --claude-only)
ln -svfn ~/.dotfiles/bash_profile ~/.bash_profile
ln -svfn ~/.dotfiles/bashrc ~/.bashrc
ln -svfn ~/.dotfiles/vimrc ~/.vimrc
ln -svfn ~/.dotfiles/tmux.conf ~/.tmux.conf
if ! command -v oh-my-posh >/dev/null 2>&1; then
    # Minimal Ubuntu/Debian installs may lack unzip, which the upstream
    # installer needs to extract themes.
    if ! command -v unzip >/dev/null 2>&1; then
        if command -v apt-get >/dev/null 2>&1; then
            echo "installing unzip (required by oh-my-posh)..."
            if [ "$EUID" -eq 0 ]; then
                apt-get install -y unzip || echo "unzip auto-install failed" >&2
            elif command -v sudo >/dev/null 2>&1; then
                sudo apt-get install -y unzip || echo "unzip auto-install failed" >&2
            fi
        fi
    fi
    if ! command -v unzip >/dev/null 2>&1; then
        echo "unzip is missing — install it and rerun ./install.sh to enable oh-my-posh" >&2
    elif ! curl -fsSL https://ohmyposh.dev/install.sh | bash -s -- -d "$HOME/.local/bin"; then
        echo "oh-my-posh auto-install failed — using the fallback shell prompt" >&2
    fi
fi

mkdir -p ~/.vim/backups ~/.vim/swaps ~/.vim/undos
fi   # ---- end shell, editor, prompt

# jq — required by the Claude status line and the settings.json merge below.
# Grab the standalone binary (no sudo); mirrors the sudo-less oh-my-posh install above.
if ! command -v jq >/dev/null; then
    case "$(uname -s)-$(uname -m)" in
        Linux-x86_64)  jqbin=jq-linux-amd64 ;;
        Linux-aarch64) jqbin=jq-linux-arm64 ;;
        Darwin-arm64)  jqbin=jq-macos-arm64 ;;
        Darwin-x86_64) jqbin=jq-macos-amd64 ;;
        *)             jqbin= ;;
    esac
    if [ -n "$jqbin" ] && curl -fsSL -o ~/.local/bin/jq \
        "https://github.com/jqlang/jq/releases/latest/download/$jqbin"; then
        chmod +x ~/.local/bin/jq
    else
        rm -f ~/.local/bin/jq
        echo "could not auto-install jq (unknown platform or download failed) — install it manually"
    fi
fi

if [ "$CLAUDE_ONLY" = 0 ]; then   # ---- launchers, pi, skills (skipped with --claude-only)
[ -x ~/.opencode/bin/opencode ] && ln -svfn ~/.dotfiles/opencode.sh ~/.local/bin/opencode.sh
command -v claude >/dev/null 2>&1 && ln -svfn ~/.dotfiles/claude-local.sh ~/.local/bin/claude-local.sh
# claude-trusted was retired 2026-10: plain `claude` keeps the SSH agent socket now.
rm -f ~/.local/bin/claude-trusted
# docker read-only shim — only where the docker-ro wrapper is deployed (ansible
# hardening role); elsewhere plain docker stays untouched.
[ -x /usr/local/sbin/docker-ro ] && ln -svfn ~/.dotfiles/docker-shim.sh ~/.local/bin/docker
# pi coding agent (pi.dev) — see pi-code/README.md. Node/npm and bubblewrap
# come from apt via the Ansible vm_base role (pi_agent); this installs pi itself
# from pi-code/npm: package.json pins the release, package-lock.json pins every
# dependency (with integrity hashes), and `npm ci --ignore-scripts` installs
# exactly that tree into ~/.local/share/pi-agent/<version>-<lock hash> (no sudo).
# The lockfile is also what vulnwatch's Trivy scan reads, so a CVE in any of
# pi's dependencies alerts. Changing either file upgrades every VM on its next
# dotfiles pull. PINNED because the classifier rides on pi's tool_call hook:
# bump deliberately after re-running pi-code/eval against the new release.
# ~/.local/bin/pi is the sandbox wrapper, never the bare binary.
# ---- pi packages from npm ------------------------------------------------------
# The published pi packages pinned next to pi in pi-code/npm (same lockfile,
# same `npm ci --ignore-scripts`) are listed in pi's settings as LOCAL PATHS
# into the installed tree, so pi never runs npm or git for them: nothing is
# fetched at startup, and nothing the agent writes can add or swap one (the
# tree is read-only in the sandbox). Their config files live in
# pi-code/packages and are copied into the agent dir (copies, not links: pi.sh
# mounts the dotfiles file read-only over each one, and bwrap can't mount over
# a symlink; pi.sh also copies them for a fresh PI_CODING_AGENT_DIR). Entries
# under $1 are replaced on every run; other `packages` entries (git packages,
# your own) are kept.
#   $1  the node_modules of the current pi build
pi_npm_packages() {
    local nm="$1" agent="$HOME/.pi/agent"
    mkdir -p "$agent/extensions/subagent" "$agent/agents" "$agent/chains"
    cp -v --remove-destination ~/.dotfiles/pi-code/packages/subagent-config.json "$agent/extensions/subagent/config.json"
    cp -v --remove-destination ~/.dotfiles/pi-code/packages/web-search.json "$agent/web-search.json"
    command -v jq >/dev/null || return 0
    local settings="$agent/settings.json" tmp
    [ -s "$settings" ] || echo '{}' > "$settings"
    tmp=$(mktemp "$settings.tmp.XXXXXX")
    # packages: todo + ask_user_question, subagents, fetch_content, pi-lens.
    # npmCommand: if anything ever makes pi run npm (pi -e npm:..., a trusted
    #   project's packages), install scripts stay off.
    # subagents: children use the arbiter (any of its models, never another
    #   provider); every child can load pi-web-access (fetch tools; search is
    #   our web_search, which child-guard.ts gives them); the external-CLI
    #   agents are off (no credentials here, and the child guard can't load
    #   into them); researcher and evidence-auditor without source_check,
    #   which needs pi-web-access's search. pi-subagents' own skills and its
    #   council and review-loop prompts are left out: they are built on
    #   workflow scripts and background single agents, both refused here.
    #   watchdog: deliberately not an object. pi-subagents' watchdog reads a
    #   project's .pi/settings.json without asking about trust, and once on it
    #   starts the project's own node_modules/.bin language server; a user
    #   setting it can't parse switches it off for good ("disabled until the
    #   config is fixed"), whatever a project says. (settings.json is
    #   read-only inside the sandbox, see pi.sh.)
    jq --arg nm "$nm" '
        def src: if type == "object" then (.source // "") else . end;
        .packages = ([(.packages // [])[] | select(src | startswith($nm + "/") | not)] + [
            { source: ($nm + "/@juicesharp/rpiv-todo") },
            { source: ($nm + "/@juicesharp/rpiv-ask-user-question") },
            { source: ($nm + "/pi-subagents"), skills: [], prompts: ["-prompts/council.md", "-prompts/review-loop.md"] },
            { source: ($nm + "/pi-web-access") },
            { source: ($nm + "/pi-lens") }
          ])
        | .npmCommand = ["npm", "--ignore-scripts"]
        | .subagents = ((.subagents // {}) + {
            defaultProvider: "arbiter",
            modelScope: { enforce: true, strict: true, allow: ["arbiter/*"] },
            defaultSubagentOnlyExtensions: [$nm + "/pi-web-access/dist/index.js"],
            watchdog: "off: disabled by dotfiles (install.sh)",
            agentOverrides: ((.subagents.agentOverrides // {}) + {
              "claude-code": { disabled: true }, "claude-code-writer": { disabled: true },
              "codex-exec": { disabled: true }, "codex-exec-writer": { disabled: true },
              "cursor-agent": { disabled: true }, "cursor-agent-writer": { disabled: true },
              researcher: { tools: ["read", "write", "web_search", "fetch_content", "get_search_content"] },
              "evidence-auditor": { tools: ["read", "web_search", "fetch_content", "get_search_content"] }
            })
          })' "$settings" > "$tmp" && mv "$tmp" "$settings" || rm -f "$tmp"
}
# ---- end pi packages from npm --------------------------------------------------

PI_NPM="$DOTFILES_DIR/pi-code/npm"
PI_ROOT="$HOME/.local/share/pi-agent"
PI_VERSION=""
if [ -f "$PI_NPM/package-lock.json" ] && command -v npm >/dev/null 2>&1; then
    PI_VERSION="$(node -p 'require(process.argv[1]).packages["node_modules/@earendil-works/pi-coding-agent"].version' "$PI_NPM/package-lock.json" 2>/dev/null || true)"
fi
if [ -n "$PI_VERSION" ]; then
    PI_BUILD="$PI_VERSION-$(cat "$PI_NPM/package.json" "$PI_NPM/package-lock.json" | sha256sum | cut -c1-12)"
    if [ ! -x "$PI_ROOT/$PI_BUILD/bin/pi" ]; then
        echo "installing pi $PI_VERSION (pi.dev coding agent) from the lockfile via npm ci..."
        rm -rf -- "${PI_ROOT:?}/$PI_BUILD"
        mkdir -p "$PI_ROOT/$PI_BUILD/lib" "$PI_ROOT/$PI_BUILD/bin"
        cp "$PI_NPM/package.json" "$PI_NPM/package-lock.json" "$PI_ROOT/$PI_BUILD/lib/"
        if (cd "$PI_ROOT/$PI_BUILD/lib" && npm ci --ignore-scripts --omit=dev --no-fund --no-audit); then
            ln -sfn ../lib/node_modules/.bin/pi "$PI_ROOT/$PI_BUILD/bin/pi"
        else
            echo "pi auto-install failed — see pi-code/README.md"
            rm -rf -- "${PI_ROOT:?}/$PI_BUILD"
        fi
    fi
    if [ -x "$PI_ROOT/$PI_BUILD/bin/pi" ]; then
        ln -sfn "$PI_BUILD" "$PI_ROOT/current"
        # Keep only the pinned build.
        for old in "$PI_ROOT"/*/; do
            old="${old%/}"
            [ "${old##*/}" = "$PI_BUILD" ] || [ "${old##*/}" = current ] || rm -rf -- "$old"
        done
        ln -svfn ~/.dotfiles/pi-code/pi.sh ~/.local/bin/pi
        rm -f ~/.local/bin/pi-local   # retired: plain `pi` is the launcher now
        mkdir -p ~/.pi/agent/extensions
        ln -svfn ~/.dotfiles/pi-code/extensions ~/.pi/agent/extensions/homelab
        # Defaults: the arbiter's default model, and an HTTP idle timeout past
        # the arbiter's 600 s wait budget (pi's default of 300 s abandons
        # requests the arbiter would have served). Other settings are kept.
        # lastChangelogVersion: the sandbox discards pi's own settings writes,
        # so without this pi would show the changelog on every launch.
        # defaultProjectTrust never: a project's own .pi/extensions would run
        # inside pi's process (where the keys are); the agent can write those
        # files, so project-local pi resources are never loaded.
        # enableAnalytics false: pi 1.6+ asks about usage analytics on first
        # run; this answers no up front (pi sends no analytics either way:
        # install telemetry was removed in 1.7). radiusIntroShown: pi 1.9 played
        # a full-screen Radius sign-up animation once and recorded that here,
        # where the sandbox discards it, so it played on every launch; 1.10
        # switched it off, and this keeps it off if it comes back.
        if command -v jq >/dev/null; then
            PI_SETTINGS=~/.pi/agent/settings.json
            [ -s "$PI_SETTINGS" ] || echo '{}' > "$PI_SETTINGS"
            tmp=$(mktemp "$PI_SETTINGS.tmp.XXXXXX")
            jq --arg v "$PI_VERSION" '.defaultProvider = (.defaultProvider // "arbiter")
                | .defaultModel = (.defaultModel // "default")
                | .httpIdleTimeoutMs = ([(.httpIdleTimeoutMs // 0), 900000] | max)
                | .lastChangelogVersion = $v
                | .defaultProjectTrust = "never"
                | .enableAnalytics = false
                | .radiusIntroShown = true' \
                "$PI_SETTINGS" > "$tmp" && mv "$tmp" "$PI_SETTINGS" || rm -f "$tmp"
        fi
        # ---- pi packages from npm (pi-code/npm + pi-code/packages) ----------
        pi_npm_packages "$PI_ROOT/current/lib/node_modules"
        # ---- end pi packages from npm ----------------------------------------
    fi
fi

# Agent skills — shared across Copilot CLI, Codex, Claude Code, and opencode
mkdir -p ~/.agents/skills ~/.claude/skills ~/.config/opencode/skills
for skill in "$DOTFILES_DIR"/skills/*; do
    [ -d "$skill" ] || continue
    skill_name="${skill##*/}"
    ln -svfn "$skill" "$HOME/.agents/skills/$skill_name"
    ln -svfn "$skill" "$HOME/.claude/skills/$skill_name"
    ln -svfn "$skill" "$HOME/.config/opencode/skills/$skill_name"
done

# ---- pi git packages (pi-code/git-packages.json) ----------------------------------
# Skill sets and plugins that live in git rather than npm (superpowers,
# mattpocock/skills, prflow); the npm-published pi packages have their own block.
# Each pin is fetched here, outside the sandbox, into
# ~/.local/share/pi-git/<name>@<tag>-<commit12>: exactly the pinned commit, and
# refused if the tag doesn't point at that commit. The folder is made read-only
# (and is read-only inside the sandbox, like all of home). prflow, a Claude Code
# plugin, gets a generated pi adapter next to it (<checkout>.pi). pi loads them
# from ~/.pi/agent/settings.json as local paths, so pi itself never fetches
# anything and starts fine without internet. Updating means changing the pin
# file (Renovate proposes it); nothing moves on its own.
pi_git_packages() {
    local gen="$DOTFILES_DIR/pi-code/git-packages.mjs"
    local root="${PI_GIT_ROOT:-$HOME/.local/share/pi-git}"
    local list name repo tag commit dir tmp got remote keep=" "
    if ! command -v node >/dev/null 2>&1 || ! command -v git >/dev/null 2>&1; then
        echo "pi git packages: node and git are needed — skipped"
        return 0
    fi
    list="$(node "$gen" pins)" || { echo "pi git packages: pi-code/git-packages.json is invalid — skipped" >&2; return 0; }
    mkdir -p "$root"
    while IFS=$'\t' read -r name repo tag commit; do
        [ -n "$name" ] || continue
        dir="$root/$name@$tag-${commit:0:12}"
        keep+="${dir##*/} ${dir##*/}.pi "
        if [ "$(cat "$dir/.git/HEAD" 2>/dev/null)" = "$commit" ]; then
            # Installed. Say so if upstream has moved the tag since (the pinned
            # commit keeps loading; offline just skips the check).
            remote="$(git ls-remote --tags "$repo" "refs/tags/$tag" "refs/tags/$tag^{}" 2>/dev/null | sort -k2 | tail -1 | cut -f1)"
            [ -n "$remote" ] && [ "$remote" != "$commit" ] &&
                echo "pi git packages: ⚠️  $name: tag $tag now points at $remote upstream; still loading the pinned $commit" >&2
        else
            if [ -e "$dir" ]; then chmod -R u+w "$dir"; rm -rf -- "$dir"; fi
            tmp="$root/.fetch-$name-$$"
            rm -rf -- "$tmp"
            echo "pi git packages: fetching $name $tag ($commit)..."
            if ! { git init -q "$tmp" &&
                   git -C "$tmp" fetch -q --depth 1 --no-tags "$repo" "+refs/tags/$tag:refs/tags/$tag" &&
                   got="$(git -C "$tmp" rev-parse --verify -q "refs/tags/$tag^{commit}")"; }; then
                echo "pi git packages: could not fetch $name $tag — not loaded" >&2
                rm -rf -- "$tmp"; continue
            fi
            if [ "$got" != "$commit" ]; then
                echo "pi git packages: REFUSED $name — tag $tag is $got upstream, but the pin says $commit" >&2
                rm -rf -- "$tmp"; continue
            fi
            if ! git -C "$tmp" -c advice.detachedHead=false checkout -q --detach "$commit" ||
               [ "$(git -C "$tmp" rev-parse HEAD)" != "$commit" ]; then
                echo "pi git packages: checkout of $name $commit failed — not loaded" >&2
                rm -rf -- "$tmp"; continue
            fi
            chmod -R a-w "$tmp"
            mv -- "$tmp" "$dir"
        fi
        PI_GIT_ROOT="$root" node "$gen" adapter "$name" || echo "pi git packages: adapter for $name failed" >&2
    done <<<"$list"
    # Only the pinned versions stay.
    for dir in "$root"/*@*; do
        [ -e "$dir" ] || continue
        case "$keep" in *" ${dir##*/} "*) continue ;; esac
        chmod -R u+w "$dir" && rm -rf -- "$dir"
    done
    mkdir -p ~/.pi/agent
    PI_GIT_ROOT="$root" node "$gen" merge-settings ~/.pi/agent/settings.json ||
        echo "pi git packages: could not update ~/.pi/agent/settings.json" >&2
}
[ -x "$PI_ROOT/current/bin/pi" ] && pi_git_packages

fi   # ---- end launchers, pi, skills

# Claude Code status line + global working prefs + declare-status helper + guard hook
mkdir -p ~/.claude/bin ~/.claude/status
ln -svfn ~/.dotfiles/claude/statusline.sh  ~/.claude/statusline.sh
ln -svfn ~/.dotfiles/claude/claude-status  ~/.claude/bin/claude-status
ln -svfn ~/.dotfiles/claude/CLAUDE.md      ~/.claude/CLAUDE.md
ln -svfn ~/.dotfiles/claude/guard-hook.sh  ~/.claude/bin/claude-guard
# Merge status-line config + guard hook + no-attribution into settings.json
# (attribution = official off-switch for Co-Authored-By / PR footer / session
# URL; the git-hooks/ commit-msg hook is the backstop if this key is ever
# deprecated). Idempotent; preserves
# machine-specific settings and unrelated hooks — existing claude-guard entries are
# replaced with the canonical pair rather than duplicated)
if command -v jq >/dev/null; then
    SETTINGS=~/.claude/settings.json
    [ -f "$SETTINGS" ] || echo '{}' > "$SETTINGS"
    tmp=$(mktemp "$SETTINGS.tmp.XXXXXX")
    trap 'rm -f -- "$tmp"' EXIT
    # Guard-hook re-registration is surgical: strip only hook COMMANDS that are the
    # guard (matched by ~-form, $HOME-expanded form, or basename — a prior run may
    # have stored either spelling), keep any sibling hooks in the same entry, drop
    # entries left empty, then append the canonical pair. Never touches unrelated
    # hooks; never duplicates.
    jq --arg guard '~/.claude/bin/claude-guard' --arg guard_abs "$HOME/.claude/bin/claude-guard" '
      def is_guard: ((.command // "") | (. == $guard or . == $guard_abs or endswith("/claude-guard")));
      .statusLine = {type:"command", command:"~/.claude/statusline.sh", padding:0, refreshInterval:10}
      | .attribution = {commit:"", pr:"", sessionUrl:false}
      | .permissions = ((.permissions // {}) + {allow: (((.permissions.allow // []) + ["Bash(~/.claude/bin/claude-status:*)"]) | unique)})
      | .permissions.deny = (((.permissions.deny // []) + ["Read(~/.local/share/pi-memory/**)", "Edit(~/.local/share/pi-memory/**)"]) | unique)
      | .hooks = (.hooks // {})
      | .hooks.PreToolUse = (
          ((.hooks.PreToolUse // [])
            | map(.hooks = ((.hooks // []) | map(select(is_guard | not))))
            | map(select((.hooks | length) > 0)))
          + [
              {matcher: "Bash", hooks: [{type: "command", command: $guard}]},
              {matcher: "Write|Edit|MultiEdit|NotebookEdit", hooks: [{type: "command", command: $guard}]},
              {matcher: "Read|Grep|Glob", hooks: [{type: "command", command: $guard}]}
            ]
        )
    ' "$SETTINGS" > "$tmp"
    mv "$tmp" "$SETTINGS"
    trap - EXIT
else
    echo "jq not found — add statusLine + guard hook to ~/.claude/settings.json manually (see claude/README.md)"
fi
