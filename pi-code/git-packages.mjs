#!/usr/bin/env node
// Git-pinned pi packages (git-packages.json): naming, checks, the Claude-plugin
// adapter, and the settings.json entries. Plain ESM with no dependencies, so
// install.sh runs it with the system node and the extensions import it too
// (one copy of the naming rules).
//
//   node git-packages.mjs pins                  name<TAB>repo<TAB>tag<TAB>commit per pin (validated)
//   node git-packages.mjs adapter <name>        (re)generate <checkout>.pi for a claude-plugin-adapter pin
//   node git-packages.mjs merge-settings <file> put the installed pins into a pi settings.json
//
// PI_GIT_ROOT overrides ~/.local/share/pi-git (tests).

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const PINS_FILE = path.join(HERE, "git-packages.json");

export function gitRoot(env = process.env) {
  return env.PI_GIT_ROOT || path.join(os.homedir(), ".local", "share", "pi-git");
}

// Everything below ends up in shell commands and paths, so it is validated strictly.
const NAME = /^[a-z0-9][a-z0-9-]{0,40}$/;
const REPO = /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const TAG = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,80}$/;
const COMMIT = /^[0-9a-f]{40}$/;
const LOADS = new Set(["pi", "claude-plugin-skills", "claude-plugin-adapter"]);
// pi skill names: lowercase, digits, single hyphens, at most 64.
const SKILL_NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/;

export function readPins(file = PINS_FILE) {
  const j = JSON.parse(fs.readFileSync(file, "utf8"));
  const pins = Array.isArray(j?.packages) ? j.packages : [];
  const seen = new Set();
  for (const p of pins) {
    const bad =
      !NAME.test(p?.name ?? "") ? "name" : !REPO.test(p?.repo ?? "") ? "repo" : !TAG.test(p?.tag ?? "") ? "tag"
      : !COMMIT.test(p?.commit ?? "") ? "commit" : !LOADS.has(p?.load) ? "load"
      : p.load === "claude-plugin-adapter" && !NAME.test(p?.prefix ?? "") ? "prefix" : seen.has(p.name) ? "duplicate name" : "";
    if (bad) throw new Error(`git-packages.json: bad ${bad} in ${JSON.stringify(p?.name ?? p)}`);
    seen.add(p.name);
  }
  return pins;
}

export function checkoutDir(pin, root = gitRoot()) {
  return path.join(root, `${pin.name}@${pin.tag}-${pin.commit.slice(0, 12)}`);
}
export function adapterDir(pin, root = gitRoot()) {
  return `${checkoutDir(pin, root)}.pi`;
}

/** The checkout holds exactly the pinned commit (install.sh fetched and verified it). */
export function isInstalled(pin, root = gitRoot()) {
  try {
    return fs.readFileSync(path.join(checkoutDir(pin, root), ".git", "HEAD"), "utf8").trim() === pin.commit;
  } catch {
    return false;
  }
}

// --- SKILL.md / agent frontmatter (the simple key: value subset these repos use) ----------
export function splitFrontmatter(text) {
  const t = text.replace(/\r\n/g, "\n");
  const m = t.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!m) return { fields: {}, body: t };
  const fields = {};
  for (const line of m[1].split("\n")) {
    const f = line.match(/^([A-Za-z][\w-]*):\s*(.*)$/);
    if (!f) continue;
    let v = f[2].trim();
    if ((v.startsWith("'") && v.endsWith("'")) || (v.startsWith('"') && v.endsWith('"'))) {
      v = v.startsWith("'") ? v.slice(1, -1).replace(/''/g, "'") : JSON.parse(v);
    }
    fields[f[1]] = v;
  }
  return { fields, body: m[2] };
}

function skillNameOf(skillMd) {
  try {
    return splitFrontmatter(fs.readFileSync(skillMd, "utf8")).fields.name || path.basename(path.dirname(skillMd));
  } catch {
    return "";
  }
}

/** Skill dirs directly under `dir` (each with SKILL.md), by name. */
function skillsIn(dir) {
  const out = [];
  let entries = [];
  try { entries = fs.readdirSync(dir); } catch { return out; }
  for (const e of entries.sort()) {
    const md = path.join(dir, e, "SKILL.md");
    if (fs.existsSync(md)) out.push({ dir: path.join(dir, e), name: skillNameOf(md) });
  }
  return out;
}

function pluginManifest(checkout) {
  try {
    return JSON.parse(fs.readFileSync(path.join(checkout, ".claude-plugin", "plugin.json"), "utf8"));
  } catch {
    return {};
  }
}

/** A Claude plugin's skill directories: plugin.json `skills`, else skills/<x>/SKILL.md. */
function pluginSkillDirs(checkout) {
  const m = pluginManifest(checkout);
  if (Array.isArray(m.skills)) {
    return m.skills
      .map((s) => path.resolve(checkout, s))
      .filter((d) => d.startsWith(checkout + path.sep) && fs.existsSync(path.join(d, "SKILL.md")));
  }
  return skillsIn(path.join(checkout, "skills")).map((s) => s.dir);
}

function pluginAgentFiles(checkout) {
  const m = pluginManifest(checkout);
  const dir = path.join(checkout, "agents");
  const list = Array.isArray(m.agents)
    ? m.agents.map((a) => path.resolve(checkout, a))
    : (fs.existsSync(dir) ? fs.readdirSync(dir).sort().filter((f) => f.endsWith(".md")).map((f) => path.join(dir, f)) : []);
  return list.filter((f) => f.startsWith(checkout + path.sep) && fs.statSync(f).isFile());
}

// --- The Claude-plugin adapter --------------------------------------------------------------
// pi can't load a Claude plugin as it is: skill names may not contain ":"
// (/prflow:implement), the skills spell their directory as ${CLAUDE_SKILL_DIR},
// and its agents are Claude Code agents. The adapter is generated from the
// pinned checkout, never edited by hand, and regenerated when this file or
// the pin changes:
//   <checkout>.pi/skills/<prefix>-<skill>/SKILL.md  the skill, renamed, with its directory filled in
//   <checkout>.pi/skills/<prefix>-<skill>/<other>   links to the skill's own files (phases/, references/ ...)
//   <checkout>.pi/agents/<prefix>-<agent>.md        a pi-subagents agent (alias <prefix>:<agent>)

const ADAPTER_VERSION = (() => {
  try { return crypto.createHash("sha256").update(fs.readFileSync(fileURLToPath(import.meta.url))).digest("hex").slice(0, 16); }
  catch { return "unknown"; }
})();

// Claude Code tool names -> the pi tools an agent's `tools` allowlist gets
// (names as pi-subagents and pi-web-access register them). pi-subagents
// treats the list as strict: a tool whose provider isn't loaded in the child
// fails the launch. Foreground children never load the parent's packages, so
// only these exist there: pi's builtins, `subagent` (pi-subagents' own child
// runtime), `fetch_content` (pi-web-access, loaded in every child by the
// install.sh settings) and `web_search` (ours, from child-guard.ts, when a
// Brave key is set). rpiv-todo and rpiv-ask-user-question don't load in
// children, so TodoWrite and AskUserQuestion map to nothing for an agent
// (the agent note says what to do instead).
const TOOL_MAP = {
  Read: ["read"], Grep: ["grep"], Glob: ["find", "ls"], LS: ["ls"], Bash: ["bash"], Write: ["write"], Edit: ["edit"],
  MultiEdit: ["edit"], Agent: ["subagent"], Task: ["subagent"], SendMessage: ["subagent"], Skill: ["read"],
  TodoWrite: [], WebFetch: ["fetch_content"], WebSearch: ["web_search"], AskUserQuestion: [],
};

function toolMappingNote(pin, ad, forAgent = false) {
  const p = pin.prefix;
  return [
    `- Commands: \`/${p}:<skill> args\` is \`/skill:${p}-<skill> args\` here. "Invoke the Skill tool with \`${p}:<skill>\`" means: read \`${ad}/skills/${p}-<skill>/SKILL.md\` and follow it.`,
    `- Agents: the Agent tool with \`subagent_type: ${p}:<agent>\` is the \`subagent\` tool with agent \`${p}-<agent>\` (alias \`${p}:<agent>\`; definitions in \`${ad}/agents/\`). \`run_in_background: true\` agents: start them together in one parallel \`subagent\` call. \`SendMessage\` to a running agent: resume or steer that run if the subagent tool can, otherwise start a fresh one whose brief carries the earlier result. If the subagent tool takes no agent name, give the worker the agent file's body as its instructions, followed by the brief. With no subagent tool at all, do the agent's job yourself in this session.`,
    forAgent
      ? `- Tools: Read/Grep/Glob/Bash/Edit/Write are \`read\`/\`grep\`/\`find\`/\`bash\`/\`edit\`/\`write\`; WebFetch/WebSearch are \`fetch_content\`/\`web_search\`. A subagent has no todo or question tool: keep your checklist in your notes, and put questions for the user in your final report.`
      : `- Tools: Read/Grep/Glob/Bash/Edit/Write are \`read\`/\`grep\`/\`find\`/\`bash\`/\`edit\`/\`write\`; \`AskUserQuestion\` is \`ask_user_question\`; \`TodoWrite\` is the \`todo\` tool; WebFetch/WebSearch are \`fetch_content\`/\`web_search\`.`,
    `- There is no cloud tier here and no \`.prflow/vendor\` checkout unless the repo has one: use the anchor form of every helper path.`,
  ].join("\n");
}

function needsNote(pin) {
  if (!pin.needs) return "";
  return `- Before anything else, run \`test -n "$${pin.needs}"\`. If it fails, stop and tell the user: "${needsMessage(pin)}"\n`;
}

export function needsMessage(pin) {
  return `${pin.name} needs GitHub access and this pi has none: no ${pin.needs}. ` +
    `The owner sets one outside pi, if they choose to: a fine-grained token limited to the repos ${pin.name} may work on, ` +
    `as PI_${pin.needs}=... in ~/.config/pi-agent/env (pi.sh hands it over on fd 3; anything in the sandbox can read it once set).`;
}

function fillSkillDir(text, skillDir, checkout) {
  return text
    .replace(/\$\{CLAUDE_SKILL_DIR(?::-[^}]*)?\}|\$\{CLAUDE_SKILL_DIR…\}|\$CLAUDE_SKILL_DIR\b/g, skillDir)
    .replace(/\$\{CLAUDE_PLUGIN_ROOT\}|\$CLAUDE_PLUGIN_ROOT\b/g, checkout);
}

function yamlString(s) {
  return JSON.stringify(String(s));
}

export function buildAdapter(pin, root = gitRoot()) {
  const checkout = checkoutDir(pin, root);
  const out = adapterDir(pin, root);
  const stamp = `${ADAPTER_VERSION} ${pin.commit}`;
  try {
    if (fs.readFileSync(path.join(out, ".adapter"), "utf8").trim() === stamp) return { built: false, warnings: [] };
  } catch { /* build it */ }
  if (!isInstalled(pin, root)) throw new Error(`${pin.name}: the pinned checkout is not installed`);
  const tmp = `${out}.tmp-${process.pid}`;
  removeTree(tmp);
  const warnings = [];
  fs.mkdirSync(path.join(tmp, "skills"), { recursive: true });
  fs.mkdirSync(path.join(tmp, "agents"), { recursive: true });
  // The plugin's other top-level folders (scripts/, lib/, .claude-plugin/), so a
  // skill that finds its helpers as <skill dir>/../../scripts finds them from here too.
  for (const e of fs.readdirSync(checkout)) {
    if (!["skills", "agents", ".git"].includes(e)) fs.symlinkSync(path.join(checkout, e), path.join(tmp, e));
  }
  for (const src of pluginSkillDirs(checkout)) {
    const { fields, body } = splitFrontmatter(fs.readFileSync(path.join(src, "SKILL.md"), "utf8"));
    const name = `${pin.prefix}-${fields.name || path.basename(src)}`;
    if (!SKILL_NAME.test(name) || name.length > 64) { warnings.push(`skipped skill ${name}: not a valid pi skill name`); continue; }
    if (!fields.description) { warnings.push(`skipped skill ${name}: no description`); continue; }
    const dst = path.join(tmp, "skills", name);
    fs.mkdirSync(dst);
    for (const e of fs.readdirSync(src)) {
      if (e !== "SKILL.md") fs.symlinkSync(path.join(src, e), path.join(dst, e));
    }
    const fm = [`name: ${name}`, `description: ${yamlString(fields.description.slice(0, 1024))}`];
    if (fields["disable-model-invocation"] === "true") fm.push("disable-model-invocation: true");
    const original = fields.name || path.basename(src);
    const exempt = (pin.needsExcept || []).includes(original);
    const pre = [
      `<!-- Generated by dotfiles pi-code/git-packages.mjs from ${pin.repo} ${pin.tag} (${pin.commit.slice(0, 12)}). Do not edit. -->`,
      `> **pi adapter notes.** This is ${pin.name}'s \`${original}\` skill, written for Claude Code; it runs here unchanged apart from these notes.`,
      `> - \`CLAUDE_SKILL_DIR\` is \`${src}\`. It is already filled in below; in the files you read from that directory (phases, references), use it wherever they say \`\${CLAUDE_SKILL_DIR…}\` or \`$CLAUDE_SKILL_DIR\`. The plugin root is \`${checkout}\`. Both are read-only.`,
      ...(exempt ? [] : needsNote(pin).trimEnd().split("\n").filter(Boolean).map((l) => `> ${l}`)),
      ...toolMappingNote(pin, out).split("\n").map((l) => `> ${l}`),
      "",
    ].join("\n");
    fs.writeFileSync(path.join(dst, "SKILL.md"), `---\n${fm.join("\n")}\n---\n${pre}\n${fillSkillDir(body, src, checkout)}`);
  }
  for (const file of pluginAgentFiles(checkout)) {
    const { fields, body } = splitFrontmatter(fs.readFileSync(file, "utf8"));
    if (!fields.name || !fields.description) { warnings.push(`skipped agent ${path.basename(file)}: no name or description`); continue; }
    const tools = [];
    for (const t of String(fields.tools || "").split(",").map((s) => s.trim()).filter(Boolean)) {
      const mapped = TOOL_MAP[t];
      if (!mapped) { warnings.push(`agent ${fields.name}: no pi tool for ${t}`); continue; }
      for (const m of mapped) if (!tools.includes(m)) tools.push(m);
    }
    const fm = [
      `name: ${pin.prefix}-${fields.name}`,
      `aliases: ${pin.prefix}:${fields.name}`,
      `description: ${yamlString(fields.description)}`,
      ...(tools.length ? [`tools: ${tools.join(", ")}`] : []),
      // Claude agents read CLAUDE.md unless omitClaudeMd; model hints (opus/sonnet) are
      // dropped: children use the session's model (the arbiter's default).
      `inheritProjectContext: ${fields.omitClaudeMd === "true" ? "false" : "true"}`,
      ...(String(fields.tools || "").includes("Skill") ? ["inheritSkills: true"] : []),
    ];
    const note = [
      `<!-- Generated by dotfiles pi-code/git-packages.mjs from ${pin.repo} ${pin.tag} agents/${path.basename(file)}. Do not edit. -->`,
      `> **pi adapter notes.** You are ${pin.name}'s \`${fields.name}\` agent, written for Claude Code.`,
      ...toolMappingNote(pin, out, true).split("\n").map((l) => `> ${l}`),
      "",
    ].join("\n");
    fs.writeFileSync(path.join(tmp, "agents", `${pin.prefix}-${fields.name}.md`), `---\n${fm.join("\n")}\n---\n${note}\n${body.replace(/\$\{CLAUDE_PLUGIN_ROOT\}|\$CLAUDE_PLUGIN_ROOT\b/g, checkout)}`);
  }
  fs.writeFileSync(path.join(tmp, ".adapter"), `${stamp}\n`);
  makeReadOnly(tmp);
  removeTree(out);
  fs.renameSync(tmp, out);
  return { built: true, warnings };
}

function makeReadOnly(p) {
  const st = fs.lstatSync(p);
  if (st.isSymbolicLink()) return;
  if (st.isDirectory()) for (const e of fs.readdirSync(p)) makeReadOnly(path.join(p, e));
  fs.chmodSync(p, st.mode & ~0o222);
}

function removeTree(p) {
  if (!fs.existsSync(p) && !isLink(p)) return;
  const walk = (q) => {
    const st = fs.lstatSync(q);
    if (st.isDirectory()) { fs.chmodSync(q, st.mode | 0o700); for (const e of fs.readdirSync(q)) walk(path.join(q, e)); }
  };
  walk(p);
  fs.rmSync(p, { recursive: true, force: true });
}
function isLink(p) { try { return fs.lstatSync(p).isSymbolicLink(); } catch { return false; } }

// --- settings.json entries ------------------------------------------------------------------
/** Our own skills (they win every name clash): ~/.agents/skills and the agent dir's skills/. */
function ownSkillNames(env = process.env) {
  const agentDir = env.PI_CODING_AGENT_DIR || path.join(os.homedir(), ".pi", "agent");
  const names = new Map();
  for (const dir of [path.join(agentDir, "skills"), path.join(os.homedir(), ".agents", "skills")]) {
    for (const s of skillsIn(dir)) if (!names.has(s.name)) names.set(s.name, dir);
  }
  return names;
}

/**
 * The settings entries for the installed pins, with skill-name clashes settled
 * here rather than by pi's load order: our own skills first, then the pins in
 * file order. A skill that loses is left out by name, and reported.
 */
export function settingsEntries(pins = readPins(), root = gitRoot(), env = process.env) {
  const taken = ownSkillNames(env);
  const packages = [];
  const agentScanDirs = [];
  const notes = [];
  const claim = (name, owner) => {
    if (taken.has(name)) { notes.push(`skill ${name} from ${owner} left out: ${taken.get(name)} has one by that name`); return false; }
    taken.set(name, owner);
    return true;
  };
  for (const pin of pins) {
    if (!isInstalled(pin, root)) { notes.push(`${pin.name} ${pin.tag} is not installed; not loaded`); continue; }
    const dir = checkoutDir(pin, root);
    if (pin.load === "pi") {
      // The repo's own pi manifest decides what loads; only clashing skills are taken out.
      const skillRoot = path.join(dir, "skills");
      const out = skillsIn(skillRoot).filter((s) => !claim(s.name, pin.name)).map((s) => `-${path.relative(dir, s.dir)}`);
      packages.push(out.length ? { source: dir, skills: out } : { source: dir });
    } else if (pin.load === "claude-plugin-skills") {
      const exclude = new Set(pin.exclude || []);
      const skills = pluginSkillDirs(dir)
        .filter((d) => { const n = skillNameOf(path.join(d, "SKILL.md")); return !exclude.has(n) && claim(n, pin.name); })
        .map((d) => path.relative(dir, d));
      packages.push({ source: dir, extensions: [], prompts: [], themes: [], skills });
    } else {
      const ad = adapterDir(pin, root);
      if (!fs.existsSync(path.join(ad, ".adapter"))) { notes.push(`${pin.name}: adapter not built; not loaded`); continue; }
      const out = skillsIn(path.join(ad, "skills")).filter((s) => !claim(s.name, pin.name)).map((s) => `-${path.relative(ad, s.dir)}`);
      packages.push({ source: ad, extensions: [], prompts: [], themes: [], ...(out.length ? { skills: out } : {}) });
      agentScanDirs.push(path.join(ad, "agents"));
    }
  }
  return { packages, agentScanDirs, notes };
}

/** Replace our entries (anything under the pi-git root) in a settings.json; keep everything else. */
export function mergeSettings(file, entries, root = gitRoot()) {
  let s = {};
  try { s = JSON.parse(fs.readFileSync(file, "utf8") || "{}"); } catch (e) { if (e?.code !== "ENOENT") throw e; }
  const ours = (src) => typeof src === "string" && (src === root || src.startsWith(root + "/"));
  s.packages = [...(s.packages || []).filter((p) => !ours(typeof p === "string" ? p : p?.source)), ...entries.packages];
  s.subagents = s.subagents || {};
  s.subagents.agentScanDirs = [...(s.subagents.agentScanDirs || []).filter((d) => !ours(d)), ...entries.agentScanDirs];
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(s, null, 2) + "\n");
  fs.renameSync(tmp, file);
}

// --- CLI ---------------------------------------------------------------------------------------
if (process.argv[1] && fs.realpathSync(process.argv[1]) === fs.realpathSync(fileURLToPath(import.meta.url))) {
  const [cmd, arg] = process.argv.slice(2);
  try {
    if (cmd === "pins") {
      for (const p of readPins()) console.log([p.name, p.repo, p.tag, p.commit].join("\t"));
    } else if (cmd === "adapter") {
      const pin = readPins().find((p) => p.name === arg);
      if (!pin) throw new Error(`no pin named ${arg}`);
      if (pin.load !== "claude-plugin-adapter") process.exit(0);
      const r = buildAdapter(pin);
      for (const w of r.warnings) console.error(`pi git packages: ${pin.name}: ${w}`);
      if (r.built) console.log(`pi git packages: built the pi adapter for ${pin.name} ${pin.tag}`);
    } else if (cmd === "merge-settings") {
      if (!arg) throw new Error("merge-settings <settings.json>");
      const e = settingsEntries();
      for (const n of e.notes) console.error(`pi git packages: ${n}`);
      mergeSettings(arg, e);
    } else {
      console.error("usage: git-packages.mjs pins | adapter <name> | merge-settings <settings.json>");
      process.exit(2);
    }
  } catch (e) {
    console.error(`pi git packages: ${e?.message || e}`);
    process.exit(1);
  }
}
