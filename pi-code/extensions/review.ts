// The full-screen approval view, shared by the tools that need the owner to
// read something whole before it is saved: routine_create (the routine's
// prompt) and remember in a web-tainted session (the note). It shows a few
// detail lines and then the whole text, scrolling, in pi's own UI; the text
// lives in pi's process, so nothing in the sandbox can change what it shows.

import { decodeKittyPrintable, matchesKey, truncateToWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

/** Text as the owner should see it: characters that could hide or rewrite
 *  text on a terminal shown as ⟨U+XXXX⟩, tabs as spaces. Marked: control
 *  characters (C0, DEL, C1), the line and paragraph separators, format
 *  characters (\p{Cf}: bidi overrides, zero-width ones), and everything else
 *  Unicode lists as Default_Ignorable_Code_Point (variation selectors, the
 *  Hangul fillers, the combining grapheme joiner, tag characters...), which
 *  terminals draw as nothing, plus U+2800 (braille blank), which draws as a
 *  blank cell. Line breaks stay line breaks, unless `oneLine`. */
export function visible(t: string, oneLine = false): string {
  const marked = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029\u2800\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;
  const out = t.replace(/\t/g, "    ").replace(marked, (c) => `⟨U+${c.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0")}⟩`);
  return oneLine ? out.replace(/\n/g, "⟨U+000A⟩") : out;
}

/** Whether visible() would mark anything in `t`. */
export function hasMarked(t: string, oneLine = false): boolean {
  return visible(t, oneLine) !== t.replace(/\t/g, "    ");
}

export type Style = { accent: (s: string) => string; dim: (s: string) => string; bold: (s: string) => string };

/** What the view calls the text it shows. */
export type Labels = {
  /** The rule above the text, e.g. "prompt, exactly as it will run". */
  text: string;
  /** The rule below it, e.g. "end of the prompt". */
  end: string;
};
const ROUTINE_LABELS: Labels = { text: "prompt, exactly as it will run", end: "end of the prompt" };

/** The word the owner types to approve. */
export const APPROVE_WORD = "approve";

/** The approval view: the details, then the whole text, exactly as it will
 *  be signed, scrolling in pi's own UI.
 *
 *  It returns at most `rows()` lines, and pi paints all of them (it is shown
 *  as a full-screen overlay; see showReview), so what it marks as seen is
 *  what was on screen. The last two lines, the position and the answer line,
 *  are always there; above them scroll the details and the text as one.
 *
 *  Approving takes typing the word "approve" into the answer line and
 *  pressing Enter, once the end of the text has been on screen. Nothing
 *  ordinary typing produces by accident approves (the view may open while
 *  the owner is typing): Enter with anything else in the answer line,
 *  including nothing, declines, and so does Esc. Tab and the arrow keys
 *  only scroll; a paste (bracketed) is ignored. Typing the word before the
 *  end has been shown, then Enter, scrolls to the end instead: a second
 *  Enter approves. */
export class PromptReview {
  private top = 0;
  private view = 1;
  private seenEnd = false;
  private typed = "";
  private hint = "";
  private cache?: { width: number; lines: string[] };
  constructor(
    private readonly head: string[], private readonly prompt: string,
    private readonly rows: () => number, private readonly done: (ok: boolean) => void,
    private readonly redraw: () => void = () => {},
    private readonly style: Style = { accent: (s) => s, dim: (s) => s, bold: (s) => s },
    private readonly labels: Labels = ROUTINE_LABELS,
  ) {}
  private rule(t: string, width: number) { return this.style.dim(`── ${t} `.padEnd(Math.max(1, width), "─")); }
  /** The details and the text, as the lines they wrap to. */
  private doc(width: number): string[] {
    if (this.cache?.width !== width) {
      const w = Math.max(1, width - 2);
      const prompt = visible(this.prompt).split("\n").flatMap((l) => (l ? wrapTextWithAnsi(l, w) : [""])).map((l) => `  ${l}`);
      const lines = [
        ...this.head.flatMap((l, i) => wrapTextWithAnsi(i === 0 ? this.style.bold(visible(l, true)) : visible(l, true), Math.max(1, width))),
        this.rule(`${this.labels.text} (${this.prompt.split("\n").length} lines)`, width),
        ...prompt,
        this.rule(this.labels.end, width),
      ];
      this.cache = { width, lines };
    }
    return this.cache.lines;
  }
  render(width: number): string[] {
    const rows = Math.max(1, Math.floor(this.rows()) || 1);
    const fit = (l: string) => truncateToWidth(l, Math.max(1, width));
    // Two lines are kept for the position and the answer; with no room left
    // for even one line of text above them, nothing can be read, so nothing
    // can be approved.
    if (rows < 3) return ["Too few rows to show it all: make the terminal taller, or Esc to decline."].map(fit).slice(0, rows);
    const doc = this.doc(width);
    this.view = rows - 2;
    const max = Math.max(0, doc.length - this.view);
    this.top = Math.min(Math.max(0, this.top), max);
    if (this.top >= max) this.seenEnd = true;
    const shown = doc.slice(this.top, this.top + this.view);
    while (shown.length < this.view) shown.push("");
    // The answer line, which is also the key line: what has been typed
    // (invisible characters marked), and what approves. Kept short, so it
    // fits a narrow terminal whole; the scroll keys and Esc are on the rule.
    const field = this.style.accent(`[${visible(this.typed, true)}▏]`);
    const how = this.seenEnd
      ? `Approve? ${field}  type ${this.style.bold(APPROVE_WORD)}, then Enter · Enter with anything else declines`
      : `Approve? ${field}  read to the end (↓ End), then type ${this.style.bold(APPROVE_WORD)} and Enter · anything else declines`;
    return [
      ...shown,
      this.rule(`lines ${this.top + 1}–${Math.min(doc.length, this.top + this.view)} of ${doc.length}${this.top < max ? " · more below" : " · end"} · ↑↓ PgUp PgDn Home End scroll · Esc declines`, width),
      how + (this.hint ? `  ${this.hint}` : ""),
    ].map(fit);
  }
  handleInput(data: string) {
    this.hint = "";
    const page = Math.max(1, this.view - 1);
    if (matchesKey(data, "up") || matchesKey(data, "shift+tab")) this.top -= 1;
    else if (matchesKey(data, "down") || matchesKey(data, "tab")) this.top += 1;
    else if (matchesKey(data, "pageUp")) this.top -= page;
    else if (matchesKey(data, "pageDown")) this.top += page;
    else if (matchesKey(data, "home")) this.top = 0;
    else if (matchesKey(data, "end")) this.top = Number.MAX_SAFE_INTEGER;
    else if (matchesKey(data, "left") || matchesKey(data, "right")) { /* nothing to choose */ }
    else if (matchesKey(data, "backspace")) this.typed = [...this.typed].slice(0, -1).join("");
    else if (matchesKey(data, "enter")) {
      if (this.typed !== APPROVE_WORD) { this.done(false); return; }
      if (this.seenEnd) { this.done(true); return; }
      // The word, but the end hasn't been on screen: show it first.
      this.top = Number.MAX_SAFE_INTEGER;
      this.hint = `(this is the ${this.labels.end}: Enter again to approve)`;
    } else if (matchesKey(data, "escape")) { this.done(false); return; }
    else {
      // A printable key, plain or as a Kitty CSI-u sequence. Anything with a
      // control character in it (a paste, an unknown escape sequence) is not typing.
      const ch = decodeKittyPrintable(data) ?? data;
      if (ch && ![...ch].some((c) => { const n = c.codePointAt(0)!; return n < 32 || n === 0x7f || (n >= 0x80 && n <= 0x9f); })) this.typed += ch;
    }
    this.redraw();
  }
  invalidate() { this.cache = undefined; }
}

/** Show the approval view and resolve with the owner's choice. `dockLine`
 *  is the one line left in the input dock while the view is up (e.g.
 *  "Approve the routine shown above? (Esc declines)").
 *
 *  In pi 1.10.0's default full-screen mode an inline ctx.ui.custom component
 *  sits in the input dock with the footer, below at least one transcript row,
 *  and the dock shrinks it to fit, cutting its bottom; the component isn't
 *  told the height it got. An overlay is painted whole, at the rows the
 *  terminal has (overlayOptions maxHeight "100%" is tui.terminal.rows, the
 *  same number the view sizes itself from), so the view is an overlay over
 *  the whole screen. An inline line in the dock carries the blocked status
 *  (OSC 7501 "permission") and the keys, and passes the keys to the view: it
 *  is what joins pi's dialog stack (below), which overlays don't.
 *
 *  pi stacks extension dialogs: the newest one is shown in the dock and has
 *  the keys, the others wait under it. The overlay would paint over a newer
 *  dialog (another tool's approval opened meanwhile), so it is shown only
 *  while its own dock line is the focused, top dialog: pi-tui sets `focused`
 *  on the focused component (Focusable), and the overlay hides when that
 *  goes false and comes back when it is true again. It starts hidden, so a
 *  view never focused is never shown, and so can't be approved.
 *
 *  Outside the terminal UI (RPC), ctx.ui.custom gives no answer, which
 *  declines. */
export async function showReview(
  ctx: any, head: string[], prompt: string, blockedMessage: string,
  opts: { labels?: Labels; dockLine?: string } = {},
): Promise<boolean> {
  const dockLine = opts.dockLine ?? "Approve the routine shown above? (Esc declines)";
  return (await ctx.ui.custom((tui: any, theme: any, _kb: any, done: (ok: boolean) => void) => {
    let overlay: any;
    let isFocused = false;
    const finish = (ok: boolean) => { try { overlay?.hide?.(); } catch { /* gone */ } done(ok); };
    const review = new PromptReview(head, prompt, () => Number(tui?.terminal?.rows) || 24, finish, () => tui?.requestRender?.(), {
      accent: (t) => (theme?.fg ? theme.fg("accent", t) : t),
      dim: (t) => (theme?.fg ? theme.fg("dim", t) : t),
      bold: (t) => (theme?.bold ? theme.bold(t) : t),
    }, opts.labels ?? ROUTINE_LABELS);
    // nonCapturing: keys go to the line in the dock (which has focus), and from it to the view.
    overlay = tui.showOverlay(review, { width: "100%", maxHeight: "100%", anchor: "top-left", nonCapturing: true });
    overlay?.setHidden?.(true);
    return {
      get focused() { return isFocused; },
      set focused(f: boolean) {
        isFocused = f;
        try { overlay?.setHidden?.(!f); } catch { /* gone */ }
      },
      render: (width: number) => [truncateToWidth(theme?.fg ? theme.fg("warning", dockLine) : dockLine, Math.max(1, width))],
      handleInput: (data: string) => review.handleInput(data),
      invalidate: () => review.invalidate(),
      dispose: () => { try { overlay?.hide?.(); } catch { /* gone */ } },
    };
  }, { blocked: { kind: "permission", message: blockedMessage } })) === true;
}
