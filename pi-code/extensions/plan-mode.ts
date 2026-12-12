// Plan mode: look first, change nothing, then agree on a plan.
//
// A guardrail for intent, not a security boundary: the bash classifier and
// the sandbox still decide what is safe. The allowlist keeps the model from
// "just quickly fixing" things while you are still deciding.
//
// /plan (or `pi --plan`) toggles it. While it is on, only tools on the
// read-only list run (PLAN_TOOLS: a tool from any package that isn't on it,
// or that a later release adds, is blocked, not trusted):
//   - read, grep, find, ls, the web tools, the task list, questions, the
//     advisor, pi-lens's read-only tools (lsp_navigation only for lookups,
//     never rename or code actions; no ast_grep_replace);
//   - bash runs only commands that read (the allowlist below), still
//     classified as usual;
//   - subagent runs (its children are held to these same rules: child-guard.ts
//     applies this gate in every child session), but nothing the launch itself
//     writes: no output files, worktrees, session dirs, gate or acceptance
//     commands, and only actions that look or stop (subagents.ts also refuses
//     an agent's default output file);
//   - the model is told to investigate, ask with ask_user_question when a
//     choice is yours, and end with a numbered plan.
// When a turn ends with a numbered plan, pi asks: execute it, keep planning,
// or leave plan mode. Adapted from pi's examples/extensions/plan-mode.

export const PLAN_STASH = Symbol.for("homelab.pi.planMode");

/** Tools that only look, from pi and every package we load. Everything else
 *  is blocked in plan mode. bash, lsp_navigation and the subagent tools have
 *  their own checks below. */
export const PLAN_TOOLS = new Set([
  // pi
  "read", "grep", "find", "ls", "tool_search",
  // ours: web, advisor, schedule/routine listings
  "web_search", "ask_advisor", "cron_list", "routine_list",
  // pi-web-access (fetches are still judged by the classifier)
  "fetch_content", "get_search_content",
  // rpiv-todo (planning is the point), rpiv-ask-user-question
  "todo", "ask_user_question",
  // pi-subagents: waiting on, and talking to, children; a child's reply
  "bg_wait", "subagent_supervisor", "contact_supervisor", "structured_output", "watchdog_diff",
  // pi-lens: diagnostics, search, outlines, reports (not ast_grep_replace,
  // lens_diagnostic_mark, which writes suppression comments, or rebuild/project_scan)
  "pi_lens_activate_tools", "lens_diagnostics", "ast_grep_search", "ast_grep_outline", "symbol_search",
  "module_report", "project_report", "read_symbol", "read_enclosing", "effective_config",
]);
/** lsp_navigation operations that only look (rename, rename_file, codeAction
 *  and executeCommand can change files). */
const LSP_READ_OPS = new Set([
  "definition", "typeDefinition", "declaration", "references", "hover", "signatureHelp", "documentSymbol",
  "findSymbol", "workspaceSymbol", "implementation", "prepareCallHierarchy", "incomingCalls", "outgoingCalls",
  "workspaceDiagnostics", "capabilities",
]);
/** subagent actions that look or stop; launching is checked field by field. */
const SUBAGENT_READ_ACTIONS = new Set([
  "list", "get", "models", "children.list", "guide", "status", "doctor", "command.status", "lane.status",
  "mission.list", "mission.show", "schedule.list", "schedule.show", "schedule.history", "refine.show",
  "inspector.status", "project.status", "watchdog.status", "interrupt", "stop", "dismiss", "steer", "resume",
]);

// Each piece of a command line (split on | ; && || outside quotes) must start
// with one of these, and nothing may write a file.
const READ_ONLY = [
  /^(cat|head|tail|less|more|grep|egrep|fgrep|rg|fd|fdfind|find|ls|tree|pwd|echo|printf|wc|sort|uniq|cut|tr|column|diff|cmp|file|stat|du|df|which|whereis|type|realpath|readlink|basename|dirname|jq|yq|awk|nl|tac|rev|true|false|test)\b/,
  /^sed\s+-n\b/,
  /^git\s+(status|log|diff|show|ls-files|ls-tree|grep|blame|rev-parse|describe|shortlog|config\s+--get)\b/,
  /^git\s+branch(\s+(-a|-r|-v|-vv|--list|--show-current|--contains|--merged)\b[^;&|]*)?\s*$/,
  /^git\s+remote(\s+(-v|show|get-url)\b[^;&|]*)?\s*$/,
  /^(npm|pnpm|yarn)\s+(ls|list|view|info|outdated|why)\b/,
  /^(pip3?|uv\s+pip)\s+(list|show|freeze)\b/,
  /^(node|python3?|go|cargo|rustc|ruby|java|docker)\s+(--version|-V|version)\b/,
  /^docker\s+(ps|images|inspect|logs|compose\s+(ps|config|logs))\b/,
  /^(uname|whoami|id|date|uptime|free|ps|env|printenv|hostname|lsblk|ip\s+(a|addr|r|route))\b/,
  /^systemctl\s+(status|is-active|is-enabled|list-units|cat)\b/,
  /^journalctl\b/,
  /^(curl|wget)\b/, // reading the web; the classifier still judges it
];
// Checked with quoted text blanked out (a pattern like 'a|b' or "=>" is fine).
const NEVER = [
  /(^|[^<>])>{1,2}(?!&|\s*\/dev\/null\b)/, // redirect into a file (2>&1, >&2, >/dev/null are fine)
  /\b(rm|rmdir|mv|cp|mkdir|touch|chmod|chown|ln|tee|truncate|dd|shred|install|patch|xargs)\b/,
  /\bsed\b.*\s-i/,
  /\b(yq|sort|tree)\b.*\s(-i|-o|--output|--in-place)(\s|=|$)/,
  /\bgit\b.*\s--output(=|\s)/,
  /\bfind\b.*\s-(delete|exec|execdir|ok|fprint)/,
  /\b(curl|wget)\b.*\s(-o|-O|--output|-T|--upload-file|-d|--data|-F|--form|-X\s*(POST|PUT|DELETE|PATCH))\b/,
];

/** Blank out quoted strings, keeping length; unbalanced quotes blank to the end. */
function blankQuotes(cmd: string): string {
  return cmd.replace(/'[^']*('|$)|"(\\.|[^"\\])*("|$)/g, (m) => " ".repeat(m.length));
}

export function isReadOnlyCommand(command: string): boolean {
  const cmd = command.trim();
  if (!cmd) return false;
  // Command substitution runs inside double quotes too: check the raw text.
  if (/\$\(|`|<\(|>\(/.test(cmd)) return false;
  const bare = blankQuotes(cmd);
  // awk programs sit in quotes: look inside them for commands and output.
  if (/\bawk\b/.test(bare) && /system\s*\(|getline|print[^;}]*[>|]/.test(cmd)) return false;
  // Same for sed scripts: w writes a file, e runs a command.
  if (/\bsed\b/.test(bare) && /[\d$/;{]\s*[wWe]\b/.test(cmd)) return false;
  if (NEVER.some((p) => p.test(bare))) return false;
  // Split on the bare text's operators, at the same offsets in the original.
  const parts: string[] = [];
  let start = 0;
  for (const m of bare.matchAll(/\|\||&&|\|&?|;|\n|(?<!>)&(?!>)/g)) {
    parts.push(cmd.slice(start, m.index));
    start = m.index! + m[0].length;
  }
  parts.push(cmd.slice(start));
  return parts.map((p) => p.trim()).filter(Boolean).every((p) => READ_ONLY.some((r) => r.test(p)));
}

const CONTEXT = `[PLAN MODE]
You are in plan mode: investigate and plan, change nothing.
- Only read-only tools run (no edit, write or ast_grep_replace); bash runs only read-only commands; subagents run without output files (pass output: false).
- Read the relevant code, check your assumptions, and look up anything you are unsure about.
- When a decision is the user's to make, ask with ask_user_question instead of guessing.
- End with a numbered plan under a "Plan:" heading: concrete steps, files to touch, how to verify. Note risks and open questions.`;

/** The plan-mode gate for one tool call: a block result, or undefined. Shared
 *  with subagent children (child-guard.ts), which run in this process and so
 *  see the same plan-mode state. */
export function planGate(event: any): { block: true; reason: string } | undefined {
  if (!(globalThis as any)[PLAN_STASH]?.on) return undefined;
  const tool = String(event?.toolName || "");
  const input = event?.input || {};
  if (tool === "bash") {
    if (isReadOnlyCommand(String(input.command || ""))) return undefined;
    return { block: true, reason: "Plan mode: bash runs only read-only commands (no redirects, no file changes, no command substitution). Note the step in the plan instead." };
  }
  if (tool === "lsp_navigation") {
    if (LSP_READ_OPS.has(String(input.operation || ""))) return undefined;
    return { block: true, reason: `Plan mode: lsp_navigation ${String(input.operation || "")} can change files; only lookups run. Note the change in the plan.` };
  }
  if (tool === "subagent" || tool === "subagent_launch") return planSubagent(tool, input);
  if (PLAN_TOOLS.has(tool)) return undefined;
  return { block: true, reason: `Plan mode: ${tool || "this tool"} isn't on the read-only list (no file changes). Finish the plan; the user leaves plan mode with /plan.` };
}

/** A subagent launch in plan mode: its children are held to plan mode by
 *  child-guard.ts, so only what the launch itself would write is refused. */
function planSubagent(tool: string, input: any): { block: true; reason: string } | undefined {
  const no = (what: string) => ({ block: true as const, reason: `Plan mode: subagents run without ${what}. Leave it out (output: false for output files) or note it in the plan.` });
  if (tool === "subagent_launch") {
    if (input.output !== undefined) return no("output files");
    if (input.worktree === true) return no("worktrees");
    if (Array.isArray(input.commands) && input.commands.length) return no("host commands");
    return undefined;
  }
  const options = input.options && typeof input.options === "object" ? input.options : {};
  const action = typeof input.action === "string" ? input.action : typeof options.action === "string" ? options.action : "";
  if (action && !SUBAGENT_READ_ACTIONS.has(action)) return no(`the ${action} action`);
  const items: any[] = [input, options];
  for (const src of [input, options]) {
    for (const t of Array.isArray(src.tasks) ? src.tasks : []) items.push(t);
    for (const st of Array.isArray(src.chain) ? src.chain : []) {
      items.push(st);
      for (const p of Array.isArray(st?.parallel) ? st.parallel : []) items.push(p);
    }
  }
  for (const it of items) {
    if (!it || typeof it !== "object") continue;
    if (it.output !== undefined && it.output !== false && it.output !== "false") return no("output files");
    if (it.worktree === true || it.isolation === "worktree") return no("worktrees");
    if (it.sessionDir !== undefined) return no("a session dir");
    if (it.gate !== undefined && it.gate !== false) return no("gate commands");
    if (it.acceptance !== undefined && it.acceptance !== false) return no("acceptance checks");
  }
  return undefined;
}

const planVisible = (t: string) => PLAN_TOOLS.has(t) || t === "bash" || t === "lsp_navigation" || t === "subagent";

export default function registerPlanMode(pi: any) {
  const g = globalThis as any;
  g[PLAN_STASH] ??= { on: false, toolsBefore: undefined as string[] | undefined };
  const state = g[PLAN_STASH] as { on: boolean; toolsBefore?: string[] };

  pi.registerFlag?.("plan", { description: "Start in plan mode (read-only investigation)", type: "boolean", default: false });

  const show = (ctx: any) => {
    try { ctx?.ui?.setStatus?.("plan-mode", state.on ? "⏸ plan" : undefined); } catch { /* headless */ }
  };
  // State lives on globalThis, so it survives /reload, /new and /resume in
  // this process; apply() only acts on a real change.
  const apply = (on: boolean, ctx: any, persist = true) => {
    // The model is shown only the tools plan mode lets run (the gate is what
    // enforces it). On the way out the tools from before come back (kept in
    // the session entry, so a resumed plan session has them too; an older
    // entry without them gets edit and write back, as before).
    if (on) {
      if (!state.on) state.toolsBefore ??= pi.getActiveTools();
      pi.setActiveTools(pi.getActiveTools().filter(planVisible));
    } else if (state.on) {
      const all = new Set((pi.getAllTools?.() ?? []).map((t: any) => t?.name));
      const before: string[] = state.toolsBefore ?? [...pi.getActiveTools(), ...["edit", "write"].filter((t) => all.has(t))];
      pi.setActiveTools([...new Set([...before, ...pi.getActiveTools()])]);
      state.toolsBefore = undefined;
    }
    const changed = state.on !== on;
    state.on = on;
    if (persist && changed) pi.appendEntry("plan-mode", on ? { on, toolsBefore: state.toolsBefore } : { on });
    show(ctx);
  };

  pi.registerCommand("plan", {
    description: "Toggle plan mode: investigate and plan, change nothing",
    handler: async (_args: string, ctx: any) => {
      apply(!state.on, ctx);
      ctx.ui.notify(state.on ? "Plan mode on: read-only tools and bash only. /plan again to leave." : "Plan mode off: full tools back.", "info");
    },
  });

  pi.on("session_start", async (event: any, ctx: any) => {
    let on = false;
    let before: string[] | undefined;
    try {
      for (const e of ctx?.sessionManager?.getBranch?.() ?? []) {
        if (e?.type !== "custom" || e?.customType !== "plan-mode") continue;
        on = !!e?.data?.on;
        before = on && Array.isArray(e?.data?.toolsBefore) ? e.data.toolsBefore.filter((t: any) => typeof t === "string") : undefined;
      }
    } catch { /* no history */ }
    if (on && !state.on && before) state.toolsBefore = before;
    // --plan sets the start; after that, /plan decides (a later /reload or
    // /new must not switch it back on).
    if (event?.reason === "startup" && pi.getFlag?.("plan")) on = true;
    apply(on, ctx, false);
  });

  pi.on("tool_call", async (event: any) => planGate(event));

  pi.on("before_agent_start", async (event: any) => {
    if (!state.on || event?.messageType !== "user") return undefined;
    return { message: { customType: "plan-mode-context", content: CONTEXT, display: false } };
  });

  // Old plan-mode reminders shouldn't keep steering once plan mode is off.
  pi.on("context", async (event: any) => {
    if (state.on) return undefined;
    const messages = event?.messages;
    if (!Array.isArray(messages)) return undefined;
    if (!messages.some((m: any) => m?.customType === "plan-mode-context")) return undefined; // keep the prompt cache
    return { messages: messages.filter((m: any) => m?.customType !== "plan-mode-context") };
  });

  pi.on("agent_end", async (event: any, ctx: any) => {
    if (!state.on || !ctx?.hasUI) return;
    const last = [...(event?.messages || [])].reverse().find((m: any) => m?.role === "assistant");
    const text = Array.isArray(last?.content) ? last.content.filter((p: any) => p?.type === "text").map((p: any) => p.text).join("\n") : "";
    // Only a real plan: a "Plan:" heading followed by numbered steps.
    if (!/^\s*(#+\s*|\*\*)?plan:?(\*\*)?\s*$[\s\S]*?^\s*1[.)]\s+\S/im.test(text)) return;
    const choice = await ctx.ui.select("Plan ready. What next?", ["Execute the plan", "Keep planning", "Leave plan mode"]);
    if (choice === "Execute the plan") {
      apply(false, ctx);
      pi.sendUserMessage(
        "Plan mode is off. Execute the plan above, step by step. Verify each step as the plan says, and tell me if something doesn't match what the plan expected.",
        { deliverAs: "followUp" },
      );
    } else if (choice === "Leave plan mode") {
      apply(false, ctx);
      ctx.ui.notify("Plan mode off: full tools back.", "info");
    }
  });
}
