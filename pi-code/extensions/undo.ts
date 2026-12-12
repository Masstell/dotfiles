// Undo, the way Claude Code's checkpoints work: each prompt you send starts a
// checkpoint, and just before pi's own edit or write tool changes a file, the
// file's content as it was (or the fact that it didn't exist yet) is saved,
// once per file per checkpoint. /undo puts the files pi changed back as they
// were before the prompt you pick, and deletes files pi created since then.
// Only edit/write changes are tracked: what bash (or a worker) changes isn't,
// like Claude Code. The conversation isn't rewound either (/tree does that).
//
// Saved contents live in a folder of their own per project (pi.sh:
// PI_UNDO_DIR, ~/.local/state/pi-undo/<project>/files), never in the
// project's .git; the checkpoints themselves are entries in the session.
// The sandboxed agent can write that folder, so a saved content is used only
// if it still matches its SHA-256 (its file name), nothing there is ever run,
// and a restore only writes inside the project, which the agent could change
// directly anyway.
//
// Like Claude Code (cleanupPeriodDays, default 30), saved contents go 30 days
// after they were last used: each session start deletes copies no checkpoint
// of that session needs that haven't been saved or reused for 30 days. A
// session marks the copies its kept checkpoints need as used when it starts
// and at each new checkpoint, so one in use keeps its copies however long it
// runs, whatever other sessions clean up: marking leaves a marker file that a
// concurrent cleanup checks before deleting (Store.keep, Store.cleanup).

import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const ENTRY = "homelab-undo";            // a checkpoint: { v: 2, id, prompt, time }
const FILE_ENTRY = "homelab-undo-file";  // a file's content before a checkpoint touched it
const KEEP = 100;                        // checkpoints kept per session, like Claude Code (empty ones go first: see prune)
const CLEANUP_DAYS = 30;                 // Claude Code's cleanupPeriodDays default

/** A file as it was: its content's hash and mode; hash null if it didn't
 *  exist, or, with `link`, if it was a symbolic link to `link`. */
export type Backup = { hash: string | null; mode?: number; link?: string };
export type Checkpoint = { id: string; prompt: string; time: string; files: Map<string, Backup> };

/** Saved file contents, each named by its SHA-256. */
export class Store {
  constructor(readonly dir: string) {}

  prepare() {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    const st = fs.lstatSync(this.dir);
    if (!st.isDirectory()) throw new Error(`${this.dir} is not a folder`);
  }

  put(data: Buffer): string {
    const hash = createHash("sha256").update(data).digest("hex");
    // Reused: its age starts again. Another session's cleanup may delete it
    // between the check and the touch (see cleanup); if it is gone after
    // the touch, it is written again.
    if (this.get(hash)) { this.touch(hash); if (fs.lstatSync(path.join(this.dir, hash), { throwIfNoEntry: false })?.isFile()) return hash; }
    this.prepare();
    // A fresh temp name, then rename: nothing planted in the folder is written through.
    const tmp = path.join(this.dir, `.${hash}.${randomBytes(6).toString("hex")}.tmp`);
    fs.writeFileSync(tmp, data, { mode: 0o600, flag: "wx" });
    fs.renameSync(tmp, path.join(this.dir, hash));
    return hash;
  }

  /** The content saved under `hash`, or undefined if it's missing or was changed. */
  get(hash: string): Buffer | undefined {
    if (!/^[0-9a-f]{64}$/.test(hash)) return undefined;
    return this.read(path.join(this.dir, hash), hash);
  }

  /** A plain file's content, if it matches `hash`. */
  private read(file: string, hash: string): Buffer | undefined {
    let fd: number | undefined;
    try {
      fd = fs.openSync(file, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      if (!fs.fstatSync(fd).isFile()) return undefined;
      const data = fs.readFileSync(fd);
      return createHash("sha256").update(data).digest("hex") === hash ? data : undefined;
    } catch { return undefined; } finally { if (fd !== undefined) try { fs.closeSync(fd); } catch { /* ignore */ } }
  }

  /** Keep a copy a checkpoint needs, as just used. Another session's
   *  cleanup may be deleting it at the same moment, so keep first leaves a
   *  marker (.<hash>.<random>.keep, created O_EXCL) that cleanup looks for
   *  after it has set a copy aside and before it deletes it: a keep that has
   *  started by then wins, and cleanup puts the copy back. Then keep touches
   *  the copy, or, if it is set aside right now, writes it again from the one
   *  set aside, as put() does. One that cleanup had already decided to
   *  delete before this keep started is gone, as it would be had this keep
   *  come a moment later: that copy wasn't used for 30 days. False if it
   *  can't be found. */
  keep(hash: string): boolean {
    if (!/^[0-9a-f]{64}$/.test(hash)) return false;
    const p = path.join(this.dir, hash);
    const marker = path.join(this.dir, `.${hash}.${randomBytes(6).toString("hex")}.keep`);
    try { fs.writeFileSync(marker, "", { flag: "wx", mode: 0o600 }); } catch { return false; }
    try {
      // With the marker down, no cleanup deletes it: it is at p, or set
      // aside (and on its way back). Look until it is found in one of those,
      // or a listing shows neither.
      for (;;) {
        this.touch(hash);
        const st = fs.lstatSync(p, { throwIfNoEntry: false });
        if (st?.isFile()) return true;
        if (st) return false;   // something else under its name
        let names: string[] = [];
        try { names = fs.readdirSync(this.dir); } catch { return false; }
        // Moved while we looked (set aside, or put back): look again.
        let moved = names.includes(hash);
        for (const f of names) {
          if (!f.startsWith(`.${hash}.`) || !/^\.[0-9a-f]{64}\.[0-9a-f]{12}\.tmp$/.test(f)) continue;
          const q = path.join(this.dir, f);
          const data = this.read(q, hash);
          if (data) { try { this.put(data); return true; } catch { return false; } }
          if (!fs.lstatSync(q, { throwIfNoEntry: false })) moved = true;   // gone, not changed
        }
        if (!moved) return false;
      }
    } finally {
      try { fs.unlinkSync(marker); } catch { /* gone */ }
    }
  }

  /** Whether a keep() of `hash` is under way (its marker is down). */
  private wanted(hash: string): boolean {
    try { return fs.readdirSync(this.dir).some((f) => f.startsWith(`.${hash}.`) && f.endsWith(".keep")); } catch { return true; }
  }

  /** Mark a copy as just used (its mtime is its age for cleanup). */
  touch(hash: string) {
    if (!/^[0-9a-f]{64}$/.test(hash)) return;
    const now = new Date();
    try { if (fs.lstatSync(path.join(this.dir, hash)).isFile()) fs.utimesSync(path.join(this.dir, hash), now, now); } catch { /* gone */ }
  }

  /** Delete copies (and leftover temp files) not used for `days` days,
   *  except those in `keep`. Only plain files this store names are touched;
   *  anything else in the folder, such as an old store.git, is left alone.
   *  Returns the hashes deleted.
   *
   *  Another session may reuse a copy while this runs (put: get, then
   *  touch; or keep). So an old copy is first renamed aside, then looked at
   *  again: if a keep() of it has started (its marker is down) or it was
   *  touched meanwhile, it is put back; else it is deleted. A put that comes
   *  after the rename finds the copy gone and writes it again from its own
   *  data; a keep reads it from the one set aside. Old temp files of a copy
   *  a keep() is after are left for it. A marker is removed by its keep();
   *  one left by a session that died mid-keep goes once it is `days` old. */
  cleanup(keep: Set<string>, days = CLEANUP_DAYS, now = Date.now()): string[] {
    const gone: string[] = [];
    let names: string[] = [];
    try { names = fs.readdirSync(this.dir); } catch { return gone; }
    for (const h of keep) this.keep(h);
    const old = (p: string) => now - fs.lstatSync(p).mtimeMs >= days * 86_400_000;
    // Markers first, so one left by a dead session doesn't hold a copy back.
    names.sort((a, b) => Number(b.endsWith(".keep")) - Number(a.endsWith(".keep")));
    for (const f of names) {
      const copy = /^[0-9a-f]{64}$/.test(f);
      const tmp = /^\.([0-9a-f]{64})\.[0-9a-f]{12}\.tmp$/.exec(f);
      const marker = /^\.[0-9a-f]{64}\.[0-9a-f]{12}\.keep$/.test(f);
      if (!copy && !tmp && !marker) continue;
      if (copy && keep.has(f)) continue;
      try {
        const p = path.join(this.dir, f);
        const st = fs.lstatSync(p);
        if (!st.isFile() || now - st.mtimeMs < days * 86_400_000) continue;
        if (marker) { fs.unlinkSync(p); continue; }
        if (tmp) { if (!this.wanted(tmp[1])) fs.unlinkSync(p); continue; }
        const aside = path.join(this.dir, `.${f}.${randomBytes(6).toString("hex")}.tmp`);
        fs.renameSync(p, aside);
        if (this.wanted(f) || !old(aside)) {
          // Back where it was, unless a keep or put has written it again meanwhile.
          try { fs.linkSync(aside, p); } catch { /* there again */ }
          fs.unlinkSync(aside);
          if (this.wanted(f)) this.touch(f);
          continue;
        }
        fs.unlinkSync(aside);
        // A put() that found it gone has written it again: then it isn't gone.
        if (!fs.lstatSync(p, { throwIfNoEntry: false })) gone.push(f);
      } catch { /* raced */ }
    }
    return gone;
  }

  /** Hashes held (for tests and the live check). */
  list(): string[] {
    try { return fs.readdirSync(this.dir).filter((f) => /^[0-9a-f]{64}$/.test(f)); } catch { return []; }
  }
}

/** A tool's path argument resolved the way pi's edit/write tools resolve it. */
export function resolveToolPath(raw: string, cwd: string): string {
  let p = raw.replace(/[  -   　]/g, " ");
  if (p.startsWith("@")) p = p.slice(1);
  if (p === "~") p = os.homedir();
  else if (p.startsWith("~/")) p = path.join(os.homedir(), p.slice(2));
  if (p.startsWith("file://")) { try { p = new URL(p).pathname; } catch { /* leave it */ } }
  return path.resolve(cwd, p);
}

/** `abs` with links resolved (as far as it exists), relative to the project;
 *  undefined if that is outside the project. */
function projectRel(abs: string, realProject: string): string | undefined {
  let base = abs;
  const rest: string[] = [];
  for (;;) {
    try { base = fs.realpathSync(base); break; } catch {
      const up = path.dirname(base);
      if (up === base) return undefined;
      rest.unshift(path.basename(base));
      base = up;
    }
  }
  const rel = path.relative(realProject, path.join(base, ...rest));
  return rel && !outside(rel) ? rel : undefined;
}
const outside = (rel: string) => rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel);

/** A project-relative path from a session entry (which the agent could edit): plain, inside. */
const safeRel = (rel: unknown): rel is string =>
  typeof rel === "string" && !!rel && !path.isAbsolute(rel) && !rel.split(/[\\/]/).some((s) => s === ".." || s === "");

/** What a file is now: a Backup (a symbolic link as its target), or "other"
 *  for a folder, FIFO, socket or device, which undo can't save or put back. */
function stateOf(abs: string): Backup | "other" {
  let st: fs.Stats;
  try { st = fs.lstatSync(abs); } catch { return { hash: null }; }
  if (st.isSymbolicLink()) return { hash: null, link: fs.readlinkSync(abs) };
  if (!st.isFile()) return "other";
  return { hash: createHash("sha256").update(fs.readFileSync(abs)).digest("hex"), mode: st.mode & 0o7777 };
}

/** Put one file back as `b` says, writing only inside the project. */
function restoreFile(realProject: string, rel: string, b: Backup, store: Store) {
  const abs = path.join(realProject, rel);
  const inside = (p: string) => { return !outside(path.relative(realProject, fs.realpathSync(p))); };
  // The nearest folder that exists must be inside the project (no symlinked way out).
  let dir = path.dirname(abs);
  while (!fs.existsSync(dir)) dir = path.dirname(dir);
  if (!inside(dir)) throw new Error(`${rel}: its folder leads outside the project`);
  if (b.hash === null && b.link === undefined) {
    const st = fs.lstatSync(abs, { throwIfNoEntry: false });
    if (!st) return;
    if (st.isDirectory()) throw new Error(`${rel} is now a folder`);
    fs.unlinkSync(abs);   // a link is removed, never followed
    return;
  }
  if (b.link !== undefined) {
    // A link made beside it, then renamed over: creating a link writes nothing through it.
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    if (!inside(path.dirname(abs))) throw new Error(`${rel}: its folder leads outside the project`);
    if (fs.lstatSync(abs, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`${rel} is now a folder`);
    const tmp = path.join(path.dirname(abs), `.${path.basename(abs)}.undo-${randomBytes(6).toString("hex")}`);
    fs.symlinkSync(b.link, tmp);
    fs.renameSync(tmp, abs);
    return;
  }
  const data = store.get(b.hash);
  if (!data) throw new Error(`${rel}: its saved copy is missing or was changed`);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  if (!inside(path.dirname(abs))) throw new Error(`${rel}: its folder leads outside the project`);
  const st = fs.lstatSync(abs, { throwIfNoEntry: false });
  if (st?.isDirectory()) throw new Error(`${rel} is now a folder`);
  const tmp = path.join(path.dirname(abs), `.${path.basename(abs)}.undo-${randomBytes(6).toString("hex")}`);
  fs.writeFileSync(tmp, data, { flag: "wx", mode: b.mode ?? 0o644 });
  if (b.mode !== undefined) fs.chmodSync(tmp, b.mode);
  fs.renameSync(tmp, abs);   // replaces a link with the file, never writes through it
}

/** The checkpoints kept: at most KEEP. Checkpoints that saved no file go
 *  first, oldest first, so prompts that changed nothing (a scheduled job's
 *  check, a question) never push out ones that can bring files back; only
 *  then the oldest. The newest is always kept: its prompt may still edit. */
export function prune(cps: Checkpoint[], keep = KEEP): Checkpoint[] {
  const out = [...cps];
  while (out.length > keep) {
    const i = out.findIndex((c, j) => j < out.length - 1 && c.files.size === 0);
    out.splice(i >= 0 ? i : 0, 1);
  }
  return out;
}

const ago = (iso: string) => {
  const s = Math.max(0, (Date.now() - Date.parse(iso)) / 1000);
  return s < 90 ? `${Math.round(s)}s ago` : s < 5400 ? `${Math.round(s / 60)} min ago` : `${Math.round(s / 3600)} h ago`;
};
const oneLine = (t: string, n = 70) => { const s = t.replace(/\s+/g, " ").trim(); return s.length > n ? `${s.slice(0, n - 1)}…` : s; };
const UNTRACKED = "Only changes made through pi's edit and write tools inside this project are tracked: what bash commands changed, and files in folders added with /add-dir, aren't undone.";
const same = (a: Backup, b: Backup) =>
  a.hash === b.hash && (a.link ?? null) === (b.link ?? null) && (b.hash === null || a.mode === b.mode || b.mode === undefined);

export default function registerUndo(pi: any) {
  const project = process.env.PI_PROJECT_DIR || "";
  const dir = process.env.PI_UNDO_DIR || "";
  // Only a writable project session has anything to undo; workers and routine
  // runs are covered by the session that started them, or by nobody.
  if (!path.isAbsolute(project) || !path.isAbsolute(dir) || process.env.PI_SUBAGENT_CHILD || process.env.PI_ROUTINE) return;
  const store = new Store(path.join(dir, "files"));
  let realProject = project;
  let checkpoints: Checkpoint[] = [];
  let off = "";   // why undo is off for this session

  const record = (cp: Checkpoint, rel: string, b: Backup) => {
    cp.files.set(rel, b);
    pi.appendEntry(FILE_ENTRY, { cp: cp.id, file: rel, ...b });
  };
  // A prompt's checkpoint starts at before_agent_start; its own user message
  // (message_start) follows. Any other user message in the run is one typed
  // while pi worked (a queued follow-up or steering message) and gets its own.
  let promptMessagePending = false;
  /** Mark the copies this session's checkpoints need as just used, so no
   *  other session's cleanup takes them while this one is in use. */
  const touchKept = () => { for (const c of checkpoints) for (const b of c.files.values()) if (b.hash) store.keep(b.hash); };
  const newCheckpoint = (prompt: string): Checkpoint => {
    const cp: Checkpoint = { id: randomBytes(8).toString("hex"), prompt, time: new Date().toISOString(), files: new Map() };
    checkpoints = prune([...checkpoints, cp]);
    pi.appendEntry(ENTRY, { v: 2, id: cp.id, prompt: cp.prompt, time: cp.time });
    touchKept();
    return cp;
  };

  pi.on("session_start", async (_e: any, ctx: any) => {
    checkpoints = [];
    try {
      const byId = new Map<string, Checkpoint>();
      for (const e of ctx.sessionManager.getEntries()) {
        if (e?.type !== "custom") continue;
        const d = e.data;
        if (e.customType === ENTRY && d?.v === 2 && typeof d.id === "string") {
          const cp: Checkpoint = { id: d.id, prompt: String(d.prompt ?? ""), time: String(d.time ?? ""), files: new Map() };
          byId.set(cp.id, cp);
          checkpoints.push(cp);
        } else if (e.customType === FILE_ENTRY && safeRel(d?.file) && (d.hash === null || typeof d.hash === "string")) {
          const cp = byId.get(d.cp);
          if (cp && !cp.files.has(d.file)) {
            cp.files.set(d.file, {
              hash: d.hash, mode: typeof d.mode === "number" ? d.mode : undefined,
              ...(d.hash === null && typeof d.link === "string" && d.link ? { link: d.link } : {}),
            });
          }
        }
      }
    } catch { /* new session */ }
    checkpoints = prune(checkpoints);
    promptMessagePending = false;
    off = "";
    try {
      store.prepare();
      realProject = fs.realpathSync(project);
    } catch (e: any) { off = e.message; }
    if (!off) {
      // Copies this session's checkpoints still need stay (and count as used now).
      const keep = new Set<string>();
      for (const c of checkpoints) for (const b of c.files.values()) if (b.hash) keep.add(b.hash);
      store.cleanup(keep);
      touchKept();
    }
    if (off && ctx.hasUI) ctx.ui.notify(`Undo is off: ${off}.`, "warning");
  });

  pi.on("before_agent_start", async (event: any, ctx: any) => {
    if (off || event?.messageType !== "user" || !ctx?.hasUI) return;
    newCheckpoint(String(event.prompt || ""));
    promptMessagePending = true;
  });

  pi.on("message_start", async (event: any, ctx: any) => {
    if (off || event?.message?.role !== "user" || !ctx?.hasUI) return;
    if (promptMessagePending) { promptMessagePending = false; return; }
    const c = event.message.content;
    const text = typeof c === "string" ? c : Array.isArray(c) ? c.filter((p: any) => p?.type === "text").map((p: any) => p.text).join("\n") : "";
    newCheckpoint(text);
  });

  pi.on("agent_end", async () => { promptMessagePending = false; });

  // Just before pi's edit or write tool changes a file: keep what it was, the
  // first time this checkpoint touches it.
  pi.on("tool_call", async (event: any, ctx: any) => {
    const cp = checkpoints[checkpoints.length - 1];
    if (off || !cp || (event?.toolName !== "edit" && event?.toolName !== "write")) return undefined;
    const raw = event.input?.path;
    if (typeof raw !== "string" || !raw) return undefined;
    const rel = projectRel(resolveToolPath(raw, ctx?.cwd || process.cwd()), realProject);
    if (!rel || cp.files.has(rel)) return undefined;   // outside the project: not tracked
    try {
      const now = stateOf(path.join(realProject, rel));
      if (now === "other") return undefined;           // a folder: the tool will refuse it
      record(cp, rel, now.hash === null ? now : { hash: store.put(fs.readFileSync(path.join(realProject, rel))), mode: now.mode });
      // A link whose target doesn't exist: the tool writes through it and
      // creates the target, so /undo must know the target didn't exist
      // either. (A link to an existing file resolves to that file above.)
      let link = now.hash === null ? now.link : undefined;
      let from = path.join(realProject, rel);
      const seen = new Set([rel]);
      while (link !== undefined) {
        const target = projectRel(path.resolve(path.dirname(from), link), realProject);
        if (!target || seen.has(target) || cp.files.has(target)) break;   // outside the project, or a loop
        seen.add(target);
        const t = stateOf(path.join(realProject, target));
        if (t === "other" || t.hash !== null) break;
        record(cp, target, t);
        link = t.link;
        from = path.join(realProject, target);
      }
    } catch (e: any) {
      if (ctx?.hasUI) ctx.ui.notify(`Undo: ${rel} couldn't be saved first (${e.message}); /undo won't bring it back.`, "warning");
    }
    return undefined;
  });

  pi.registerCommand("undo", {
    description: "Put the files pi edited back as they were before one of your earlier prompts",
    handler: async (_args: string, ctx: any) => {
      if (off) { ctx.ui.notify(`Undo is off: ${off}.`, "warning"); return; }
      if (!checkpoints.length) { ctx.ui.notify("Nothing to undo yet: a checkpoint starts with each prompt you send.", "info"); return; }
      if (!ctx.isIdle()) { ctx.ui.notify("Wait for pi to finish (or press Esc), then /undo.", "warning"); return; }
      const list = [...checkpoints].reverse();
      const labels = list.map((c, i) => `${i === 0 ? "Last prompt" : `${i + 1} prompts back`} (${ago(c.time)}): ${oneLine(c.prompt)}`);
      const pick = await ctx.ui.select("Undo file changes made since before which prompt?", labels);
      if (pick === undefined || pick === null) return;
      const cp = list[labels.indexOf(pick)];
      if (!cp) return;
      // Every file pi touched from that checkpoint on, as it was the first time.
      const target = new Map<string, Backup>();
      for (const c of checkpoints.slice(checkpoints.indexOf(cp))) for (const [rel, b] of c.files) if (!target.has(rel)) target.set(rel, b);
      const changes: { rel: string; b: Backup; now: Backup; word: string }[] = [];
      // What is now a folder, FIFO, socket or device: /undo couldn't bring it
      // back if it replaced it, so it leaves that path alone and says so.
      const skipped: string[] = [];
      for (const [rel, b] of [...target].sort(([a], [z]) => a.localeCompare(z))) {
        const now = stateOf(path.join(realProject, rel));
        if (now === "other") { skipped.push(rel); continue; }
        if (same(now, b)) continue;
        const word = b.hash === null && b.link === undefined ? "delete " : now.hash === null && now.link === undefined ? "restore" : "revert ";
        changes.push({ rel, b, now, word: `${word} ${rel}` });
      }
      const skipNote = skipped.length
        ? `Left alone (now a folder or special file, which undo can't save to bring back): ${skipped.slice(0, 10).join(", ")}${skipped.length > 10 ? `, … (${skipped.length} in all)` : ""}.`
        : "";
      if (!changes.length) { ctx.ui.notify(`No file pi edited has changed since then; nothing to undo. ${skipNote ? skipNote + " " : ""}${UNTRACKED}`, "info"); return; }
      const words = changes.map((c) => c.word);
      const shown = words.slice(0, 25);
      const ok = await ctx.ui.confirm(
        `Undo ${changes.length} file change${changes.length === 1 ? "" : "s"}?`,
        [...shown, ...(changes.length > shown.length ? [`… and ${changes.length - shown.length} more`] : []), "",
          ...(skipNote ? [skipNote] : []), UNTRACKED, "/undo again can bring these changes back."].join("\n"),
      );
      if (!ok) return;
      // The files as they are now become a checkpoint, so the undo itself can be undone.
      let back: Checkpoint;
      try {
        const saved = changes.map((c) => ({
          rel: c.rel,
          b: c.now.hash === null ? c.now : { hash: store.put(fs.readFileSync(path.join(realProject, c.rel))), mode: c.now.mode },
        }));
        back = newCheckpoint(`(the files just before undoing to: ${oneLine(cp.prompt, 50)})`);
        for (const s of saved) record(back, s.rel, s.b);
      } catch (e: any) { ctx.ui.notify(`Undo failed: ${e.message}`, "error"); return; }
      const failed: string[] = [];
      for (const c of changes) {
        try { restoreFile(realProject, c.rel, c.b, store); } catch (e: any) { failed.push(e.message); }
      }
      const done = changes.length - failed.length;
      // The model still remembers its edits: tell it they're gone.
      pi.sendMessage({
        customType: ENTRY, display: true,
        content: `The owner undid file changes: the files you edited are back to how they were before the prompt "${oneLine(cp.prompt, 120)}". ` +
          `What the undo did: ${words.slice(0, 40).map((w) => w.replace(/\s+/, " ")).join(", ")}${changes.length > 40 ? ", …" : ""}` +
          `${failed.length ? ` (not done: ${failed.join("; ")})` : ""}. ` +
          `${skipped.length ? `Left alone because they are now folders or special files: ${skipped.slice(0, 40).join(", ")}. ` : ""}` +
          "Edits you made after that point are gone from disk; read files again before changing them. " +
          "Changes made by bash commands, and files outside the project (folders added with /add-dir), were not undone.",
      });
      if (failed.length) ctx.ui.notify(`Undo: ${done} of ${changes.length} files restored. Not done: ${failed.join("; ")}${skipNote ? ` ${skipNote}` : ""}`, "error");
      else ctx.ui.notify(`Undone: ${done} file${done === 1 ? "" : "s"} restored. ${skipNote ? skipNote + " " : ""}${UNTRACKED}`, "info");
    },
  });
}
