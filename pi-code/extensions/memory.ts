// Project memory: remember / forget tools, a code-built index frozen per
// session, keyword recall per user message, and /memories. Logic lives in
// memory-core.ts; this file is the pi glue.
//
// Poisoning guards: memory outlives the session, so one bad write keeps
// steering later ones.
// - Only remember writes notes that count: each is signed with a key pi gets
//   on fd 3 (PI_MEMORY_KEY), and unsigned or altered files are ignored.
// - Every save is shown to the user. Once the session has taken in web
//   content (fetch_content, web_search, curl/wget/git clone in bash, a
//   subagent that did any of those), every
//   further save asks the user first; headless runs refuse.
// - In a read-only session (pi started outside a project) memory is read-only.
//
// Claude Code's memory for the project can be shown read-only (its index
// only) with PI_CLAUDE_MEMORY=1 or `/memories claude on`. pi never writes it.

import fs from "node:fs";
import path from "node:path";
import { Type } from "typebox";
import type { Secrets } from "./secrets.ts";
import {
  NAME_RE, TYPES, archiveNote, buildIndex, checkCandidate, claudeMemoryDir, loadNotes, memoryDir,
  recall, recallKey, recallMessage, restoreNote, writeNote, type NoteFields,
} from "./memory-core.ts";
import { hasMarked, showReview } from "./review.ts";

const ON = /^(1|true|yes|on)$/i;
const OFF = /^(0|false|no|off)$/i;
// fetch_content / get_search_content / source_check are pi-web-access's;
// web_fetch was ours before it (still found in older sessions' history).
export const WEB_TOOLS = new Set(["web_search", "fetch_content", "get_search_content", "source_check", "web_fetch"]);
// Commands the agent runs that bring outside text into the conversation:
// downloads, URLs, GitHub issue/PR text. Package installs and your own `!`
// commands don't count: nearly every session has them, and asking every time
// would just be noise.
export const WEB_BASH = new RegExp(
  [
    String.raw`\b(curl|wget|aria2c|lynx|w3m|httpie)\b`,
    String.raw`\bgit\s+clone\b`,
    String.raw`https?://`,
    String.raw`\bgh\s+(issue|pr|api|release|repo\s+view|search|gist)\b`,
    String.raw`\b(urllib|requests\.get|httpx|fetch\()`,
  ].join("|"),
  "i",
);
// Path-shaped mentions of the memory folder (not prose about it).
const MEM_PATH = /share\/pi-m|pi-mem[a-z*?]*\/|(^|[;&|\s])cd\s[^;&|]*pi-mem|\bPI_MEMORY/;
// pi re-registers extensions on /reload, /new, /resume and /fork, after the
// launcher's env values were already removed; keep them here.
const STASH = Symbol.for("homelab.pi.memory");

/** Resolve a tool path the way pi does (strip "@", file:// URLs, ~), then follow symlinks. */
function resolveToolPath(p: string, cwd: string): string {
  let s = p.trim().replace(/[  -​  　]/g, " ");
  if (s.startsWith("@")) s = s.slice(1);
  if (/^file:\/\//i.test(s)) { try { s = decodeURIComponent(new URL(s).pathname); } catch { /* keep */ } }
  s = s.replace(/^~(?=\/|$)/, process.env.HOME || "~");
  let abs = path.resolve(cwd, s);
  try { return fs.realpathSync(abs); } catch { /* new file */ }
  try { abs = path.join(fs.realpathSync(path.dirname(abs)), path.basename(abs)); } catch { /* new dir */ }
  return abs;
}

/** The review's detail lines for a note: every field that is signed, the
 *  content below them. Each line goes through visible() in the view. */
export function reviewHead(n: NoteFields, updating: boolean): string[] {
  const bytes = Buffer.byteLength(n.body, "utf8");
  const marked = hasMarked(n.body) || [n.name, n.description, ...n.keywords, n.type].some((t) => hasMarked(t, true));
  return [
    `${updating ? "Update" : "Save"} project memory note "${n.name}"?`,
    "This session has read web content, so pi asks before remembering. The note steers future sessions in this project.",
    `Description: ${n.description}`,
    `Keywords: ${n.keywords.join(", ") || "(none)"}`,
    `Type: ${n.type}   Source: ${n.source}`,
    `Content: ${bytes.toLocaleString("en-US")} bytes, ${n.body.split("\n").length} lines, all of it below.` +
      (marked ? " ⟨U+…⟩ marks a control or invisible character." : ""),
  ];
}

/** Whether a tool call brings outside (web) text into the conversation. */
export function isWebUse(event: any): boolean {
  const tool = String(event?.toolName || "");
  return WEB_TOOLS.has(tool) || (tool === "bash" && WEB_BASH.test(String(event?.input?.command || "")));
}

// Tools whose path arguments only read (notes are read with read).
// Everything else, including every package tool and any a later release
// adds, is held to the rule below.
const MEMORY_READ_TOOLS = new Set(["read", "ls", "grep", "find", "remember", "forget"]);
// Argument names that hold a path; the path-shaped pattern is checked there
// only (elsewhere, such as a subagent's task, it may be prose).
const PATH_KEY = /path|file|dir|cwd|output|target|dest|root|url|uri/i;

/** Every string in a tool call's input, with the name of the field it is in. */
function stringLeaves(v: any, key = "", out: { key: string; value: string }[] = [], depth = 0) {
  if (depth > 64) throw new Error("tool input nested too deeply to check");
  if (typeof v === "string") out.push({ key, value: v });
  else if (Array.isArray(v)) for (const x of v) stringLeaves(x, key, out, depth + 1);
  else if (v && typeof v === "object") for (const [k, x] of Object.entries(v)) stringLeaves(x, k, out, depth + 1);
  return out;
}

/** Whether any argument of a tool call resolves to a path inside project
 *  memory: against the session's cwd and against every cwd the call names
 *  (a subagent's relative output resolves in its child's directory). */
export function touchesMemory(input: any, cwd: string): boolean {
  const st = (globalThis as any)[STASH];
  if (!st?.dir) return false;
  const dir: string = st.dir;
  const realDir = (() => { try { return fs.realpathSync(dir); } catch { return dir; } })();
  const inside = (abs: string) => abs === realDir || abs === dir || abs.startsWith(realDir + path.sep) || abs.startsWith(dir + path.sep);
  const leaves = stringLeaves(input);
  const bases = [cwd, ...leaves.filter((l) => /^cwd$/i.test(l.key) && l.value.trim()).map((l) => resolveToolPath(l.value, cwd))];
  return leaves.some(({ key, value }) =>
    !!value.trim() && ((PATH_KEY.test(key) && MEM_PATH.test(value)) || bases.some((b) => inside(resolveToolPath(value, b)))));
}

/** ast_grep_replace (applied) rewrites whole folders: one that holds project memory counts too. */
function folderHoldsMemory(paths: any, cwd: string): boolean {
  const st = (globalThis as any)[STASH];
  if (!st?.dir || !Array.isArray(paths)) return false;
  const targets = [st.dir as string];
  try { targets.push(fs.realpathSync(st.dir)); } catch { /* not created yet */ }
  return paths.some((p) => {
    if (typeof p !== "string" || !p.trim()) return false;
    // A glob rewrites under its fixed part.
    const fixed = p.trim().split(/[*?[{]/)[0];
    const abs = resolveToolPath(fixed || ".", cwd);
    return targets.some((t) => abs === path.parse(abs).root || t.startsWith(abs.replace(/\/+$/, "") + path.sep));
  });
}

/** Memory changes only through remember/forget. The folder is writable for
 *  this process, so shell and file tools are kept off it: bash by what its
 *  command names, every other tool (but the readers) by any argument that
 *  resolves into the folder, whatever the field is called: pi's edit/write,
 *  pi-lens's ast_grep_replace paths and lens_diagnostic_mark filePath, a
 *  subagent's output wherever it sits, and whatever a package adds later.
 *  (Unsigned files are ignored anyway; this stops deletes and clutter.)
 *  Shared with subagent children (child-guard.ts), which run in this process. */
export function memoryGate(event: any, cwd: string): { block: true; reason: string } | undefined {
  const st = (globalThis as any)[STASH];
  if (!st?.dir) return undefined;
  const dir: string = st.dir;
  const realDir = (() => { try { return fs.realpathSync(dir); } catch { return dir; } })();
  const tool = String(event?.toolName || "");
  const input = event?.input || {};
  if (tool === "bash") {
    const cmd = String(input.command || "");
    if (MEM_PATH.test(cmd) || cmd.includes(dir) || cmd.includes(realDir)) {
      return { block: true, reason: "Project memory changes only through the remember and forget tools; read notes with the read tool." };
    }
  } else if (!MEMORY_READ_TOOLS.has(tool)) {
    if (touchesMemory(input, cwd) || (tool === "ast_grep_replace" && (input.apply === true || input.apply === "true") && folderHoldsMemory(input.paths, cwd))) {
      return { block: true, reason: "Project memory changes only through the remember and forget tools." };
    }
  }
  return undefined;
}

export default function registerMemory(pi: any, secrets: Secrets) {
  const g = globalThis as any;
  g[STASH] ??= {
    dir: memoryDir(process.cwd()),
    readOnly: ON.test(process.env.PI_MEMORY_READONLY || ""),
    // Ask before remember/forget once the session has read web content.
    // PI_MEMORY_CONFIRM=0 or `/memories confirm off` turns it off.
    confirm: !OFF.test(process.env.PI_MEMORY_CONFIRM || ""),
  };
  const state = g[STASH] as { dir: string; readOnly: boolean; confirm: boolean };
  const { dir, readOnly } = state;
  // Bash inherits pi's environment; nothing here should point it at memory.
  delete process.env.PI_MEMORY_DIR;
  delete process.env.PI_MEMORY_READONLY;
  const key = secrets.memoryKey;
  let claudeOn = ON.test(process.env.PI_CLAUDE_MEMORY || "");
  let snapshot = "";                 // the index section; rebuilt at session start / compaction / toggle
  let recalled = new Set<string>();  // note versions already injected this session
  let webTainted = false;            // the session has taken in web content
  // Subagent children (child-guard.ts) report web content they read; it
  // lands in this session through their results.
  (globalThis as any)[Symbol.for("homelab.pi.memory.webTaint")] = () => { webTainted = true; };

  const notes = () => loadNotes(dir, key);
  const rebuild = () => {
    let claude: { dir: string; index: string } | undefined;
    if (claudeOn) {
      const cdir = claudeMemoryDir(process.cwd());
      if (cdir) {
        try { claude = { dir: cdir, index: fs.readFileSync(path.join(cdir, "MEMORY.md"), "utf8") }; } catch { /* unreadable */ }
      }
    }
    snapshot = key ? buildIndex(dir, notes().notes, claude) : buildIndex(dir, [], claude);
  };

  // Rebuild what this session already contains: web content in its history,
  // and notes already recalled into it (so a resumed session isn't re-fed).
  const scanBranch = (ctx: any) => {
    webTainted = false;
    recalled = new Set();
    let entries: any[] = [];
    try { entries = ctx?.sessionManager?.getBranch?.() ?? []; } catch { return; }
    const byName = new Map(notes().notes.map((n) => [n.name, n]));
    for (const e of entries) {
      // Recalls before the latest compaction were summarized away: recall again.
      if (e?.type === "compaction") recalled = new Set();
      const m = e?.message;
      if (m?.role === "toolResult" && WEB_TOOLS.has(String(m.toolName))) webTainted = true;
      // A child's own tool calls aren't in this branch, so any subagent result
      // counts: it may carry web text in (conservative: remember asks first).
      if (m?.role === "toolResult" && m.toolName === "subagent") webTainted = true;
      if (m?.role === "assistant" && Array.isArray(m.content)) {
        for (const part of m.content) {
          if (part?.type === "toolCall" && part.name === "bash" && WEB_BASH.test(String(part.arguments?.command || ""))) webTainted = true;
          if (part?.type === "toolCall" && WEB_TOOLS.has(String(part.name))) webTainted = true;
        }
      }
      if (e?.customType === "memory-recall" || m?.customType === "memory-recall") {
        for (const name of (e?.details?.names || m?.details?.names || []) as string[]) {
          const n = byName.get(name);
          if (n) recalled.add(recallKey(n));
        }
      }
    }
  };

  rebuild();
  pi.on("session_start", async (_event: any, ctx: any) => {
    scanBranch(ctx);
    rebuild();
    const bad = notes().ignored.filter((i) => /signature/.test(i));
    if (bad.length) {
      try { ctx?.ui?.notify?.(`🧠 ${bad.length} memory file(s) ignored: not saved through remember (/memories lists them)`, "warning"); } catch { /* headless */ }
    }
  });
  pi.on("session_compact", async () => { recalled = new Set(); rebuild(); });

  // Memory changes only through remember/forget. The folder is writable for
  // this process, so shell and file tools are kept off it. (Unsigned files
  // are ignored anyway; this stops deletes and clutter.)
  pi.on("tool_call", async (event: any, ctx: any) => {
    if (isWebUse(event)) webTainted = true;
    return memoryGate(event, ctx?.cwd || process.cwd());
  });

  pi.on("before_agent_start", async (event: any, ctx: any) => {
    // The index is the same text every run, so pi's section diff sends nothing
    // new and the arbiter's prompt cache stays warm.
    const sections = event?.systemPromptOptions?.sections;
    if (sections) {
      if (snapshot) sections.memory = snapshot;
      else delete sections.memory;
    }
    if (event?.messageType !== "user" || !key) return undefined;
    const hits = recall(String(event.prompt || ""), notes().notes, recalled);
    if (!hits.length) return undefined;
    for (const h of hits) recalled.add(recallKey(h.note));
    try { ctx?.ui?.notify?.(`🧠 recalled: ${hits.map((h) => h.note.name).join(", ")}`, "info"); } catch { /* headless */ }
    return {
      message: {
        customType: "memory-recall", content: recallMessage(hits), display: false,
        details: { names: hits.map((h) => h.note.name) },
      },
    };
  });

  const unavailable = () =>
    !key ? "project memory is unavailable (no memory key: pi.sh creates one in ~/.config/pi-agent/memory.key)."
      : readOnly ? "project memory is read-only in this session (pi was started outside a project)." : "";

  pi.registerTool({
    name: "remember",
    label: "Remember",
    description:
      "Save a note to this project's long-term memory, for future sessions. One fact or decision per note. " +
      "Reusing an existing note's name updates it (the old version is archived).",
    promptSnippet: "Save a non-obvious fact or decision to project memory for future sessions",
    // One at a time with the message's other tool calls: pi stacks dialogs,
    // and a second one opening over this one could take the Enter meant for it.
    executionMode: "sequential",
    promptGuidelines: [
      "Use remember for what a future session could not work out from the code or git history: the user's " +
        "preferences and corrections, decisions and the reason for them, gotchas that cost time, where things " +
        "live outside the repo. Most sessions need no new note.",
      "Never use remember for task progress, code structure, anything copied from a web page, or secrets.",
      "Before calling remember, check the memory index: update an existing note by reusing its name instead of " +
        "adding a near-duplicate.",
    ],
    parameters: Type.Object({
      name: Type.String({ description: "kebab-case id, e.g. deploy-needs-vpn" }),
      description: Type.String({ description: "One line: what this note is about (used for recall)" }),
      keywords: Type.Optional(Type.Array(Type.String(), { description: "Up to 8 short lowercase search terms, including synonyms" })),
      type: Type.String({ description: `One of: ${TYPES.join(", ")}` }),
      content: Type.String({ description: "The note itself. Include the why." }),
      distinct: Type.Optional(Type.Boolean({ description: "Set true only after a near-duplicate warning, when this really is a different fact from the similar note" })),
    }),
    async execute(_id: string, params: any, _signal: AbortSignal, _onUpdate: any, ctx: any) {
      const fail = (text: string) => ({ content: [{ type: "text", text: `Not saved: ${text}` }], isError: true, details: { saved: false } });
      const why = unavailable();
      if (why) return fail(why);
      const cand = {
        name: String(params.name || "").trim(),
        description: String(params.description || "").trim(),
        keywords: (Array.isArray(params.keywords) ? params.keywords : []).map((k: any) => String(k).trim().toLowerCase()).filter(Boolean),
        type: String(params.type || "").trim(),
        content: String(params.content || ""),
      };
      const current = notes().notes;
      const err = checkCandidate(cand, current, { allowSimilar: params.distinct === true });
      if (err) return fail(err);

      const updating = current.some((n) => n.name === cand.name);
      // Exactly what is signed and written: the review shows this object.
      const note: NoteFields = Object.freeze({
        name: cand.name, description: cand.description, keywords: Object.freeze([...cand.keywords]) as string[], type: cand.type,
        source: webTainted ? "agent+web" : "agent", updated: new Date().toISOString(), body: cand.content.trim(),
      });

      if (webTainted && state.confirm) {
        // The whole note, in the full-screen review routines use: scrolling,
        // invisible characters marked, approved only by typing "approve"
        // after its end was on screen. Without pi's terminal UI it can't be
        // shown, so it can't be approved.
        if (!ctx?.hasUI) return fail("the user did not approve saving memory in a session that has read web content.");
        if (ctx.mode !== undefined && ctx.mode !== "tui")
          return fail("this session has read web content, and a note is approved in pi's terminal UI, which can show it whole; this session has none. (/memories confirm off turns the asking off.)");
        const ok = await showReview(ctx, reviewHead(note, updating), note.body, `Approve saving memory note "${note.name}"?`, {
          labels: { text: "note content, exactly as it will be saved", end: "end of the note" },
          dockLine: "Save the memory note shown above? (Esc declines)",
        });
        if (!ok) return fail("the user did not approve saving memory in a session that has read web content.");
      }

      writeNote(dir, note, key);
      try { ctx?.ui?.notify?.(`🧠 ${updating ? "updated" : "saved"} memory: ${cand.name} — ${cand.description}`, "info"); } catch { /* headless */ }
      return {
        content: [{ type: "text", text: `${updating ? "Updated" : "Saved"} "${cand.name}". It is recallable now and joins the index next session.` }],
        details: { saved: true, updated: updating },
      };
    },
  });

  pi.registerTool({
    name: "forget",
    label: "Forget",
    description: "Remove a note from project memory (it is archived, and the user can restore it).",
    promptSnippet: "Remove an outdated or wrong note from project memory",
    // One at a time with the message's other tool calls: pi stacks dialogs,
    // and a second one opening over this one could take the Enter meant for it.
    executionMode: "sequential",
    parameters: Type.Object({ name: Type.String({ description: "The note's name" }) }),
    async execute(_id: string, params: any, _signal: AbortSignal, _onUpdate: any, ctx: any) {
      const why = unavailable();
      if (why) return { content: [{ type: "text", text: `Not changed: ${why}` }], isError: true, details: {} };
      const name = String(params.name || "").trim();
      if (!notes().notes.some((n) => n.name === name)) return { content: [{ type: "text", text: `No note named "${name}".` }], isError: true, details: {} };
      if (webTainted && state.confirm) {
        const ok = ctx?.hasUI
          ? await ctx.ui.confirm("Forget a project memory note?", `This session has read web content, so pi asks first.\n\nForget "${name}"? (It is archived; /memories restore brings it back.)`)
          : false;
        if (!ok) return { content: [{ type: "text", text: "Not changed: the user did not approve forgetting in a session that has read web content." }], isError: true, details: {} };
      }
      archiveNote(dir, name, key);
      try { ctx?.ui?.notify?.(`🧠 forgot memory: ${name} (/memories restore ${name} undoes it)`, "info"); } catch { /* headless */ }
      return { content: [{ type: "text", text: `Forgot "${name}" (archived).` }], details: {} };
    },
  });

  pi.registerCommand("memories", {
    description: "Project memory: list | show <name> | forget <name> | restore <name> | claude on|off | confirm on|off",
    handler: async (args: string, ctx: any) => {
      const [sub = "", arg = ""] = (args || "").trim().split(/\s+/, 2);
      const say = (t: string, level = "info") => ctx.ui.notify(t, level);
      const { notes: list, ignored } = notes();
      const valid = NAME_RE.test(arg);
      switch (sub) {
        case "":
        case "list": {
          const lines = [
            list.length ? `${list.length} note(s) in ${dir}` : `No notes yet for this project.\n${dir}`,
            ...list.map((n) => `  ${n.name} — ${n.description} (${n.type}, ${n.updated.slice(0, 10)}${n.source !== "agent" ? `, ${n.source}` : ""})`),
          ];
          if (ignored.length) lines.push(`Ignored (not saved through remember): ${ignored.join("; ")}`);
          if (!key) lines.push("Memory key missing: notes can't be verified or saved.");
          if (readOnly) lines.push("Read-only in this session.");
          lines.push(`Claude memory: ${claudeOn ? "on" : "off"}`);
          lines.push(`Confirm after web content: ${state.confirm ? "on" : "off"}`);
          return say(lines.join("\n"));
        }
        case "show": {
          const n = list.find((x) => x.name === arg);
          return n ? say(fs.readFileSync(n.file, "utf8")) : say(`No note named "${arg}".`, "warning");
        }
        case "forget":
          if (readOnly) return say("Memory is read-only in this session.", "warning");
          return valid && archiveNote(dir, arg, key) ? say(`Forgot "${arg}" (archived).`) : say(`No note named "${arg}".`, "warning");
        case "restore":
          if (readOnly) return say("Memory is read-only in this session.", "warning");
          return valid && restoreNote(dir, arg, key)
            ? say(`Restored "${arg}". It joins the index next session.`)
            : say(`Nothing archived under "${arg}".`, "warning");
        case "claude": {
          if (arg !== "on" && arg !== "off") return say(`Claude memory is ${claudeOn ? "on" : "off"}. Use /memories claude on|off.`);
          claudeOn = arg === "on";
          rebuild();
          const found = claudeOn ? claudeMemoryDir(process.cwd()) : undefined;
          return say(claudeOn ? (found ? `Claude memory on (index from ${found}).` : "Claude memory on, but Claude has no memory for this project.") : "Claude memory off.");
        }
        case "confirm": {
          if (arg !== "on" && arg !== "off")
            return say(`Confirmation is ${state.confirm ? "on" : "off"}: after web content, remember/forget ${state.confirm ? "ask first" : "just notify"}. Use /memories confirm on|off.`);
          state.confirm = arg === "on";
          return say(state.confirm ? "Confirmation on: remember/forget ask first once the session has read web content." : "Confirmation off: saves still show a notice, and notes from web sessions are marked agent+web.");
        }
        default:
          return say("Usage: /memories [list | show <name> | forget <name> | restore <name> | claude on|off | confirm on|off]", "warning");
      }
    },
  });
}
