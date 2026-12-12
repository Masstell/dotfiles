// Claude Code plugins loaded through the generated pi adapter (git-packages.mjs,
// pins with load "claude-plugin-adapter", e.g. prflow):
//   - `/prflow:implement 12` (the plugin's own command form) runs `/skill:prflow-implement 12`;
//   - a plugin that needs something pi doesn't have (prflow: GH_TOKEN) stops at
//     the start with a message saying what is missing, whether you typed the
//     command or the model went to read the skill, instead of failing halfway
//     through a run. Skills listed in the pin's needsExcept (prflow's help) still run;
//   - the same goes for launching one of its agents with the `subagent` tool
//     (`prflow-<agent>` or `prflow:<agent>`, alone, in tasks or in a chain) or,
//     from a workflow child, with `subagent_launch`.
// child-guard.ts registers this in every subagent child too.
// The skills, their tool mapping and the agents are in the adapter folder itself.

import { execFileSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { isAbsolute, join, resolve, sep } from "node:path";
import { adapterDir, checkoutDir, gitRoot, needsMessage, readPins } from "../git-packages.mjs";

type Pin = { name: string; prefix: string; needs?: string; needsExcept?: string[]; load: string };

function adapterPins(): Pin[] {
  try {
    const file = process.env.PI_CODE_DIR ? join(process.env.PI_CODE_DIR, "git-packages.json") : undefined;
    return (readPins(file) as Pin[]).filter((p) => p.load === "claude-plugin-adapter");
  } catch {
    return [];
  }
}

let ghLogin: boolean | undefined;
/** Whether what the pin needs is there. Outside the sandbox gh's own login counts too. */
export function hasNeed(pin: Pin, env: NodeJS.ProcessEnv = process.env): boolean {
  if (!pin.needs) return true;
  if (env[pin.needs]) return true;
  if (pin.needs === "GH_TOKEN" && env.PI_SANDBOX !== "1") {
    if (ghLogin === undefined) {
      try { execFileSync("gh", ["auth", "token"], { stdio: "ignore", timeout: 5000 }); ghLogin = true; } catch { ghLogin = false; }
    }
    return ghLogin;
  }
  return false;
}

/** For `text` typed by the user: what to do about a plugin command. */
export function routeInput(text: string, pins: Pin[], env: NodeJS.ProcessEnv = process.env):
  { action: "continue" } | { action: "transform"; text: string } | { action: "refuse"; message: string } {
  for (const pin of pins) {
    const m = text.match(new RegExp(`^/(?:${pin.prefix}:|skill:${pin.prefix}-)([a-z0-9-]+)(\\s[\\s\\S]*)?$`));
    if (!m) continue;
    if (!(pin.needsExcept || []).includes(m[1]) && !hasNeed(pin, env)) return { action: "refuse", message: needsMessage(pin) };
    return text.startsWith(`/${pin.prefix}:`) ? { action: "transform", text: `/skill:${pin.prefix}-${m[1]}${m[2] || ""}` } : { action: "continue" };
  }
  return { action: "continue" };
}

/** For a `read` of `path`: the message to block with, when it is a gated plugin skill. */
export function gateRead(path: string, cwd: string, pins: Pin[], env: NodeJS.ProcessEnv = process.env): string {
  if (!path) return "";
  let real = isAbsolute(path) ? path : resolve(cwd, path.replace(/^~(?=\/)/, process.env.HOME || "~"));
  try { real = realpathSync(real); } catch { /* not there: pi's read will say so */ }
  let root = gitRoot();
  try { root = realpathSync(root); } catch { return ""; }
  for (const pin of pins) {
    const skill =
      matchSkill(real, join(adapterDir(pin as any, root), "skills"), `${pin.prefix}-`) ||
      matchSkill(real, join(checkoutDir(pin as any, root), "skills"), "");
    if (!skill) continue;
    if ((pin.needsExcept || []).includes(skill) || hasNeed(pin, env)) return "";
    return needsMessage(pin);
  }
  return "";
}

/** Every agent name a `subagent` call would launch (agent, tasks[].agent, chain steps, nested groups). */
function agentNames(input: any, out: string[] = [], depth = 0): string[] {
  if (!input || typeof input !== "object" || depth > 8) return out;
  if (Array.isArray(input)) { for (const x of input) agentNames(x, out, depth + 1); return out; }
  for (const [k, v] of Object.entries(input)) {
    if (k === "agent" && typeof v === "string") out.push(v.trim());
    else if (v && typeof v === "object") agentNames(v, out, depth + 1);
  }
  return out;
}

/** For a `subagent` call: the message to block with, when it launches a gated plugin agent. */
export function gateSubagent(input: any, pins: Pin[], env: NodeJS.ProcessEnv = process.env): string {
  const names = agentNames(input);
  for (const pin of pins) {
    if (!names.some((n) => n.startsWith(`${pin.prefix}-`) || n.startsWith(`${pin.prefix}:`))) continue;
    if (!hasNeed(pin, env)) return needsMessage(pin);
  }
  return "";
}

function matchSkill(real: string, skillsDir: string, prefix: string): string {
  if (!real.startsWith(skillsDir + sep) || !real.endsWith(`${sep}SKILL.md`)) return "";
  const name = real.slice(skillsDir.length + 1).split(sep)[0];
  return name.startsWith(prefix) ? name.slice(prefix.length) : "";
}

export default function registerPlugins(pi: any) {
  const pins = adapterPins();
  if (!pins.length) return;
  pi.on("input", async (event: any, ctx: any) => {
    const r = routeInput(String(event?.text ?? ""), pins);
    if (r.action === "transform") return { action: "transform", text: r.text };
    if (r.action === "refuse") {
      if (ctx?.hasUI) ctx.ui.notify(`⛔ ${r.message}`, "error");
      else console.error(`pi: ${r.message}`);
      return { action: "handled" };
    }
    return { action: "continue" };
  });
  pi.on("tool_call", async (event: any, ctx: any) => {
    const tool = String(event?.toolName || "");
    const msg =
      tool === "read" ? gateRead(String(event?.input?.path ?? ""), ctx?.cwd || process.cwd(), pins)
      : tool === "subagent" || tool === "subagent_launch" ? gateSubagent(event?.input, pins)
      : "";
    if (msg) return { block: true, reason: `${msg} Stop here and tell the user this.` };
  });
}
