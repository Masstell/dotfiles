// Homelab extensions for pi, loaded from ~/.pi/agent/extensions/homelab
// (install.sh symlinks this directory there). pi auto-discovers index.ts; the
// other files are modules, not separate extensions.
//
//   arbiter-provider  provider "arbiter", model "default" (the local GPU)
//   bash-classifier   tool_call gate: every non-trivial bash command is judged
//   advisor           ask_advisor tool + /advisor command (second opinion)
//   web-search        web_search (Brave, when a key is set)
//   memory            per-project memory: remember/forget, index, recall, /memories
//   lint              after edit/write, syntax and lint problems join the tool result
//   plan-mode         /plan: investigate and plan with no file changes
//   subagents         the guard every pi-subagents child loads; foreground only;
//                     no agent definitions that load code; no gate/verify commands
//   schedule          cron_create / schedule_wakeup: prompts on a schedule in this session
//   routines          routine_create: scheduled unattended runs that survive restarts; notify
//   undo              checkpoints of the files pi edits; /undo puts them back
//   folders           request_folder_access, /add-dir, /dirs: more writable folders from the chat
//   project-trust     project skills always; project extensions/settings/MCP only from a signed commit
//   github            GH_TOKEN for gh and git push, only when one was handed over on fd 3
//   plugins           /prflow:<skill> commands; a plugin that needs a GH_TOKEN says so up front
//
// Published packages do the rest (pinned in pi-code/npm, loaded from the
// installed tree by settings.json `packages`, see install.sh): rpiv-todo
// (todo, /todos), rpiv-ask-user-question (ask_user_question), pi-subagents
// (subagent), pi-web-access (fetch_content, get_search_content) and pi-lens.
// Pinned git packages (pi-code/git-packages.json): superpowers,
// mattpocock/skills and prflow (through a generated adapter, see plugins).

import registerArbiter from "./arbiter-provider.ts";
import registerClassifier from "./bash-classifier.ts";
import registerAdvisor from "./advisor.ts";
import registerWebSearch from "./web-search.ts";
import registerMemory from "./memory.ts";
import registerLint from "./lint.ts";
import registerPlanMode from "./plan-mode.ts";
import registerSubagents from "./subagents.ts";
import registerSchedule from "./schedule.ts";
import registerRoutines from "./routines.ts";
import registerUndo from "./undo.ts";
import registerFolders from "./folders.ts";
import registerProjectTrust from "./project-trust.ts";
import registerGithub from "./github.ts";
import registerPlugins from "./plugins.ts";
import { readSecrets } from "./secrets.ts";

export default async function (pi: any) {
  // pi.sh starts pi with NODE_OPTIONS=--disable-sigusr1 (no inspector on
  // SIGUSR1). Only pi's own process needs it; an older Node the agent runs
  // (nvm, volta, a tool's bundled Node) would refuse the flag and not start.
  if (process.env.NODE_OPTIONS === "--disable-sigusr1") delete process.env.NODE_OPTIONS;
  const secrets = readSecrets();
  // The gate first, and outside any try: if anything below fails, bash must
  // still be classified, not run unchecked.
  // Plan mode's gate goes first: it only ever blocks, and a command it blocks
  // shouldn't wait on a classifier call. Its failure must not stop the classifier.
  try { registerPlanMode(pi); } catch (err: any) { console.error(`homelab extensions: plan mode failed to load: ${String(err?.message || err)}`); }
  registerClassifier(pi, secrets);
  // Every subagent child loads the same gates (child-guard.ts); this also
  // blocks the subagent tool if that can't be arranged.
  registerSubagents(pi);
  // A project's own .pi/extensions would run inside pi's process, where the
  // keys are, and the agent can write them: trust only what a commit signed
  // with Matt's key holds (project-trust.ts). This answer wins over trust.json
  // and defaultProjectTrust. If that module fails to load, decline outright.
  try {
    registerProjectTrust(pi);
  } catch (err: any) {
    console.error(`homelab extensions: project trust failed to load, declining every project: ${String(err?.message || err)}`);
    pi.on("project_trust", async () => ({ trusted: "no" }));
  }
  for (const [name, register] of [
    ["arbiter provider", registerArbiter],
    ["advisor", registerAdvisor],
    ["web search", registerWebSearch],
    ["memory", registerMemory],
    ["lint", registerLint],
    ["routines", registerRoutines],
    ["undo", registerUndo],
    ["folders", registerFolders],
    ["github", registerGithub],
    ["plugins", registerPlugins],
    // Routine runs (and background subagent runners) are headless: nothing to schedule into.
    ...(process.env.PI_SUBAGENT_CHILD || process.env.PI_ROUTINE ? [] : ([["schedule", registerSchedule]] as const)),
  ] as const) {
    try {
      await register(pi, secrets);
    } catch (err: any) {
      console.error(`homelab extensions: ${name} failed to load: ${String(err?.message || err)}`);
    }
  }
}
