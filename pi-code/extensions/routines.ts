// Routines: pi runs that fire on a schedule with nobody watching, and keep
// doing so across pi restarts and reboots (Claude Code's routines, locally).
// Ask in plain words — "check every 10 minutes that the downloads VPN is up" —
// and pi proposes a routine; you approve it on screen; the pi-routines
// service on this VM (Ansible) runs it from then on, each run a fresh,
// sandboxed, classifier-gated pi. A run reports through the notify tool, and
// the service hands that to the machine's notify command (whatever channel
// the owner set up); silence means all is as expected.
//
// A routine runs unattended, forever, so creating or changing one needs the
// human: only an interactive session can, after an on-screen yes. Subagents,
// print-mode runs and routine runs themselves cannot. Files are signed
// (routines-core.ts), so one planted by bash is ignored.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Type } from "typebox";
import { describeNext, nextRun, parseCron } from "./cron.ts";
import {
  defaultTimeZone, deleteRoutine, ledgerRefusal, loadRoutines,
  readRunnerStatus, readState, routinesDir, saveChecked, timeoutText, validate, type Routine,
} from "./routines-core.ts";
import { hasMarked as marks, showReview } from "./review.ts";
import type { Secrets } from "./secrets.ts";

const text = (t: string, isError = false) => ({ content: [{ type: "text", text: t }], details: {}, ...(isError ? { isError: true } : {}) });

/** Why this session may not create, change or delete routines, or "" if it may. */
function cannotManage(ctx: any): string {
  if (process.env.PI_ROUTINE) return "A routine run cannot create, change or delete routines.";
  if (process.env.PI_SUBAGENT_CHILD) return "A subagent cannot manage routines.";
  if (!ctx?.hasUI) return "Routines can only be created or changed in an interactive pi session, where the owner approves them.";
  return "";
}

/** Whether the approval view shows any of `r` with a character marked. */
function hasMarked(r: Routine): boolean {
  return marks(r.prompt) || [r.cwd, r.cron, r.tz].some((t) => marks(t, true));
}

/** Leave a run-now request for the runner, and say when it will really start:
 *  not "within a minute" when the runner is waiting to restart for new code,
 *  or when a run of this routine is still going (the request waits for it). */
export function requestRun(name: string): string {
  fs.writeFileSync(path.join(routinesDir(), `${name}.run`), new Date().toISOString() + "\n");
  const rs = readRunnerStatus();
  const st = readState(name);
  if (rs.drainingSince) {
    const on = (rs.waitingOn || []).filter((n) => typeof n === "string");
    return `Queued "${name}", but the pi-routines service is waiting to restart for a code update (since ${rs.drainingSince}` +
      `${on.length ? `, until ${on.join(", ")} ${on.length === 1 ? "ends" : "end"}` : ""}) and starts no run until then. ` +
      "The request stays queued; the restarted service runs it at its first minute.";
  }
  if (st.runningSince) {
    return `Queued "${name}", but a run of it is still going (since ${st.runningSince}). The request waits, and starts at the first minute after that run ends.`;
  }
  return `Queued "${name}"; it starts within a minute.`;
}

function nextText(r: Routine): string {
  try { return describeNext(nextRun(parseCron(r.cron), Date.now(), r.tz), r.tz); } catch { return "?"; }
}

function listText(key: string): string {
  const { routines, ignored } = loadRoutines(key);
  const lines: string[] = [];
  if (!routines.length) lines.push("No routines on this VM.");
  for (const r of routines) {
    const s = readState(r.name);
    const last = s.lastEnd
      ? `last run ${s.lastEnd}: ${s.lastOk ? (s.lastNotified?.length ? `reported "${s.lastNotified.join(" | ").slice(0, 200)}"` : "all as expected") : `failed (${s.lastError})`}`
      : "not run yet";
    const now = s.runningSince ? `running since ${s.runningSince}; ` : "";
    lines.push(`${r.name}  "${r.cron}" (${r.tz})  next: ${nextText(r)}\n    in ${r.cwd}, timeout ${timeoutText(r.timeoutMin)}; ${now}${last}\n    ${r.prompt.replace(/\s+/g, " ").slice(0, 200)}`);
  }
  if (ignored.length) lines.push(`Ignored (never run): ${ignored.join("; ")}`);
  return lines.join("\n");
}

export default function registerRoutines(pi: any, secrets: Secrets) {
  const key = secrets.routineKey;

  // Inside a routine run: the way to tell the owner something. The runner
  // reads these calls from the run's event stream and posts them.
  if (process.env.PI_ROUTINE) {
    pi.registerTool({
      name: "notify",
      label: "Notify owner",
      description:
        "Send the owner a short message (it reaches their phone). Use it only when something needs their attention: " +
        "newly broken, recovered, or the check could not be done. Not for 'all fine'.",
      promptSnippet: "Notify the owner when something needs their attention",
      parameters: Type.Object({ message: Type.String({ description: "Under 300 characters: what, where, what you did" }) }),
      async execute(_id: string, p: any) {
        const m = String(p.message || "").trim();
        if (!m) return text("message is empty", true);
        return text("Sent to the owner.");
      },
    });
    return;
  }
  if (process.env.PI_SUBAGENT_CHILD) return;

  pi.registerTool({
    name: "routine_create",
    label: "Create routine",
    description:
      "Create or replace a routine: a pi run that fires on a cron schedule on this VM with nobody watching, and keeps " +
      "running across pi restarts and reboots (unlike cron_create, which lives only in this session). Each run is a " +
      "fresh pi in the sandbox with the usual classifier; it may fix what it finds, and it tells the owner only " +
      "when something needs attention. The owner must approve it on screen. Cron is 5-field, read in " +
      `${defaultTimeZone()}.`,
    promptSnippet: "Create a scheduled routine that runs unattended and survives restarts",
    // One at a time with the message's other tool calls: pi stacks dialogs,
    // and a second one opening over this one could take the Enter meant for it.
    executionMode: "sequential",
    promptGuidelines: [
      "Use routine_create when the user wants something checked or done on a schedule from now on, not just during this session.",
      "Write the routine's prompt so it stands on its own: exactly what to check, how to tell healthy from broken, and what (if anything) to fix.",
      "Avoid minute 0 and 30 unless the user names that exact time; spread schedules out (e.g. '*/10' -> '3-59/10').",
      "The tool asks the owner to approve; don't ask them separately first.",
    ],
    parameters: Type.Object({
      name: Type.String({ description: "Short id: lowercase letters, digits, dashes (e.g. vpn-check)" }),
      cron: Type.String({ description: "5-field cron, e.g. '3-59/10 * * * *' for every 10 minutes" }),
      prompt: Type.String({ description: "What each run does, standing on its own" }),
      cwd: Type.Optional(Type.String({ description: "Absolute directory the run starts in (default: this session's). Only a project directory is writable to the run." })),
      timeoutMinutes: Type.Optional(Type.Number({ description: "Stop a run after this many minutes. Leave it out (or 0) for no timeout." })),
    }),
    async execute(_id: string, p: any, _signal: any, _onUpdate: any, ctx: any) {
      const why = cannotManage(ctx);
      if (why) return text(why, true);
      if (!key) return text("No routine signing key: start pi through the pi launcher.", true);
      const r: Routine = {
        name: String(p.name || "").trim(),
        cron: String(p.cron || "").trim().split(/\s+/).join(" "),
        tz: defaultTimeZone(),
        prompt: String(p.prompt || "").trim(),
        cwd: "",
        // Left out means none; a negative or non-numeric value is refused by validate.
        timeoutMin: p.timeoutMinutes === undefined || p.timeoutMinutes === null ? 0 : Math.round(Number(p.timeoutMinutes)),
        created: new Date().toISOString(),
      };
      // The directory as it resolves now (links followed): the run is held to
      // exactly this path, and pi.sh refuses to start one anywhere else.
      try { r.cwd = fs.realpathSync(path.resolve(String(p.cwd || process.cwd()))); } catch { return text(`cwd does not exist: ${p.cwd || process.cwd()}`, true); }
      if (!fs.statSync(r.cwd).isDirectory()) return text(`cwd is not a directory: ${r.cwd}`, true);
      const errs = validate(r, true);
      if (errs.length) return text(`Invalid routine: ${errs.join("; ")}`, true);
      const existing = loadRoutines(key).routines;
      const replacing = existing.some((x) => x.name === r.name);
      // Approval happens in pi's own UI, which shows the whole prompt
      // (scrolling) from this process's memory: no file the sandbox could
      // swap in and out while the owner reads. RPC and print modes have no
      // such view, so a routine can't be approved there.
      if (ctx.mode !== undefined && ctx.mode !== "tui") return text("Routines are approved in pi's terminal UI, which can show the whole prompt; this session has none.", true);
      // The runner's ledger refuses a version older than one it has seen: say
      // so now, not after the owner has read the whole prompt.
      const refusal = ledgerRefusal(r);
      if (refusal) return text(`Not created: the runner would refuse it (${refusal}; is the clock behind?).`, true);
      const bytes = Buffer.byteLength(r.prompt, "utf8");
      // Every line goes through visible(): the cwd (and anything else here)
      // may hold characters that would rewrite the screen.
      const head = [
        `${replacing ? "Replace" : "Create"} routine "${r.name}" on ${os.hostname()}?`,
        `Runs: "${r.cron}" (${r.tz}) — next ${nextText(r)}`,
        `In: ${r.cwd}   Timeout: ${timeoutText(r.timeoutMin)}`,
        "Unattended, until deleted: a fresh sandboxed pi each run, bash gated by the classifier; it may change things to fix them.",
        `Prompt: ${bytes.toLocaleString("en-US")} bytes, ${r.prompt.split("\n").length} lines, all of it below.` +
          (hasMarked(r) ? " ⟨U+…⟩ marks a control or invisible character." : ""),
      ];
      const ok = await showReview(ctx, head, r.prompt, `Approve routine "${r.name}"?`);
      if (!ok) return text("The owner declined. The routine was not saved; ask what they'd like changed.", true);
      // Only what the runner will load counts as created: saveChecked reads it
      // back the way the runner does, and puts the folder back if it won't load.
      const saved = saveChecked(r, key);
      if (typeof saved === "string") return text(`Not created: ${saved}.`, true);
      return text(`Routine "${r.name}" ${replacing ? "replaced" : "created"}. Next run: ${nextText(r)}. ` +
        "The pi-routines service on this VM runs it; results that need attention are sent to the owner. " +
        `Tell the owner: within a minute they get "routine ${r.name} ${replacing ? "changed" : "added"}" — ` +
        "that confirms the service took this version; if it doesn't appear, something else replaced it. " +
        "routine_list shows its last result.");
    },
  });

  pi.registerTool({
    name: "routine_list",
    label: "Routines",
    description: "List this VM's routines: schedule, next run, and what the last run found.",
    parameters: Type.Object({}),
    async execute() { return text(listText(key)); },
  });

  pi.registerTool({
    name: "routine_delete",
    label: "Delete routine",
    description: "Delete a routine by name, when the owner asks to stop it. The owner confirms on screen.",
    // One at a time with the message's other tool calls: pi stacks dialogs,
    // and a second one opening over this one could take the Enter meant for it.
    executionMode: "sequential",
    parameters: Type.Object({ name: Type.String() }),
    async execute(_id: string, p: any, _signal: any, _onUpdate: any, ctx: any) {
      const why = cannotManage(ctx);
      if (why) return text(why, true);
      const name = String(p.name);
      if (!loadRoutines(key).routines.some((r) => r.name === name)) return text(`No routine "${name}".\n${listText(key)}`, true);
      if (!(await ctx.ui.confirm(`Delete routine "${name}" on ${os.hostname()}?`, "It stops running; you can create it again later."))) {
        return text("The owner declined; the routine stays.", true);
      }
      return deleteRoutine(name) ? text(`Deleted routine "${name}".`) : text(`Could not delete "${name}".`, true);
    },
  });

  pi.registerTool({
    name: "routine_run",
    label: "Run routine now",
    description: "Ask the pi-routines service to run a routine now, outside its schedule (to test it). The result says when it will start.",
    parameters: Type.Object({ name: Type.String() }),
    async execute(_id: string, p: any, _signal: any, _onUpdate: any, ctx: any) {
      const why = cannotManage(ctx);
      if (why) return text(why, true);
      const name = String(p.name);
      if (!loadRoutines(key).routines.some((r) => r.name === name)) return text(`No routine "${name}".`, true);
      return text(`${requestRun(name)} Check routine_list afterwards for its result.`);
    },
  });

  pi.registerCommand("routines", {
    description: "List routines; '/routines delete <name>' or '/routines run <name>'",
    handler: async (args: string, ctx: any) => {
      const [verb, name] = args.trim().split(/\s+/);
      if (verb === "delete" && name) {
        ctx.ui.notify(deleteRoutine(name) ? `Deleted routine "${name}".` : `No routine "${name}".`, "info");
        return;
      }
      if (verb === "run" && name) {
        if (!loadRoutines(key).routines.some((r) => r.name === name)) { ctx.ui.notify(`No routine "${name}".`, "warning"); return; }
        ctx.ui.notify(requestRun(name), "info");
        return;
      }
      ctx.ui.notify(listText(key), "info");
    },
  });
}
