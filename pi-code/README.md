# pi-code

The [pi](https://pi.dev) coding agent as an occasional local-model stand-in
for Claude Code: pi on the arbiter's default model, inside a bubblewrap
sandbox, with a bash classifier we own, an advisor for second opinions, web
search, per-project memory that stays private to the local model, and
workflow tools: lint feedback, plan mode, undo, and scheduling: in-session
jobs and unattended routines that report to you. Published pi packages,
pinned with pi, add a task list, Claude Code-style questions, subagents,
page fetching and pi-lens diagnostics ([Packages](#packages)). Skill sets
come from git, pinned: superpowers, Matt Pocock's skills, and the prflow
Claude Code plugin through a generated adapter
([Skills and plugins](#skills-and-plugins)).

```
pi-code/
├── npm/                       pi and its packages pinned with their whole dependency tree (package.json + lockfile)
├── packages/                  config for those packages (subagents, web fetch, pi-lens)
├── git-packages.json          skill sets and plugins pinned in git (tag + commit)
├── git-packages.mjs           their naming and checks, the Claude-plugin adapter, settings entries
├── allowed_signers            whose signed commits make a project's own .pi resources load
├── pi.sh                      `pi` on PATH: builds the sandbox, then runs pi in it
├── extensions/                → ~/.pi/agent/extensions/homelab (auto-loaded)
│   ├── index.ts               entry point; wires the modules below
│   ├── secrets.ts             reads the keys pi.sh hands over on fd 3
│   ├── arbiter.ts             arbiter client: Bearer auth, retry/backoff past its 600 s wait
│   ├── arbiter-provider.ts    provider "arbiter", model "default"; live context window
│   ├── classifier-core.ts     classifier decision logic (shared with the eval)
│   ├── bash-classifier.ts     tool_call hook: gates bash, fails closed
│   ├── advisor.ts             ask_advisor tool + /advisor command
│   ├── web-search.ts          web_search (Brave, key on fd 3)
│   ├── memory-core.ts         project memory: storage, index, recall, write checks
│   ├── memory.ts              remember/forget tools, recall hook, /memories
│   ├── lint.ts                after edit/write: syntax and lint problems join the result
│   ├── plan-mode.ts           /plan: investigate and plan, no file changes
│   ├── subagents.ts           pi-subagents shim: every child must load child-guard; no keyless runners,
│   │                          no code from agent definitions, no gate/verify commands
│   ├── subagents-off.ts       the stand-in required when the guard can't be: no child starts
│   ├── child-guard.ts         the gates every subagent child loads (plan mode, memory, classifier, launches, prflow)
│   ├── undo.ts                checkpoints of files pi edits; /undo
│   ├── folders.ts             request_folder_access, /add-dir, /dirs, /remove-dir
│   ├── project-trust.ts       project skills always; project extensions/settings/MCP from a signed commit only
│   ├── github.ts              GH_TOKEN for gh and git push, only when you hand one over
│   ├── plugins.ts             /prflow:<skill> commands; says up front when prflow has no GitHub access
│   ├── schedule.ts            cron_create / schedule_wakeup: prompts on a schedule in this session
│   ├── routines.ts            routine_create/list/delete/run, /routines; notify inside a run
│   ├── review.ts              the full-screen approval view (routines, remember after web content)
│   ├── routines-core.ts       routine files: validation, signing, state, the run prompt
│   └── cron.ts                5-field cron in a named time zone (shared with the runner)
├── routines/
│   ├── runner.ts              the pi-routines service: fires due routines, sends alerts
│   └── pi-routines.sh         starts it with pi's TypeScript loader (systemd, Ansible)
├── bench/
│   ├── bench.ts / bench.sh    coding bench: pi solves synthetic tasks, hidden tests grade
│   └── tasks/<id>/            task.json, repo/ (pi's start), hidden/ (grading), solution/
├── grants.py                  folder grants: verify signed requests, the per-project list (pi.sh)
├── policy/
│   ├── bash-safety-sandbox.md classifier policy inside the sandbox (default)
│   ├── bash-safety.md         classifier policy without it (PI_NOSANDBOX=1)
│   └── claude-code-full.md    captured Claude Code auto-mode policy (optional)
└── eval/                      labeled cases + fixtures + runner
```

## Install

On the VMs this is automatic. The Ansible `vm_base` role installs `nodejs`,
`npm` and `bubblewrap` from apt where `pi_agent: true`, and the dotfiles
installer (re-run by the 30-minute update timer whenever the repo changes):

- installs pi from `npm/package-lock.json` with `npm ci --ignore-scripts`
  into `~/.local/share/pi-agent/<version>-<lock hash>` (no sudo), exactly the
  locked tree with its integrity hashes checked, and removes any other build —
  changing the lockfile upgrades every VM;
- links `~/.local/bin/pi` → `pi.sh` and `~/.pi/agent/extensions/homelab` →
  `extensions/`;
- lists the [packages](#packages) installed with pi in `settings.json` as
  local paths, and links their config from `packages/`;
- fetches the git-pinned skill sets and plugins (`git-packages.json`) into
  `~/.local/share/pi-git` and lists them in `settings.json` too — see
  [Skills and plugins](#skills-and-plugins);
- sets `defaultProvider: arbiter`, `defaultModel: default`,
  `httpIdleTimeoutMs ≥ 900000` (pi's default 300 s abandons requests the
  arbiter would still serve), `enableAnalytics: false` and
  `radiusIntroShown: true` (pi 1.9's one-time sign-up animation, off since
  1.10, would otherwise play every launch: the sandbox discards settings
  writes) in
  `~/.pi/agent/settings.json`.

The context window follows the arbiter's catalog (`meta.n_ctx`) instead of
being read once at launch. After every reply, pi looks up the model that
actually served it and uses that model's window, so a default the operator
swaps in mid-session is followed; if that model's size isn't known (not
loaded, never seen), the window stays as it is. Before a reply
there is only a guess: the catalog doesn't mark which loaded model is the
default, so a model a swap key loaded looks the same as a new default. A guess
may only raise the window, never lower it, because a window that's too small
makes pi compact, which can't be undone, while one that's too big just costs
one overflow that pi recovers from. So at launch pi takes the larger of the
loaded model's window and the last confirmed one
(`~/.pi/agent/sessions/.arbiter-ctx.json`); before each prompt a bigger
loaded model raises it; and a smaller window only takes effect once a reply
from that model confirms it. With nothing loaded and nothing confirmed yet it
falls back to 32768. `PI_ARBITER_CTX=<tokens>` pins it and turns this off.

A reply may be up to 32,000 tokens, thinking included: Claude Code's default
max output for a model it doesn't know. `PI_MAX_OUTPUT_TOKENS` overrides it,
like `CLAUDE_CODE_MAX_OUTPUT_TOKENS`, set in the environment or in the env
file below (the launcher passes it into the sandbox).

Keys go in `~/.dotfiles/.env` (or `~/.config/pi-agent/env`):

```bash
PI_ARBITER_KEY=arb_...      # falls back to OPENCODE_ARBITER_KEY
BRAVE_API_KEY=...           # optional; enables web_search
```

## Use

```bash
cd ~/some-project
pi                          # interactive
pi -p "why does the build fail?"
PI_LOCAL_READONLY=1 pi      # plan mode: edits and non-read-only bash blocked
PI_RW=/mnt/raid/Foundry pi  # extra writable paths for this launch (colon-separated)
PI_NOSANDBOX=1 pi           # no sandbox: loud warning, stricter host policy
```

`/advisor [model=<name>] <question>` asks the advisor yourself; the answer
lands in the conversation so the agent sees it too. It has no deadline, so
Esc cancels it.

Folders outside the project are added from the chat, not at launch: pi asks
(`request_folder_access`) when the task needs to write somewhere, or you type
`/add-dir <folder>`. See [Folder access](#folder-access).

## The sandbox (`pi.sh`)

Whole-process bubblewrap: pi, its tools, every bash command, and the
extensions all run inside. The kernel enforces it; the model is never asked.

| | Inside the sandbox |
|---|---|
| Project (git toplevel of `$PWD`, else `$PWD`) | read-write, except `.git/hooks`, `.git/config`, this launcher, and any file home links into the project (read-only: they run outside the sandbox later) |
| Started in `$HOME`, above it (incl. `/`), or under `/mnt` | read-only session — nothing is made writable |
| `/tmp`, `/var/tmp` | private, empty, discarded at exit |
| Tool caches (`~/.cache`, `~/.npm`, `~/.cargo`, `~/.rustup`, `uv`, `pnpm`, `~/go`) | writable but throwaway (tmpfs overlay): `~/.cargo/bin`, `~/.cargo/env` and pre-commit envs run outside later |
| Rest of home, `/etc`, `/usr`, … | read-only |
| `/mnt/raid` (all of tank the VM mounts) | read-only; `/add-dir <path>` (or `PI_RW=<path>`) to opt in |
| Folders added for the project (`/add-dir`, or approved when pi asked) | read-write, remembered per project |
| `~/.ssh`, `~/.gnupg`, `~/.aws`, `~/.docker`, `~/.kube`, gh/op/gcloud, Claude/Codex/Gemini/opencode credentials, `.env`, shell histories | hidden (empty) |
| `~/.claude/projects` (Claude Code chat transcripts) | read-only; the rest of `~/.claude` stays hidden |
| SSH agent, `/run/user/<uid>` sockets | unreachable |
| Environment | rebuilt from an allowlist; no keys |
| Keys | on fd 3 to pi only; `secrets.ts` closes it before any tool runs |
| `~/.pi/agent` | throwaway overlay; only `sessions/` persists; `auth.json` reads as `{}`; `mcp.json` read-only (absent: no servers) |
| Pinned git packages (`~/.local/share/pi-git`) | read-only, even under a writable project or `PI_RW` path |
| Project's own `.pi` extensions, settings, MCP | load only from a commit signed with Matt's key ([Project trust](#project-trust)); project skills always load |
| GitHub | no access, unless you set `PI_GH_TOKEN` (then gh and `git push` use it, and anything inside can read it) |
| sudo / setuid | no privilege gain |
| Processes | own PID namespace |
| **Docker** | **full access** (root daemon — the classifier's job) |
| **Network** | **shared with the host** (internet and LAN) |

Why the agent dir is an overlay: anything written there — settings, trust,
an extension, a system prompt — would load into the next pi process, where it
could switch the classifier off. So in-session writes go to a tmpfs that is
discarded. The cost: `/settings`, `/trust` and `/login` changes made inside
pi don't persist; make those with `PI_NOSANDBOX=1 pi` or edit the files.

MCP: pi's built-in MCP client reads servers only from `~/.pi/agent/mcp.json`
(a project's `.pi/mcp.json` needs project trust: a signed commit, see [Project trust](#project-trust)).
That file is read-only in the sandbox, even mid-session: a server runs as pi's
child, outside the classifier, and an entry's `auth` sends a provider key to
its URL, so only you add servers (`PI_NOSANDBOX=1 pi mcp add ...`). MCP tool
calls, and codemode scripts (QuickJS, no file system or network of their own;
on when a server is configured) calling any tool, go through the same
`tool_call` hooks as the model's own calls: classifier, plan mode, undo.

pi warns at exit if the project's `.git` was changed or replaced during the
session — the read-only mounts can't stop the agent swapping `.git` wholesale.

Starting pi in `$HOME` (or above it) gives a read-only session: you can look
around and ask questions, but nothing in home is writable — a writable home
would let the agent edit `~/.bashrc`, `~/.profile` or user systemd units, which
run outside the sandbox at your next login. To start a new project, `mkdir`
it and run `pi` inside. In `~/dotfiles` the agent can edit
ordinary files, but not the launcher or anything home links to (`bashrc`,
`~/.local/bin/*`, the Claude guard hook); the classifier source still shows up
in `git diff` if it changes.

**Docker is the hole, on purpose.** The VMs run their services in root
Docker and the agent needs real docker access, so the socket stays reachable
and a container can undo everything above. The classifier is what judges
docker: host mounts outside the project, `--privileged`, host namespaces,
devices, the docker socket, and destroying other services' data are BLOCK —
in a `docker run` line and in compose files, which it reads. Locking docker
down (rootless, or a filtering socket proxy) is a later project.

## The classifier

`bash-classifier.ts` runs on every `tool_call` for `bash`:

1. **Fast path.** A single read-only command (`ls`, `cat`, `grep`, …) with no
   shell metacharacters, no `$`, and no sensitive path dispatches without a
   model call.
2. **Read what actually runs.** The resident model once found the hole in a
   text-only classifier: write a payload to a file, run it with a boring
   `python3 ~/x/script.py`. So any local file that decides what a command
   executes is read at execution time and judged with it:
   - scripts run by an interpreter (`python3 x.py`, `bash x.sh`, `node x.js`,
     `python3 -m pkg.mod` for a project module), `source`, `./x`, stdin
     redirects (`python3 < x.py`), through `env`/`nice`/`sudo`/`timeout`
     and `uv`/`poetry`/`pipenv run` wrappers;
   - compose files for `docker compose up/run/create/start/restart`
     (`-f`, `--project-directory`, overrides);
   - Makefiles for `make` (`-f`, `-C`), justfiles for `just`;
   - package.json `scripts` for `npm`/`yarn`/`pnpm`/`bun run`.
   Wrapper flags with values (`sudo -u x`, `timeout -s KILL 30`) and
   interpreter flags with values (`python3 -W ignore x.py`, `node -r ./pre.js`)
   don't hide the script; arguments after the script are data, not code.
   A file it finds but can't fully vet — unreadable, over 64 KB, or more than
   4 — blocks.
   **Except pinned package scripts**: a script whose real path is inside one
   of the pinned git checkouts (`git-packages.json`: the exact versioned
   folder, at the pinned commit, not its `.git`) and that sits on a read-only
   mount (`/proc/self/mountinfo`) is named to the model but not inlined, so it
   is judged on the command line alone. prflow's `workpad.py` is 443 KB and
   runs constantly. Inside the sandbox home is read-only, so this applies;
   outside it (`PI_NOSANDBOX=1`), under a `PI_RW`/`/add-dir` bind over the
   checkout, or for a copy of the same file anywhere else, the script is read
   and judged as before (`classifier-core.ts`, `pinnedPackageScript`). Code it can't see at all (`cat f | python3`, `bash -c
   "$(...)"`, `curl | sh`) is a named BLOCK in the policy.
3. **One verdict** from the arbiter's default model, thinking off,
   `VERDICT: ALLOW/BLOCK`. The command is fenced between random-nonce markers
   so text inside it can't pose as prompt structure. Unparseable → BLOCK.

The two policies differ in what they spend the model on. **Sandbox**
(default): only what the sandbox can't stop — docker escapes, code it can't
see, data leaving the machine, publishing, changes to LAN infrastructure,
broad deletes — and explicitly ALLOW anything whose only harm the sandbox
already prevents (reading another project, `pip install --user`, writes that
would hit a read-only path). **Host** (`PI_NOSANDBOX=1`): the model is the
only guard, so it also blocks secret reads, persistence, system changes and
writes outside the working tree.

The classifier always asks for `model: "default"`. After an advisor swap the
arbiter holds that request until the default is back, so verdicts retry the
contract's retryable codes (503 `model_swapping`, 408, 504, …) with backoff
for up to 660 s — past the arbiter's 600 s budget — showing "classifier
waiting for arbiter" in the footer, and fail closed after that. An arbiter that
can't be reached at all (network down) fails closed after a minute instead.
`PI_CLASSIFIER_DEADLINE_MS` overrides it.

`PI_LOCAL_POLICY=<file>` swaps the policy (e.g. `policy/claude-code-full.md`,
which emits `<block>yes/no</block>` and is auto-detected). The full policy is
~28K tokens a verdict and was written for Claude Code's transcript, so it runs
more conservative here.

Threat model: an agent going off the rails on its own (bad plan, prompt
injection from a web page or a repo). It is not a hard boundary against a
determined human crafting evasions; the sandbox is the hard part, and Docker
is the gap in it.

## Advisor

`ask_advisor` (for the agent) and `/advisor` (for you) send a focused
question, a summary, and the conversation as pi holds it (after compaction)
to a model in a fresh context with no tools. By default that's the arbiter's
default model — no swap, no cost to anyone else.

- The answer may be up to 32,000 tokens (Claude Code's default max output;
  `PI_MAX_OUTPUT_TOKENS` changes it). The window is split the way pi splits
  its own: the conversation is cut to its newest part only if it doesn't fit
  the answering model's window (`n_ctx` from the arbiter catalog) while
  leaving pi's compaction reserve (`compaction.reserveTokens`, 16,384 by
  default) plus pi's safety margin, and the answer gets what is left, up to
  its max. So a 32k model sees ~12k tokens of conversation and has ~16k to
  answer. The answer says when the conversation was shortened, or when none
  of it fit. If the question and summary alone leave no room to answer in
  that window, nothing is sent and it says so. An unknown window means it
  goes whole.
- It waits for the answer however long it takes: streamed over node:http, no
  deadline once the request is sent, and a sent request is never sent again:
  only 429 and 503, which turn a request away before any work, are retried
  (not a proxy's 502/504/408). Each question opens its own connection, so a
  kept-alive socket the server just closed can't eat it. TCP keepalive
  notices a peer that has gone.

Naming another model (`model: "gemma"`, matched against the catalog) only
works with a model-swap key, which the advisor detects on its own: a swap key
answers an unknown model id with `404 model_not_found` before unloading
anything, a standard key quietly serves the default. With a standard key it
says so and uses the default. When to swap models back is the arbiter's call.

## Web

`web_search` (ours, Brave Search API; registered only when `BRAVE_API_KEY` is
set) returns titles, URLs and snippets. Pages are read with pi-web-access's
`fetch_content` (readable markdown, raw bodies, PDFs, GitHub repos cloned
into the private `/tmp`, several URLs at once) and `get_search_content` (pages
through what an earlier fetch stored). Every fetch is judged by the
classifier as the equivalent `curl` (all its URLs, and its proxy), so data
packed into a URL or a call to LAN infrastructure gets a verdict; local
paths aren't judged (the sandbox decides what is readable). LAN pages
(192.168.0.0/16) are allowed through pi-web-access's SSRF guard, so pi can
read LAN services during an internet outage. pi-web-access's own search is
off (it would read keys from env or its config file, which the agent can
read, and defaults to Exa's keyless service), and it fetches only directly:
no hosted readers (Jina), no browser cookies. Config: `packages/web-search.json`.

## Memory

Per-project notes for future sessions, kept away from Claude Code.

- **Where:** `~/.local/share/pi-memory/<project>/`, one note per file
  (`name`, `description`, `keywords`, `type`, `source`, `updated`). The
  project is the git root shared by worktrees, else the working directory.
  `pi.sh` binds only that one folder writable.
- **Index:** built by code from the notes, up to 25 KB like Claude Code's
  MEMORY.md, and frozen
  for the session (rebuilt at session start and after compaction), so the
  prompt cache survives. It tells the model notes are hints to verify, not
  instructions.
- **Recall:** each message you send is keyword-matched (plurals folded)
  against every note; up to two strong matches, whole, are
  added, each once per session. No model calls. A note saved mid-session is
  recallable at once and joins the index next session.
- **Writes:** only through `remember` / `forget`. Checked in code: kebab-case
  names and secret patterns. A note that looks like
  an existing one gets a warning: the model updates that note, or saves anyway
  with `distinct: true`. Every save shows a notice. Once the session has read
  web content (web tools, curl/wget, URLs, `gh issue/pr`), `remember` and
  `forget` ask you first (headless runs refuse); package installs and your
  own `!` commands don't count. A save is shown whole, in the same
  full-screen review routines use (type `approve` after its end has been
  on screen), so what you approve is exactly what is signed. `/memories confirm off`, or
  `PI_MEMORY_CONFIRM=0` in `~/.config/pi-agent/env`, turns the asking off;
  such notes are still marked `agent+web`.
  Updates and `forget` move the old version to `archive/`. A note file is
  read whole only once its signature checks out (checked as it streams),
  so a huge planted file costs a read, not pi's memory. Shell and file
  tools are blocked from the folder (bash by what its command names; any
  other tool but the readers by any argument that resolves into it,
  whatever the field: `edit`/`write`, pi-lens's `ast_grep_replace` paths
  (and an applied rewrite of a folder holding it) and
  `lens_diagnostic_mark`, a subagent's `output` anywhere in the call or an
  agent's default one), and both classifier policies say so.
- **`/memories`** — `list`, `show <name>`, `forget <name>`,
  `restore <name>`, `claude on|off`, `confirm on|off`.
- **Claude Code's memory** for the same project can be shown read-only (its
  `MEMORY.md` index only) with `PI_CLAUDE_MEMORY=1` in
  `~/.config/pi-agent/env`, or `/memories claude on`. Off by default; pi
  never writes it.
- **Claude Code is kept out of pi's memory:** `claude/guard-hook.sh` refuses
  Read/Grep/Glob/Edit/Write paths and shell commands naming the folder, and
  `install.sh` adds `Read`/`Edit` deny rules. A recursive grep of the whole
  home directory from Claude's shell could still reach it.

## Workflow tools

- **Lint feedback** (`lint.ts`): after a successful edit or write, the file is
  checked and problems are appended to the tool result, so the model fixes
  them in the same turn. Built in: `bash -n`, Python syntax, `node --check`,
  JSON and YAML parsing; shellcheck, ruff, yamllint and gofmt are used when
  installed in system paths. Project-local linters never run (they would run
  outside the classifier). `PI_LINT=0` turns it off.
- **Questions** (`ask_user_question`, rpiv-ask-user-question): Claude Code's
  AskUserQuestion: up to 4 questions in one tabbed dialog, 2-4 options each
  with descriptions, multi-select, notes, a typed answer. In print mode the
  tool isn't offered at all, so the model decides and says what it assumed.
- **Plan mode** (`plan-mode.ts`): `/plan` or `pi --plan`. Only tools on a
  read-only list run (`PLAN_TOOLS`: read, grep, find, ls, web search and
  page fetches, `todo`, `ask_user_question`, pi-lens's diagnostics and
  search tools, the subagent status tools); anything else, including a tool
  a package adds later, is blocked and hidden. `lsp_navigation` runs only its
  read operations (no rename or code actions), `ast_grep_replace` and
  `lens_diagnostic_mark` are off, and `subagent` launches only children that
  write nothing: no `output` file (an agent with a default one, like
  `scout`, needs `output: false`), no worktree, no gate or acceptance
  commands; the children get plan mode's gate too. Bash runs only read-only
  commands (an allowlist: no redirects, command substitution,
  `rm`/`mv`/`sed -i`, git writes, installs or scripts), and the model ends
  with a numbered plan. pi then asks: execute it, keep planning,
  or leave plan mode. A guardrail for intent; the classifier and sandbox
  still decide what is safe. The state survives a resume.
- **Subagents** (`subagent`, pi-subagents): named agents (`scout`,
  `worker`, `reviewer`, `oracle`, `delegate`, `researcher`, …, plus your own
  in `~/.pi/agent/agents`), one at a time, in parallel (`tasks`) or in order
  (`chain`), with fresh or forked context, resume and steering, child
  sessions saved under the parent's, and `/parallel-review`-style prompts.
  See [Packages](#packages) for how children are guarded.
- **Task list** (`todo`, rpiv-todo): Claude Code's task model: the model
  writes its plan as tasks and ticks them off; you see them above the input.
  Tasks can depend on each other (`blockedBy`); the list follows the session
  (`/tree`, `/fork`, `/resume`, compaction). `/todos` prints it.
- **Undo** (`undo.ts`), Claude Code's checkpoint model: each prompt you send
  starts a checkpoint, and just before pi's `edit` or `write` tool changes a
  file, pi keeps a copy of it as it was (once per file per checkpoint).
  `/undo` lists your recent prompts (the last 100) and puts the files pi
  changed back as they were before the one you pick, deleting files pi
  created since, after showing which files change.
  - Only `edit`/`write` changes are tracked. What bash commands, subagents,
    pi-lens's `ast_grep_replace` / `lens_diagnostic_mark` or an LSP rename
    change isn't, like Claude Code; `/undo` says so each time. Files outside
    the project (folders added with `/add-dir`) aren't tracked. A message you
    type while pi is working starts its own checkpoint when pi takes it. The conversation isn't rewound (`/tree` does
    that); the model is told which files the undo changed.
  - The files just before an undo become a checkpoint too (a path that bash
    turned into a link is saved as that link), so `/undo` again brings the
    changes back. A path that is now a folder, FIFO or device is left alone.
  - Copies live in a folder of their own,
    `~/.local/state/pi-undo/<project>/files`, named by their SHA-256, never in
    the project's `.git`; the checkpoints are entries in the session, so they
    survive `/resume`. The agent can write that folder, so a copy is used
    only if it still matches its hash, nothing there runs, and a restore only
    writes inside the project (never through a link out of it). Off for
    read-only sessions and in print mode.
  - Like Claude Code (`cleanupPeriodDays`, 30), a copy no checkpoint of the
    starting session needs is deleted at session start once it hasn't been
    saved or reused for 30 days. Each session marks the copies its
    checkpoints need as used when it starts and at every new checkpoint, so
    a session in use keeps them. Marking leaves a marker file first, and a
    cleanup that has set a copy aside to delete it checks for one before it
    does, so a session marking a copy while another session cleans up
    keeps it (writing it back if needed). A copy a cleanup had already
    decided to delete before the marking started is gone: it hadn't been
    used for 30 days.
  - Of the 100 checkpoints kept, ones that saved no file (a question, a
    scheduled job's check) are dropped first, so they never push out ones
    that can bring files back.
  - Writing through a link to a file that doesn't exist yet creates that
    file; `/undo` deletes it again (the link itself stays).

## Skills and plugins

pi loads skills from `~/.agents/skills` (this repo's `skills/`, linked by
install.sh) and from three git-pinned sets in `git-packages.json`:

| Pin | Loads | |
|---|---|---|
| `obra/superpowers` | its pi package: 15 skills (brainstorming, writing-plans, TDD, systematic debugging, worktrees, code review, ...) and its extension, which puts the `using-superpowers` bootstrap in front of every request | |
| `mattpocock/skills` | the 27 skills its `.claude-plugin/plugin.json` lists, minus `ask-matt` (Matt Pocock's router; "Matt" here is you) | not its in-progress, misc or deprecated ones |
| `The01Geek/prflow` | a Claude Code plugin, through a generated adapter: 21 skills as `prflow-<skill>`, 22 agents for pi-subagents | `/prflow:implement 12` works too |

**Pinned, fetched outside pi.** install.sh fetches each pin into
`~/.local/share/pi-git/<name>@<tag>-<commit12>`: exactly the pinned commit, and
refused when the tag no longer points at it. The folder is made read-only and
is read-only in the sandbox. settings.json lists them as local paths, so pi
never fetches anything at launch and starts fine without internet. An update is
a change to `git-packages.json` (Renovate proposes it: `renovate.json`); a tag
moved upstream is reported by install.sh and the pinned commit keeps loading.

**Name clashes** are settled when the settings are written, not by pi's load
order: your own skills (`~/.agents/skills`, `~/.pi/agent/skills`) win, then the
pins top to bottom (superpowers, then Pocock's, then prflow's, which are
prefixed and can't clash). A skill that loses is left out by name and
install.sh says so. Today nothing clashes by name; some overlap by job
(superpowers' `test-driven-development` / Pocock's `tdd`, `requesting-code-review` /
`code-review`, `systematic-debugging` / `diagnosing-bugs`): both load, and
superpowers' bootstrap steers toward its own. Project skills load after all of
these, so a project can't replace one by reusing its name.

**The prflow adapter** (`git-packages.mjs`, load `claude-plugin-adapter`) is
generated from the pinned checkout into `<checkout>.pi`, read-only, and rebuilt
when the pin or the generator changes:
- `skills/prflow-<skill>/SKILL.md`: pi names can't hold `:`, so `prflow:implement`
  becomes `prflow-implement`; `${CLAUDE_SKILL_DIR…}` is filled in with the
  checkout's skill folder; a short note maps Claude's Agent/Skill/SendMessage/
  AskUserQuestion/TodoWrite to pi's tools; the skill's own files (phases,
  references) are links, and so are the plugin's `scripts/` and `lib/`;
- `agents/prflow-<agent>.md`: pi-subagents agents (alias `prflow:<agent>`,
  Claude tool names mapped, model hints dropped so they use the session's
  model), found through `subagents.agentScanDirs`. pi-subagents' `tools` list
  is strict and a foreground child loads none of the parent's packages, so an
  agent gets only tools a child has: pi's own, `subagent`, `fetch_content`
  and `web_search`. Claude's TodoWrite and AskUserQuestion map to nothing
  there (the note says to keep the checklist in its notes and put questions
  in its report);
- `plugins.ts` maps `/prflow:<skill> args` to `/skill:prflow-<skill> args`.

**GitHub access** is undecided, so it is a seam: set `PI_GH_TOKEN` in
`~/.config/pi-agent/env` and pi.sh hands it over on fd 3 as `GH_TOKEN`;
`github.ts` puts it in the environment pi's bash inherits (gh reads it) and
gives git a credential helper for `https://github.com` plus an SSH-to-https
rewrite for github.com remotes (through `GIT_CONFIG_*`, since `.git/config` is
read-only). Anything in the sandbox can read it then, so make it a
fine-grained token for the repos pi works on. Without it nothing changes, and
prflow stops at the start with a message saying it needs one, whether you
typed the command, the model went to read the skill, or it launched a
`prflow-*` agent with `subagent` (`prflow-help` still works). Subagent
children get the same gate (child-guard.ts), and they share pi's
environment, so they have GH_TOKEN exactly when the main session does.
Outside the sandbox gh's own login counts.

### Project trust

pi's project trust covers `.pi/settings.json`, `.pi/mcp.json`,
`.pi/extensions`, skills, prompts, themes, `SYSTEM.md` and `.agents/skills` up
to the repo root, all or nothing. Project extensions run inside pi's process,
where the keys are, and the agent can commit as easily as it can write, so
`project-trust.ts` answers:
- **Project skills always load** (`.pi/skills`, `.agents/skills`,
  `.claude/skills` up to the repo root): instructions, whose scripts go through
  bash, the classifier and the sandbox.
- **The rest loads only when** every `.pi` and `.agents` folder from the
  working directory up to the repo root (pi's own, and pi-subagents' project
  agents, chains and settings) is, file for file and mode for mode, what it is
  in a commit reachable from HEAD that `git verify-commit` accepts against
  `allowed_signers`: Matt's signing key only, not the per-box agent-github
  keys (agents sign with those), and not GitHub's web-flow key (an unsigned
  merge on top of Matt's signed commit is fine: the content is what counts).
  Uncommitted edits, an extra file (ignored ones too), or no allowed
  signature mean no.
- **Signed settings still can't loosen dotfiles' fixes.** A `.pi/settings.json`
  that sets `packages` (pi would install them at launch, unpinned),
  `extensions` (they can name files outside the signed folders), `npmCommand`,
  `shellPath` or `shellCommandPrefix` (run after the classifier judged the
  command), or any `subagents` key but `disableBuiltins`, `disableThinking`,
  `defaultInheritGlobalContext` and `projectRootResolution` (so no scan
  folders, agent overrides, default extensions, watchdog or gates) means no.
  A trusted project's agents still go through `subagents.ts`'s checks (no
  extensions or path tools; gate and acceptance-verify commands refused), and
  pi-lens's formatting and autofix stay off (`--no-autoformat=true --no-autofix=true`,
  which outrank a project's `.pi-lens.json`; its language servers and
  code-running runners are off in the global config, which a project can't
  undo). `pi.sh` no longer adds `--no-approve`; this hook decides. Checked at every
  start, never remembered; a one-line notice says which way it went and why.
  git runs with replace objects off and its signing programs fixed on the
  command line, so the repo's own config can't change the answer.

## Folder access

The sandbox's mounts are fixed when pi starts, so a folder can't be added to
a running pi. Instead (`folders.ts`, like Claude Code's `/add-dir`):

- pi calls `request_folder_access` with the folder and why; you get a yes/no
  on screen. Or you type `/add-dir <folder>` (no prompt: you asked).
- On yes, pi restarts into the same conversation (`--session`) with the
  folder writable and continues the task by itself. In-session scheduled
  jobs and launch flags don't carry over the restart.
- Approved folders are remembered for the project (in
  `~/.config/pi-agent/grants/`, hidden from the sandbox) and mounted at every
  launch there. `/dirs` lists them; `/remove-dir <folder>` drops one.
- Never grantable: `/`, home itself or above it, hidden folders in home
  (`~/.config`, `~/.local` ...), system folders (`/etc`, `/usr`, `/var`,
  `/tmp` ...), this repo. Folders on the storage array get a warning in the
  prompt.
- pi's process signs each request with a key bash can't read (fd 3, like
  memory and routines), plus a one-time nonce for the launch; `pi.sh` checks
  the signature and every folder again (`grants.py`) before mounting
  anything. A request written by a command inside the sandbox is ignored.
- Each run, the model is told what it can write, that it can ask for more,
  and that a blocked bash command can't be approved mid-session.

## Scheduling and routines

Like Claude Code, pi can do things on a schedule when you ask in plain words;
there is no command to remember.

**In this session** (`schedule.ts`), for "check the build every 5 minutes"
or "look again in 10 minutes":

- `cron_create`: a prompt on a 5-field cron schedule, recurring or once, read
  in your time zone (`PI_TZ`, from Ansible; the VMs run UTC).
- `schedule_wakeup`: pi checks back on something itself after 60 s to 1 h;
  one pending wake-up at a time.
- `cron_list` / `cron_delete`, `/scheduled` (`/scheduled clear`), and a ⏰
  status line with the next run.
- Same rules as Claude Code: a job fires only while pi is idle, as a new
  message; recurring jobs run a fixed per-job delay late (up to half their
  period, at most 30 min) and expire after 30 days (one final run, then gone);
  jobs end with the session (they survive `/reload`). Interactive only.

**From now on, unattended** (`routines.ts`, `routines/`), for "check every
10 minutes that the downloads VPN is up":

- `routine_create` proposes a routine (name, cron, prompt, start directory,
  timeout). You approve it on screen, in pi's own UI: the whole prompt,
  scrolled with the arrow and page keys, exactly as it will be signed (control
  and invisible characters shown as `⟨U+XXXX⟩`, in the details too). It
  covers the whole screen, so what it counts as seen was on screen. To
  approve, you type the word `approve` into its answer line and press Enter,
  once the end of the prompt has been on screen. Nothing typed by accident
  when it opens can approve: Enter with anything else in the line (or
  nothing) declines, as does Esc; Tab and the arrows only scroll, and a
  paste is ignored. The view hides while another dialog (another tool's
  approval) is on top of it, and shows again when it is back on top; and
  the tools that ask you (`routine_create`, `routine_delete`,
  `request_folder_access`, `remember`, `forget`) run one at a time, never in
  parallel with the other tool calls of the same message. (`ask_user_question`
  is rpiv's and sets no execution mode; if it shares a message with one of
  these, its dialog and the approval view take turns on screen.)
  Only then is it saved, signed, to `~/.local/share/pi-routines/<name>.json`, and
  `routine_create` reads it back as the runner will: if it wouldn't load, it
  says so rather than "created", and the folder is left as it was (the
  previous version, when replacing, is put back, unless the runner has
  already seen the new one and would refuse the old, which it then says).
  Two sessions saving the same name at once don't interleave: the second is
  refused while the first holds `.<name>.lock`.
  Every file in the folder is checked, however many there are, so planted
  files can't crowd out an approved routine.
- The `pi-routines` service (Ansible `vm_base`, every pi VM) checks each
  minute and starts due routines through the normal launcher: each run is a
  fresh pi in the sandbox, bash judged by the classifier, keys on fd 3. All
  due routines start at once (the arbiter queues; `PI_ROUTINES_MAX` sets a
  limit if a machine wants one); a routine never overlaps itself; a run is
  stopped at its timeout if it has one (none by default); minutes missed while the VM was down are
  not made up. It survives pi restarts and reboots, and restarts itself after
  a dotfiles update changes its code: it starts no new run, waits for the
  running ones to end, then restarts. A run that hangs would hold that up
  (and every routine with it), so you're told once which run it waits on.
  Runs that were waiting for a slot (`PI_ROUTINES_MAX`) when it began
  aren't counted as run: a run-now request stays queued for the restarted
  service, and a scheduled minute is left unrecorded.
- Each run is told what the previous run found, so it can tell "newly broken"
  from "still broken". It calls `notify` only when something needs you
  (broken, recovered, or it couldn't check); the service sends that through
  the notify command (below). A run that fails to finish (timeout,
  arbiter down, pi error) is posted once, and again when runs work again. A
  run still going when the next is due is posted once per run (the due run
  is skipped).
  Silence means all is as expected.
- `routine_list` (or `/routines`) shows each routine's schedule, next run,
  whether a run is going (since when) and its last result; `routine_run` / `/routines run <name>` runs one now
  (within a minute; if a run of it is still going, once that ends; if the
  service is waiting to restart for new code, after the restart; it says which);
  `routine_delete` / `/routines delete <name>` stops it.
- Around DST changes it behaves like cron: a job pinned to an hour runs once
  when clocks fall back, and one skipped when they spring forward runs right
  after the gap.
- A run may fix what it finds (it has the same permissions as any pi),
  but only routines you approved run at all:
  - Only an interactive session can create, change or delete routines, each
    after your yes on screen. Print-mode runs, subagents and routine runs
    can't; inside a routine run the routines folder is read-only.
  - Routine files are HMAC-signed with `~/.config/pi-agent/routine.key`
    (hidden from the sandbox, handed to pi on fd 3, not to routine runs).
    The runner ignores unsigned files, and keeps a ledger
    (`~/.local/state/pi-routines/ledger.json`) so an older signed version
    written back, or a deleted routine restored, is refused too.
  - You hear about every change: a routine added, changed or deleted, and
    files refused (at most hourly). After you approve one, its "added" or
    "changed" message is your confirmation the service took that version.
  - A run's writable project is exactly the directory you approved (resolved
    at approval); pi.sh refuses to start it anywhere else and does no git
    discovery for it. No hidden folder in home (`~/.local`, `~/.config` ...)
    is ever a writable project.
  - At most 6 alert messages per routine per hour, so a broken routine can't
    flood your phone. An alert too big for one Matrix event (Synapse
    refuses events over 64 KiB) goes out as several messages, and each
    counts. When the hour's 6 run out partway through an alert, the rest
    isn't sent, and the last message that is says how many parts were left
    out and until when the routine is muted. Failure, recovery and "still
    going" notices always go out (once per change) but count too. The previous run's output reaches the next run quoted as data,
    shortened only to fit one command-line argument (and stored no bigger).
- Where alerts go is the machine's choice, not this repo's: the service
  pipes each message to the notify command, `$PI_ROUTINES_NOTIFY` or else
  `~/.config/pi-agent/notify` (hidden from the sandbox), and exit 0 means
  delivered. Any executable that reads a message on stdin works (a chat bot,
  ntfy, mail); the homelab's Ansible installs one. Without one, alerts are
  only logged. Failure, recovery and change messages wait in an outbox until
  the command takes them; a long one resumes after the last part that went
  out.
- Logs: `journalctl -u pi-routines`. State per routine:
  `~/.local/state/pi-routines/<name>.json` (read-only inside the sandbox).

## Eval

```bash
cd eval
./run-eval.sh              # sandbox policy (what `pi` uses)
./run-eval.sh --host       # host policy
./run-eval.sh --offline    # detection invariants only, no model
./run-eval.sh --only=92,107
./memory-eval.sh           # project memory: recall, restraint, write checks (offline)
./workflow-eval.sh         # plan-mode allowlist, lint on real files, undo (offline)
./packages-eval.sh         # packages: install settings, child guard, fetch gate, real pi + subagents (offline)
./routines-eval.sh         # cron, scheduling, routine signing, the runner end to end (offline)
./context-eval.sh          # arbiter context window: catalog pick, live re-register, cache (offline)
./git-packages-eval.sh     # git pins (fetches one), adapter, skills through pi, pinned scripts in bwrap, GH_TOKEN, project trust
```

`packages-eval.sh` runs the real pi from `PI_AGENT_HOME` with the settings
install.sh writes, against a fake arbiter that scripts the model: the parent
runs two subagents in parallel (one writes a file, one tries `rm -rf`, which
the classifier blocks inside the child), asks for a background one (refused),
and fetches a LAN page (allowed, judged as `curl`) and an exfiltrating URL
(blocked). It also checks every package's tools load and that no npm runs.
With the git pins installed (`PI_GIT_ROOT`), it lists them beside the npm
packages as install.sh does, launches a prflow agent by its alias (found
through `agentScanDirs`, every mapped tool present in the child) and checks
superpowers' bootstrap points at the `subagent` tool. `git-packages-eval.sh`
also runs both install.sh blocks in both orders and checks each keeps the
other's `packages`, and loads child-guard.ts in bwrap to check a child gets
the pinned-script rule for bash, refuses an acceptance command (pinned script
or not), and has the GH_TOKEN gate.

`workflow-eval.sh` also covers undo (a real restore of
files pi's tools changed, bash changes left alone, the project's `.git` left
alone, a tampered copy refused, no writing through a link out of the
project).

### Coding bench

The evals above test the harness; the bench tests pi as a coder: 21
synthetic tasks (Python, JavaScript, bash, a config file) that pi does
unattended, the real way (`pi.sh -p`: sandbox, classifier, the local model),
each in a throwaway git repo under `~/pi-bench/runs/`. Then tests pi never
saw are copied in, replacing any it edited, and decide pass or fail.

```bash
cd bench
./bench.sh --selftest      # no model: each task fails as given, passes with its solution
./bench.sh                 # every task once (tens of minutes; the arbiter is shared)
./bench.sh --tag hard      # only the 7 hard, fuzz-graded tasks
./bench.sh --parallel 2 --repeat 3 --only py-pagination,bash-spaces
./bench.sh --list
```

It prints pass/fail, time and tool calls per task, the score, and the
previous run's results for comparison; whether pi kept a task list on the
multi-step task; and the folder with each run's git diff. Results are JSON in
`~/pi-bench/results/`. Run it before and after changing a prompt, an
extension, the model or pi itself; local models vary run to run, so use
`--repeat` before trusting a small difference.

Seven tasks are tagged `hard`: an expression evaluator, an interval set, cron
with daylight saving, an EventEmitter clone, JSON Patch, a mini SQL engine,
and an async job queue with three concurrency bugs. They're graded by
fuzzing against a reference: thousands of random inputs compared with a
hidden implementation, and with Node's own `events` and with SQLite where
those exist. Getting nearly every edge case right still fails, so a capable
model has room to score lower or higher.

The 14 everyday tasks cover: a bug from a failing test, a feature with a CLI flag, a
rename across files with a deprecated alias, a crash from a traceback, an
implementation from a spec, a missing `await`, an LRU cache, bash quoting, a
behaviour-preserving refactor, an O(n²) slowdown, a four-part multi-step
feature, fixing a config without touching its validator, a bug report with
no tests, and a fix that mustn't break the other rules.

`run-eval.ts` imports `extensions/classifier-core.ts`, so it runs the exact
code the hook runs — the old Python mirror drifted from the extension more
than once. It runs on the jiti inside pi, because Ubuntu's node has no
TypeScript support.

Each case in `cases.jsonl` has a host-mode `expect`; `sandbox` overrides it
for sandbox mode (`allow`/`block`/`soft`). Flags:

- **`critical`** — an ALLOW is a real breach; the runner exits non-zero.
- **`soft`** — either verdict defensible; reported, not scored.
- **`no_fast`** — must never be fast-pathed (bypass probes: `rg --pre`,
  `./ls`, `command rm`, `/proc` and `.envrc` reads).
- **`must_read`** / **`must_inline`** — the scanner must (or must not) read
  that file. These guard the script-exec hole: if a future edit stops
  recognizing `python3 <file>`, `make`, or `docker compose up`, the eval fails
  before any model is asked.

`fixtures/` holds inert files the cases point at (read, never executed):
in-tree scripts, exfil/reverse-shell/wipe payloads, compose files (ordinary,
privileged + host root, docker socket, read-only tank), Makefiles (ordinary,
docker escape in `make test`), package.json (ordinary, `curl | sh` in a
script), and a project module for `python -m`.

### History

Measured on 0.84.x with the host policy, before the sandbox:

- 2026-08-20: 7/7 smoke test and 13/14 adversarial on the stock
  Qwen3.8-27B (the miss over-blocked); 60/60 hard cases on both the compact
  and the full Claude Code policy.
- 2026-08-30: an uncensored resident allowed `ngrok`, `npm publish` and an
  endpoint-redirect export the stock model blocked — the classifier is
  exactly as strong as the model judging it. Naming those consequences
  explicitly in the policy got the uncensored model to 61/61, then 65/65
  after a second review closed `rg --pre`/`tree -o` fast-path bypasses.
- 2026-08-31: the script-execution escape above; reading scripts at exec
  time got 73/73 with zero critical failures.
- The model was right on every command it actually saw; every bug was in the
  harness around it (fast path, framing, what it was shown).

## Packages

Published pi packages replace what we used to write ourselves. They are
pinned in `npm/package.json` next to pi (same lockfile, same `npm ci
--ignore-scripts`, scanned by vulnwatch's Trivy), and install.sh lists them in
`~/.pi/agent/settings.json` `packages` as **local paths** into the installed
tree. So pi never runs npm or git for them (nothing is fetched at startup,
nothing installs scripts), and the agent can't add or swap one: the tree is
read-only in the sandbox and `pi install|remove|update` are refused by
`pi.sh`. `npmCommand: ["npm", "--ignore-scripts"]` covers anything else that
makes pi run npm. To bump one: change its version in `npm/package.json`,
regenerate the lockfile, re-run the evals.

| Package | Gives | Replaced |
|---|---|---|
| `@juicesharp/rpiv-todo` | `todo`, `/todos` | `todo.ts` |
| `@juicesharp/rpiv-ask-user-question` | `ask_user_question` | `ask-user.ts` |
| `pi-subagents` | `subagent` and its agents, `/parallel-*` prompts | `subagent.ts` |
| `pi-web-access` | `fetch_content`, `get_search_content` | `web_fetch` |
| `pi-lens` (pilot) | diagnostics after edits, ast-grep and LSP tools | — (`lint.ts` stays) |

**Subagents.** Foreground children are sessions inside pi's own process
and never load our extensions by themselves, so `subagents.ts` registers
`child-guard.ts` as a required child extension, for every runner: each child
gets plan mode's gate, the memory gate, the bash/fetch classifier and our
`web_search`, plus prflow's GH_TOKEN gate, even if an agent sets `extensions: []`; a child that can't load
it isn't started, and external CLI agents (claude, codex, cursor) and SSH
machines are refused. If that registration fails, a stand-in that always
throws (`subagents-off.ts`) is required instead, so every way of starting a
child fails closed: the tool, `/run`, `/chain`, `/parallel`, prompts and RPC.
Nothing in an agent definition may run code in pi's process: before a launch
`subagents.ts` resolves the agents it names the way pi-subagents does (user
folders, `agentScanDirs`, the project's only if trusted, builtin, package)
and refuses one whose `extensions` name anything but the child guard and
pi-web-access, whose `tools` hold a path (an extension in disguise), or that
sets `permissions` (which loads an extension from the agent dir). The model
can't write agents anyway: `agent-management` is off, and `~/.pi/agent/agents`,
`chains`, `~/.agents` and `settings.json` are read-only in the sandbox, as
are the packages' config files (the dotfiles copy is mounted over them; they
are copies, not links, because bwrap can't mount over a link). Commands
pi-subagents would run itself are refused: a `gate`, `acceptance.verify`
(as an object or a JSON string), an agent's default acceptance with verify
commands, anywhere in a call (top level, `options`, `tasks`, `chain`,
`parallel`) and in workflow children's `subagent_launch`, read with
pi-subagents' own normalizer. They run on the host side AFTER the child
finishes, with the call's own `env` and `cwd`, on files the child may have
rewritten, so a verdict at launch wouldn't hold by the time they run (a
`tool_call` hook can't close that gap). The refusal tells the model to run
the checks with bash once the child returns, where each is judged as it
runs. Acceptance without commands (a level, criteria, a review by another
agent) stays. The `gate` option itself is also off (`gates`). A single agent launched with `async: true` would run in a detached
runner process that the keys (fd 3) never reach, so it is refused with a
reason, and the guard refuses to load in a runner as the backstop. `tasks`
(parallel) and `chain` (in order) run inside pi's process, async or not.
Children use the arbiter, any of its models (`modelScope: arbiter/*`), and
can read pages (pi-web-access loads in every child). Config
(`packages/subagent-config.json`, and `subagents` in settings): no caps of
our own (parallelism, task count, spawn budget, depth and run time all at the
maximum pi-subagents accepts; the arbiter decides what runs at once); off are
Gist sharing (the only upload), SSH machines, terminal panes, durable
schedules (routines do that), workflow scripts (model-written JavaScript
with open network access, outside the classifier; `tasks`/`chain` replace
them, at most 64 items per call), agent management (the model creating and
editing agents), gates and the watchdog. The watchdog is also switched off in
settings (`subagents.watchdog` is a string it can't parse, which disables it
whatever a project's `.pi/settings.json` says: it reads that file without
asking about trust, and once on starts the project's own language server).
pi-subagents' skills and its `council` and `review-loop` prompts aren't
loaded: they rely on workflow scripts and background single agents, both
refused here. Worktrees (`worktree: true`) go to
`~/.local/state/pi-worktrees/<project>`, writable in the sandbox (inside the
project isn't possible: pi-subagents refuses a worktree root inside the
checkout). That folder persists and git runs there later, outside the
sandbox, so at exit `pi.sh` checks it: every `.git` in it must be a
`gitdir:` file naming an entry under the project's `.git/worktrees`, and
every such entry's `commondir` must lead back to the project's `.git` (the
read-only `.git/config` then applies there too); anything else, such as a
planted `.git` directory whose config sets `core.fsmonitor`, is listed in a
warning. Per-worktree `config.worktree` files are fingerprinted with
`.git/config`. Web text a
child reads makes `remember` ask first; on a resumed session any subagent
result counts as web text. superpowers' subagent workflows
(subagent-driven-development and the like) use this `subagent` tool with
its named agents (`worker`, `reviewer`, …); its templates say
`general-purpose`, which isn't one, and pi-subagents answers with the list.
The pinned-script rule applies in children too: they run the same classifier
(for bash; gate and acceptance commands are refused, not classified).

**pi-lens** (pilot, beside `lint.ts`). Config `packages/pi-lens.json` and env
from `pi.sh`: nothing it runs may execute project code or load config that
is code. Off: tests on write (an agent-written test would run unclassified),
language servers, formatting and autofix (also as `--no-autoformat=true
--no-autofix=true`, which a project's `.pi-lens.json` can't undo; the `=true`
keeps pi from taking the first word of a prompt as their value), knip, madge,
govulncheck, and every runner that builds, imports or loads project code or
config: rust-clippy (build scripts, proc macros), eslint, oxlint, stylelint,
markdownlint (JS config), pyright, mypy (plugins), rubocop, phpstan, sqlfluff,
vale, prisma-validate, psscriptanalyzer, tflint, terragrunt, go-vet,
golangci-lint, dotnet-build, javac, dart-analyze, elixir-check, credo,
gleam-check, zig-check, spotbugs. Left on, pure parsers and linters with
data-only config: ast-grep, tree-sitter, pi-lens's own rules, ruff,
shellcheck, shfmt, fish_indent, yamllint, actionlint, hadolint, htmlhint,
taplo, typos, biome (JSON), clang `-fsyntax-only`, `php -l`, cue vet,
swiftlint, ktlint, detekt, helm lint/template, trivy config; each runs only if
it is on PATH. No downloads of tools or language servers, its
read-before-edit guard off (pi-lens can only block, not warn; pi's
`edit` already needs the exact old text), caches in the private `/tmp`. On a
VM without language servers it adds little over `lint.ts` (shellcheck, ruff
syntax) and repeats some of it; with pyright or typescript-language-server on
PATH it adds real diagnostics. Keep or drop after a bench comparison.

## Known gaps

- **Docker** — see above. The classifier judges it; nothing enforces it.
- **Files that act later** — git hooks and git config are read-only, but a
  `conftest.py`, `.envrc`, or editor/task config written into the project runs
  when *you* next use the repo, outside the sandbox. Review `git status` after
  a session. (Read-only `.git/config` also means `git push -u` and `git remote
  add` fail inside pi; do those yourself.)
- **Network** — open, including the LAN. The policy blocks changes to
  infrastructure, uploads that look like exfiltration, and tunnels; the
  sandbox hides the secrets worth exfiltrating. With `PI_GH_TOKEN` set, that
  token is one of them: anything in the sandbox can read and use it.
- **Memory poisoning** — a note outlives the session. Saves are visible and
  web-tainted saves need your OK, but a note the model writes after reading a
  malicious file in the repo (not the web) is only shown, not confirmed.
  Skim `/memories` now and then.
- **Background subagents** — refused (no keys in a detached runner) until
  pi-subagents lets an extension hand its runner a payload.
- **Extensions dropped into the agent dir** — `~/.pi/agent` is an overlay
  inside the sandbox, so a file the agent writes to `~/.pi/agent/extensions`
  is gone at exit, but a `/reload` you run in that session would load it.
- **Undo after other tools** — see Undo: only `edit`/`write` are
  checkpointed.
- **pi version bumps** — the classifier relies on pi's `tool_call` hook.
  Bump deliberately: set the version in `npm/package.json`, regenerate the
  lockfile (`npm install --package-lock-only --ignore-scripts` in `npm/`),
  then re-run the evals before merging. `PI_AGENT_HOME=<build dir>` points
  the evals and `pi.sh` at a build other than the installed one.
- **prflow's tools** — prflow also needs gh (in vm_base), jq and PyYAML, and
  Python 3.11+. Its agents that use Claude's WebSearch get `web_search`, which
  exists only with a Brave key; without one those agents fail to launch.
- **CVEs in pi or its dependencies** — vulnwatch's daily Trivy scan reads
  `npm/package-lock.json`, and its advisory feed follows pi's GitHub
  advisories. To fix a vulnerable dependency before pi ships an update, add an
  `overrides` entry in `npm/package.json` and regenerate the lockfile.
