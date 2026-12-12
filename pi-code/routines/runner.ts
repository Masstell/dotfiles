// pi-routines: the service that fires routines (extensions/routines.ts).
//
// Runs as the owner (systemd, from the Ansible vm_base role), outside the
// sandbox, and starts each run through this repo's launcher (pi.sh), so every
// run gets the sandbox, the classifier and the keys exactly as an interactive
// pi does. Only routines signed with the owner's routine key run.
//
// Each minute: routines whose cron matches (in their own time zone), plus any
// asked to run now (<name>.run), are started — as many at once as are due
// (the arbiter queues what it can't serve), never two runs of one
// routine. A run's notify calls reach the owner as one message (through the
// machine's notify command, below); so does a run that fails to finish (once,
// until one finishes again), and any routine that appears, disappears or is
// refused. Minutes missed while the VM was down are
// not made up. Around DST changes it behaves like cron: a job pinned to an
// hour runs once when the clock falls back, and one skipped when it springs
// forward runs right after the gap.

import { constants as bufferConstants } from "node:buffer";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { everyHour, matchesWall, nextWall, parseCron, wallClock, wallKey, type Wall } from "../extensions/cron.ts";
import {
  TIMER_MAX_MS, atomicWrite, timeoutText, keptForNextRun, loadRoutines, readLedger, readRegular, readState, routinesDir,
  runPrompt, runnerStatusFile, writeLedger, writeState, type Ledger, type RoutineState, type SignedRoutine,
} from "../extensions/routines-core.ts";

const HERE = path.dirname(new URL(import.meta.url).pathname);
const HOME = os.homedir();
const HOST = os.hostname();
// No limit of our own on runs at once: the arbiter queues what it can't serve.
// PI_ROUTINES_MAX still sets one if the machine wants it.
// Read when used (not once at load), so a test can set it.
const maxParallel = () => (Number(process.env.PI_ROUTINES_MAX || "") > 0 ? Number(process.env.PI_ROUTINES_MAX) : Infinity);
// This repo's launcher by absolute path: not whatever `pi` PATH finds.
const PI = process.env.PI_LAUNCHER || path.resolve(HERE, "../pi.sh");
const KEY_FILE = path.join(HOME, ".config/pi-agent/routine.key");
const POSTS_PER_HOUR = 6;

const MAX_STRING_LENGTH = bufferConstants.MAX_STRING_LENGTH;
const log = (...a: unknown[]) => console.log(new Date().toISOString(), ...a);

// ---------------------------------------------------------------- run parsing

function textOf(msg: any): string {
  if (!Array.isArray(msg?.content)) return typeof msg?.content === "string" ? msg.content : "";
  return msg.content.filter((p: any) => p?.type === "text").map((p: any) => p.text).join("\n");
}

export type RunResult = { ok: boolean; error?: string; summary: string; notes: string[]; lastError?: string };

/** Fold one pi --mode json event line into a run's result. Only the last
 *  assistant message decides whether the run ended in an error (pi retries). */
export function foldEvent(r: RunResult, line: string) {
  let ev: any;
  try { ev = JSON.parse(line); } catch { return; }
  if (ev?.type === "tool_execution_start" && ev.toolName === "notify") {
    const m = String(ev.args?.message || "").trim();
    if (m) r.notes.push(m);
  } else if (ev?.type === "message_end" && ev.message?.role === "assistant") {
    const t = textOf(ev.message).trim();
    if (t) r.summary = t;
    r.lastError = ev.message.stopReason === "error" ? String(ev.message.errorMessage || "model error") : undefined;
  }
}

/** Split a byte stream into lines of any size. Bytes are kept until a line
 *  ends and only then decoded, so a character split across reads stays whole.
 *  The one line that can't be handled is one longer than V8's largest string
 *  (buffer.constants.MAX_STRING_LENGTH): it is reported to `tooLong`, not dropped silently. */
export function lineReader(onLine: (line: string) => void, tooLong: (bytes: number) => void, maxChars = MAX_STRING_LENGTH) {
  let parts: Buffer[] = [];
  let size = 0;
  const emit = () => {
    const line = parts.length === 1 ? parts[0] : Buffer.concat(parts, size);
    parts = []; size = 0;
    // UTF-8 decodes to at most one UTF-16 unit per byte (the true count can only be lower).
    if (line.length > maxChars) {
      let chars = 0;
      try { chars = line.toString("utf8").length; } catch { chars = Infinity; }
      if (chars > maxChars) { tooLong(line.length); return; }
    }
    onLine(line.toString("utf8"));
  };
  return {
    push(d: Buffer) {
      let from = 0;
      let i;
      while ((i = d.indexOf(0x0a, from)) >= 0) {
        parts.push(d.subarray(from, i)); size += i - from;
        emit();
        from = i + 1;
      }
      if (from < d.length) { parts.push(d.subarray(from)); size += d.length - from; }
    },
    end() { if (size) emit(); },
  };
}

/** Defuse chat mentions (@room, @user:server) in text a run produced. */
export function defuse(t: string): string {
  return t.replace(/@/g, "@​");
}

type Msg = { text: string; kind: "note" | "fail" | "ok" };
/** What to post after a run, given the previous state. */
export function alertsFor(name: string, prev: RoutineState, res: RunResult): Msg[] {
  const messages: Msg[] = [];
  if (res.notes.length) messages.push({ kind: "note", text: `🔔 ${HOST} · ${name}: ${defuse(res.notes.join(" | "))}` });
  if (!res.ok && !prev.failing) messages.push({ kind: "fail", text: `⚠️ ${HOST} · routine ${name} could not run: ${defuse(res.error || "?")}` });
  if (res.ok && prev.failing) messages.push({ kind: "ok", text: `✅ ${HOST} · routine ${name} is running again.` });
  return messages;
}

// ---------------------------------------------------------------- process tree

function killTree(pid: number, sig: NodeJS.Signals) {
  const kids = new Map<number, number[]>();
  try {
    for (const d of fs.readdirSync("/proc")) {
      if (!/^\d+$/.test(d)) continue;
      try {
        const stat = fs.readFileSync(`/proc/${d}/stat`, "utf8");
        const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
        if (!kids.has(ppid)) kids.set(ppid, []);
        kids.get(ppid)!.push(Number(d));
      } catch { /* exited */ }
    }
  } catch { /* no /proc */ }
  const order: number[] = [];
  const walk = (p: number) => { for (const k of kids.get(p) || []) walk(k); order.push(p); };
  walk(pid);
  for (const p of order) { try { process.kill(p, sig); } catch { /* gone */ } }
  return order;
}

// ---------------------------------------------------------------- delivery
// The runner doesn't know where alerts go. It hands each message, on stdin,
// to the notify command: the executable at PI_ROUTINES_NOTIFY, or
// ~/.config/pi-agent/notify. Exit 0 means delivered. Whatever sends it —
// chat, push, mail — is the machine's config (Ansible), not this repo's.
// With no command, messages are logged and wait in the outbox.

const NOTIFY_TIMEOUT_MS = 30_000;
const notifyCmd = () => process.env.PI_ROUTINES_NOTIFY || path.join(HOME, ".config/pi-agent/notify");

// Synapse refuses an event over 65,536 bytes (its max_event_size), measured
// as the event's JSON: the body JSON-escaped plus the envelope (room, sender,
// auth and prev events, hashes, signatures). That, not a limit of ours, is
// why a long alert goes out as several messages, each body at most
// PART_MAX_BYTES once JSON-escaped, leaving ~5 KB for the envelope.
export const PART_MAX_BYTES = 60_000;
const LABEL_BYTES = 24;   // room for the "(12/34) " in front of each part
// Room kept in every part for the rate-limit note (budgetNote, ~110 bytes;
// the rest for a long zone name or count) that the last part sent may carry,
// so adding it never changes how an alert is split.
const NOTE_BYTES = 240;

/** An alert as the messages it is posted as: itself if it fits, else parts
 *  labelled (1/n)..(n/n), split at line ends where it can. */
export function splitAlert(text: string, max = PART_MAX_BYTES): string[] {
  const size = (t: string) => Buffer.byteLength(JSON.stringify(t), "utf8") - 2;
  if (size(text) <= max - NOTE_BYTES) return [text];
  const room = max - LABEL_BYTES - NOTE_BYTES;
  const pieces: string[] = [];
  for (const line of text.split("\n")) {
    if (size(line) <= room) { pieces.push(line); continue; }
    let cur = "";
    let used = 0;
    for (const ch of line) {
      const c = size(ch);
      if (used + c > room) { pieces.push(cur); cur = ""; used = 0; }
      cur += ch; used += c;
    }
    pieces.push(cur);
  }
  const parts: string[] = [];
  let cur: string | undefined;
  let used = 0;
  for (const p of pieces) {
    const c = size(p);
    if (cur !== undefined && used + 2 + c <= room) { cur += "\n" + p; used += 2 + c; }   // "\n" escapes to 2 bytes
    else { if (cur !== undefined) parts.push(cur); cur = p; used = c; }
  }
  if (cur !== undefined) parts.push(cur);
  return parts.map((p, i) => `(${i + 1}/${parts.length}) ${p}`);
}

/** Deliver one alert, split as splitAlert does, skipping the first `skip`
 *  parts (already delivered) and sending at most `budget` parts. When the
 *  budget runs out with this alert, `note(parts left unsent)` is added to the
 *  last part it allows. `onSent(parts out so far)` is called after each part
 *  that went out. Returns how many parts have gone out in all, out of
 *  `total`; it stops at the first part that fails. */
export async function deliverParts(body: string, skip = 0, budget = Infinity,
  note?: (left: number) => string, onSent?: (sent: number) => void): Promise<{ sent: number; total: number }> {
  const parts = splitAlert(body);
  let sent = skip;
  const last = Math.min(parts.length, skip + Math.max(0, budget));
  // The budget runs out with this alert's last part sent (or before the end).
  const usesUp = !!note && last - skip >= budget;
  while (sent < last) {
    const text = usesUp && sent === last - 1 ? `${parts[sent]}\n${note!(parts.length - last)}` : parts[sent];
    if (!(await deliverOne(text))) break;
    sent++;
    onSent?.(sent);
  }
  return { sent, total: parts.length };
}

/** Deliver one alert, in as many messages as it takes; false unless all went out. */
export async function deliver(body: string): Promise<boolean> {
  const r = await deliverParts(body);
  return r.sent === r.total;
}

let posting = 0;
/** Deliver one message; false if it didn't go out (no command, or it failed). */
async function deliverOne(body: string): Promise<boolean> {
  const cmd = notifyCmd();
  try { fs.accessSync(cmd, fs.constants.X_OK); } catch {
    log(`notify: no notify command (${cmd}) — message only logged:`, body);
    return false;
  }
  posting++;
  try {
    return await new Promise<boolean>((resolve) => {
      let err = "";
      let done = false;
      const finish = (ok: boolean, why?: string) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (!ok) log(`notify: ${why}${err.trim() ? `: ${err.trim().slice(0, 500)}` : ""} — message:`, body);
        resolve(ok);
      };
      let child: ReturnType<typeof spawn>;
      try {
        child = spawn(cmd, [], { stdio: ["pipe", "ignore", "pipe"], env: { ...process.env, PI_ROUTINES_HOST: HOST } });
      } catch (e: any) { finish(false, e.message); return; }
      const timer = setTimeout(() => { try { child.kill("SIGKILL"); } catch { /* gone */ } finish(false, "timed out"); }, NOTIFY_TIMEOUT_MS);
      child.stderr!.on("data", (d) => { if (err.length < 2000) err += d; });
      child.on("error", (e) => finish(false, e.message));
      child.on("close", (code) => finish(code === 0, `exited with ${code}`));
      child.stdin!.on("error", () => { /* reported by close */ });
      child.stdin!.end(body);
    });
  } finally {
    posting--;
  }
}

// ---------------------------------------------------------------- outbox
// Messages that must not be lost (a failure, a recovery, a routine change)
// wait here until the notify command takes them, retried every tick. A failure counts as
// told (state.failing) only once its message went out.

type OutMsg = { id: string; text: string; routine?: string; kind?: string; sent?: number };   // sent: parts already out
const outboxFile = () => path.join(process.env.PI_ROUTINES_STATE_DIR || path.join(HOME, ".local/state/pi-routines"), "outbox.json");
const OUTBOX_MAX_BYTES = 1 << 20;
function readOutbox(): OutMsg[] { try { const o = JSON.parse(readRegular(outboxFile(), OUTBOX_MAX_BYTES) || "[]"); return Array.isArray(o) ? o : []; } catch { return []; } }
/** Every outbox change is a synchronous read-modify-write of the file (atomic
 *  rename), so nothing written while a post is in flight is lost. */
function editOutbox(f: (o: OutMsg[]) => OutMsg[]) {
  fs.mkdirSync(path.dirname(outboxFile()), { recursive: true, mode: 0o700 });
  // No count limit: everything queued while the notify command is down goes
  // out later. The only bound is readOutbox's 1 MiB read gate; past it the
  // oldest messages are dropped (and logged) so the file stays readable.
  let out = f(readOutbox());
  let text = JSON.stringify(out, null, 2) + "\n";
  let dropped = 0;
  while (out.length > 1 && Buffer.byteLength(text) > OUTBOX_MAX_BYTES) {
    out = out.slice(1); dropped++;
    text = JSON.stringify(out, null, 2) + "\n";
  }
  if (dropped) log(`outbox: dropped the ${dropped} oldest undelivered message(s) to stay under ${OUTBOX_MAX_BYTES} bytes`);
  atomicWrite(outboxFile(), text);
}
/** Drop a routine's pending fail/ok message that a newer run made stale. */
function dropPending(routine: string, kind: string) {
  if (readOutbox().some((m) => m.routine === routine && m.kind === kind)) editOutbox((o) => o.filter((m) => !(m.routine === routine && m.kind === kind)));
}
function enqueue(text: string, routine?: string, kind?: string) {
  editOutbox((o) => {
    // A failure still waiting to go out isn't queued twice.
    if (routine && o.some((m) => m.routine === routine && m.kind === kind)) return o;
    return [...o, { id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`, text, routine, kind }];
  });
}
/** Set a routine's state fields from the current file (synchronous, so it
 *  never overwrites what another step just wrote). */
function patchState(name: string, patch: RoutineState) {
  writeState(name, { ...readState(name), ...patch });
}
let flushing = false;
/** Send what the outbox holds, oldest first, stopping at the first message
 *  that doesn't go out (the channel is down: the rest waits for the next
 *  tick). Only failure, recovery, "still going", change and refusal notices
 *  are queued, and they go out whatever the hourly budget (each is sent once
 *  per change), though each message still counts against it. A run's own
 *  alerts are not queued: they are sent when the run ends, within the
 *  budget, or not at all. */
export async function flushOutbox() {
  if (flushing) return;
  flushing = true;
  try {
    for (;;) {
      const next = readOutbox()[0];
      if (!next) break;
      const already = Number(next.sent) || 0;
      // Progress is saved after each part, so a restart partway through a
      // long message sends only the parts that hadn't gone out.
      const d = await deliverParts(next.text, already, Infinity, undefined, (sent) => {
        if (next.routine) countPost(next.routine);
        editOutbox((o) => o.map((m) => (m.id === next.id ? { ...m, sent } : m)));
      });
      if (d.sent < d.total) break;
      // Remove it by id from the file as it is now, not from a stale copy.
      let still = false;
      editOutbox((o) => { still = o.some((m) => m.id === next.id); return o.filter((m) => m.id !== next.id); });
      // A failure counts as told only once it went out (and wasn't made stale meanwhile).
      if (still && next.routine && (next.kind === "fail" || next.kind === "ok")) patchState(next.routine, { failing: next.kind === "fail" });
    }
  } finally { flushing = false; }
}

/** A routine's alerts may post POSTS_PER_HOUR messages an hour: each
 *  message counts, so a long alert split into parts uses one per part. The
 *  posts of the last hour, how many are left, and when the next frees up. */
export function postBudget(state: RoutineState, now: number): { posts: string[]; left: number; until: number } {
  const posts = (Array.isArray(state.posts) ? state.posts : []).filter((t) => now - Date.parse(t) < 3600_000);
  const oldest = posts.length ? Math.min(...posts.map((t) => Date.parse(t))) : now;
  return { posts, left: Math.max(0, POSTS_PER_HOUR - posts.length), until: oldest + 3600_000 };
}

/** The note on the message that uses up the budget: `left` parts of this
 *  alert didn't fit and are dropped. The time is when the hour rolls over for
 *  this routine, when its oldest post of the hour ages out. */
export function budgetNote(b: { until: number }, left: number, tz?: string): string {
  let at = new Date(b.until).toISOString().slice(11, 16) + " UTC";
  try { if (tz) at = new Date(b.until).toLocaleTimeString("en-US", { timeZone: tz, hour: "numeric", minute: "2-digit", timeZoneName: "short" }).replace(/\s+/g, " "); } catch { /* bad zone: UTC */ }
  const more = left ? `; ${left} more part${left === 1 ? "" : "s"} of this alert not sent` : "";
  return `(muted until ${at}: ${POSTS_PER_HOUR} messages per routine per hour${more})`;
}

/** Count one message posted for a routine (onto its state as it is now). */
function countPost(name: string) {
  try {
    const s = readState(name);
    writeState(name, { ...s, posts: [...postBudget(s, Date.now()).posts, new Date().toISOString()] });
  } catch (e: any) { log(`routine ${name}: post not counted: ${e.message}`); }
}

// ---------------------------------------------------------------- runs

const running = new Map<string, number>();   // routine -> pid (0 while starting)
// Runs waiting for a slot (PI_ROUTINES_MAX). What made one due is recorded
// only when it starts: its run-now request is taken, or its scheduled minute
// marked as run. A run that never starts (the runner restarts for new code
// first) so leaves the request in the folder and the minute unrecorded.
type Queued = { r: SignedRoutine; requested: boolean; wall?: string };
const queue: Queued[] = [];

export function run(r: SignedRoutine): Promise<void> {
  return new Promise((resolve) => {
    const prev = readState(r.name);
    const start = new Date();
    const cwd = r.cwd;
    const res: RunResult = { ok: false, summary: "", notes: [] };
    let stderr = "";
    let timedOut = false;
    let spawnError = "";
    let timer: ReturnType<typeof setTimeout> | undefined;
    let done = false;
    running.set(r.name, 0);
    // Shown by routine_list and /routines while the run lasts.
    try { patchState(r.name, { runningSince: start.toISOString() }); } catch (e: any) { log(`run ${r.name}: state not saved: ${e.message}`); }
    const finish = async (code: number | null) => {
      if (done) return;
      done = true;
      if (timer) clearTimeout(timer);
      res.ok = !timedOut && !spawnError && code === 0 && !!res.summary && !res.lastError;
      res.error = spawnError ? `could not start pi: ${spawnError}`
        : timedOut ? `timed out after ${r.timeoutMin} min`
        : res.lastError ? res.lastError.slice(0, 300)
        : code !== 0 ? `pi exited with ${code}: ${stderr.trim().split("\n").slice(-3).join(" ").slice(0, 300)}`
        : !res.summary ? "pi gave no answer" : undefined;
      // It has ended: no longer "running" before anything is delivered, so
      // a tick while the alerts below go out can't call it still going.
      try { patchState(r.name, { runningSince: undefined }); } catch (e: any) { log(`run ${r.name}: state not saved: ${e.message}`); }
      dropPending(r.name, res.ok ? "fail" : "ok");
      dropPending(r.name, "stuck");   // it did end: a "still going" not yet sent is stale
      // Only the fields a run owns; written onto the state as it is at that
      // moment (an outbox flush may have set `failing`, and each message
      // sent adds to `posts`, meanwhile).
      const state: RoutineState = {
        lastStart: start.toISOString(), lastEnd: new Date().toISOString(), lastOk: res.ok,
        // Kept as much as the next run's prompt can carry, no more: the state
        // file stays small, so the rate limit and `failing` it holds survive.
        lastError: res.error, ...keptForNextRun(r, res.summary, res.notes),
        runs: (prev.runs || 0) + 1, runningSince: undefined,
      };
      for (const m of alertsFor(r.name, prev, res)) {
        if (m.kind === "note") {
          // Each message posted counts against the hourly budget; when it
          // runs out partway, the rest of the alert isn't sent and the last
          // part that is says so. A part that didn't go out isn't counted.
          const b = postBudget(readState(r.name), Date.now());
          if (b.left <= 0) { log(`run ${r.name}: notify muted (rate limit): ${m.text}`); continue; }
          const d = await deliverParts(m.text, 0, b.left, (left) => budgetNote(b, left, r.tz), () => countPost(r.name));
          if (d.sent < d.total) log(`run ${r.name}: notify: ${d.sent} of ${d.total} parts went out${d.sent === b.left ? " (hourly limit reached)" : ""}`);
        } else {
          enqueue(m.text, r.name, m.kind);
        }
      }
      try { patchState(r.name, state); } catch (e: any) { log(`run ${r.name}: state not saved: ${e.message}`); }
      log(`run ${r.name}: ${res.ok ? "done" : `failed: ${res.error}`}${res.notes.length ? `; notified: ${res.notes.join(" | ")}` : ""}`);
      await flushOutbox();
      // A tick during the delivery above may have queued one anyway.
      dropPending(r.name, "stuck");
      running.delete(r.name);
      resolve();
      pump();
    };
    if (!fs.existsSync(cwd)) { spawnError = `start directory ${cwd} is gone`; void finish(null); return; }
    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(PI, ["--mode", "json", "-p", "--no-session", runPrompt(r, HOST, prev, start)], {
        cwd, stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, PI_ROUTINE: r.name, PI_ROUTINE_CWD: cwd, PI_ROUTINES_RUNNER_MAIN: "" },
      });
    } catch (e: any) { spawnError = e?.code || e?.message || String(e); void finish(null); return; }
    log(`run ${r.name}: start in ${cwd}`);
    child.on("error", (e: any) => { spawnError = e?.code || e?.message || String(e); void finish(null); });
    if (child.pid) running.set(r.name, child.pid);
    const lines = lineReader((line) => foldEvent(res, line), (bytes) =>
      log(`run ${r.name}: an event line of ${bytes} bytes is longer than Node can hold as a string (${MAX_STRING_LENGTH} characters); it was not read`));
    child.stdout!.on("data", (d: Buffer) => lines.push(d));
    child.stderr!.on("data", (d) => { stderr = (stderr + d.toString()).slice(-4000); });
    // A timeout past Node's timer limit (TIMER_MAX_MS) is no timeout.
    const timeoutMs = r.timeoutMin * 60_000;
    if (r.timeoutMin > 0 && timeoutMs <= TIMER_MAX_MS) timer = setTimeout(() => {
      timedOut = true;
      if (!child.pid) return;
      const tree = killTree(child.pid, "SIGTERM");
      setTimeout(() => { for (const p of tree) { try { process.kill(p, "SIGKILL"); } catch { /* gone */ } } }, 5000).unref();
    }, timeoutMs);
    child.on("close", (code) => {
      lines.end();
      void finish(code);
    });
  });
}

function pump() {
  while (!draining && running.size < maxParallel() && queue.length) {
    const { r, requested, wall } = queue.shift()!;
    if (running.has(r.name)) continue;   // its request (if any) stays for the next tick
    if (requested) clearRequest(r.name);
    if (wall) { try { patchState(r.name, { lastWall: wall }); } catch (e: any) { log(`run ${r.name}: state not saved: ${e.message}`); } }
    run(r).catch((e) => log(`run ${r.name}: ${e?.message || e}`));
  }
}

// ---------------------------------------------------------------- scheduling

function readKey(): string {
  return (readRegular(KEY_FILE) || "").trim();
}

/** Run-now requests: regular <name>.run files, left in the folder. A
 *  request is removed when its run starts (clearRequest), or when no routine
 *  has its name. Anything else with that name (a directory, a FIFO, a link)
 *  is ignored. */
export function pendingRequests(dir = routinesDir()): Set<string> {
  const out = new Set<string>();
  let files: string[] = [];
  try { files = fs.readdirSync(dir).filter((f) => f.endsWith(".run")); } catch { return out; }
  for (const f of files) {
    try { if (fs.lstatSync(path.join(dir, f)).isFile()) out.add(f.slice(0, -4)); } catch { /* raced */ }
  }
  return out;
}
export function clearRequest(name: string, dir = routinesDir()) {
  try { fs.unlinkSync(path.join(dir, `${name}.run`)); } catch { /* gone */ }
}
/** Run-now requests, removed as they are read (tests). */
export function takeRequests(dir = routinesDir()): Set<string> {
  const out = pendingRequests(dir);
  for (const n of out) clearRequest(n, dir);
  return out;
}

/** Which routines start at this tick. `prevTick` is the previous tick's time
 *  (undefined at startup): a wall minute a spring-forward jump skipped since
 *  then is caught up for hour-pinned jobs, and a wall minute that repeats
 *  when clocks fall back doesn't start them twice. */
export function dueRoutines(
  routines: SignedRoutine[], now: number, requested: Set<string>,
  states: Record<string, RoutineState>, prevTick?: number,
): { due: SignedRoutine[]; wall: Record<string, string> } {
  const due: SignedRoutine[] = [];
  const wall: Record<string, string> = {};
  for (const r of routines) {
    const st = states[r.name] || {};
    if (requested.has(r.name)) {
      due.push(r); continue;
    }
    let c;
    try { c = parseCron(r.cron); } catch { continue; }
    const w = wallClock(now, r.tz);
    const key = wallKey(w);
    const cands: Wall[] = [w];
    // Ticks a minute or two apart (not after downtime: nothing is made up).
    if (prevTick !== undefined && now - prevTick <= 150_000 && !everyHour(c)) {
      let p = nextWall(wallClock(prevTick, r.tz));
      for (let i = 0; i < 120 && wallKey(p) < key; i++, p = nextWall(p)) cands.push(p);
    }
    if (!cands.some((x) => matchesWall(c!, x))) continue;
    const [lastTz, lastKey] = String(st.lastWall || "").split("|");
    if (!everyHour(c) && lastTz === r.tz && lastKey && lastKey >= key) continue;
    due.push(r);
    wall[r.name] = `${r.tz}|${key}`;
  }
  return { due, wall };
}

let prevTick: number | undefined;
let lastIgnored = "";

/** Keep the ledger: record new and changed routines, tombstone deleted ones,
 *  and tell the owner about each change and anything refused. */
let lastRefusedPost = 0;
function reconcile(routines: SignedRoutine[], ignored: string[], refused: number, ledger: Ledger, complete: boolean) {
  let changed = false;
  for (const r of routines) {
    const seen = ledger[r.name];
    if (!seen || seen.gone || seen.created !== r.created) {
      enqueue(`🗓️ ${HOST} · routine ${r.name} ${seen && !seen.gone ? "changed" : "added"}: "${r.cron}" (${r.tz}) in ${r.cwd}`);
      ledger[r.name] = { created: r.created };
      changed = true;
    }
  }
  const live = new Set(routines.map((r) => r.name));
  // Record deletions only when every file was read with the key: a missing
  // key or an unreadable folder must not tombstone routines for good.
  for (const [name, e] of complete ? Object.entries(ledger) : []) {
    if (!e.gone && !live.has(name)) {
      enqueue(`🗑️ ${HOST} · routine ${name} was deleted (or stopped being valid).`);
      ledger[name] = { ...e, gone: true };
      changed = true;
    }
  }
  if (changed) writeLedger(ledger);
  const ig = ignored.join("; ");
  if (ig !== lastIgnored) {
    if (ig) log(`ignored: ${ig}`);
    // At most one refusal notice an hour: planting junk each minute can't flood the room.
    if (ig && Date.now() - lastRefusedPost >= 3600_000) {
      enqueue(`🚫 ${HOST} · pi-routines refused ${refused} file(s) in ~/.local/share/pi-routines: ${defuse(ig).slice(0, 1000)}`);
      lastRefusedPost = Date.now();
    }
    lastIgnored = ig;
  }
}

export function tick(now = Date.now()) {
  const ledger = readLedger();
  const { routines, ignored, refused, complete } = loadRoutines(readKey(), routinesDir(), ledger);
  reconcile(routines, ignored, refused, ledger, complete);
  // Restarting for new code: no run starts. Run-now requests stay in the
  // folder for the new runner; scheduled minutes missed meanwhile aren't made
  // up, as after any restart.
  if (draining) {
    prevTick = now;
    void flushOutbox();
    return;
  }
  const requested = pendingRequests();
  // A request for no routine is dropped; the others are taken when their run starts.
  for (const n of requested) if (!routines.some((r) => r.name === n)) { clearRequest(n); requested.delete(n); }
  const states: Record<string, RoutineState> = {};
  for (const r of routines) states[r.name] = readState(r.name);
  const { due, wall } = dueRoutines(routines, now, requested, states, prevTick);
  prevTick = now;
  for (const r of routines) {
    // A run the runner isn't doing (it stopped or restarted mid-run) is over.
    if (states[r.name].runningSince && !running.has(r.name)) { patchState(r.name, { runningSince: undefined }); states[r.name] = readState(r.name); }
  }
  for (const r of due) {
    if (running.has(r.name)) {
      // A run-now request waits (its file stays) and starts once this run ends.
      if (wall[r.name]) log(`run ${r.name}: skipped, previous run still going`);
      // There is no timeout unless one was set, so a run that hangs would
      // block its routine silently: the first skip of each run says so, once.
      const st = readState(r.name);
      if (st.runningSince && st.stuckTold !== st.runningSince) {
        enqueue(`⏳ ${HOST} · routine ${r.name}: a run was due, but the one started ${st.runningSince} is still going, so it was skipped. ` +
          `Further runs are skipped while it lasts (no more messages about it); ${timeoutText(r.timeoutMin) === "none" ? "it has no timeout" : `its timeout is ${timeoutText(r.timeoutMin)}`}.`, r.name, "stuck");
        patchState(r.name, { stuckTold: st.runningSince });
      }
      continue;
    }
    if (queue.some((q) => q.r.name === r.name)) { if (wall[r.name]) log(`run ${r.name}: skipped, previous run still waiting to start`); continue; }
    queue.push({ r, requested: requested.has(r.name), wall: wall[r.name] });
  }
  pump();
  void flushOutbox();
}

// ---------------------------------------------------------------- code updates
// The dotfiles timer updates this code in place but can't restart a system
// service, so the runner watches its own sources. Once they change it
// drains: it starts no new run, lets the running ones end, then exits, and
// systemd (Restart=always) starts the new code. There is no timeout unless a
// routine sets one, so a run that hangs holds the update (and every routine)
// back for as long as it hangs: the owner is told once, naming the run, so
// they can stop it.

let draining = false;
let drainTold = false;
let drainingSince = "";

/** Called each minute with whether the sources changed since start. True:
 *  nothing is running, queued or being posted, so exit now. */
export function updateCheck(changed: boolean): boolean {
  if (!changed) return false;
  if (!draining) {
    draining = true;
    // Queued runs haven't started, so nothing marks them as run: a run-now
    // request is still in the folder for the new runner, and a scheduled
    // minute is unrecorded (the new runner starts it if it is still due).
    for (const { r, requested } of queue.splice(0)) log(`run ${r.name}: not started, restarting for a code update${requested ? " (its run-now request is left for the new runner)" : ""}`);
    log("code updated; no new runs start, restarting once the running ones end");
  }
  // routine_run and /routines read this, to say why a run-now waits.
  try {
    atomicWrite(runnerStatusFile(), JSON.stringify({ drainingSince: drainingSince ||= new Date().toISOString(), waitingOn: [...running.keys()] }) + "\n");
  } catch (e: any) { log(`runner status not saved: ${e.message}`); }
  if (!running.size && !queue.length && !posting && !flushing) return true;
  if (running.size && !drainTold) {
    drainTold = true;
    const runs = [...running].map(([name, pid]) => `${name} (started ${readState(name).runningSince || "?"}${pid ? `, pid ${pid}` : ""})`);
    enqueue(`⏳ ${HOST} · pi-routines has a code update waiting for ${runs.length === 1 ? "a run" : "runs"} to end: ${runs.join(", ")}. ` +
      "No routine starts until then. A run with no timeout can go on indefinitely; stop it to let the update go ahead.");
    void flushOutbox();
  }
  return false;
}

/** Test hook: wait until no run is going or queued. */
export async function idle() {
  while (running.size || queue.length || flushing || posting) await new Promise((r) => setTimeout(r, 20));
}
export const _internals = {
  readOutbox, enqueue,
  resetTicks: () => { prevTick = undefined; lastIgnored = ""; lastRefusedPost = 0; },
  resetDrain: () => { draining = false; drainTold = false; drainingSince = ""; fs.rmSync(runnerStatusFile(), { force: true }); },
};

// ---------------------------------------------------------------- main

// The sources watched for a code update (see updateCheck).
const SOURCES = ["runner.ts", "../extensions/routines-core.ts", "../extensions/cron.ts"].map((f) => path.resolve(HERE, f));
const sourceStamp = () => SOURCES.map((f) => { try { return fs.statSync(f).mtimeMs; } catch { return 0; } }).join(",");

function schedule() {
  // A second into each minute, so the minute being checked is unambiguous.
  const now = Date.now();
  setTimeout(() => {
    try { tick(); } catch (e: any) { log("tick failed:", e?.message || e); }
    schedule();
  }, 60_000 - (now % 60_000) + 1000);
}

if (process.env.PI_ROUTINES_RUNNER_MAIN === "1") {
  const startStamp = sourceStamp();
  log(`pi-routines on ${HOST}: ${Number.isFinite(maxParallel()) ? `up to ${maxParallel()}` : "no limit on"} runs at once, launcher ${PI}`);
  // A drain notice left by the runner this one replaces is over.
  try { fs.rmSync(runnerStatusFile(), { force: true }); } catch { /* none */ }
  process.on("unhandledRejection", (e: any) => log("unhandled:", e?.stack || e));
  process.on("uncaughtException", (e: any) => log("uncaught:", e?.stack || e));
  const stop = () => {
    for (const pid of running.values()) if (pid) killTree(pid, "SIGTERM");
    setTimeout(() => process.exit(0), 3000).unref();
  };
  process.on("SIGTERM", stop);
  process.on("SIGINT", stop);
  schedule();
  // Half a minute off the ticks, so a restart never swallows a due minute.
  setTimeout(() => setInterval(() => {
    if (updateCheck(sourceStamp() !== startStamp)) { log("code updated; restarting"); process.exit(0); }
  }, 60_000), 60_000 - (Date.now() % 60_000) + 30_000);
}
