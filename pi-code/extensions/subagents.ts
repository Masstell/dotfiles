// The shim between pi-subagents (the published `subagent` tool; installed
// from pi-code/npm, configured in pi-code/packages/subagent-config.json and
// the `subagents` settings install.sh writes) and our sandbox.
//
// 1. Every child loads child-guard.ts: registered as a REQUIRED child
//    extension for this session, for every runner (requireForAllRunners).
//    pi-subagents then loads it into foreground, nested and resumed children
//    even when an agent sets `extensions: []`, rejects the launch if it fails
//    to load, and refuses external CLI runners (claude, codex, cursor) and SSH
//    machines, which couldn't load it. If the guard can't be registered,
//    subagents-off.ts (which always throws) is registered in its place, so
//    every launch path fails closed: the tool, /run, /chain, /parallel,
//    /prompt-workflow and RPC alike. The tool is also blocked with the reason.
// 2. No detached runners: a single agent launched with async: true runs in a
//    detached runner process that our keys never reach (they come on fd 3,
//    read once by pi), so it could neither reach the arbiter nor be
//    classified. That launch is refused with a clear reason; child-guard.ts
//    refuses to load in a runner as the backstop (any other path to a runner,
//    such as resuming one, fails closed there). tasks and chain stay
//    available, async included: pi-subagents runs them as a workflow inside
//    pi's process, children in-process. (An upstream change that lets an
//    extension hand the runner a payload would lift this.)
// 3. No code from agent definitions: an agent's `extensions` (and path-like
//    `tools`, and `permissions`, which pull in a permission extension) load
//    into the child, which is a session in pi's own process, where the keys
//    are. Before any launch, the agent definitions pi-subagents would see are
//    resolved the way it resolves them (builtin, package, user, the
//    `subagents.agentScanDirs` folders, and the project's only if pi trusts
//    the project) and the launch is refused if any of them loads anything but
//    the child guard and pi-web-access.
// 4. No commands pi-subagents would run itself: a `gate` or
//    `acceptance.verify` (object or JSON string, anywhere in the call), an
//    agent's default acceptance with verify commands, or a workflow child's
//    `commands`. pi-subagents runs them on the host side AFTER the child has
//    finished, with the call's own `env` and `cwd`, on files the child may
//    have rewritten, so a verdict at launch wouldn't hold when they run.
//    Such a launch is refused; the model runs the checks with bash after the
//    child returns, where each is judged as it runs. Acceptance without
//    commands (a level, criteria, a review by another agent) stays.
// 5. No subagent output file inside project memory (an agent's default
//    `output` too; the call's own fields are memory.ts's job), and in plan
//    mode no agent's default output file at all.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { touchesMemory } from "./memory.ts";
import { PLAN_STASH } from "./plan-mode.ts";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const GUARD = path.join(HERE, "child-guard.ts");
const OFF = path.join(HERE, "subagents-off.ts");
export const GUARD_ID = "homelab-child-guard";
export const OFF_ID = "homelab-subagents-off";
const REGISTRY = Symbol.for("pi-subagents.required-child-extensions.v1");
const LAUNCH_TOOLS = new Set(["subagent", "subagent_launch"]);

/** Block a launch that would start a detached runner (a single agent with
 *  async: true); undefined for anything else. `tasks` and `chain` run as a
 *  workflow inside pi's process even when async (their children are
 *  in-process sessions that load the guard), so those stay allowed. */
export function asyncRefusal(event: any): { block: true; reason: string } | undefined {
  if (String(event?.toolName || "") !== "subagent") return undefined;
  const input = event?.input || {};
  if ((input.async === true || input.async === "true") && input.tasks === undefined && input.chain === undefined) {
    return {
      block: true,
      reason: "Background subagents aren't available here (a detached runner gets no keys, so its commands couldn't be " +
        "classified). Run it in the foreground: the same call with async: false, or as tasks: [{ agent, task }] " +
        "(tasks and chain run in parallel/in order inside pi and may be async).",
    };
  }
  return undefined;
}

/** pi-subagents' directory: the node_modules pi itself runs from. */
export function findPackage(name: string, from = process.argv[1] || ""): string | undefined {
  let dir = "";
  try { dir = path.dirname(fs.realpathSync(from)); } catch { return undefined; }
  for (;;) {
    const candidates = path.basename(dir) === "node_modules" ? [path.join(dir, name)] : [path.join(dir, "node_modules", name)];
    for (const c of candidates) if (fs.existsSync(path.join(c, "package.json"))) return c;
    const up = path.dirname(dir);
    if (up === dir) return undefined;
    dir = up;
  }
}

const obj = (v: any) => (v && typeof v === "object" && !Array.isArray(v) ? v : undefined);
const arr = (v: any): any[] => (Array.isArray(v) ? v : []);

/** Every launch item in a subagent call: the call itself, its options,
 *  tasks[], chain[], parallel and chain[].parallel[] (and those under options). */
export function launchItems(input: any): any[] {
  const top = obj(input) || {};
  const options = obj(top.options) || {};
  const items: any[] = [top, options];
  const group = (g: any) => { items.push(...arr(g).filter(obj)); if (obj(g)) items.push(g); };
  for (const src of [top, options]) {
    items.push(...arr(src.tasks).filter(obj));
    group(src.parallel);
    for (const step of arr(src.chain).filter(obj)) {
      items.push(step);
      group(step.parallel);
    }
  }
  return items;
}

let acceptanceModule: Promise<any> | undefined;
/** pi-subagents' own acceptance normalizer (src/ beside its bundle), so every
 *  spelling it accepts (an object, a JSON string, the gate shorthand) is read
 *  as it would read it. */
function loadAcceptance(): Promise<any> {
  acceptanceModule ??= (async () => {
    const pkg = findPackage("pi-subagents");
    if (!pkg) throw new Error("pi-subagents not found next to pi");
    return import(pathToFileURL(path.join(pkg, "src", "runs", "shared", "acceptance.js")).href);
  })();
  return acceptanceModule;
}

/** Whether a gate/acceptance pair (as pi-subagents normalizes it) carries
 *  commands pi-subagents would run itself. Anything it can't read counts. */
export function runsCommands(mod: any, gate: any, acceptance: any): boolean {
  if (gate !== undefined) return true;
  if (acceptance === undefined) return false;
  const n = mod.normalizeGateAcceptance(undefined, acceptance);
  if (!n?.ok) return true;
  const v = n.acceptance;
  if (!obj(v)) return false;
  return v.verify !== undefined && !(Array.isArray(v.verify) && v.verify.length === 0);
}

/** Every object anywhere in the input that carries a gate or acceptance. */
function acceptanceHolders(v: any, out: any[] = [], depth = 0): any[] {
  if (depth > 64) throw new Error("subagent call nested too deeply to check");
  if (Array.isArray(v)) for (const x of v) acceptanceHolders(x, out, depth + 1);
  else if (obj(v)) {
    if ("gate" in v || "acceptance" in v) out.push(v);
    for (const x of Object.values(v)) acceptanceHolders(x, out, depth + 1);
  }
  return out;
}

export const COMMANDS_REFUSED =
  "Subagents refused: this launch carries commands pi-subagents would run itself after the child finishes " +
  "(a gate, acceptance.verify, or an agent's default acceptance). They aren't allowed here: they would run " +
  "outside the classifier, on files the child may have changed. Launch without them (acceptance without " +
  "verify, such as a level or a review, is fine), then run the checks yourself with bash once the child returns.";

/** The refusal for a call that carries gate/acceptance commands, anywhere:
 *  top level, options, tasks[], chain[], parallel, or a workflow child's
 *  subagent_launch commands. */
export async function commandsRefusal(toolName: string, input: any): Promise<string | undefined> {
  if (toolName === "subagent_launch") return arr(input?.commands).length ? COMMANDS_REFUSED : undefined;
  const holders = acceptanceHolders(input);
  if (!holders.length) return undefined;
  const mod = await loadAcceptance();
  return holders.some((h) => runsCommands(mod, h.gate, h.acceptance)) ? COMMANDS_REFUSED : undefined;
}

// --- Agent definitions ----------------------------------------------------------

let agentsModule: Promise<any> | undefined;
/** pi-subagents' own agent discovery (shipped as src/ beside its bundle), so
 *  what is checked is what it would launch. */
function loadAgents(): Promise<any> {
  agentsModule ??= (async () => {
    const pkg = findPackage("pi-subagents");
    if (!pkg) throw new Error("pi-subagents not found next to pi");
    return import(pathToFileURL(path.join(pkg, "src", "agents", "agents.js")).href);
  })();
  return agentsModule;
}

/** Extension files a child may load: the guard (and its stand-in) and pi-web-access. */
function allowedExtensions(): Set<string> {
  const ok = new Set<string>();
  const add = (p: string) => { try { ok.add(fs.realpathSync(p)); } catch { /* absent */ } };
  add(GUARD);
  add(OFF);
  const web = findPackage("pi-web-access");
  if (web) { add(path.join(web, "dist", "index.js")); add(web); }
  return ok;
}

const pathLikeTool = (t: string) => t.includes("/") || t.endsWith(".ts") || t.endsWith(".js");

function extensionAllowed(entry: string, bases: string[], ok: Set<string>): boolean {
  if (typeof entry !== "string" || !entry.trim()) return false;
  let e = entry.trim();
  if (e.startsWith("~/")) e = path.join(os.homedir(), e.slice(2));
  const candidates = path.isAbsolute(e) ? [e] : bases.map((b) => path.resolve(b, e));
  return candidates.some((c) => { try { return ok.has(fs.realpathSync(c)); } catch { return false; } });
}

/** Why one resolved agent definition may not run, or undefined. `acceptance`
 *  is pi-subagents' acceptance module (for the agent's default acceptance). */
export function definitionProblem(agent: any, cwd: string, ok = allowedExtensions(), acceptance?: any): string | undefined {
  const bases = [cwd, ...(typeof agent?.filePath === "string" ? [path.dirname(agent.filePath)] : [])];
  for (const field of ["extensions", "subagentOnlyExtensions"]) {
    for (const e of arr(agent?.[field])) {
      if (!extensionAllowed(e, bases, ok)) return `its ${field} load ${JSON.stringify(e)}`;
    }
  }
  const tool = arr(agent?.tools).find((t) => typeof t === "string" && pathLikeTool(t));
  if (tool) return `its tools load the extension ${JSON.stringify(tool)}`;
  if (agent?.permissions !== undefined) return "it sets permissions (which load a permission extension)";
  if (acceptance && agent?.defaultAcceptance !== undefined && runsCommands(acceptance, undefined, agent.defaultAcceptance)) {
    return "its default acceptance has verify commands, which pi-subagents would run itself after the child finishes";
  }
  if (typeof agent?.output === "string" && agent.output && touchesMemory({ output: agent.output }, cwd)) {
    return `its default output ${JSON.stringify(agent.output)} is inside project memory`;
  }
  return undefined;
}

/** Each launch item with the directory its child runs in: its own cwd, else
 *  the enclosing chain step's, else the call's, else the session's. */
function itemsWithCwd(input: any, base: string): { item: any; cwd: string }[] {
  const top = obj(input) || {};
  const options = obj(top.options) || {};
  const at = (dir: any, from: string) => (typeof dir === "string" && dir.trim() ? path.resolve(from, dir) : from);
  const callCwd = at(top.cwd ?? options.cwd, base);
  const out: { item: any; cwd: string }[] = [{ item: top, cwd: callCwd }, { item: options, cwd: callCwd }];
  const group = (g: any, from: string) => { for (const it of [...arr(g).filter(obj), ...(obj(g) ? [g] : [])]) out.push({ item: it, cwd: at(it.cwd, from) }); };
  for (const src of [top, options]) {
    for (const t of arr(src.tasks).filter(obj)) out.push({ item: t, cwd: at(t.cwd, callCwd) });
    group(src.parallel, callCwd);
    for (const step of arr(src.chain).filter(obj)) {
      const stepCwd = at(step.cwd, callCwd);
      out.push({ item: step, cwd: stepCwd });
      group(step.parallel, stepCwd);
    }
  }
  return out;
}

type Defs = { agents: { agent: any; cwd: string }[]; byName: (name: string, cwd: string) => any };

/** The agent definitions pi-subagents would resolve for this call: from the
 *  session's directory and every cwd the call names. */
async function agentDefinitions(input: any, toolName: string, ctx: any): Promise<Defs> {
  const mod = await loadAgents();
  const base = ctx?.cwd || process.cwd();
  const cwds = new Set<string>([base]);
  const items = toolName === "subagent_launch" ? [{ item: obj(input) || {}, cwd: at0(input, base) }] : itemsWithCwd(input, base);
  for (const it of items) cwds.add(it.cwd);
  // As pi-subagents asks: undefined (no answer) counts as trusted there.
  const trusted = typeof ctx?.isProjectTrusted === "function" ? ctx.isProjectTrusted() !== false : true;
  const agents: { agent: any; cwd: string }[] = [];
  const effective = new Map<string, any[]>();
  const snapshot = (cwd: string) => mod.discoverAgentSnapshot(cwd, "both", ctx?.model?.provider, { includeChains: false, projectTrusted: trusted, globalNpmRoot: null });
  for (const cwd of cwds) {
    const snap = snapshot(cwd);
    // pi-subagents' precedence: project, then user, package, builtin.
    const all = snap.all;
    agents.push(...[...arr(all.project), ...arr(all.user), ...arr(all.package), ...arr(all.builtin)].map((a) => ({ agent: a, cwd })));
    effective.set(cwd, arr(snap.effective?.agents));
  }
  return {
    agents,
    // As pi-subagents resolves a name for a child: in that child's cwd, an
    // exact name first, then a local name, then an alias.
    byName: (name: string, cwd: string) => {
      if (!effective.has(cwd)) effective.set(cwd, arr(snapshot(cwd).effective?.agents));
      return mod.resolveAgentName(name, effective.get(cwd))?.agent;
    },
  };
}
const at0 = (input: any, base: string) => (typeof input?.cwd === "string" && input.cwd.trim() ? path.resolve(base, input.cwd) : base);

const planOn = () => !!(globalThis as any)[PLAN_STASH]?.on;

/** The launch gate for subagent and subagent_launch calls, in the main
 *  session and (through child-guard.ts) in every child: background runners,
 *  commands pi-subagents would run itself, and agent definitions that load
 *  code, run commands or write into project memory. */
export function launchGate() {
  return async (event: any, ctx: any): Promise<{ block: true; reason: string } | undefined> => {
    const tool = String(event?.toolName || "");
    if (!LAUNCH_TOOLS.has(tool)) return undefined;
    const input = event?.input || {};
    const bg = asyncRefusal(event);
    if (bg) return bg;
    let commands: string | undefined;
    try {
      commands = await commandsRefusal(tool, input);
    } catch (err: any) {
      return { block: true, reason: `Subagents refused: the call's acceptance couldn't be checked (${String(err?.message || err)}); failing closed.` };
    }
    if (commands) return { block: true, reason: commands };
    if (tool === "subagent" && typeof input.action === "string" && !launchItems(input).some((i) => i.agent)) return undefined;

    let defs: Defs;
    let acceptance: any;
    try {
      defs = await agentDefinitions(input, tool, ctx);
      acceptance = await loadAcceptance();
    } catch (err: any) {
      return { block: true, reason: `Subagents refused: the agent definitions couldn't be checked (${String(err?.message || err)}); failing closed.` };
    }
    const ok = allowedExtensions();
    for (const { agent, cwd } of defs.agents) {
      const problem = definitionProblem(agent, cwd, ok, acceptance);
      if (problem) {
        return {
          block: true,
          reason: `Subagents refused: agent '${agent?.name}' (${agent?.filePath || "no file"}) can't run here: ${problem}. ` +
            "Only the child guard and pi-web-access may load into a child, and no agent may carry verify commands; " +
            "remove that from the definition (run checks with bash after the child returns).",
        };
      }
    }

    if (tool !== "subagent" || !planOn()) return undefined;
    const base = ctx?.cwd || process.cwd();
    const workflowOutput = input.output ?? obj(input.options)?.output;
    for (const { item, cwd } of itemsWithCwd(input, base)) {
      if (typeof item.agent !== "string") continue;
      const agent = defs.byName(item.agent, cwd);
      if (typeof agent?.output === "string" && agent.output && item.output === undefined && workflowOutput === undefined) {
        return { block: true, reason: `Plan mode: agent '${item.agent}' writes its result to ${agent.output} by default; pass output: false.` };
      }
    }
    return undefined;
  };
}

// --- Registration ------------------------------------------------------------------

type Registration = { dispose(): void };

/** Put the always-throwing stand-in in the guard's place: through the API
 *  when it loaded, else straight into its registry (on globalThis), which is
 *  what every launch path reads. */
function registerOff(sessionId: string, mod: any): Registration {
  try {
    return mod.registerRequiredChildExtensions({ sessionId, extensions: [{ id: OFF_ID, path: OFF }], requireForAllRunners: true });
  } catch { /* the API is missing or refused: write the registry */ }
  const g = globalThis as any;
  const existing = g[REGISTRY];
  const store = existing && existing.bySession instanceof Map ? existing : (g[REGISTRY] = { version: 1, bySession: new Map() });
  const entry = Object.freeze([Object.freeze({ id: OFF_ID, path: fs.realpathSync(OFF), requireForAllRunners: true })]);
  store.bySession.set(sessionId, entry);
  return { dispose() { if (store.bySession.get(sessionId) === entry) store.bySession.delete(sessionId); } };
}

export default function registerSubagents(pi: any) {
  let registration: Registration | undefined;
  let fallback: Registration | undefined;
  let failure = "";

  const register = async (ctx: any) => {
    registration?.dispose();
    fallback?.dispose();
    registration = fallback = undefined;
    failure = "";
    const sessionId = ctx?.sessionManager?.getSessionId?.();
    let mod: any;
    try {
      if (!sessionId) throw new Error("no session id");
      const pkg = findPackage("pi-subagents");
      if (!pkg) throw new Error("pi-subagents not found next to pi");
      mod = await import(pathToFileURL(path.join(pkg, "bundle", "required-child-extensions.js")).href);
      registration = mod.registerRequiredChildExtensions({
        sessionId,
        extensions: [{ id: GUARD_ID, path: GUARD }],
        requireForAllRunners: true,
      });
    } catch (err: any) {
      failure = String(err?.message || err);
      if (sessionId) {
        try { fallback = registerOff(sessionId, mod || {}); } catch (e: any) { failure += `; stand-in failed too: ${String(e?.message || e)}`; }
      }
      try { ctx?.ui?.notify?.(`⛔ subagents off: the child guard could not be registered (${failure})`, "error"); } catch { /* headless */ }
    }
  };

  pi.on("session_start", async (_e: any, ctx: any) => register(ctx));
  pi.on("session_shutdown", async () => {
    registration?.dispose();
    fallback?.dispose();
    registration = fallback = undefined;
  });

  const gate = launchGate();
  pi.on("tool_call", async (event: any, ctx: any) => {
    if (!LAUNCH_TOOLS.has(String(event?.toolName || ""))) return undefined;
    try {
      if (!registration) {
        return { block: true, reason: `Subagents are off: the guard every child must load could not be registered (${failure || "not registered yet"}).` };
      }
      return await gate(event, ctx);
    } catch (err: any) {
      return { block: true, reason: `subagent gate error: ${String(err?.message || err)} (failing closed)` };
    }
  });
}
