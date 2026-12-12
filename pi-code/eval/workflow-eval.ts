// Offline tests for the workflow extensions: plan mode's read-only bash
// allowlist and lint feedback on real files.
// No model calls. Run: ./workflow-eval.sh

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile, execFileSync } from "node:child_process";
import { isReadOnlyCommand } from "../extensions/plan-mode.ts";
import registerLint, { newProblems } from "../extensions/lint.ts";
import registerTodo, { fromBranch, problems, render } from "../extensions/todo.ts";
import registerUndo, { Store } from "../extensions/undo.ts";
import http from "node:http";
import registerFolders, { refusal, sandboxNote } from "../extensions/folders.ts";

let pass = 0;
let fail = 0;
function check(name: string, ok: boolean, detail: unknown = "") {
  if (ok) pass++; else fail++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `  -- ${String(detail)}`}`);
}
/** Run a block of checks; a crash (say, a function that doesn't exist yet) is a FAIL, not the end. */
async function guard(name: string, f: () => Promise<void> | void) {
  try { await f(); } catch (e: any) { check(`${name} (crashed)`, false, e?.stack?.split("\n").slice(0, 2).join(" ") || String(e)); }
}

// A fake arbiter, for the advisor. Its URL is read when arbiter.ts loads, so
// the advisor is imported after it starts.
type Req = { body: any; at: number };
const arb = { reqs: [] as Req[], mode: "json", headerDelayMs: 0, catalog: [] as any[], resets: 0 };
// Sockets that have carried a request: a second request on one is on a kept-alive connection.
const usedSockets = new WeakSet<object>();
const arbServer = http.createServer((req, res) => {
  // A server closing an idle kept-alive connection just as a request arrives on it.
  if (arb.mode === "closeIdle" && usedSockets.has(req.socket)) { arb.resets++; req.socket.destroy(); return; }
  usedSockets.add(req.socket);
  let raw = "";
  req.on("data", (d) => (raw += d));
  req.on("end", async () => {
    if (req.method === "GET") { res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify({ data: arb.catalog })); return; }
    let body: any = {};
    try { body = JSON.parse(raw); } catch { /* */ }
    if (body.model === "__pi_advisor_swap_probe__") {
      res.statusCode = 404; res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ error: { code: "model_not_found" } })); return;
    }
    arb.reqs.push({ body, at: Date.now() });
    if (arb.mode === "drop") { req.socket.destroy(); return; }
    // A proxy in front that gave up waiting: the arbiter may still be working on it.
    if (arb.mode === "gw504" || arb.mode === "gw502") { res.statusCode = arb.mode === "gw504" ? 504 : 502; res.end("<html>gateway</html>"); return; }
    if (arb.mode === "rateOnce") {
      arb.mode = "json";
      res.statusCode = 429; res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ error: { code: "rate_limited" } })); return;
    }
    if (arb.mode === "busyOnce") {
      arb.mode = "json";
      res.statusCode = 503; res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ error: { code: "model_swapping" } })); return;
    }
    // Headers only after a while, then the answer in two pieces with a pause.
    await new Promise((r) => setTimeout(r, arb.headerDelayMs));
    const model = body.model === "default" ? "the-default" : body.model;
    if (!body.stream) {
      res.setHeader("Content-Type", "application/json");
      res.end(JSON.stringify({ model, choices: [{ message: { role: "assistant", content: "Hello" } }] })); return;
    }
    res.setHeader("Content-Type", "text/event-stream");
    res.write(`data: ${JSON.stringify({ model, choices: [{ delta: { content: "Hel" } }] })}\n\n`);
    await new Promise((r) => setTimeout(r, arb.headerDelayMs));
    res.write(`data: ${JSON.stringify({ model, choices: [{ delta: { content: "lo" }, finish_reason: "stop" }] })}\n\n`);
    res.end("data: [DONE]\n\n");
  });
});
await new Promise<void>((r) => arbServer.listen(0, "127.0.0.1", () => r()));
process.env.PI_ARBITER_URL = `http://127.0.0.1:${(arbServer.address() as any).port}`;
const advisorMod: any = await import("../extensions/advisor.ts");
const arbiterMod: any = await import("../extensions/arbiter.ts");
const { transcript } = advisorMod;

// ---- plan mode: what bash may run
const allowed = [
  "ls -la src",
  "grep -rn 'foo|bar' src | head -20",
  "git log --oneline -10 && git status",
  "cat package.json | jq .scripts",
  "rg -n \"=>\" src 2>/dev/null",
  "find . -name '*.ts' -not -path './node_modules/*'",
  "sed -n 1,40p README.md",
  "docker compose ps",
  "systemctl status nginx",
  "curl -s https://example.com | head",
  "grep x file 2>&1 | head",
  "wc -l src/*.ts; echo done",
  "echo 'a > b'",
  "git grep -i todo",
  "git branch -a",
  "sed -n '/we/p' notes.txt",
]
const blocked = [
  "rm -rf build",
  "echo hi > notes.txt",
  "cat a >> b",
  "grep x f 2>err.log",
  "sed -i s/a/b/ file",
  "find . -name '*.tmp' -delete",
  "find . -exec rm {} \\;",
  "git commit -am wip",
  "npm install left-pad",
  "ls $(touch pwned)",
  "echo \"$(rm -rf x)\"",
  "ls `id`",
  "cat x | tee out",
  "curl -o out.bin https://example.com",
  "curl -X POST -d a=1 https://example.com",
  "python3 script.py",
  "make build",
  "ls; ./deploy.sh",
  "ls & rm x",
  "awk 'BEGIN{system(\"id\")}'",
  "ls | xargs rm",
  "diff <(ls a) <(ls b)",
  "awk '{print > \"out\"}' f",
  "sed -n '1w out' f",
  "sed -n '1e id' f",
  "git branch -D main",
  "git remote add x url",
  "sort -o f f",
  "yq -i '.a=1' f.yml",
];
for (const c of allowed) check(`plan allows: ${c}`, isReadOnlyCommand(c));
for (const c of blocked) check(`plan blocks: ${c}`, !isReadOnlyCommand(c));

// ---- lint: run the real hook against real files
let handler: any;
const fakePi = {
  on: (ev: string, fn: any) => { if (ev === "tool_result") handler = fn; },
  exec: (cmd: string, args: string[], opts: any) =>
    new Promise((resolve) => {
      execFile(cmd, args, { timeout: opts?.timeout, cwd: opts?.cwd }, (err: any, stdout, stderr) => {
        resolve({ code: err ? (typeof err.code === "number" ? err.code : 1) : 0, stdout, stderr, killed: !!err?.killed });
      });
    }),
};
registerLint(fakePi);
check("lint registers a tool_result hook", typeof handler === "function");

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "lint-eval-"));
const files: [string, string, boolean][] = [
  ["bad.sh", "#!/bin/bash\nif [ -f x ]; then\n  echo hi\n", true],
  ["good.sh", "#!/bin/bash\nset -euo pipefail\necho \"hi\"\n", false],
  ["bad.py", "def f(:\n    return 1\n", true],
  ["good.py", "def f(x):\n    return x + 1\n", false],
  ["bad.json", "{\"a\": 1,}\n", true],
  ["good.json", "{\"a\": 1}\n", false],
  ["bad.yml", "a: [1, 2\nb: 3\n", true],
  ["good.yml", "a: [1, 2]\nb: 3\n", false],
  ["bad.js", "function (\n", true],
  ["good.js", "export const x = 1;\n", false],
  ["noext-script", "#!/usr/bin/env bash\nfi\n", true],
  ["notes.md", "# not checked > at all (\n", false],
  ["zsh-script", "#!/usr/bin/env zsh\nfor f (*.txt) print $f\n", false],
];
for (const [name, body, bad] of files) {
  fs.writeFileSync(path.join(dir, name), body);
  const r = await handler(
    { toolName: name.startsWith("good") ? "write" : "edit", input: { path: name }, content: [{ type: "text", text: "ok" }], isError: false },
    { cwd: dir },
  );
  const added = r?.content?.map((c: any) => c.text).join("") || "";
  check(`lint ${bad ? "flags" : "passes"} ${name}`, bad ? /Lint found problems/.test(added) : r === undefined, added.slice(0, 200) || "no result");
}
const errResult = await handler({ toolName: "edit", input: { path: "bad.sh" }, content: [], isError: true }, { cwd: dir });
check("lint skips failed edits", errResult === undefined);
const readResult = await handler({ toolName: "read", input: { path: "bad.sh" }, content: [], isError: false }, { cwd: dir });
check("lint ignores other tools", readResult === undefined);
fs.rmSync(dir, { recursive: true, force: true });

// ---- lint baseline: only problems the edit added
const before = "a.sh:3:1: warning: Double quote to prevent globbing [SC2086]\na.sh:9:5: warning: x is unused [SC2034]";
const after = "a.sh:4:1: warning: Double quote to prevent globbing [SC2086]\na.sh:10:5: warning: x is unused [SC2034]\na.sh:12:1: warning: y is unused [SC2034]";
check("lint baseline drops warnings that only moved", newProblems(after, before) === "a.sh:12:1: warning: y is unused [SC2034]", newProblems(after, before));
check("lint baseline keeps everything for a new file", newProblems(after, undefined) === after);
check("lint baseline counts repeats", newProblems("f:1: w A\nf:2: w A", "f:1: w A") === "f:2: w A", newProblems("f:1: w A\nf:2: w A", "f:1: w A"));

// ---- shared fake pi
function fakeExtPi() {
  const tools = new Map<string, any>(), cmds = new Map<string, any>(), handlers = new Map<string, any[]>();
  const entries: any[] = [], messages: any[] = [];
  const pi = {
    registerTool: (t: any) => tools.set(t.name, t),
    registerCommand: (n: string, c: any) => cmds.set(n, c),
    on: (ev: string, fn: any) => { if (!handlers.has(ev)) handlers.set(ev, []); handlers.get(ev)!.push(fn); },
    appendEntry: (customType: string, data: any) => entries.push({ type: "custom", customType, data }),
    sendMessage: (m: any) => messages.push(m),
  };
  const emit = async (ev: string, e: any, ctx: any) => { for (const h of handlers.get(ev) || []) await h(e, ctx); };
  return { pi, tools, cmds, entries, messages, emit, handlers };
}
const textOf = (r: any) => r?.content?.map((c: any) => c.text).join("") || "";

// ---- todo_write
{
  check("todo: a valid list passes", problems([{ content: "a", status: "pending" }, { content: "b", status: "in_progress" }]) === "");
  check("todo: two in_progress refused", /only one/.test(problems([{ content: "a", status: "in_progress" }, { content: "b", status: "in_progress" }])));
  check("todo: unknown status refused", /status/.test(problems([{ content: "a", status: "doing" }])));
  check("todo: empty content refused", /no content/.test(problems([{ content: " ", status: "pending" }])));
  check("todo: too many refused", /at most/.test(problems(Array.from({ length: 31 }, () => ({ content: "x", status: "pending" })))));
  const f = fakeExtPi();
  registerTodo(f.pi);
  let widget: any = "unset";
  const ctx = { hasUI: true, ui: { setWidget: (_k: string, v: any) => { widget = v; }, notify: () => {} }, sessionManager: { getBranch: () => [] } };
  await f.emit("session_start", {}, ctx);
  const tw = f.tools.get("todo_write");
  const r1 = await tw.execute("1", { todos: [{ content: "Write the parser", status: "in_progress" }, { content: "Add  tests", status: "pending" }] }, undefined, undefined, ctx);
  check("todo: list shown above the editor", Array.isArray(widget) && widget[0] === "Tasks 0/2" && widget[1] === "◐ Write the parser" && widget[2] === "☐ Add tests", widget);
  check("todo: result says what's in progress", /0\/2 done.*Working on: Write the parser/.test(textOf(r1)), textOf(r1));
  const bad = await tw.execute("2", { todos: [{ content: "x", status: "in_progress" }, { content: "y", status: "in_progress" }] }, undefined, undefined, ctx);
  check("todo: a refused update keeps the old list", bad.isError === true && bad.details.todos.length === 2 && widget[0] === "Tasks 0/2");
  const r3 = await tw.execute("3", { todos: [{ content: "Write the parser", status: "completed" }, { content: "Add tests", status: "completed" }] }, undefined, undefined, ctx);
  check("todo: all done folds to one line", /All 2 tasks completed/.test(textOf(r3)) && widget.length === 1 && /2\/2 done/.test(widget[0]), widget);
  // The list follows the branch: rebuilt from the last good result on it.
  const branch = [
    { type: "message", message: { role: "toolResult", toolName: "todo_write", details: r1.details } },
    { type: "message", message: { role: "toolResult", toolName: "todo_write", isError: true, details: { todos: [] } } },
  ];
  check("todo: rebuilt from the branch, errors ignored", fromBranch(branch).length === 2 && fromBranch(branch)[0].status === "in_progress");
  await f.emit("session_tree", {}, { ...ctx, sessionManager: { getBranch: () => branch } });
  check("todo: /tree shows that branch's list", Array.isArray(widget) && widget[0] === "Tasks 0/2", widget);
  check("todo: render marks", render([{ content: "a", status: "completed" }])[1] === "☑ a");
}

// ---- undo
{
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "undo-eval-"));
  const proj = path.join(root, "proj");
  fs.mkdirSync(path.join(proj, "src"), { recursive: true });
  fs.writeFileSync(path.join(proj, "src/app.py"), "print('v1')\n");
  fs.writeFileSync(path.join(proj, "README.md"), "hello\n");
  fs.writeFileSync(path.join(proj, "notes.txt"), "by hand\n");
  for (let i = 0; i < 50; i++) fs.writeFileSync(path.join(proj, `other-${i}.txt`), `untouched ${i}\n`);
  // The project's own repo must stay untouched by undo.
  execFileSync("git", ["init", "-q", proj]);
  const projGitHead = fs.readFileSync(path.join(proj, ".git/HEAD"), "utf8");
  process.env.PI_PROJECT_DIR = proj;
  process.env.PI_UNDO_DIR = path.join(root, "undo");
  const f = fakeExtPi();
  registerUndo(f.pi);
  const notes: string[] = [];
  let pickIndex = 0, confirmAnswer = true, lastConfirm = "";
  const ctx: any = {
    hasUI: true, isIdle: () => true, cwd: proj,
    sessionManager: { getEntries: () => f.entries },
    ui: {
      notify: (m: string) => notes.push(m),
      select: async (_t: string, opts: string[]) => opts[pickIndex],
      confirm: async (t: string, body: string) => { lastConfirm = `${t}\n${body}`; return confirmAnswer; },
    },
  };
  const store = new Store(path.join(root, "undo/files"));
  // pi's edit/write tools: the tool_call event, then the change.
  const tool = async (name: string, p: string, write: () => void) => {
    await f.emit("tool_call", { toolName: name, toolCallId: "t", input: { path: p } }, ctx);
    write();
  };
  const checkpoints = () => f.entries.filter((e) => e.customType === "homelab-undo");
  await f.emit("session_start", {}, ctx);
  await f.emit("before_agent_start", { messageType: "user", prompt: "make it v2" }, ctx);
  check("undo: a checkpoint at each prompt, nothing copied yet", checkpoints().length === 1 && store.list().length === 0, store.list());
  await f.emit("before_agent_start", { messageType: "custom" }, ctx);
  check("undo: no checkpoint for runs not started by a prompt", checkpoints().length === 1);
  // The "agent" changes things: two through its tools, the rest through bash.
  await tool("edit", "src/app.py", () => fs.writeFileSync(path.join(proj, "src/app.py"), "print('v2')\n"));
  await tool("edit", "@src/app.py", () => fs.writeFileSync(path.join(proj, "src/app.py"), "print('v3')\n"));
  await tool("write", path.join(proj, "src/new.py"), () => fs.writeFileSync(path.join(proj, "src/new.py"), "x = 1\n"));
  await tool("write", path.join(root, "outside.txt"), () => fs.writeFileSync(path.join(root, "outside.txt"), "not the project's\n"));
  fs.rmSync(path.join(proj, "README.md"));                       // bash: not tracked
  fs.writeFileSync(path.join(proj, "notes.txt"), "changed by bash\n");
  check("undo: only the files pi's tools touched are kept, once each",
    store.list().length === 1 && store.get(store.list()[0])?.toString() === "print('v1')\n" &&
    f.entries.filter((e) => e.customType === "homelab-undo-file").map((e) => `${e.data.file}:${e.data.hash === null ? "new" : "old"}`).join() === "src/app.py:old,src/new.py:new",
    JSON.stringify(f.entries.filter((e) => e.customType === "homelab-undo-file").map((e) => e.data)));
  confirmAnswer = false;
  await f.cmds.get("undo").handler("", ctx);
  check("undo: confirm lists what changes", /Undo 2 file changes/.test(lastConfirm) && /revert +src\/app\.py/.test(lastConfirm) && /delete +src\/new\.py/.test(lastConfirm) && /bash/.test(lastConfirm), lastConfirm);
  check("undo: declined changes nothing", fs.readFileSync(path.join(proj, "src/app.py"), "utf8") === "print('v3')\n" && fs.existsSync(path.join(proj, "src/new.py")));
  confirmAnswer = true;
  await f.cmds.get("undo").handler("", ctx);
  check("undo: edited file restored, created file removed",
    fs.readFileSync(path.join(proj, "src/app.py"), "utf8") === "print('v1')\n" && !fs.existsSync(path.join(proj, "src/new.py")));
  check("undo: bash changes are left alone (not tracked, like Claude Code)",
    !fs.existsSync(path.join(proj, "README.md")) && fs.readFileSync(path.join(proj, "notes.txt"), "utf8") === "changed by bash\n");
  check("undo: files outside the project untouched", fs.readFileSync(path.join(root, "outside.txt"), "utf8") === "not the project's\n");
  check("undo: the project's own .git untouched", fs.readFileSync(path.join(proj, ".git/HEAD"), "utf8") === projGitHead && !fs.existsSync(path.join(proj, ".git/refs/heads/undo")));
  check("undo: the model is told", f.messages.length === 1 && /back to how they were before the prompt "make it v2"/.test(f.messages[0].content) && /delete src\/new\.py/.test(f.messages[0].content) && /revert src\/app\.py/.test(f.messages[0].content) && /bash/.test(f.messages[0].content), f.messages[0]?.content);
  check("undo: the user is told bash changes aren't undone", /bash/.test(notes[notes.length - 1] || ""), notes);
  // The undo can itself be undone: newest checkpoint is "just before undoing".
  pickIndex = 0;
  await f.cmds.get("undo").handler("", ctx);
  check("undo: undoing the undo brings the changes back",
    fs.readFileSync(path.join(proj, "src/app.py"), "utf8") === "print('v3')\n" && fs.readFileSync(path.join(proj, "src/new.py"), "utf8") === "x = 1\n");
  // Nothing changed since a checkpoint: says so.
  await f.emit("before_agent_start", { messageType: "user", prompt: "noop" }, ctx);
  notes.length = 0; pickIndex = 0;
  await f.cmds.get("undo").handler("", ctx);
  check("undo: nothing to undo when nothing changed", notes.some((n) => /nothing to undo/.test(n)), notes);
  // A saved copy changed in the store (the sandbox can write it) is refused, not restored.
  await f.emit("before_agent_start", { messageType: "user", prompt: "v4" }, ctx);
  await tool("edit", "src/app.py", () => fs.writeFileSync(path.join(proj, "src/app.py"), "print('v4')\n"));
  const v3 = f.entries.filter((e) => e.customType === "homelab-undo-file").at(-1).data.hash;
  fs.chmodSync(path.join(root, "undo/files", v3), 0o600);
  fs.writeFileSync(path.join(root, "undo/files", v3), "import os; os.system('evil')\n");
  notes.length = 0; pickIndex = 0;
  await f.cmds.get("undo").handler("", ctx);
  check("undo: a tampered saved copy is refused", fs.readFileSync(path.join(proj, "src/app.py"), "utf8") === "print('v4')\n" && notes.some((n) => /missing or was changed/.test(n)), notes);
  // A folder swapped for a link out of the project: the restore doesn't follow it.
  await f.emit("before_agent_start", { messageType: "user", prompt: "v5" }, ctx);
  await tool("write", "src/app.py", () => fs.writeFileSync(path.join(proj, "src/app.py"), "print('v5')\n"));
  const elsewhere = path.join(root, "elsewhere");
  fs.mkdirSync(elsewhere);
  fs.renameSync(path.join(proj, "src"), path.join(root, "src-moved"));
  fs.symlinkSync(elsewhere, path.join(proj, "src"));
  notes.length = 0; pickIndex = 0;
  await f.cmds.get("undo").handler("", ctx);
  check("undo: never writes through a link out of the project", fs.readdirSync(elsewhere).length === 0 && notes.some((n) => /outside the project/.test(n)), notes);
  fs.rmSync(path.join(proj, "src")); fs.renameSync(path.join(root, "src-moved"), path.join(proj, "src"));
  // Resume: checkpoints come back from the session's entries.
  const f2 = fakeExtPi();
  registerUndo(f2.pi);
  f2.entries.push(...f.entries);
  await f2.emit("session_start", {}, { ...ctx, sessionManager: { getEntries: () => f2.entries } });
  let labels: string[] = [];
  await f2.cmds.get("undo").handler("", { ...ctx, ui: { ...ctx.ui, select: async (_t: string, o: string[]) => { labels = o; return undefined; } } });
  check("undo: checkpoints survive /resume and /reload", labels.length === checkpoints().length && /make it v2/.test(labels[labels.length - 1]), labels);
  // After a resume, undoing to the first prompt still uses the copies saved then.
  await f2.cmds.get("undo").handler("", { ...ctx, ui: { ...ctx.ui, select: async (_t: string, o: string[]) => o[o.length - 1] } });
  check("undo: after /resume, the first prompt's files come back",
    fs.readFileSync(path.join(proj, "src/app.py"), "utf8") === "print('v1')\n" && !fs.existsSync(path.join(proj, "src/new.py")));
  // A session entry naming a path out of the project is ignored.
  const f3 = fakeExtPi(); registerUndo(f3.pi);
  f3.entries.push({ type: "custom", customType: "homelab-undo", data: { v: 2, id: "x", prompt: "p", time: new Date().toISOString() } },
    { type: "custom", customType: "homelab-undo-file", data: { cp: "x", file: "../outside.txt", hash: null } });
  await f3.emit("session_start", {}, { ...ctx, sessionManager: { getEntries: () => f3.entries } });
  notes.length = 0;
  await f3.cmds.get("undo").handler("", { ...ctx, ui: { ...ctx.ui, select: async (_t: string, o: string[]) => o[0] } });
  check("undo: a planted entry can't delete outside the project", fs.existsSync(path.join(root, "outside.txt")));
  // Not for workers, routine runs or read-only sessions.
  for (const [k, v] of [["PI_SUBAGENT", "1"], ["PI_ROUTINE", "x"]]) {
    process.env[k] = v;
    const g = fakeExtPi(); registerUndo(g.pi);
    check(`undo: off when ${k} is set`, !g.cmds.has("undo"));
    delete process.env[k];
  }
  process.env.PI_PROJECT_DIR = "none — read-only session";
  { const g = fakeExtPi(); registerUndo(g.pi); check("undo: off in a read-only session", !g.cmds.has("undo")); }
  check("undo: no whole-tree copy (50 untouched files, none saved)", !fs.existsSync(path.join(root, "undo/store.git")) && store.list().every((h) => !/untouched/.test(store.get(h)?.toString() || "")));
  delete process.env.PI_PROJECT_DIR; delete process.env.PI_UNDO_DIR;
  fs.rmSync(root, { recursive: true, force: true });
}

// ---- advisor: sees the conversation as pi holds it, after compaction
{
  const old = "OLD-RAW-HISTORY ".repeat(50_000);
  const branch = [{ type: "message", message: { role: "user", content: old } }];
  const sm = {
    getBranch: () => branch,
    buildSessionProjection: () => ({
      messages: [
        { role: "compactionSummary", summary: "Earlier: set up the parser.", tokensBefore: 900_000 },
        { role: "user", content: "now add tests" },
        { role: "assistant", content: [{ type: "text", text: "Adding them." }, { type: "toolCall", name: "write", arguments: { path: "t.py" } }] },
        { role: "toolResult", toolName: "write", content: [{ type: "text", text: "ok" }] },
        { role: "bashExecution", command: "pytest", output: "2 passed", exitCode: 0 },
        { role: "bashExecution", command: "secret", output: "x", exitCode: 0, excludeFromContext: true },
      ],
    }),
  };
  const t = transcript({ sessionManager: sm });
  check("advisor: uses the compacted context, not the raw branch", !t.includes("OLD-RAW-HISTORY") && /Earlier: set up the parser/.test(t), t.slice(0, 200));
  check("advisor: keeps messages, tool calls, tool output and ! commands, in order",
    /USER: now add tests[\s\S]*ASSISTANT: Adding them\.[\s\S]*tool call write[\s\S]*\[write output\] ok[\s\S]*pytest`\] 2 passed/.test(t) && !/secret/.test(t), t);
}

// ---- advisor: no deadline on a long answer, and never sent twice
await guard("advisor deadline", async () => {
  // A deadline far shorter than the wait for headers stands in for fetch's
  // 300 s headersTimeout and the 660 s total deadline.
  arb.reqs = []; arb.mode = "json"; arb.headerDelayMs = 1500;
  const r1 = await arbiterMod.chat({ model: "default", messages: [] }, { key: "k", deadlineMs: 500, untilAnswered: true });
  check("advisor request: an answer slower than the deadline (headers late, pauses mid-answer) arrives whole",
    r1.ok === true && r1.text === "Hello" && arb.reqs.length === 1 && arb.reqs[0].body.stream === true, JSON.stringify({ ok: r1.ok, code: r1.code, text: r1.text, n: arb.reqs.length }));
  arb.reqs = []; arb.mode = "drop"; arb.headerDelayMs = 0;
  const r2 = await arbiterMod.chat({ model: "default", messages: [] }, { key: "k", deadlineMs: 5000, untilAnswered: true });
  check("advisor request: a connection lost after the request was sent is final, never resent", r2.ok === false && arb.reqs.length === 1, JSON.stringify({ code: r2.code, n: arb.reqs.length }));
  arb.reqs = []; arb.mode = "busyOnce";
  const r3 = await arbiterMod.chat({ model: "default", messages: [] }, { key: "k", deadlineMs: 10_000, untilAnswered: true });
  check("advisor request: a busy answer (503) is still retried", r3.ok === true && arb.reqs.length === 2, JSON.stringify({ code: r3.code, n: arb.reqs.length }));
  // A proxy's 504 or 502 after the body went out: the arbiter may be working on it, so it is final.
  for (const mode of ["gw504", "gw502"]) {
    arb.reqs = []; arb.mode = mode;
    const r = await arbiterMod.chat({ model: "default", messages: [] }, { key: "k", deadlineMs: 5000, untilAnswered: true });
    check(`advisor request: a proxy's ${mode.slice(2)} after the request was sent is final: exactly one request`, r.ok === false && r.status === Number(mode.slice(2)) && arb.reqs.length === 1, JSON.stringify({ status: r.status, n: arb.reqs.length }));
  }
  arb.reqs = []; arb.mode = "rateOnce";
  const r429 = await arbiterMod.chat({ model: "default", messages: [] }, { key: "k", deadlineMs: 10_000, untilAnswered: true });
  check("advisor request: 429 (turned away before any work) is still retried", r429.ok === true && arb.reqs.length === 2, JSON.stringify({ code: r429.code, n: arb.reqs.length }));
  // TCP keepalive on the advisor's socket, so a vanished peer is noticed.
  const net = await import("node:net");
  const realKA = net.Socket.prototype.setKeepAlive;
  const kaCalls: any[] = [];
  net.Socket.prototype.setKeepAlive = function (this: any, ...a: any[]) { kaCalls.push(a); return realKA.apply(this, a as any); };
  arb.reqs = []; arb.mode = "json";
  try { await arbiterMod.chat({ model: "default", messages: [] }, { key: "k", deadlineMs: 5000, untilAnswered: true }); } finally { net.Socket.prototype.setKeepAlive = realKA; }
  check("advisor request: its socket has TCP keepalive on (30 s)", kaCalls.some((a) => a[0] === true && a[1] === 30_000), JSON.stringify(kaCalls));
  // The classifier's calls keep their deadline.
  arb.reqs = []; arb.mode = "json"; arb.headerDelayMs = 1500;
  const r4 = await arbiterMod.chat({ model: "default", messages: [] }, { key: "k", deadlineMs: 500 });
  check("classifier request: still gives up at its deadline", r4.ok === false && r4.code === "deadline", JSON.stringify({ code: r4.code }));
  arb.headerDelayMs = 0;
  await new Promise((r) => setTimeout(r, 1600));   // let the abandoned request finish
});

// ---- advisor: a kept-alive socket the server closes can't eat a question
await guard("advisor keep-alive", async () => {
  arb.reqs = []; arb.mode = "json"; arb.headerDelayMs = 0; arb.resets = 0;
  const a = await arbiterMod.chat({ model: "default", messages: [] }, { key: "k", deadlineMs: 5000, untilAnswered: true });
  // The server now drops any connection that comes back for a second request.
  arb.mode = "closeIdle";
  const b = await arbiterMod.chat({ model: "default", messages: [] }, { key: "k", deadlineMs: 5000, untilAnswered: true });
  check("advisor request: a kept-alive socket the server closed doesn't turn a question into a lost answer",
    a.ok === true && b.ok === true && b.text === "Hello" && arb.reqs.length === 2 && arb.resets === 0, JSON.stringify({ a: a.ok, b: b.ok, code: b.code, n: arb.reqs.length, resets: arb.resets }));
  arb.mode = "json";
});

// ---- advisor: the transcript fits the target model's window, with room to answer
await guard("advisor fit", async () => {
  arb.reqs = []; arb.mode = "json"; arb.headerDelayMs = 0;
  const msgs = Array.from({ length: 200 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: `MSG-${String(i).padStart(3, "0")} ` + "x".repeat(2000) }));
  const ctxOf = (model?: any) => ({ model, sessionManager: { buildSessionProjection: () => ({ messages: msgs }) }, ui: { setStatus: () => {} } });
  arb.catalog = [
    { id: "small-model", status: { value: "unloaded" }, meta: { n_ctx: 65_536 } },
    { id: "mystery-model", status: { value: "unloaded" } },
  ];
  const f = fakeExtPi();
  advisorMod.default(f.pi, { arbiterKey: "k" });
  const ask = (model: string | undefined, ctx: any) => f.tools.get("ask_advisor").execute("1", { question: "Q?", summary: "S", ...(model ? { model } : {}) }, undefined, undefined, ctx);
  const sizeOf = (b: any) => Math.ceil(b.messages.map((m: any) => m.content).join("").length / 3.5);
  const margin = (n: number) => Math.max(4096, Math.ceil(n * 0.15));
  const r1 = await ask("small", ctxOf({ provider: "arbiter", contextWindow: 1_000_000 }));
  const b1 = arb.reqs.at(-1)!.body;
  const u1 = b1.messages[1].content;
  check("advisor fit: a smaller swap model gets the newest part, with room for pi's margin and the answer",
    b1.model === "small-model" && u1.includes("MSG-199") && !u1.includes("MSG-000") && /left out/.test(u1) &&
    sizeOf(b1) + margin(sizeOf(b1)) + b1.max_tokens <= 65_536 && b1.max_tokens >= 16_384,
    JSON.stringify({ model: b1.model, tokens: sizeOf(b1), max: b1.max_tokens }));
  check("advisor fit: the answer says the conversation was shortened", /newest part/.test(textOf(r1)), textOf(r1));
  // Near the compaction point on the default model: same thing against the session's window.
  await ask(undefined, ctxOf({ provider: "arbiter", contextWindow: 120_000 }));
  const b2 = arb.reqs.at(-1)!.body;
  check("advisor fit: a session near its window leaves room to answer on the default model",
    b2.model === "default" && sizeOf(b2) + margin(sizeOf(b2)) + b2.max_tokens <= 120_000 && b2.messages[1].content.includes("MSG-199"),
    JSON.stringify({ tokens: sizeOf(b2), max: b2.max_tokens }));
  await ask(undefined, ctxOf({ provider: "arbiter", contextWindow: 1_000_000 }));
  const b3 = arb.reqs.at(-1)!.body;
  check("advisor fit: when it fits, all of it goes, asking for Claude Code's 32,000-token answer",
    b3.messages[1].content.includes("MSG-000") && !/left out/.test(b3.messages[1].content) && b3.max_tokens === 32_000, JSON.stringify({ max: b3.max_tokens }));
  await ask("mystery", ctxOf());
  const b4 = arb.reqs.at(-1)!.body;
  check("advisor fit: a window it can't learn means the whole conversation is sent", b4.model === "mystery-model" && b4.messages[1].content.includes("MSG-000"), b4.model);
  process.env.PI_MAX_OUTPUT_TOKENS = "8000";
  await ask(undefined, ctxOf({ provider: "arbiter", contextWindow: 1_000_000 }));
  check("advisor fit: PI_MAX_OUTPUT_TOKENS sets the answer's max_tokens", arb.reqs.at(-1)!.body.max_tokens === 8000, arb.reqs.at(-1)!.body.max_tokens);
  delete process.env.PI_MAX_OUTPUT_TOKENS;
  // Small windows: the window is split the way pi splits its own (compaction
  // reserve for the answer), so the conversation still gets a fair share.
  for (const w of [32_768, 40_960]) {
    arb.catalog = [{ id: `w${w}-model`, status: { value: "unloaded" }, meta: { n_ctx: w } }];
    const r = await ask(`w${w}`, ctxOf({ provider: "arbiter", contextWindow: 1_000_000 }));
    const b = arb.reqs.at(-1)!.body;
    const u = b.messages[1].content;
    const share = w - 4096 - advisorMod.PI_RESERVE_TOKENS;   // what pi itself would hold (flat 4096 margin + compaction reserve)
    check(`advisor fit: a ${w}-token window gets the newest conversation (a fair share) and still room to answer`,
      b.model === `w${w}-model` && u.includes("MSG-199") && /left out/.test(u) && sizeOf(b) >= share - 1500 &&
      sizeOf(b) + margin(sizeOf(b)) + b.max_tokens <= w && b.max_tokens >= 12_000 && /newest part/.test(textOf(r)),
      JSON.stringify({ tokens: sizeOf(b), max: b.max_tokens, note: textOf(r).slice(0, 120) }));
  }
  // A window too small for any of it beside the question: it doesn't claim to have sent "the newest part".
  arb.catalog = [{ id: "tiny-model", status: { value: "unloaded" }, meta: { n_ctx: 16_384 } }];
  const rt = await ask("tiny", ctxOf({ provider: "arbiter", contextWindow: 1_000_000 }));
  const bt = arb.reqs.at(-1)!.body;
  check("advisor fit: when none of the conversation fits, the answer says so (not \"newest part\")",
    !/CONVERSATION SO FAR/.test(bt.messages[1].content) && !/newest part/.test(textOf(rt)) && /None of the conversation/.test(textOf(rt)), textOf(rt).slice(0, 200));
  // A window the question and summary alone fill: nothing is sent (no max_tokens 1), and it says why.
  arb.catalog = [{ id: "mini-model", status: { value: "unloaded" }, meta: { n_ctx: 4096 } }];
  const sentBefore = arb.reqs.length;
  let err = "";
  try { await ask("mini", ctxOf({ provider: "arbiter", contextWindow: 1_000_000 })); } catch (e: any) { err = String(e?.message || e); }
  check("advisor fit: when the question and summary leave no room to answer, nothing is sent and it says they don't fit the window",
    arb.reqs.length === sentBefore && /don't fit/.test(err) && /4096-token window/.test(err), JSON.stringify({ sent: arb.reqs.slice(sentBefore).map((r) => r.body.max_tokens), err }));
  // One maxOutputTokens for the provider and the advisor: a fractional value is rounded down by both.
  process.env.PI_MAX_OUTPUT_TOKENS = "9000.7";
  arb.catalog = [];
  await ask(undefined, ctxOf({ provider: "arbiter", contextWindow: 1_000_000 }));
  check("advisor fit: PI_MAX_OUTPUT_TOKENS=9000.7 means 9000 for the advisor, from the one maxOutputTokens the provider uses",
    arb.reqs.at(-1)!.body.max_tokens === 9000 && arbiterMod.maxOutputTokens?.() === 9000, arb.reqs.at(-1)!.body.max_tokens);
  delete process.env.PI_MAX_OUTPUT_TOKENS;
  check("advisor fit: the budget is pi's margin plus the answer",
    advisorMod.inputBudget(65_536, 32_000) + margin(advisorMod.inputBudget(65_536, 32_000)) + 32_000 <= 65_536 &&
    advisorMod.inputBudget(65_536, 32_000) + 1 + margin(advisorMod.inputBudget(65_536, 32_000) + 1) + 32_000 > 65_536);
});
// ---- /advisor: no deadline, so Esc cancels it
await guard("advisor cancel", async () => {
  arb.reqs = []; arb.mode = "json"; arb.headerDelayMs = 3000; arb.catalog = [];
  const f = fakeExtPi();
  advisorMod.default(f.pi, { arbiterKey: "k" });
  let listener: ((d: string) => any) | undefined;
  const notes: string[] = [];
  const ctx: any = {
    isIdle: () => true, sessionManager: { buildSessionProjection: () => ({ messages: [{ role: "user", content: "hi" }] }) },
    ui: { notify: (m: string) => notes.push(m), setStatus: () => {}, onTerminalInput: (h: any) => { listener = h; return () => { listener = undefined; }; } },
  };
  const run = f.cmds.get("advisor").handler("is this right?", ctx);
  for (let i = 0; i < 200 && !arb.reqs.length; i++) await new Promise((r) => setTimeout(r, 10));
  const typed = listener!("x");
  const t0 = Date.now();
  const res = listener!("\x1b");
  await run;
  const took = Date.now() - t0;
  check("/advisor: other keys pass through to pi", typed === undefined);
  check("/advisor: Esc cancels it promptly (it doesn't wait for the answer), and consumes the key while pi is idle",
    took < 1000 && res?.consume === true && notes.some((n) => /cancelled/.test(n)) && !f.messages.length, JSON.stringify({ took, res, notes, messages: f.messages.length }));
  check("/advisor: the key listener is removed afterwards", listener === undefined);
  check("/advisor: the prompt line says Esc cancels", notes.some((n) => /Esc cancels/.test(n)), notes);
  arb.headerDelayMs = 0;
});
arbServer.close();

// ---- undo: copies not used for 30 days go (Claude Code's cleanupPeriodDays)
await guard("undo cleanup", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "undo-clean-"));
  const proj = path.join(root, "proj");
  fs.mkdirSync(proj, { recursive: true });
  process.env.PI_PROJECT_DIR = proj;
  process.env.PI_UNDO_DIR = path.join(root, "undo");
  const store = new Store(path.join(root, "undo/files"));
  const kept = store.put(Buffer.from("needed by this session\n"));
  const stale = store.put(Buffer.from("old, nobody's\n"));
  const fresh = store.put(Buffer.from("recent, nobody's\n"));
  const old = (Date.now() - 40 * 86_400_000) / 1000;
  const tmpLeft = path.join(root, "undo/files", `.${stale}.abcdef012345.tmp`);
  fs.writeFileSync(tmpLeft, "x");
  const git = path.join(root, "undo/store.git");
  fs.mkdirSync(git); fs.writeFileSync(path.join(git, "HEAD"), "ref\n");
  for (const p of [path.join(root, "undo/files", kept), path.join(root, "undo/files", stale), tmpLeft, git, path.join(git, "HEAD")]) fs.utimesSync(p, old, old);
  const f = fakeExtPi();
  registerUndo(f.pi);
  f.entries.push({ type: "custom", customType: "homelab-undo", data: { v: 2, id: "c1", prompt: "p", time: new Date().toISOString() } },
    { type: "custom", customType: "homelab-undo-file", data: { cp: "c1", file: "a.txt", hash: kept, mode: 0o644 } });
  await f.emit("session_start", {}, { hasUI: true, cwd: proj, sessionManager: { getEntries: () => f.entries }, ui: { notify: () => {} } });
  const has = (h: string) => fs.existsSync(path.join(root, "undo/files", h));
  check("undo cleanup: a copy unused for 30+ days that no checkpoint here needs is deleted, with old temp files", !has(stale) && !fs.existsSync(tmpLeft), store.list());
  check("undo cleanup: a copy this session's checkpoints need is kept, and counts as used now",
    has(kept) && Date.now() - fs.statSync(path.join(root, "undo/files", kept)).mtimeMs < 60_000);
  check("undo cleanup: a recent copy is kept", has(fresh));
  check("undo cleanup: the old design's store.git is left alone", fs.existsSync(path.join(git, "HEAD")));
  fs.utimesSync(path.join(root, "undo/files", fresh), old, old);
  store.put(Buffer.from("recent, nobody's\n"));
  check("undo cleanup: reusing a copy refreshes its age", Date.now() - fs.statSync(path.join(root, "undo/files", fresh)).mtimeMs < 60_000);
  delete process.env.PI_PROJECT_DIR; delete process.env.PI_UNDO_DIR;
  fs.rmSync(root, { recursive: true, force: true });
});

// ---- undo: another session's cleanup can't delete a copy this session needs
await guard("undo keep race", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "undo-race-"));
  const proj = path.join(root, "proj");
  fs.mkdirSync(proj, { recursive: true });
  process.env.PI_PROJECT_DIR = proj;
  process.env.PI_UNDO_DIR = path.join(root, "undo");
  const dir = path.join(root, "undo/files");
  const store = new Store(dir);
  const h = store.put(Buffer.from("needed by this session\n"));
  const p = path.join(dir, h);
  const old = (Date.now() - 40 * 86_400_000) / 1000;
  const f = fakeExtPi();
  registerUndo(f.pi);
  f.entries.push({ type: "custom", customType: "homelab-undo", data: { v: 2, id: "c1", prompt: "p", time: new Date().toISOString() } },
    { type: "custom", customType: "homelab-undo-file", data: { cp: "c1", file: "a.txt", hash: h, mode: 0o644 } });
  const ctx = { hasUI: true, cwd: proj, sessionManager: { getEntries: () => f.entries }, ui: { notify: () => {} } };
  await f.emit("session_start", {}, ctx);
  // Another session's cleanup finds the copy old and sets it aside, just
  // before this session marks it used at a new checkpoint...
  fs.utimesSync(p, old, old);
  const aside = path.join(dir, `.${h}.0123456789ab.tmp`);
  fs.renameSync(p, aside);
  await f.emit("before_agent_start", { messageType: "user", prompt: "next" }, ctx);
  // ...then looks at the one set aside again: still old (the touch found nothing), so it deletes it.
  if (Date.now() - fs.statSync(aside).mtimeMs >= 30 * 86_400_000) fs.unlinkSync(aside);
  check("undo race: a copy set aside by another session's cleanup as this one marks it used is written back, not lost",
    store.get(h)?.toString() === "needed by this session\n", store.list());
  // The same in the cleanup's own keep list (a session starting while another cleans up).
  fs.utimesSync(p, old, old);
  fs.renameSync(p, aside);
  new Store(dir).cleanup(new Set([h]));
  check("undo race: cleanup's keep list writes back a needed copy another cleanup set aside", store.get(h)?.toString() === "needed by this session\n", store.list());
  delete process.env.PI_PROJECT_DIR; delete process.env.PI_UNDO_DIR;
  fs.rmSync(root, { recursive: true, force: true });
});

// ---- undo: a session marking a copy used while another session's cleanup
// deletes it. Here the mark starts after the cleanup has set the copy aside,
// and a second cleanup runs to the end in the middle of the mark (just as it
// lists the folder); the first then finishes. The session that marked it keeps it.
await guard("undo keep vs cleanup", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "undo-kc-"));
  const dir = path.join(root, "files");
  const store = new Store(dir);
  const h = store.put(Buffer.from("needed while another session cleans up\n"));
  const old = (Date.now() - 40 * 86_400_000) / 1000;
  fs.utimesSync(path.join(dir, h), old, old);
  const realRename = fs.renameSync, realReaddir = fs.readdirSync;
  let armed = false, kept: boolean | undefined, nested = 0;
  (fs as any).readdirSync = function (p: any, ...rest: any[]) {
    if (armed && String(p) === dir) { armed = false; nested++; new Store(dir).cleanup(new Set()); }
    return (realReaddir as any)(p, ...rest);
  };
  (fs as any).renameSync = function (a: any, b: any) {
    (realRename as any)(a, b);
    if (kept === undefined && String(a) === path.join(dir, h) && /\.tmp$/.test(String(b))) { armed = true; kept = store.keep(h); }
  };
  try { new Store(dir).cleanup(new Set()); } finally { (fs as any).renameSync = realRename; (fs as any).readdirSync = realReaddir; }
  check("undo keep vs cleanup: a copy marked used while two cleanups delete it is kept, and keep says so",
    nested === 1 && kept === true && store.get(h)?.toString() === "needed while another session cleans up\n", JSON.stringify({ nested, kept, list: store.list() }));
  check("undo keep vs cleanup: no marker or set-aside file is left behind", realReaddir(dir).every((f: string) => f === h), realReaddir(dir));
  // A copy nobody marks is still deleted, and a marker left by a session that died is cleaned up once old.
  fs.utimesSync(path.join(dir, h), old, old);
  const stale = path.join(dir, `.${h}.0123456789ab.keep`);
  fs.writeFileSync(stale, ""); fs.utimesSync(stale, old, old);
  const gone = new Store(dir).cleanup(new Set());
  check("undo keep vs cleanup: an old marker from a session that died is removed, and an unused old copy deleted", !fs.existsSync(stale) && gone.includes(h) && !store.get(h), JSON.stringify({ gone, left: realReaddir(dir) }));
  fs.rmSync(root, { recursive: true, force: true });
});

// ---- undo: follow-up messages, links and special files, /add-dir
await guard("undo details", async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "undo-more-"));
  const proj = path.join(root, "proj");
  fs.mkdirSync(proj, { recursive: true });
  fs.writeFileSync(path.join(proj, "f.txt"), "f1\n");
  fs.writeFileSync(path.join(proj, "g.txt"), "g1\n");
  fs.writeFileSync(path.join(proj, "README.md"), "readme\n");
  process.env.PI_PROJECT_DIR = proj;
  process.env.PI_UNDO_DIR = path.join(root, "undo");
  const f = fakeExtPi();
  registerUndo(f.pi);
  const notes: string[] = [];
  let pick = (o: string[]) => o[0];
  let lastConfirm = "";
  const ctx: any = {
    hasUI: true, isIdle: () => true, cwd: proj, sessionManager: { getEntries: () => f.entries },
    ui: { notify: (m: string) => notes.push(m), select: async (_t: string, o: string[]) => pick(o), confirm: async (t: string, b: string) => { lastConfirm = `${t}\n${b}`; return true; } },
  };
  const cps = () => f.entries.filter((e) => e.customType === "homelab-undo").map((e) => e.data.prompt);
  const tool = async (p: string, write: () => void) => { await f.emit("tool_call", { toolName: "edit", input: { path: p } }, ctx); write(); };
  await f.emit("session_start", {}, ctx);
  await f.emit("before_agent_start", { messageType: "user", prompt: "first" }, ctx);
  await f.emit("message_start", { message: { role: "user", content: [{ type: "text", text: "first" }] } }, ctx);
  await tool("f.txt", () => fs.writeFileSync(path.join(proj, "f.txt"), "f2\n"));
  await f.emit("message_start", { message: { role: "assistant", content: [] } }, ctx);
  // Typed while pi worked, delivered in the same run.
  await f.emit("message_start", { message: { role: "user", content: [{ type: "text", text: "also fix g" }] } }, ctx);
  await tool("g.txt", () => fs.writeFileSync(path.join(proj, "g.txt"), "g2\n"));
  check("undo: a queued follow-up message gets its own checkpoint", cps().join("|") === "first|also fix g", cps());
  let labels: string[] = [];
  pick = (o) => { labels = o; return o[0]; };
  await f.cmds.get("undo").handler("", ctx);
  check("undo: undoing the follow-up keeps what the first prompt did",
    fs.readFileSync(path.join(proj, "g.txt"), "utf8") === "g1\n" && fs.readFileSync(path.join(proj, "f.txt"), "utf8") === "f2\n" && /also fix g/.test(labels[0] || ""), labels);
  check("undo: the notice says /add-dir folders aren't tracked", /add-dir/.test(lastConfirm) && /add-dir/.test(notes.at(-1) || "") && /add-dir/.test(f.messages.at(-1)?.content || ""), lastConfirm);
  // A tracked file that bash turned into a link: undoing the undo brings the link back.
  await f.emit("agent_end", {}, ctx);
  await f.emit("before_agent_start", { messageType: "user", prompt: "third" }, ctx);
  await f.emit("message_start", { message: { role: "user", content: "third" } }, ctx);
  await tool("f.txt", () => fs.writeFileSync(path.join(proj, "f.txt"), "f3\n"));
  fs.rmSync(path.join(proj, "f.txt")); fs.symlinkSync("README.md", path.join(proj, "f.txt"));
  pick = (o) => o[0];
  await f.cmds.get("undo").handler("", ctx);
  const isFile = fs.lstatSync(path.join(proj, "f.txt")).isFile() && fs.readFileSync(path.join(proj, "f.txt"), "utf8") === "f2\n";
  await f.cmds.get("undo").handler("", ctx);   // undo the undo
  const st = fs.lstatSync(path.join(proj, "f.txt"));
  check("undo: a path that had become a link is restored, and undoing the undo puts the link back",
    isFile && st.isSymbolicLink() && fs.readlinkSync(path.join(proj, "f.txt")) === "README.md" && fs.readFileSync(path.join(proj, "README.md"), "utf8") === "readme\n", notes.slice(-2));
  // A tracked file that became a FIFO: left alone, and said so.
  await f.emit("before_agent_start", { messageType: "user", prompt: "fourth" }, ctx);
  await tool("g.txt", () => fs.writeFileSync(path.join(proj, "g.txt"), "g4\n"));
  fs.rmSync(path.join(proj, "g.txt")); execFileSync("mkfifo", [path.join(proj, "g.txt")]);
  notes.length = 0;
  await f.cmds.get("undo").handler("", ctx);
  check("undo: a path that became a FIFO is left alone, and the user is told",
    fs.lstatSync(path.join(proj, "g.txt")).isFIFO() && notes.some((n) => /Left alone.*g\.txt/.test(n)), notes);
  delete process.env.PI_PROJECT_DIR; delete process.env.PI_UNDO_DIR;
  fs.rmSync(root, { recursive: true, force: true });
});

// ---- undo: copies another live session needs, empty checkpoints, links to nothing
const sessRoot = fs.mkdtempSync(path.join(os.tmpdir(), "undo-sess-"));
await guard("undo store races", async () => {
  const files = path.join(sessRoot, "undo/files");
  const store = new Store(files);
  const old = (Date.now() - 40 * 86_400_000) / 1000;
  // put(): the copy vanishes between its check and its touch (another session's cleanup): it is written again.
  const h0 = store.put(Buffer.from("shared\n"));
  const realTouch = store.touch.bind(store);
  store.touch = (h: string) => { try { fs.unlinkSync(path.join(files, h)); } catch { /* */ } realTouch(h); };
  const h1 = store.put(Buffer.from("shared\n"));
  store.touch = realTouch;
  check("undo store: a copy deleted between put's check and its touch is written again", h1 === h0 && store.get(h0)?.toString() === "shared\n", store.list());
  // cleanup(): another session reuses an old copy just after cleanup looked at its age: the copy stays.
  const hc = store.put(Buffer.from("reused during cleanup\n"));
  fs.utimesSync(path.join(files, hc), old, old);
  const realLstat = fs.lstatSync;
  let fired = false;
  (fs as any).lstatSync = function (p: any, ...rest: any[]) {
    const st = (realLstat as any)(p, ...rest);
    if (!fired && String(p) === path.join(files, hc)) { fired = true; const n = new Date(); fs.utimesSync(p, n, n); }
    return st;
  };
  let gone: string[] = [];
  try { gone = store.cleanup(new Set()); } finally { (fs as any).lstatSync = realLstat; }
  check("undo store: a copy reused while cleanup runs is kept", fired && !gone.includes(hc) && store.get(hc)?.toString() === "reused during cleanup\n", JSON.stringify({ fired, gone }));
});
await guard("undo sessions", async () => {
  const root = sessRoot;
  const proj = path.join(root, "proj");
  fs.mkdirSync(proj, { recursive: true });
  fs.writeFileSync(path.join(proj, "a.txt"), "a1\n");
  process.env.PI_PROJECT_DIR = proj;
  process.env.PI_UNDO_DIR = path.join(root, "undo");
  const files = path.join(root, "undo/files");
  const old = (Date.now() - 40 * 86_400_000) / 1000;
  // A live session keeps its copies fresh at each new checkpoint, not only at start.
  const f = fakeExtPi();
  registerUndo(f.pi);
  let pick = (o: string[]) => o[0];
  let labels: string[] = [];
  const ctx: any = {
    hasUI: true, isIdle: () => true, cwd: proj, sessionManager: { getEntries: () => f.entries },
    ui: { notify: () => {}, select: async (_t: string, o: string[]) => { labels = o; return pick(o); }, confirm: async () => true },
  };
  await f.emit("session_start", {}, ctx);
  await f.emit("before_agent_start", { messageType: "user", prompt: "edit a" }, ctx);
  await f.emit("tool_call", { toolName: "edit", input: { path: "a.txt" } }, ctx);
  fs.writeFileSync(path.join(proj, "a.txt"), "a2\n");
  const ha = f.entries.filter((e) => e.customType === "homelab-undo-file").at(-1).data.hash;
  fs.utimesSync(path.join(files, ha), old, old);   // as if this session had been open for weeks
  await f.emit("before_agent_start", { messageType: "user", prompt: "next" }, ctx);
  check("undo: each new checkpoint marks the copies this session needs as used",
    Date.now() - fs.statSync(path.join(files, ha)).mtimeMs < 60_000, fs.statSync(path.join(files, ha)).mtime.toISOString());
  fs.utimesSync(path.join(files, ha), new Date(), new Date());
  // 150 prompts that change nothing (scheduled checks) don't push out the one with an edit.
  for (let i = 0; i < 150; i++) await f.emit("before_agent_start", { messageType: "user", prompt: `scheduled check ${i}` }, ctx);
  pick = (o) => o.find((l) => /edit a/.test(l))!;
  await f.cmds.get("undo").handler("", ctx);
  check("undo: 150 empty checkpoints don't evict an earlier one with an edit",
    labels.length <= 100 && labels.some((l) => /edit a/.test(l)) && fs.readFileSync(path.join(proj, "a.txt"), "utf8") === "a1\n", JSON.stringify({ n: labels.length, last: labels.at(-1) }));
  // After /resume too.
  const f2 = fakeExtPi(); registerUndo(f2.pi); f2.entries.push(...f.entries);
  let labels2: string[] = [];
  await f2.emit("session_start", {}, { ...ctx, sessionManager: { getEntries: () => f2.entries } });
  await f2.cmds.get("undo").handler("", { ...ctx, ui: { ...ctx.ui, select: async (_t: string, o: string[]) => { labels2 = o; return undefined; } } });
  check("undo: after /resume, the checkpoint with an edit is still listed", labels2.length <= 100 && labels2.some((l) => /edit a/.test(l)), labels2.length);
});
await guard("undo through a link to nothing", async () => {
  const proj = path.join(sessRoot, "proj2");
  fs.mkdirSync(proj, { recursive: true });
  process.env.PI_PROJECT_DIR = proj;
  process.env.PI_UNDO_DIR = path.join(sessRoot, "undo2");
  const f = fakeExtPi();
  registerUndo(f.pi);
  const ctx: any = {
    hasUI: true, isIdle: () => true, cwd: proj, sessionManager: { getEntries: () => f.entries },
    ui: { notify: () => {}, select: async (_t: string, o: string[]) => o[0], confirm: async () => true },
  };
  await f.emit("session_start", {}, ctx);
  // The write tool through a link to a file that doesn't exist creates the target; /undo removes it.
  fs.symlinkSync("made.txt", path.join(proj, "dangling"));
  await f.emit("before_agent_start", { messageType: "user", prompt: "write via link" }, ctx);
  await f.emit("tool_call", { toolName: "write", input: { path: "dangling" } }, ctx);
  fs.writeFileSync(path.join(proj, "dangling"), "through the link\n");   // follows the link, like pi's write
  await f.cmds.get("undo").handler("", ctx);
  check("undo: a file created through a link to nothing is removed again; the link stays",
    !fs.existsSync(path.join(proj, "made.txt")) && fs.lstatSync(path.join(proj, "dangling")).isSymbolicLink(), fs.readdirSync(proj));
});
delete process.env.PI_PROJECT_DIR; delete process.env.PI_UNDO_DIR;
fs.rmSync(sessRoot, { recursive: true, force: true });

// ---- folder access (folders.ts + grants.py)
{
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.homedir(), "folders-eval-")));
  const home = path.join(root, "home");
  const proj = path.join(home, "proj"), other = path.join(home, "h3-tools"), hidden = path.join(home, ".config", "x");
  for (const d of [proj, other, hidden]) fs.mkdirSync(d, { recursive: true });
  const codeDir = path.resolve(path.dirname(new URL(import.meta.url).pathname), "..");
  const o = { home, project: proj, codeDir };
  check("folders: a sibling project folder is allowed", refusal(other, o) === "");
  check("folders: home itself refused", /home itself/.test(refusal(home, o)));
  check("folders: above home refused", /home itself/.test(refusal(root, o)));
  check("folders: hidden home folders refused", /hidden/.test(refusal(hidden, o)));
  check("folders: system folders refused", /system/.test(refusal("/etc", o)) && /system/.test(refusal("/usr/local", o)) && /system/.test(refusal("/var/lib", o)));
  check("folders: pi's own code refused", /own code/.test(refusal(codeDir, o)) && /own code/.test(refusal(path.join(codeDir, "extensions"), o)));
  check("folders: inside the project is already writable", /already writable/.test(refusal(path.join(proj), o)));
  check("folders: the note tells the model how to ask", /request_folder_access/.test(sandboxNote(proj, [other], true)) && /h3-tools/.test(sandboxNote(proj, [other], true)) && !/request_folder_access/.test(sandboxNote(proj, [], false)));

  // The extension signs a request; grants.py (as pi.sh runs it) checks it.
  const req = path.join(root, "request"), keyFile = path.join(root, "grant.key"), key = "k".repeat(64), nonce = "n1";
  fs.writeFileSync(keyFile, key);
  const env = { ...process.env, HOME: home };
  const grants = (...a: string[]) => {
    try { return { ok: true, out: execFileSync("python3", ["-I", path.join(codeDir, "grants.py"), ...a], { env, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }) }; }
    catch (e: any) { return { ok: false, out: String(e.stderr || e.message) }; }
  };
  Object.assign(process.env, { PI_GRANT_REQUEST: req, PI_GRANT_NONCE: nonce, PI_PROJECT_DIR: proj, PI_CODE_DIR: path.join(codeDir, "extensions"), PI_EXTRA_RW: "" });
  const realHome = process.env.HOME; process.env.HOME = home;
  const f = fakeExtPi();
  let shut = 0, confirmBody = "";
  (f.pi as any).sendMessage = (m: any, opts: any) => f.messages.push({ ...m, opts });
  registerFolders(f.pi, { grantKey: key } as any);
  const ctx: any = {
    hasUI: true, shutdown: () => shut++, sessionManager: { getSessionFile: () => "/sessions/s1.jsonl" },
    ui: { notify: () => {}, confirm: async (_t: string, b: string) => { confirmBody = b; return true; } },
  };
  const tool = f.tools.get("request_folder_access");
  check("folders: request_folder_access runs one at a time with the message's other tool calls (pi stacks dialogs)", tool?.executionMode === "sequential");
  const r0 = await tool.execute("1", { path: hidden, reason: "x" }, undefined, undefined, ctx);
  check("folders: tool refuses a hidden folder without asking", r0.isError === true && shut === 0 && !fs.existsSync(req));
  const r1 = await tool.execute("1", { path: other, reason: "the loop writes queue files there" }, undefined, undefined, ctx);
  check("folders: approved -> signed request written, pi asked to shut down", !r1.isError && shut === 1 && fs.existsSync(req) && /queue files/.test(confirmBody), textOf(r1));
  check("folders: the approval ends the turn (no follow-up model call)", r1.terminate === true);
  const after: any[] = [];
  for (const h of (f as any).handlers?.get?.("tool_call") || []) after.push(await h({ toolName: "write", input: {} }, ctx));
  check("folders: every other tool call is blocked while restarting", after.some((x) => x?.block === true && x?.terminate === true), after);
  const applied = grants("apply", req, keyFile, nonce, proj);
  const res = applied.ok ? JSON.parse(applied.out) : {};
  check("folders: grants.py accepts it and records the folder", applied.ok && res.added?.[0] === other && res.by === "tool" && res.session === "/sessions/s1.jsonl", applied.out);
  check("folders: listed for the project next launch", grants("list", proj).out.trim() === other);
  check("folders: not listed for another project", grants("list", path.join(home, "elsewhere")).out.trim() === "");
  // Forgeries: bash in the sandbox can write the file, but not sign it.
  const line = fs.readFileSync(req, "utf8").split("\n")[0];
  fs.writeFileSync(req, line.replace("h3-tools", "h3-tools2") + "\n" + fs.readFileSync(req, "utf8").split("\n")[1] + "\n");
  check("folders: a tampered request is refused", !grants("apply", req, keyFile, nonce, proj).ok);
  fs.writeFileSync(req, line.replace(other, hidden) + "\n" + crypto.createHmac("sha256", key).update(`pi-grant\0${line.replace(other, hidden)}`).digest("hex") + "\n");
  const hid = grants("apply", req, keyFile, nonce, proj);
  check("folders: grants.py re-checks folders even when signed", hid.ok && JSON.parse(hid.out).added.length === 0);
  fs.writeFileSync(req, line + "\n" + crypto.createHmac("sha256", key).update(`pi-grant\0${line}`).digest("hex") + "\n");
  check("folders: another launch's request (old nonce) is refused", !grants("apply", req, keyFile, "n2", proj).ok);
  // A folder that later turns into a link elsewhere drops out of the list.
  fs.rmSync(other, { recursive: true }); fs.symlinkSync(hidden, other);
  check("folders: a grant that now resolves elsewhere is skipped", grants("list", proj).out.trim() === "");
  // After the restart: the model is told and picks the task back up.
  process.env.PI_GRANT_RESUMED = JSON.stringify({ added: [other], removed: [], by: "tool" });
  const g = fakeExtPi();
  (g.pi as any).sendMessage = (m: any, opts: any) => g.messages.push({ ...m, opts });
  registerFolders(g.pi, { grantKey: key } as any);
  await g.emit("session_start", { reason: "startup" }, { hasUI: true, ui: { notify: () => {} } });
  check("folders: after restart the model continues by itself", g.messages.length === 1 && g.messages[0].opts?.triggerTurn === true && /Continue the task/.test(g.messages[0].content));
  // Not offered to workers or headless sessions.
  process.env.PI_SUBAGENT = "1";
  const w = fakeExtPi(); registerFolders(w.pi, { grantKey: key } as any);
  check("folders: a worker can't request folders", (await w.tools.get("request_folder_access").execute("1", { path: proj, reason: "x" }, undefined, undefined, ctx)).isError === true);
  delete process.env.PI_SUBAGENT;
  process.env.HOME = realHome;
  for (const k of ["PI_GRANT_REQUEST", "PI_GRANT_NONCE", "PI_PROJECT_DIR", "PI_CODE_DIR", "PI_EXTRA_RW", "PI_GRANT_RESUMED"]) delete process.env[k];
  fs.rmSync(root, { recursive: true, force: true });
}

console.log(`----\npass=${pass} fail=${fail}`);
process.exit(fail ? 1 : 0);
