// Project trust: which of a project's own pi resources load.
//
// pi's project trust is all or nothing: .pi/settings.json, .pi/mcp.json,
// .pi/extensions, .pi/skills, prompts, themes, SYSTEM.md, and .agents/skills
// from the working directory up to the repo root. Project extensions run inside
// pi's process, where the keys are, and the agent can write every one of those
// files, so "it's in the repo" or "it's committed" proves nothing: the agent can
// commit too. What it can't do is sign. So:
//
//   - Project SKILLS always load (.pi/skills, .agents/skills and .claude/skills
//     up to the repo root), trusted or not: they are instructions, and any
//     script they run goes through bash, the classifier and the sandbox like
//     everything else in the repo. They come after ours and the pinned packages',
//     so a project can't replace one of those by reusing its name.
//   - Everything else loads only when pi is trusted for the project, and that is
//     answered "yes" only when the project's pi folders (listed below) are,
//     file for file, exactly what they are in a
//     commit (HEAD or one of its ancestors) whose signature `git verify-commit`
//     accepts against pi-code/allowed_signers: Matt's own signing key, and not the
//     per-box agent keys, which agents sign with. Uncommitted edits, an extra
//     file (ignored ones included), or an unsigned or agent-signed commit mean
//     "no". The folders are every .pi and .agents from the working directory up
//     to the repo root: pi's own (.pi, .agents/skills) and pi-subagents' (its
//     project root is the nearest folder holding .pi or .agents, and with trust
//     it reads that root's .pi/agents, .pi/chains, .pi/settings.json and the
//     agent files in .agents; the nearest such folder is always one of these,
//     since one is needed for trust at all).
//   - Signed settings still may not loosen what dotfiles fixes (see
//     settingsProblem): no `packages` (pi would install them at launch,
//     unpinned), no `extensions` (they can name files outside the signed
//     folders), no shell or npm command overrides (shellPath and
//     shellCommandPrefix run outside the classifier's view of the command), and
//     in `subagents` only the harmless switches: no scan folders, agent
//     overrides, default extensions, watchdog or gates.
//   - subagents.ts still checks every agent definition a trusted project
//     brings (no extensions, no path tools, no gate or verify commands),
//     and pi-lens's format/autofix stay off through pi.sh's flags whatever a
//     trusted project's .pi-lens.json says.
// The answer is never remembered: it is worked out again at every start.

import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, realpathSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";

export type TrustDecision = { trusted: boolean; reason: string; commit?: string };

const GIT_ENV = { ...process.env, GIT_NO_REPLACE_OBJECTS: "1", GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" };

function git(cwd: string, args: string[], input?: string, signers?: string): string {
  const ssh = existsSync("/usr/bin/ssh-keygen") ? "/usr/bin/ssh-keygen" : "ssh-keygen";
  // Command-line config beats anything in the repo's own .git/config (which
  // the agent may have changed in an earlier unsandboxed session).
  const cfg = [
    "-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null",
    "-c", `gpg.ssh.program=${ssh}`, "-c", "gpg.program=gpg", "-c", "gpg.x509.program=gpgsm",
    ...(signers ? ["-c", `gpg.ssh.allowedSignersFile=${signers}`] : []),
  ];
  return execFileSync("git", [...cfg, ...args], {
    cwd, input, env: GIT_ENV, encoding: "utf8", maxBuffer: 1 << 30, stdio: ["pipe", "pipe", "pipe"],
  });
}

/** The repo root (where pi stops looking for .agents/skills), or "". */
function repoRoot(cwd: string): string {
  let d = cwd;
  while (true) {
    if (existsSync(join(d, ".git"))) return d;
    const p = dirname(d);
    if (p === d) return "";
    d = p;
  }
}

/** The folders whose contents trust would load, existing ones only: every
 *  .pi and .agents from `cwd` up to the repo root (pi's .pi and .agents/skills,
 *  and pi-subagents' project agents, chains and settings). */
export function protectedDirs(cwd: string): string[] {
  const out: string[] = [];
  const home = process.env.HOME || "/nonexistent";
  const root = repoRoot(cwd);
  let d = cwd;
  while (true) {
    for (const name of [".pi", ".agents"]) {
      const s = join(d, name);
      if (existsSync(s) && s !== join(home, name)) out.push(s);
    }
    if (!root || d === root) break;
    const p = dirname(d);
    if (p === d) break;
    d = p;
  }
  return out;
}

// subagents settings a trusted project may set: switches that change no
// code, folder, command or check (pi-subagents' readSubagentSettings).
const SAFE_SUBAGENT_KEYS = new Set(["disableBuiltins", "disableThinking", "defaultInheritGlobalContext", "projectRootResolution"]);
// pi settings a project may not set even when signed.
const PROJECT_SETTINGS_DENY: Record<string, string> = {
  packages: "declares packages (pi would install them at launch, unpinned)",
  extensions: "adds extensions (they can name files outside the signed folders)",
  npmCommand: "sets npmCommand",
  shellPath: "sets shellPath (bash would run through it, unseen by the classifier)",
  shellCommandPrefix: "sets shellCommandPrefix (prepended to every command after the classifier judged it)",
};

/** Why a project's settings.json may not be trusted even when signed, or "". */
export function settingsProblem(file: string): string {
  if (!existsSync(file)) return "";
  let s: any;
  try { s = JSON.parse(readFileSync(file, "utf8")); } catch { return `${file} is not valid JSON`; }
  if (!s || typeof s !== "object" || Array.isArray(s)) return `${file} is not a JSON object`;
  for (const [k, why] of Object.entries(PROJECT_SETTINGS_DENY)) {
    const v = s[k];
    if (v === undefined || v === null || (Array.isArray(v) && !v.length)) continue;
    return `${file} ${why}`;
  }
  if (s.subagents !== undefined) {
    if (!s.subagents || typeof s.subagents !== "object" || Array.isArray(s.subagents)) return `${file}: subagents is not an object`;
    const bad = Object.keys(s.subagents).filter((k) => !SAFE_SUBAGENT_KEYS.has(k));
    if (bad.length) return `${file} sets subagents.${bad.join(", subagents.")} (scan folders, agent overrides, extensions, watchdog and gates come from dotfiles only)`;
  }
  return "";
}

/** Project skill folders loaded whatever the trust answer (Claude Code parity: .claude/skills). */
export function projectSkillDirs(cwd: string, trusted: boolean): string[] {
  const out: string[] = [];
  if (!trusted && existsSync(join(cwd, ".pi", "skills"))) out.push(join(cwd, ".pi", "skills"));
  const root = repoRoot(cwd);
  const home = process.env.HOME || "/nonexistent";
  let d = cwd;
  while (true) {
    for (const s of [...(trusted ? [] : [join(d, ".agents", "skills")]), join(d, ".claude", "skills")]) {
      if (existsSync(s) && s !== join(home, ".agents", "skills") && s !== join(home, ".claude", "skills")) out.push(s);
    }
    if (!root || d === root) break;
    const p = dirname(d);
    if (p === d) break;
    d = p;
  }
  return out;
}

// --- git object hashes of what is on disk ---------------------------------------------
function object(algo: string, type: string, body: Buffer): Buffer {
  return createHash(algo).update(`${type} ${body.length}\0`).update(body).digest();
}

/** The tree id git would give `dir` (null for one with no files, which git can't hold). */
export function diskTree(dir: string, algo: string): Buffer | null {
  const entries: { name: Buffer; mode: string; id: Buffer }[] = [];
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = lstatSync(p);
    if (st.isDirectory()) {
      const id = diskTree(p, algo);
      if (id) entries.push({ name: Buffer.from(name + "/"), mode: "40000", id });
    } else if (st.isFile()) {
      entries.push({ name: Buffer.from(name), mode: st.mode & 0o100 ? "100755" : "100644", id: object(algo, "blob", readFileSync(p)) });
    } else if (st.isSymbolicLink()) {
      entries.push({ name: Buffer.from(name), mode: "120000", id: object(algo, "blob", Buffer.from(readlinkSync(p))) });
    } else {
      throw new Error(`${p} is not a file, folder or link`);
    }
  }
  if (!entries.length) return null;
  // git orders entries by name, folders as if they ended in "/".
  entries.sort((a, b) => Buffer.compare(a.name, b.name));
  const body = Buffer.concat(entries.map((e) => {
    const name = e.name.at(-1) === 0x2f ? e.name.subarray(0, -1) : e.name;
    return Buffer.concat([Buffer.from(`${e.mode} `), name, Buffer.from([0]), e.id]);
  }));
  return object(algo, "tree", body);
}

export function decideTrust(cwd: string, signers: string): TrustDecision {
  const dirs = protectedDirs(cwd);
  if (!dirs.length) return { trusted: false, reason: "no project pi resources" };
  if (!existsSync(signers)) return { trusted: false, reason: `no allowed signers file (${signers})` };
  let top: string;
  try {
    top = realpathSync(git(cwd, ["rev-parse", "--show-toplevel"]).trim());
  } catch {
    return { trusted: false, reason: "not a git repository" };
  }
  for (const d of dirs) {
    if (!d.endsWith(`${sep}.pi`)) continue;
    const problem = settingsProblem(join(d, "settings.json"));
    if (problem) return { trusted: false, reason: problem };
  }
  const algo = git(cwd, ["rev-parse", "--show-object-format"]).trim() === "sha256" ? "sha256" : "sha1";
  const want: { rel: string; id: string | null }[] = [];
  for (const d of dirs) {
    const real = realpathSync(d);
    if (real !== top && !real.startsWith(top + sep)) return { trusted: false, reason: `${d} is outside the repository` };
    let id: Buffer | null;
    try { id = diskTree(real, algo); } catch (e: any) { return { trusted: false, reason: String(e?.message || e) }; }
    want.push({ rel: relative(top, real).split(sep).join("/"), id: id ? id.toString("hex") : null });
  }
  // Every commit reachable from HEAD whose copies of those folders match the
  // disk exactly (one cat-file for all), newest first...
  let commits: string[];
  try {
    commits = git(top, ["rev-list", "HEAD"]).split("\n").filter(Boolean);
  } catch {
    return { trusted: false, reason: "no commits" };
  }
  const query = commits.flatMap((c) => want.map((w) => `${c}:${w.rel}`)).join("\n") + "\n";
  const ids = git(top, ["cat-file", "--batch-check=%(objectname)"], query).split("\n");
  const matching = commits.filter((_, i) =>
    want.every((w, j) => {
      const line = ids[i * want.length + j] || "";
      return (line.endsWith(" missing") ? null : line.trim()) === w.id;
    }));
  if (!matching.length) return { trusted: false, reason: `${want.map((w) => w.rel).join(", ")} differ from every commit (uncommitted or untracked changes)` };
  // ...then the first of them signed with an allowed key.
  const sigs = git(top, ["log", "--no-walk=unsorted", "--stdin", "--format=%H %G?"], matching.join("\n") + "\n", signers)
    .split("\n").filter(Boolean).map((l) => l.split(" "));
  for (const [c, g] of sigs) {
    if (g !== "G") continue;
    try {
      git(top, ["verify-commit", c], undefined, signers);
      return { trusted: true, reason: `matches ${c.slice(0, 12)}, signed with an allowed key`, commit: c };
    } catch { /* keep looking */ }
  }
  return { trusted: false, reason: `the matching commits (newest ${matching[0].slice(0, 12)}) are not signed with an allowed key` };
}

export function signersFile(): string {
  const dir = process.env.PI_CODE_DIR || join(dirname(realpathSync(new URL(import.meta.url).pathname)), "..");
  return join(dir, "allowed_signers");
}

export default function registerProjectTrust(pi: any) {
  const decided = new Map<string, boolean>();
  const notices = new Map<string, { msg: string; level: string }>();
  pi.on("project_trust", async (event: any, ctx: any) => {
    const cwd = event?.cwd || ctx?.cwd || process.cwd();
    let d: TrustDecision;
    try { d = decideTrust(cwd, signersFile()); } catch (e: any) { d = { trusted: false, reason: `check failed: ${String(e?.message || e)}` }; }
    decided.set(cwd, d.trusted);
    if (protectedDirs(cwd).length) {
      const msg = d.trusted
        ? `project pi resources trusted: ${d.reason}`
        : `project extensions/settings/MCP not loaded: ${d.reason} (project skills still load)`;
      const level = d.trusted ? "info" : "warning";
      if (ctx?.hasUI) notices.set(cwd, { msg, level }); // the TUI isn't up yet: shown at session_start
      else console.error(`pi: ${msg}`);
    }
    return { trusted: d.trusted ? "yes" : "no" };
  });
  pi.on("session_start", async (_event: any, ctx: any) => {
    const n = notices.get(ctx?.cwd || process.cwd());
    if (!n) return;
    notices.delete(ctx?.cwd || process.cwd());
    try { ctx?.ui?.notify?.(n.msg, n.level); } catch { /* headless */ }
  });
  pi.on("resources_discover", async (event: any, ctx: any) => {
    const cwd = event?.cwd || ctx?.cwd || process.cwd();
    const skillPaths = projectSkillDirs(cwd, decided.get(cwd) === true);
    return skillPaths.length ? { skillPaths } : undefined;
  });
}
