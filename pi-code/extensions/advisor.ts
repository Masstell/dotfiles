// Advisor: a second opinion from a fresh context.
//
// The agent (tool `ask_advisor`) or the human (`/advisor`) asks a focused
// question — "is this the right approach for the next feature?", "I'm stuck on
// X" — and gets an answer from a model that has no tools and hasn't been
// staring at the same dead end. It sees the question, the asker's summary, and
// the conversation as pi currently holds it (after compaction, the summary plus
// what was kept). The one bound on that is the target model's context window
// (from the arbiter catalog): a smaller swap model, or a session close to its
// compaction point, gets the newest part that leaves room to answer.
//
// By default it is the arbiter's default model in a fresh context: no swap, no
// cost to anyone else. Naming another model (e.g. "gemma") only works with a
// model-swap key. The advisor finds out which kind of key it holds on its own:
// a swap key answers an unknown model id with 404 model_not_found, refused
// before anything is unloaded; a standard key quietly serves the default. When
// to swap back is the arbiter's call.

import { matchesKey } from "@earendil-works/pi-tui";
import { Type } from "typebox";
import { chat, maxOutputTokens, models } from "./arbiter.ts";
import type { Secrets } from "./secrets.ts";


const SYSTEM = `You are a senior software engineer acting as an advisor to a coding
agent (or the human working with it). You cannot run tools or see the
repository; you see a question, the asker's summary of the situation, and
their conversation so far. Give a direct, concrete answer: what you would do
and why, the main risk or flaw in their current approach if there is one, and
what to check first if they are stuck. Be concise — a few short paragraphs or
a short list. If the summary is missing information you need, say exactly what
to look at rather than guessing.`;

let swapCapable: boolean | null = null; // null = not probed yet

async function probeSwap(key: string, signal?: AbortSignal): Promise<boolean> {
  if (swapCapable !== null) return swapCapable;
  const res = await chat(
    { model: "__pi_advisor_swap_probe__", max_tokens: 1, chat_template_kwargs: { enable_thinking: false }, messages: [{ role: "user", content: "ok" }] },
    { key, signal, deadlineMs: 60_000 },
  );
  // Only a definite answer is cached; a timeout means "try again next time".
  if (res.status === 404 && res.code === "model_not_found") swapCapable = true;
  else if (res.ok) swapCapable = false;
  return swapCapable === true;
}

// "gemma" -> the catalog id containing it. Exact id wins; otherwise the first
// case-insensitive substring match among chat models.
async function resolveModel(key: string, wanted: string): Promise<string> {
  const catalog = await models(key);
  const ids = catalog.map((m) => String(m?.id || "")).filter(Boolean);
  if (ids.includes(wanted)) return wanted;
  const w = wanted.toLowerCase();
  return ids.find((id) => id.toLowerCase().includes(w)) || "";
}

function textOf(content: any): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((p: any) => (p?.type === "text" ? p.text : p?.type === "toolCall" ? `[tool call ${p.name}: ${JSON.stringify(p.arguments ?? {})}]` : ""))
    .filter(Boolean)
    .join("\n");
}

// The conversation as pi holds it now: the compaction-aware projection pi
// builds the model's context from (a compaction summary, then what was kept
// and what came after), not the raw branch, which compaction doesn't shorten.
export function transcript(ctx: any): string {
  return transcriptParts(ctx).join("\n\n");
}

/** The same, one string per message, oldest first. */
export function transcriptParts(ctx: any): string[] {
  let messages: any[] = [];
  try { messages = ctx?.sessionManager?.buildSessionProjection?.()?.messages ?? []; } catch { return []; }
  const lines: string[] = [];
  for (const m of messages) {
    if (!m || m.role === "system") continue;
    let t = "";
    if (m.role === "compactionSummary") t = `[summary of the earlier conversation]\n${m.summary ?? ""}`;
    else if (m.role === "branchSummary") t = `[summary of a branch this conversation came back from]\n${m.summary ?? ""}`;
    else if (m.role === "bashExecution") t = m.excludeFromContext ? "" : `[user ran \`${m.command}\`] ${m.output ?? ""}`;
    else t = textOf(m.content);
    t = t.trim();
    if (!t) continue;
    if (m.role === "toolResult") t = `[${m.toolName} output] ${t}`;
    const who = m.role === "compactionSummary" || m.role === "branchSummary" ? "CONTEXT" : m.role === "bashExecution" ? "USER" : String(m.role).toUpperCase();
    lines.push(`${who}: ${t}`);
  }
  return lines;
}

// The margin kept spare on top of the answer, for the token estimate being
// off (chars / 3.5 undercounts code). pi 1.10.0 (clampMaxTokensToContext) keeps
// max(4096, ceil(input * 0.15)), dropping back to a flat 4096 only when the
// 15% would leave the answer under 32768 tokens. The advisor calls the arbiter
// itself, so it keeps the 15% throughout: never less than pi's margin, so a
// request it sizes also passes pi's clamp.
const CHARS_PER_TOKEN = 3.5;
const SAFETY_TOKENS = 4096;
const SAFETY_RATIO = 0.15;
export const estimateTokens = (t: string) => Math.ceil(t.length / CHARS_PER_TOKEN);
const margin = (input: number) => Math.max(SAFETY_TOKENS, Math.ceil(input * SAFETY_RATIO));

// How pi itself splits a window between the conversation and the answer: a
// session is compacted once it holds more than the window minus
// compaction.reserveTokens (16384 by default in pi 1.10.0), and pi's clamp then
// gives the answer what is left, at most its max output. The advisor copies
// that split rather than invent one: the transcript leaves the answer
// reserveTokens (or the whole max output, if that is smaller), and the answer
// gets whatever the transcript actually left, up to maxOutputTokens(). So a
// 32k model gets ~12k tokens of conversation and ~16k to answer, and a big
// window that holds the whole conversation still allows the full 32,000.
export const PI_RESERVE_TOKENS = 16_384;

/** The most input tokens a request to a `window`-token model may carry and
 *  still leave pi's margin plus `reserve` tokens to answer in. */
export function inputBudget(window: number, reserve = Math.min(maxOutputTokens(), PI_RESERVE_TOKENS)): number {
  const fits = (n: number) => n + margin(n) + reserve <= window;
  let n = Math.max(0, Math.min(window - SAFETY_TOKENS - reserve, Math.floor((window - reserve) / (1 + SAFETY_RATIO))));
  while (n > 0 && !fits(n)) n--;
  return n;
}

/** The answer's max_tokens for a request of `input` estimated tokens: what
 *  the window has left after it and the margin (as pi's clamp), at most
 *  `answer`; 0 when nothing is left (the request can't be answered there). */
export function answerTokens(window: number, input: number, answer = maxOutputTokens()): number {
  return window ? Math.max(0, Math.min(answer, window - input - margin(input))) : answer;
}

const CUT_NOTE = (window: number) => `[earlier conversation left out: it doesn't fit the advisor model's ${window}-token window]`;

/** The newest messages that fit in `maxTokens` (pi's estimate), whole where
 *  they can be; the oldest one that fits only in part keeps its end. */
export function fitNewest(parts: string[], maxTokens: number, window: number): { text: string; cut: boolean } {
  const all = parts.join("\n\n");
  if (estimateTokens(all) <= maxTokens) return { text: all, cut: false };
  const note = CUT_NOTE(window);
  let room = Math.floor(maxTokens * CHARS_PER_TOKEN) - note.length - 2;
  const kept: string[] = [];
  for (let i = parts.length - 1; i >= 0 && room > 0; i--) {
    const p = parts[i];
    if (p.length + 2 <= room) { kept.unshift(p); room -= p.length + 2; continue; }
    kept.unshift(`…${p.slice(p.length - room + 1)}`);
    break;
  }
  return { text: [note, ...kept].join("\n\n"), cut: true };
}

const positive = (n: unknown) => { const v = Number(n); return Number.isInteger(v) && v > 0 ? v : 0; };

/** The context window of the model that will answer, or 0 if unknown. A
 *  named model: its catalog entry's n_ctx. The default: the window pi is
 *  using for it (the arbiter provider keeps that current), else the one
 *  model loaded. Unknown (say, a model that isn't loaded and lists no n_ctx)
 *  means the request goes whole, and an error from the arbiter is the answer. */
async function targetWindow(key: string, model: string, ctx: any): Promise<number> {
  if (model === "default" && ctx?.model?.provider === "arbiter" && positive(ctx.model.contextWindow)) return positive(ctx.model.contextWindow);
  const catalog = await models(key);
  if (model !== "default") return positive(catalog.find((m) => m?.id === model)?.meta?.n_ctx);
  const loaded = catalog.filter((m) => m?.status?.value === "loaded" && positive(m?.meta?.n_ctx));
  return loaded.length === 1 ? positive(loaded[0].meta.n_ctx) : 0;
}

/** The request's user message for a `window`-token model (0: unknown, whole).
 *  `sent`: how much of the conversation went: "all", "newest" (the start was
 *  left out) or "none" (not even part of the newest message fit beside the question). */
export function advisorRequest(question: string, summary: string, parts: string[], window: number, reserve?: number): { user: string; sent: "all" | "newest" | "none" } {
  const head = `QUESTION:\n${question}\n\n` + (summary ? `ASKER'S SUMMARY OF THE SITUATION:\n${summary}\n\n` : "");
  const label = "CONVERSATION SO FAR (oldest first):\n";
  if (!parts.length) return { user: head, sent: "all" };
  if (!window) return { user: `${head}${label}${parts.join("\n\n")}\n`, sent: "all" };
  const left = inputBudget(window, reserve) - estimateTokens(SYSTEM + head + label) - 8;
  // No room past the cut notice itself means none of the conversation goes.
  if (left <= estimateTokens(CUT_NOTE(window)) + 1) return { user: head, sent: "none" };
  const fit = fitNewest(parts, left, window);
  return { user: `${head}${label}${fit.text}\n`, sent: fit.cut ? "newest" : "all" };
}

type Answer = { text: string; servedBy: string; note: string };

// pi's compaction.reserveTokens as the owner set it, else pi's default.
let reserveTokens = () => PI_RESERVE_TOKENS;

async function consult(key: string, question: string, summary: string, wantedModel: string, ctx: any, signal?: AbortSignal): Promise<Answer> {
  let model = "default";
  let note = "";
  if (wantedModel && wantedModel !== "default") {
    if (!(await probeSwap(key, signal))) {
      note = `This arbiter key can't swap models, so the default model answered instead of "${wantedModel}".`;
    } else {
      const id = await resolveModel(key, wantedModel);
      if (!id) note = `No arbiter model matches "${wantedModel}", so the default model answered.`;
      else model = id;
    }
  }
  const parts = transcriptParts(ctx);
  const window = await targetWindow(key, model, ctx);
  const { user, sent } = advisorRequest(question, summary, parts, window, Math.min(maxOutputTokens(), reserveTokens()));
  // Like pi's clamp: the answer gets what the request left, at most maxOutputTokens().
  const maxTokens = answerTokens(window, estimateTokens(SYSTEM + user));
  const why = `the advisor model's ${window}-token window`;
  // The question and summary alone leave no room for an answer: sending it
  // would ask for an answer of no tokens (or one the arbiter refuses).
  if (maxTokens <= 0) {
    throw new Error(`The question and summary don't fit ${why} with room to answer (about ${estimateTokens(SYSTEM + user).toLocaleString("en-US")} tokens, ` +
      `plus pi's ${margin(estimateTokens(SYSTEM + user)).toLocaleString("en-US")}-token margin). Shorten them, or ask a model with a bigger window. Nothing was sent.`);
  }
  if (sent === "newest") note = `${note ? note + " " : ""}Only the newest part of the conversation fit ${why}.`;
  else if (sent === "none") note = `${note ? note + " " : ""}None of the conversation fit ${why} beside the question and room to answer, so the advisor saw only the question and summary.`;
  const res = await chat(
    // max_tokens: what the transcript left, up to Claude Code's default max
    // output (maxOutputTokens).
    { model, max_tokens: maxTokens, messages: [{ role: "system", content: SYSTEM }, { role: "user", content: user }] },
    {
      // However long the answer takes: no deadline once the arbiter has it.
      key, signal, untilAnswered: true,
      onWait: (why) => { try { ctx?.ui?.setStatus?.("advisor", `⏳ advisor waiting for arbiter (${why})`); } catch { /* headless */ } },
    },
  ).finally(() => { try { ctx?.ui?.setStatus?.("advisor", undefined); } catch { /* headless */ } });
  if (!res.ok) throw new Error(`advisor request failed: HTTP ${res.status} ${res.code}`);
  // Reasoning models may leave thinking in the text channel; keep the answer.
  const text = res.text.replace(/<think>[\s\S]*?<\/think>/g, "").trim() || "(the advisor returned an empty answer)";
  return { text, servedBy: res.model || model, note };
}

/** `p`, or a rejection as soon as `signal` aborts (whatever `p` is still doing). */
function untilAborted<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    p.then(resolve, reject).finally(() => signal.removeEventListener("abort", onAbort));
  });
}

export default function registerAdvisor(pi: any, secrets: Secrets) {
  if (!secrets.arbiterKey) return;
  const key = secrets.arbiterKey;
  reserveTokens = () => {
    let v: unknown;
    try { v = pi.getSettings?.()?.compaction?.reserveTokens; } catch { /* older pi */ }
    return positive(v) || PI_RESERVE_TOKENS;
  };

  pi.registerTool({
    name: "ask_advisor",
    label: "Ask advisor",
    description:
      "Get a second opinion from an advisor model in a fresh context (no tools, no repository access). " +
      "Use it before committing to a design for a non-trivial feature, when you have tried two approaches " +
      "that failed, or when you are unsure which of several options is right. Give a focused question and a " +
      "self-contained summary: goal, what you tried, what happened, the options you are weighing. " +
      "Optionally name another model (e.g. \"gemma\") for a genuinely different perspective; that swaps the " +
      "GPU (tens of seconds, and it evicts the default model for everyone), so reserve it for real dead ends. " +
      "If the key can't swap, the default model answers.",
    promptSnippet: "Ask an advisor model for a second opinion on a design or when stuck",
    parameters: Type.Object({
      question: Type.String({ description: "The specific question to answer" }),
      summary: Type.String({ description: "Self-contained context: goal, what was tried, what happened, options considered" }),
      model: Type.Optional(Type.String({ description: "Another model to ask (fuzzy, e.g. \"gemma\"); omit for the default model" })),
    }),
    async execute(_id: string, params: any, signal: AbortSignal, _onUpdate: any, ctx: any) {
      const a = await consult(key, params.question, params.summary || "", params.model || "", ctx, signal);
      return {
        content: [{ type: "text", text: `${a.note ? a.note + "\n\n" : ""}Advisor (${a.servedBy}):\n${a.text}` }],
        details: { servedBy: a.servedBy, note: a.note },
      };
    },
  });

  // For the human: `/advisor [model=<name>] <question>`. The answer lands in
  // the conversation so the agent sees it too. There is no deadline, so Esc
  // cancels it: pi's terminal-input listener sees keys outside an agent turn
  // too. While pi is idle the Esc is the advisor's alone; during a turn it
  // also reaches pi (which interrupts the turn, as Esc always does).
  pi.registerCommand("advisor", {
    description: "Ask the advisor model for a second opinion (optional model=<name> first)",
    handler: async (args: string, ctx: any) => {
      let rest = (args || "").trim();
      let wanted = "";
      const m = rest.match(/^model=(\S+)\s+([\s\S]*)$/);
      if (m) { wanted = m[1]; rest = m[2]; }
      if (!rest) { ctx.ui.notify("Usage: /advisor [model=<name>] <question>", "info"); return; }
      const ac = new AbortController();
      let off: (() => void) | undefined;
      try {
        off = ctx.ui.onTerminalInput?.((data: string) => {
          if (!matchesKey(data, "escape") || ac.signal.aborted) return undefined;
          ac.abort(new Error("cancelled"));
          return ctx.isIdle?.() === false ? undefined : { consume: true };
        });
      } catch { /* no terminal input here */ }
      ctx.ui.notify(off ? "Asking the advisor… (Esc cancels)" : "Asking the advisor…", "info");
      try {
        const a = await untilAborted(consult(key, rest, "", wanted, ctx, ac.signal), ac.signal);
        pi.sendMessage({
          customType: "advisor",
          content: `${a.note ? a.note + "\n\n" : ""}Advisor (${a.servedBy}) on "${rest}":\n\n${a.text}`,
          display: true,
          details: { servedBy: a.servedBy },
        });
      } catch (err: any) {
        if (ac.signal.aborted) ctx.ui.notify("Advisor cancelled; nothing was added to the conversation.", "info");
        else ctx.ui.notify(String(err?.message || err), "error");
      } finally {
        off?.();
      }
    },
  });
}
