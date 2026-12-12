#!/usr/bin/env bash
set -euo pipefail

# `pi` — the pi coding agent (https://pi.dev) on the local GPU, inside a
# bubblewrap sandbox. install.sh links this to ~/.local/bin/pi, so it is the
# only `pi` on PATH; the real binary lives under ~/.local/share/pi-agent.
#
# What the sandbox enforces (kernel, not the model):
#   - writable: the project (git toplevel of $PWD, else $PWD), ~/.pi/agent
#     sessions, tool caches, a private /tmp. Everything else is read-only,
#     including all of /mnt/raid.
#   - hidden: ~/.ssh, ~/.gnupg, ~/.aws, ~/.docker, gh/op/Claude/Codex/Gemini
#     credentials, .env key files, shell history, the SSH agent, the user's
#     runtime sockets. The environment is rebuilt from an allowlist.
#   - pi's agent dir is a throwaway overlay apart from sessions, so the agent
#     can't plant settings, trust, or extensions that switch its classifier
#     off next time. (In-session /settings, /trust and /login changes don't
#     persist either: make those with PI_NOSANDBOX=1 or edit the files.)
#   - no privilege gain (no sudo/setuid); own PID namespace.
# What it deliberately does NOT do: Docker (the socket is reachable — full
# docker, judged by the classifier) and the network (shared with the host).
#
#   pi                       interactive, sandboxed
#   pi -p "list the files"   print mode
#   PI_RW=/mnt/raid/Foundry pi    extra writable paths (colon-separated)
#   PI_LOCAL_READONLY=1 pi   plan mode: edits and non-read-only bash blocked
#   PI_NOSANDBOX=1 pi        no sandbox (loud warning; classifier switches to
#                            the stricter host policy)

# PI_AGENT_HOME: run a pi build other than the installed one (testing an upgrade).
PI_BIN="${PI_AGENT_HOME:-${HOME}/.local/share/pi-agent/current}/bin/pi"

# Resolve symlinks (~/.local/bin/pi -> this file) to find the extensions.
_src="${BASH_SOURCE[0]}"
while [[ -L "$_src" ]]; do
    _dir="$(cd -P "$(dirname "$_src")" && pwd)"
    _src="$(readlink "$_src")"
    [[ "$_src" != /* ]] && _src="$_dir/$_src"
done
PI_CODE_DIR="$(cd -P "$(dirname "$_src")" && pwd)"

if [[ ! -x "$PI_BIN" ]]; then
    echo "pi: not installed at ${PI_BIN} — run ~/.dotfiles/install.sh" >&2
    exit 1
fi

# Project-local pi resources (.pi/extensions, settings, MCP) load only from a
# commit signed with Matt's key (extensions/project-trust.ts decides; project
# skills always load). --approve would trust the project before that check
# runs, so it is dropped here; --no-approve still works.
_argv=()
# --agent-dir (pi 1.7+, and in the resume command pi prints when
# PI_CODING_AGENT_DIR is set) becomes PI_CODING_AGENT_DIR, so the sandbox
# protects the agent dir pi actually uses.
_next_agent_dir=0
for a in "$@"; do
    if [[ "$_next_agent_dir" == 1 ]]; then export PI_CODING_AGENT_DIR="$(realpath -m -- "$a")"; _next_agent_dir=0; continue; fi
    case "$a" in
        -a|--approve) echo "pi: ignoring $a — project trust comes from a signed commit here (see pi-code/README.md)." >&2 ;;
        --agent-dir) _next_agent_dir=1 ;;
        --agent-dir=*) export PI_CODING_AGENT_DIR="$(realpath -m -- "${a#--agent-dir=}")" ;;
        *) _argv+=("$a") ;;
    esac
done
unset _next_agent_dir
AGENT_DIR="${PI_CODING_AGENT_DIR:-${HOME}/.pi/agent}"
# pi recognizes subcommands only as the first argument, so those are left as
# they are (they don't start an agent session). Project trust is decided by
# extensions/project-trust.ts, so no --no-approve is added any more.
case "${_argv[0]:-}" in
    # Packages come from dotfiles, pinned (pi-code/npm, installed by install.sh
    # and listed in settings as local paths). pi's own installer would fetch
    # into the throwaway agent-dir overlay, run install scripts in the sandbox,
    # and lose it all at exit.
    install|remove|uninstall|update)
        echo "pi: packages are managed by dotfiles (pi-code/npm, pi-code/packages, pi-code/git-packages.json; see pi-code/README.md), not 'pi ${_argv[0]}'." >&2
        exit 1 ;;
    list|config|mcp|auth) set -- "${_argv[@]}" ;;
    # pi-lens never formats or auto-fixes: formatters and fixers load project
    # config that can be code (prettier.config.js, eslint.config.js), and a
    # project's own .pi-lens.json can switch both back on over the config
    # file; only these flags outrank it, trusted project or not. (pi refuses
    # flags no extension registered, so they're passed only when pi-lens is
    # installed.) The =true form: pi gives a bare --flag the next word as its
    # value, which would swallow a first prompt (`pi "hello"`); it sets a
    # registered boolean flag to true whatever the value.
    *) _lens=()
       grep -q '/node_modules/pi-lens"' "${AGENT_DIR}/settings.json" 2>/dev/null && _lens=(--no-autoformat=true --no-autofix=true)
       set -- "${_lens[@]}" "${_argv[@]}"
       unset _lens ;;
esac
unset _argv

# Already inside the sandbox (pi started from pi's own shell): just run it.
if [[ "${PI_SANDBOX:-}" == 1 ]]; then
    exec "$PI_BIN" "$@"
fi

# --- Keys --------------------------------------------------------------------
# Read in a subshell so nothing else from the env files leaks into this
# process. The keys reach pi on fd 3 (secrets.ts reads and closes it), never
# via the environment that every bash command would inherit. The arbiter URL
# isn't secret: it is passed as an ordinary variable.
read_env() {
    (
        set +u
        for f in "${HOME}/.dotfiles/.env" "${HOME}/.config/pi-agent/env"; do
            # shellcheck disable=SC1090
            [[ -f "$f" ]] && { set -a; source "$f"; set +a; }
        done
        printf 'PI_ARBITER_KEY=%s\nBRAVE_API_KEY=%s\nGH_TOKEN=%s\nPI_ARBITER_URL=%s\nPI_CLAUDE_MEMORY=%s\nPI_MEMORY_CONFIRM=%s\nPI_TZ=%s\nPI_MAX_OUTPUT_TOKENS=%s\n' \
            "${PI_ARBITER_KEY:-${OPENCODE_ARBITER_KEY:-${LLAMA_API_KEY:-}}}" \
            "${BRAVE_API_KEY:-}" \
            "${PI_GH_TOKEN:-}" \
            "${PI_ARBITER_URL:-${OPENCODE_LLM_URL:-${LLAMA_URL:-}}}" \
            "${PI_CLAUDE_MEMORY:-}" \
            "${PI_MEMORY_CONFIRM:-}" \
            "${PI_TZ:-}" \
            "${PI_MAX_OUTPUT_TOKENS:-}"
    )
}
_env="$(read_env)"
# GH_TOKEN: only from PI_GH_TOKEN, set on purpose for pi (a GH_TOKEN you use
# elsewhere never comes in). extensions/github.ts gives it to gh and git push
# inside the sandbox, where anything running can read it, so make it a
# fine-grained token for the repos pi works on. Unset: no GitHub access.
KEYS="$(grep -E '^(PI_ARBITER_KEY|BRAVE_API_KEY|GH_TOKEN)=' <<<"$_env")"
_url="$(sed -n 's/^PI_ARBITER_URL=//p' <<<"$_env")"
[[ -n "$_url" && -z "${PI_ARBITER_URL:-}" ]] && export PI_ARBITER_URL="$_url"
for _v in PI_CLAUDE_MEMORY PI_MEMORY_CONFIRM PI_TZ PI_MAX_OUTPUT_TOKENS; do
    _cm="$(sed -n "s/^${_v}=//p" <<<"$_env")"
    [[ -n "$_cm" && -z "${!_v:-}" ]] && export "$_v=$_cm"
done
unset _env _url _cm _v
if [[ -z "$(sed -n 's/^PI_ARBITER_KEY=//p' <<<"$KEYS")" ]]; then
    echo "pi: no arbiter key. Set PI_ARBITER_KEY in ~/.config/pi-agent/env (Ansible) or ~/.dotfiles/.env." >&2
    exit 1
fi
# Project memory is signed with a per-user key (extensions/memory-core.ts).
# It lives in ~/.config/pi-agent, which the sandbox hides, and reaches pi on
# fd 3 with the other keys, so nothing pi runs can read it or forge a note.
MEMORY_KEY_FILE="${HOME}/.config/pi-agent/memory.key"
# An empty key file (an interrupted first write) is replaced, not kept forever.
[[ -f "$MEMORY_KEY_FILE" && ! -s "$MEMORY_KEY_FILE" ]] && (( $(date +%s) - $(stat -c %Y "$MEMORY_KEY_FILE") > 10 )) && rm -f "$MEMORY_KEY_FILE"
if [[ ! -s "$MEMORY_KEY_FILE" ]]; then
    [[ -d "${MEMORY_KEY_FILE%/*}" ]] || mkdir -m 700 -p "${MEMORY_KEY_FILE%/*}"
    # noclobber: two first launches at once must not each write a key.
    (umask 077; set -o noclobber
     head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n' > "$MEMORY_KEY_FILE") 2>/dev/null || true
fi
KEYS+=$'\n'"PI_MEMORY_KEY=$(<"$MEMORY_KEY_FILE")"
# Routines are signed the same way, with their own key (extensions/routines-core.ts);
# the pi-routines runner reads this file directly to verify them.
ROUTINE_KEY_FILE="${HOME}/.config/pi-agent/routine.key"
[[ -f "$ROUTINE_KEY_FILE" && ! -s "$ROUTINE_KEY_FILE" ]] && (( $(date +%s) - $(stat -c %Y "$ROUTINE_KEY_FILE") > 10 )) && rm -f "$ROUTINE_KEY_FILE"
if [[ ! -s "$ROUTINE_KEY_FILE" ]]; then
    (umask 077; set -o noclobber
     head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n' > "$ROUTINE_KEY_FILE") 2>/dev/null || true
fi
# A routine run can't manage routines, so it doesn't get the key.
[[ -z "${PI_ROUTINE:-}" ]] && KEYS+=$'\n'"PI_ROUTINE_KEY=$(<"$ROUTINE_KEY_FILE")"
# Folder-access requests (extensions/folders.ts) are signed the same way;
# grants.py checks them below, after pi exits, before mounting anything new.
GRANT_KEY_FILE="${HOME}/.config/pi-agent/grant.key"
[[ -f "$GRANT_KEY_FILE" && ! -s "$GRANT_KEY_FILE" ]] && (( $(date +%s) - $(stat -c %Y "$GRANT_KEY_FILE") > 10 )) && rm -f "$GRANT_KEY_FILE"
if [[ ! -s "$GRANT_KEY_FILE" ]]; then
    (umask 077; set -o noclobber
     head -c 32 /dev/urandom | od -An -tx1 | tr -d ' \n' > "$GRANT_KEY_FILE") 2>/dev/null || true
fi
[[ -z "${PI_ROUTINE:-}" ]] && KEYS+=$'\n'"PI_GRANT_KEY=$(<"$GRANT_KEY_FILE")"

# Nothing inside may get code into pi's process, where the keys live:
# - Node opens its inspector (a code-execution port) on SIGUSR1, which any
#   process in the sandbox could send; --disable-sigusr1 turns that off.
# - No core dumps (a dump holds pi's memory, keys included).
export NODE_OPTIONS="--disable-sigusr1"
ulimit -Sc 0 2>/dev/null || true
ulimit -Hc 0 2>/dev/null || true

# The extensions are what gate bash. They auto-load from the agent dir, so
# make sure the link is there (a fresh PI_CODING_AGENT_DIR won't have it)
# rather than start an agent with no classifier.
mkdir -p "${AGENT_DIR}/extensions"
[[ -e "${AGENT_DIR}/extensions/homelab/index.ts" ]] ||
    ln -sfn "${PI_CODE_DIR}/extensions" "${AGENT_DIR}/extensions/homelab"
# The packages' config too (install.sh copies these into ~/.pi/agent): without
# it pi-web-access would search through Exa's keyless service, and
# pi-subagents would start background children that have no keys. Copies, not
# links: the sandbox mounts the dotfiles file read-only over each (below), and
# bwrap can't mount over a symlink.
PKG_CONFIG=(
    "packages/subagent-config.json:extensions/subagent/config.json"
    "packages/web-search.json:web-search.json"
)
for _c in "${PKG_CONFIG[@]}"; do
    _dst="${AGENT_DIR}/${_c#*:}"
    mkdir -p "$(dirname "$_dst")"
    if [[ -L "$_dst" || ! -f "$_dst" ]]; then cp --remove-destination "${PI_CODE_DIR}/${_c%%:*}" "$_dst"; fi
done
# Agent definitions and saved chains: their own folders, read-only inside.
mkdir -p "${AGENT_DIR}/agents" "${AGENT_DIR}/chains"
unset _c _dst

if [[ "${PI_NOSANDBOX:-}" == 1 ]]; then
    echo "pi: ⚠️  PI_NOSANDBOX=1 — running WITHOUT the sandbox; the classifier is the only guard." >&2
    PI_SECRETS_FD=3 PI_CODE_DIR="$PI_CODE_DIR" PI_SKIP_VERSION_CHECK=1 PI_TELEMETRY=0 PI_OFFLINE=1 \
        PI_MEMORY_READONLY=0 PI_LENS_CONFIG_PATH="$PI_CODE_DIR/packages/pi-lens.json" \
        PI_LENS_DISABLE_TOOL_INSTALL=1 PI_LENS_DISABLE_LSP_INSTALL=1 exec "$PI_BIN" "$@" 3<<<"$KEYS"
fi

if ! command -v bwrap >/dev/null 2>&1; then
    echo "pi: bubblewrap (bwrap) is not installed — it comes from the Ansible vm_base role (pi_agent)." >&2
    echo "    PI_NOSANDBOX=1 runs without it." >&2
    exit 1
fi

# --- Project -------------------------------------------------------------------
REAL_HOME="$(readlink -f "$HOME")"
if [[ -n "${PI_ROUTINE:-}" ]]; then
    # An unattended routine run: its writable project is exactly the directory
    # the owner approved, resolved when it was approved. No git discovery
    # (a .git planted or rewritten since — core.worktree — could point it
    # anywhere), and a path that now resolves elsewhere (a swapped symlink)
    # stops the run.
    if [[ -z "${PI_ROUTINE_CWD:-}" || "$(pwd -P)" != "$PI_ROUTINE_CWD" ]]; then
        echo "pi: routine ${PI_ROUTINE}: start directory is not the approved ${PI_ROUTINE_CWD:-(none)} (now $(pwd -P))" >&2
        exit 1
    fi
    PROJECT="$PI_ROUTINE_CWD"
else
    PROJECT="$(git -C "$PWD" rev-parse --show-toplevel 2>/dev/null || pwd -P)"
fi
# Some starting points get a read-only session instead of a writable project:
#   - $HOME or anything above it (incl. /): a writable home lets the agent
#     edit ~/.bashrc, ~/.profile or user units, which run OUTSIDE the sandbox
#     at your next login;
#   - the storage array: tank is read-only to pi unless you say PI_RW=<path>.
RW_PROJECT=1
if [[ "$PROJECT" == / || "$REAL_HOME/" == "$PROJECT/"* ]]; then
    RW_PROJECT=0
    echo "pi: started in ${PROJECT} — read-only session (nothing in home is writable)." >&2
    echo "    To start a new project: mkdir ~/<name> && cd ~/<name> && pi" >&2
elif [[ "$PROJECT/" == "$REAL_HOME"/.* ]]; then
    # ~/.local, ~/.config, ~/.ssh ...: what lives there runs outside the
    # sandbox (~/.local/bin is on PATH, user units, shell config).
    RW_PROJECT=0
    echo "pi: ${PROJECT} is inside a hidden folder in home — read-only session." >&2
elif [[ "$PROJECT/" == /mnt/* ]]; then
    RW_PROJECT=0
    echo "pi: ${PROJECT} is on the storage array — read-only session." >&2
    echo "    To let pi write there: PI_RW=${PROJECT} pi" >&2
fi

args=(
    --ro-bind / /
    --dev /dev
    --proc /proc
    --tmpfs /tmp
    --tmpfs /var/tmp
    --unshare-pid --unshare-ipc --unshare-cgroup-try
    --die-with-parent
)
# The kernel lets a sandboxed process inject keystrokes into the parent
# terminal (TIOCSTI) unless that is disabled; only then is a new session needed.
if [[ "$(sysctl -n dev.tty.legacy_tiocsti 2>/dev/null || echo 1)" != 0 ]]; then
    args+=(--new-session)
fi

# Mount order matters — later mounts land on top. Writable things first (the
# project, extra paths, caches), then the read-only carve-outs and the hiding,
# so nothing writable can uncover a secret or a file that runs outside.

# The project, plus any explicitly requested extra paths.
[[ "$RW_PROJECT" == 1 ]] && args+=(--bind "$PROJECT" "$PROJECT")
IFS=: read -r -a _extra <<<"${PI_RW:-}"
# Folders you approved from the chat for this project (/add-dir, or pi asked).
if [[ "$RW_PROJECT" == 1 && -z "${PI_ROUTINE:-}" ]]; then
    mapfile -t _granted < <(python3 -I "$PI_CODE_DIR/grants.py" list "$PROJECT" 2>/dev/null || true)
    _extra+=("${_granted[@]}")
fi
for p in "${_extra[@]}"; do
    [[ -n "$p" ]] || continue
    p="$(readlink -f "$p")"
    [[ -e "$p" ]] || { echo "pi: PI_RW path does not exist: $p" >&2; exit 1; }
    echo "pi: extra writable path: $p" >&2
    args+=(--bind "$p" "$p")
done

# Tool caches: writable but throwaway. Several of them run code outside the
# sandbox later (~/.cargo/bin is on PATH, ~/.cargo/env is sourced at login,
# pre-commit hook envs live in ~/.cache), so writes go to a tmpfs overlay and
# vanish at exit. Installs and builds work; cache misses re-download.
for d in .cache .npm .cargo .rustup .local/share/uv .local/share/pnpm go; do
    [[ -d "${HOME}/${d}" && ! -L "${HOME}/${d}" ]] && args+=(--overlay-src "${HOME}/${d}" --tmp-overlay "${HOME}/${d}")
done

# Anything that runs outside the sandbox but lives inside the project stays
# read-only: this launcher and its extensions, and every file home links into
# the project (in ~/dotfiles that is ~/.bashrc, ~/.local/bin/*, the Claude
# guard hook, ...).
_writable=()
[[ "$RW_PROJECT" == 1 ]] && _writable+=("$PROJECT")
for p in "${_extra[@]}"; do [[ -n "$p" ]] && _writable+=("$(readlink -f "$p")"); done
inside_writable() {
    local w
    for w in "${_writable[@]}"; do [[ "$1" == "$w"/* ]] && return 0; done
    return 1
}
inside_writable "$PI_CODE_DIR/x" && args+=(--ro-bind "$PI_CODE_DIR" "$PI_CODE_DIR")
# The pinned git packages (pi-code/git-packages.json; install.sh fetches them)
# load as pi code and skills, and the classifier judges their scripts on the
# command line alone because they can't change: keep them read-only even
# under a writable project or PI_RW path.
PI_GIT_DIR="$(readlink -f "${PI_GIT_ROOT:-${HOME}/.local/share/pi-git}" 2>/dev/null || true)"
[[ -d "$PI_GIT_DIR" ]] && inside_writable "$PI_GIT_DIR/x" && args+=(--ro-bind "$PI_GIT_DIR" "$PI_GIT_DIR")
while IFS= read -r -d '' link; do
    t="$(readlink -f "$link" 2>/dev/null)" || continue
    [[ -e "$t" ]] && inside_writable "$t" && args+=(--ro-bind "$t" "$t")
done < <(find "$HOME" -maxdepth 3 -type l -print0 2>/dev/null)

# Hide a path, following symlinks to what they point at.
hide_dir()  { local t; t="$(readlink -f "$1" 2>/dev/null)" || return 0; [[ -d "$t" ]] && args+=(--tmpfs "$t"); return 0; }
hide_file() { local t; t="$(readlink -f "$1" 2>/dev/null)" || return 0; [[ -f "$t" ]] && args+=(--ro-bind /dev/null "$t"); return 0; }

# Credentials and anything that holds them.
for d in .ssh .gnupg .aws .azure .kube .docker .config/gh .config/op \
         .config/gcloud .claude .codex .gemini .config/opencode \
         .local/share/opencode .config/pi-agent .password-store; do
    hide_dir "${HOME}/${d}"
done
for f in .claude.json .netrc .git-credentials .npmrc .pypirc .bash_history \
         .zsh_history .python_history .node_repl_history .psql_history \
         .mysql_history .lesshst .viminfo .dotfiles/.env; do
    hide_file "${HOME}/${f}"
done
# Claude Code chat transcripts come back read-only on top of the hidden
# ~/.claude, so pi can read past sessions; the login token, settings and
# everything else in there stay hidden.
_cc_projects="$(readlink -f "${HOME}/.claude/projects" 2>/dev/null || true)"
[[ -d "$_cc_projects" ]] && args+=(--ro-bind "$_cc_projects" "$_cc_projects")
# Per-user runtime sockets (systemd user bus, gpg-agent, forwarded agents).
hide_dir "/run/user/$(id -u)"
# Crash reports and core dumps of earlier processes (apport, systemd-coredump).
for d in /var/crash /var/lib/apport/coredump /var/lib/systemd/coredump; do hide_dir "$d"; done

# Project memory (extensions/memory.ts): only this project's folder under
# ~/.local/share/pi-memory is writable, and only in a project session (a
# read-only session gets it read-only). The project is the git root shared by
# worktrees, else $PROJECT; the slug (per byte, hence LC_ALL=C) matches
# memory-core.ts. Notes are signed, so a file written here by anything but
# remember is ignored. Claude Code's guard hook keeps Claude out.
memory_slug() {
    local LC_ALL=C p="$1" s
    s="${p//[^A-Za-z0-9]/-}"
    (( ${#s} <= 200 )) || s="${s:0:180}-$(printf '%s' "$p" | sha1sum | cut -c1-10)"
    printf '%s' "$s"
}
_common="$(git -C "$PWD" rev-parse --path-format=absolute --git-common-dir 2>/dev/null || true)"
if [[ -z "${PI_ROUTINE:-}" && "$(basename "${_common:-x}")" == .git ]]; then _mem_proj="$(readlink -f "$(dirname "$_common")")"; else _mem_proj="$PROJECT"; fi
MEMORY_DIR="${HOME}/.local/share/pi-memory/$(memory_slug "$_mem_proj")"
mkdir -p "$MEMORY_DIR" && chmod 700 "${HOME}/.local/share/pi-memory"
if [[ "$RW_PROJECT" == 1 ]]; then
    args+=(--bind "$MEMORY_DIR" "$MEMORY_DIR")
else
    args+=(--ro-bind "$MEMORY_DIR" "$MEMORY_DIR")
fi

# Undo (extensions/undo.ts): before pi's edit/write tools change a file, its
# old content is kept in a folder of their own under ~/.local/state/pi-undo,
# never the project's .git. Only a writable project session has one.
# Print mode (-p: scripts, the bench) has no /undo, so it gets no store.
UNDO_DIR=""
_print=0; for _a in "$@"; do [[ "$_a" == -p || "$_a" == --print ]] && _print=1; done
if [[ "$RW_PROJECT" == 1 && -z "${PI_ROUTINE:-}" && "$_print" == 0 ]]; then
    UNDO_DIR="${HOME}/.local/state/pi-undo/$(memory_slug "$PROJECT")"
    mkdir -p -m 700 "${HOME}/.local/state/pi-undo" && mkdir -p -m 700 "$UNDO_DIR"
    args+=(--bind "$UNDO_DIR" "$UNDO_DIR")
fi

# Subagent worktrees (pi-subagents `worktree: true`): its default root sits
# beside the repository, outside the writable project, so they go to a
# folder of their own per project instead. (Inside the project isn't an
# option: pi-subagents refuses a worktree root inside the checkout.) `git
# worktree add` also writes the project's .git/worktrees, which is writable
# with the project. This folder persists and git runs in it outside the
# sandbox later, so after the session the launcher checks every .git in it
# (and every .git/worktrees entry) and warns about any that could carry code:
# see worktree_problems below.
WORKTREE_DIR=""
if [[ "$RW_PROJECT" == 1 && -z "${PI_ROUTINE:-}" ]]; then
    WORKTREE_DIR="${HOME}/.local/state/pi-worktrees/$(memory_slug "$PROJECT")"
    mkdir -p -m 700 "${HOME}/.local/state/pi-worktrees" && mkdir -p -m 700 "$WORKTREE_DIR"
    args+=(--bind "$WORKTREE_DIR" "$WORKTREE_DIR")
fi

# Folder requests (extensions/folders.ts): pi writes a signed request here and
# exits; this launcher checks it after bwrap returns. Interactive project
# sessions only. The nonce ties a request to this launch.
GRANT_REQ="" GRANT_NONCE=""
if [[ "$RW_PROJECT" == 1 && -z "${PI_ROUTINE:-}" && "$_print" == 0 ]]; then
    GRANT_DIR="${HOME}/.local/state/pi-grants"
    mkdir -p -m 700 "$GRANT_DIR"
    GRANT_REQ="$GRANT_DIR/request-$$"
    GRANT_NONCE="$(head -c 16 /dev/urandom | od -An -tx1 | tr -d ' \n')"
    rm -f "$GRANT_REQ"
    args+=(--bind "$GRANT_DIR" "$GRANT_DIR")
fi
_extra_rw=""
for p in "${_extra[@]}"; do [[ -n "$p" ]] && _extra_rw+="${_extra_rw:+:}$(readlink -f "$p")"; done

# Routines (extensions/routines.ts): writable, so an approved routine can be
# saved from any interactive session; read-only inside a routine run. Files are signed, so one written here by anything
# but routine_create is ignored by the runner; its state lives in
# ~/.local/state/pi-routines, read-only here.
ROUTINES_DIR="${HOME}/.local/share/pi-routines"
mkdir -p -m 700 "$ROUTINES_DIR"
if [[ -n "${PI_ROUTINE:-}" ]]; then
    args+=(--ro-bind "$ROUTINES_DIR" "$ROUTINES_DIR")   # a run can't queue or plant runs
else
    args+=(--bind "$ROUTINES_DIR" "$ROUTINES_DIR")
fi

# pi's own state. The agent dir gets a throwaway overlay: pi can write and
# lock its config freely in-session, but every write lands in a tmpfs that is
# discarded at exit — so settings, trust, extensions, packages or system
# prompt files the agent plants never reach the next launch. Only sessions
# persist, through a real writable mount on top. auth.json (/login tokens for
# other providers) reads as empty: our keys come over fd 3, not from there.
mkdir -p "${AGENT_DIR}/sessions"
args+=(
    --overlay-src "$AGENT_DIR" --tmp-overlay "$AGENT_DIR"
    --bind "${AGENT_DIR}/sessions" "${AGENT_DIR}/sessions"
)
[[ -f "${AGENT_DIR}/auth.json" ]] && args+=(--ro-bind-data 4 "${AGENT_DIR}/auth.json")
# MCP servers (pi's built-in MCP, and codemode scripts that call their tools)
# come from the agent dir's mcp.json, never from the project (that needs
# project trust, which is declined). A server runs as pi's child, outside the
# bash classifier, and an entry's `auth` sends a provider's key to its URL, so
# the agent must not be able to add one mid-session (/reload would connect
# it): the file is read-only inside, and an absent one reads as no servers.
# Servers you add yourself (PI_NOSANDBOX=1 pi mcp add ..., or editing the
# file) load as usual; their tool calls go through the tool_call hooks.
if [[ -f "${AGENT_DIR}/mcp.json" ]]; then
    args+=(--ro-bind "${AGENT_DIR}/mcp.json" "${AGENT_DIR}/mcp.json")
else
    args+=(--ro-bind-data 5 "${AGENT_DIR}/mcp.json")
fi
# The same for everything the packages read at runtime that would let the
# agent run code in pi's process, or outside the classifier, if it could
# change it mid-session:
#   - agents/ (and ~/.agents) and chains/: an agent definition's `extensions`
#     load into a subagent child, which runs inside pi's process; a saved
#     chain carries acceptance commands;
#   - settings.json: its `subagents` block (agent scan folders, default
#     extensions, agent overrides, the watchdog switch) and `packages`;
#   - pi-subagents' and pi-web-access's config: the dotfiles file itself is
#     mounted, so what the sandbox sees is always what dotfiles says.
# pi still changes settings in memory for the session (/settings, /model);
# they just aren't saved, as before (the overlay discarded them at exit).
for _d in "${AGENT_DIR}/agents" "${AGENT_DIR}/chains" "${HOME}/.agents"; do
    [[ -d "$_d" ]] && args+=(--ro-bind "$_d" "$_d")
done
[[ -f "${AGENT_DIR}/settings.json" ]] && args+=(--ro-bind "${AGENT_DIR}/settings.json" "${AGENT_DIR}/settings.json")
for _c in "${PKG_CONFIG[@]}"; do
    args+=(--ro-bind "${PI_CODE_DIR}/${_c%%:*}" "${AGENT_DIR}/${_c#*:}")
done
unset _d _c

# Git parts that run code later, outside the sandbox, when the human next uses
# the repo: hooks, and config (core.hooksPath, core.fsmonitor, aliases). The
# mounts can't stop the agent replacing .git wholesale, so the launcher also
# fingerprints the git metadata and warns at exit if it changed.
_git="$PROJECT/.git"
if [[ "$RW_PROJECT" == 1 && -d "$_git" ]]; then
    mkdir -p "$_git/hooks"
    args+=(--ro-bind "$_git/hooks" "$_git/hooks")
    [[ -f "$_git/config" ]] && args+=(--ro-bind "$_git/config" "$_git/config")
elif [[ "$RW_PROJECT" == 1 && -f "$_git" ]]; then
    args+=(--ro-bind "$_git" "$_git")   # worktree/submodule pointer file
fi
git_fingerprint() {
    [[ -e "$_git" ]] || { echo none; return; }
    { stat -c '%i' "$_git"; [[ -f "$_git" ]] && cat "$_git"
      cat "$_git/config" "$_git/commondir" 2>/dev/null
      # Per-worktree config (read when extensions.worktreeConfig is on);
      # git worktree add never writes one.
      for _wc in "$_git"/worktrees/*/config.worktree; do [[ -e "$_wc" ]] && { echo "$_wc"; cat "$_wc"; }; done
      # -A, not -a: ".." is .git itself, whose mtime changes on every git
      # index lock, which made plain `git status` look like tampering.
      ls -lA --time-style=+%s "$_git/hooks" 2>/dev/null
    } | sha256sum
}

# Linked worktrees, which git runs in outside the sandbox: the subagent
# worktree folder persists, and git in any linked worktree (yours too) takes
# its config from the repository its metadata names. A .git there can only
# be a "gitdir:" file naming an entry under this repository's
# .git/worktrees, and each entry's commondir must lead back to this
# repository (without one, git would read a config planted beside it). Any
# other .git (a planted directory with core.fsmonitor, say) is listed.
_common_real="$([[ -n "$_common" ]] && readlink -f "$_common" || true)"
worktree_problems() {
    local f t line
    [[ -n "$_common_real" && -d "$_common_real" ]] || return 0
    for f in "$_common_real"/worktrees/*; do
        [[ -d "$f" ]] || continue
        if [[ ! -f "$f/commondir" ]]; then echo "$f (no commondir)"; continue; fi
        t="$(head -n1 "$f/commondir")"
        [[ "$t" == /* ]] || t="$f/$t"
        [[ "$(readlink -f "$t")" == "$_common_real" ]] || echo "$f/commondir"
    done
    [[ -n "$WORKTREE_DIR" && -d "$WORKTREE_DIR" ]] || return 0
    while IFS= read -r -d '' f; do
        if [[ -L "$f" || ! -f "$f" ]]; then echo "$f"; continue; fi
        line="$(head -c 4097 "$f")"
        t="${line#gitdir: }"
        if [[ "$line" != "gitdir: "* || "$t" == *$'\n'* || ${#line} -gt 4096 ]]; then echo "$f"; continue; fi
        [[ "$t" == /* ]] || t="$(dirname "$f")/$t"
        [[ "$(dirname "$(readlink -f "$t")")" == "$_common_real/worktrees" ]] || echo "$f"
    done < <(find "$WORKTREE_DIR" -name .git -prune -print0 2>/dev/null)
}

# --- Environment: rebuilt from an allowlist -------------------------------------
# The pi-routines service runs with a PATH that leaves out ~/.local/bin;
# inside the sandbox (where it is read-only) routine runs get it like any pi.
if [[ -n "${PI_ROUTINE:-}" && ":$PATH:" != *":$HOME/.local/bin:"* ]]; then PATH="$HOME/.local/bin:$PATH"; fi
args+=(--clearenv)
for v in HOME USER LOGNAME SHELL PATH LANG LANGUAGE LC_ALL LC_CTYPE TERM \
         COLORTERM TERM_PROGRAM TERM_PROGRAM_VERSION TMUX TMUX_PANE EDITOR \
         VISUAL TZ DOCKER_HOST NO_COLOR PI_CODING_AGENT_DIR PI_LOCAL_READONLY PI_LOCAL_POLICY \
         PI_CLASSIFIER_DEADLINE_MS PI_ARBITER_URL PI_MAX_OUTPUT_TOKENS \
         PI_ARBITER_CTX PI_CLAUDE_MEMORY PI_MEMORY_CONFIRM PI_LINT PI_TZ PI_ROUTINE PI_GIT_ROOT; do
    [[ -n "${!v:-}" ]] && args+=(--setenv "$v" "${!v}")
done
args+=(
    --setenv PI_SANDBOX 1
    --setenv PI_UNDO_DIR "$UNDO_DIR"
    --setenv PI_GRANT_REQUEST "$GRANT_REQ"
    --setenv PI_GRANT_NONCE "$GRANT_NONCE"
    --setenv PI_EXTRA_RW "$_extra_rw"
    --setenv PI_CODE_DIR "$PI_CODE_DIR"
    --setenv PI_PROJECT_DIR "$([[ "$RW_PROJECT" == 1 ]] && echo "$PROJECT" || echo "none — read-only session")"
    --setenv PI_SECRETS_FD 3
    --setenv NODE_OPTIONS "--disable-sigusr1"
    --setenv PI_MEMORY_DIR "$MEMORY_DIR"
    --setenv PI_MEMORY_READONLY "$([[ "$RW_PROJECT" == 1 ]] && echo 0 || echo 1)"
    # pi-lens (pilot): config from dotfiles; no downloads of tools or
    # language servers (only what is on PATH runs); its logs, tool cache and
    # per-project caches in the private /tmp, gone at exit.
    --setenv PI_LENS_CONFIG_PATH "$PI_CODE_DIR/packages/pi-lens.json"
    --setenv PI_LENS_DISABLE_TOOL_INSTALL 1
    --setenv PI_LENS_DISABLE_LSP_INSTALL 1
    --setenv PI_LENS_HOME /tmp/pi-lens
    --setenv PILENS_DATA_DIR /tmp/pi-lens/projects
    # No version check; PI_TELEMETRY=0 is for builds before 1.7 (which removed
    # telemetry). PI_EXPERIMENTAL stays unset: it is what shows the first-run
    # analytics question.
    --setenv PI_SKIP_VERSION_CHECK 1
    --setenv PI_TELEMETRY 0
    # No startup network calls to pi.dev (model catalog refresh): pi only uses
    # the arbiter on the LAN, and an internet outage must not slow or break launch.
    --setenv PI_OFFLINE 1
    --chdir "$PWD"
)

[[ "${PI_LOCAL_READONLY:-}" =~ ^(1|true|yes|on)$ ]] && echo "pi: READ-ONLY / plan mode is ON." >&2
_before="$(git_fingerprint)"
rc=0
[[ -n "${PI_GRANT_RESUMED:-}" ]] && args+=(--setenv PI_GRANT_RESUMED "$PI_GRANT_RESUMED")
[[ -n "$WORKTREE_DIR" ]] && args+=(--setenv PI_SUBAGENTS_WORKTREE_DIR "$WORKTREE_DIR")
bwrap "${args[@]}" -- "$PI_BIN" "$@" 3<<<"$KEYS" 4<<<'{}' 5<<<'{"mcpServers":{}}' || rc=$?
if [[ "$(git_fingerprint)" != "$_before" ]]; then
    echo "pi: ⚠️  ${_git} was changed or replaced during this session (config, hooks or the .git" >&2
    echo "    entry itself). Inspect .git/config and .git/hooks before running git outside pi." >&2
fi
if [[ "$RW_PROJECT" == 1 ]]; then
    _wt_bad="$(worktree_problems)"
    if [[ -n "$_wt_bad" ]]; then
        echo "pi: ⚠️  git metadata that doesn't belong to ${PROJECT}'s worktrees (it could run code when" >&2
        echo "    git runs there). Inspect or remove before running git in those folders:" >&2
        sed 's/^/      /' <<<"$_wt_bad" >&2
    fi
    unset _wt_bad
fi
# A folder was approved (or removed) in the chat: record it, then start again
# into the same session so the new mounts apply. Original flags aren't kept.
if [[ -n "$GRANT_REQ" && -s "$GRANT_REQ" ]]; then
    _res="$(python3 -I "$PI_CODE_DIR/grants.py" apply "$GRANT_REQ" "$GRANT_KEY_FILE" "$GRANT_NONCE" "$PROJECT")" || _res=""
    rm -f "$GRANT_REQ"
    if [[ -n "$_res" ]]; then
        _session="$(python3 -I -c 'import json,sys; print(json.loads(sys.argv[1]).get("session") or "")' "$_res")"
        echo "pi: folder access changed; restarting into the same conversation…" >&2
        if [[ -n "$_session" && -f "$_session" ]]; then
            PI_GRANT_RESUMED="$_res" exec "$PI_CODE_DIR/pi.sh" --session "$_session"
        fi
        PI_GRANT_RESUMED="$_res" exec "$PI_CODE_DIR/pi.sh" --continue
    fi
fi
[[ -n "$GRANT_REQ" ]] && rm -f "$GRANT_REQ"
exit "$rc"
