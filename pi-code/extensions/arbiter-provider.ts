// Registers the arbiter as pi provider "arbiter" with one model, "default".
//
// The arbiter contract reserves `default` for "whatever the operator's default
// model is right now", and a standard key is always served by it no matter
// what `model` says — so there is nothing to discover before opening. The only
// thing read from the catalog is the context window, because the contract says
// to size compaction against the allocated n_ctx.
//
// That n_ctx is only in the catalog while the model is loaded. When the GPU is
// busy with something else (nothing loaded, or a swap key's model), reading it
// once at startup left the whole session on the 32k fallback. So the window is
// kept live:
//   - after every reply (message_end), the model that actually served it (responseModel —
//     the arbiter rewrites `model`) is looked up in the catalog, which also
//     catches the operator swapping the default mid-run;
//   - at launch and before every prompt (ahead of pi's pre-run compaction
//     check), the loaded model is only a guess (the catalog doesn't mark the
//     default), and a guess may only RAISE the window: a bigger new default
//     is used before the prompt, a smaller one once a reply confirms it;
//   - the last confirmed n_ctx per model is remembered across launches, so a
//     session resumed while nothing is loaded doesn't compact at 32k.
// A change re-registers the provider; pi rebinds the session's current model
// to the new definition by itself (no setModel, no model-change entry).
// PI_ARBITER_CTX pins the window and turns all of this off.

import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { ARBITER_URL, maxOutputTokens, models } from "./arbiter.ts";
import type { Secrets } from "./secrets.ts";

const FALLBACK_CTX = 32768;

// An n_ctx from the arbiter catalog is taken as given: any positive integer.
function positive(n: unknown): number {
  const v = Number(n);
  return Number.isInteger(v) && v > 0 ? v : 0;
}

// The cache file sits where the agent can write, so a value read back from it
// has to look like a real window. This check is for the file only.
function plausible(n: unknown): number {
  const v = positive(n);
  return v >= 4096 && v <= 4_194_304 ? v : 0;
}

// sessions/ is the only part of ~/.pi/agent that persists out of the sandbox
// (pi.sh overlays the rest with a tmpfs).
const CACHE_FILE = join(
  process.env.PI_CODING_AGENT_DIR || join(homedir(), ".pi", "agent"),
  "sessions",
  ".arbiter-ctx.json",
);

type Cache = { last: string; ctx: Record<string, number> };

function readCache(): Cache {
  try {
    const raw = JSON.parse(readFileSync(CACHE_FILE, "utf8"));
    const ctx: Record<string, number> = {};
    for (const [id, n] of Object.entries(raw?.ctx || {})) if (plausible(n)) ctx[id] = Number(n);
    return { last: typeof raw?.last === "string" ? raw.last : "", ctx };
  } catch {
    return { last: "", ctx: {} };
  }
}

// Record one model's confirmed window. Other pi processes share the file, so
// re-read it just before writing and change only this entry.
function remember(model: string, n: number): Cache {
  const c = readCache();
  c.last = model;
  c.ctx[model] = n;
  try {
    mkdirSync(dirname(CACHE_FILE), { recursive: true });
    // Not the pid: under bwrap --unshare-pid every pi has the same one, and
    // they share this directory.
    const tmp = `${CACHE_FILE}.${randomUUID()}.tmp`;
    writeFileSync(tmp, JSON.stringify(c) + "\n", { mode: 0o600 });
    renameSync(tmp, CACHE_FILE);
  } catch {
    // Best effort: without the cache the next launch just starts from the catalog.
  }
  return c;
}

export type Pick = { ctx: number; model: string; source: "served" | "cached" | "loaded" };

// Which context window applies.
//
// After a reply, `served` is the model that produced it (responseModel). Only
// that model's size counts, from the catalog or the cache. If neither has it,
// null: keep the current window. Whatever else is loaded may be a model a swap
// key brought in, and taking its size would compact for nothing.
//
// Before a prompt or at launch (`served` empty) there is no reply to go on.
// The catalog marks nothing as "the default", so a swap key's model and a new
// default look the same. This returns the loaded entry as a guess, preferring
// the last served model if it is among those loaded; with nothing loaded, the
// last served model's cached size. A guess may only RAISE the window (see
// registerArbiter): lowering it would make pi compact, which can't be undone,
// so only a confirmed reply lowers it.
export function pickContext(catalog: any[], served: string, cache: Cache): Pick | null {
  if (served) {
    const entry = catalog.find((m) => m?.id === served);
    const n = positive(entry?.meta?.n_ctx);
    if (n) return { ctx: n, model: served, source: "served" };
    const c = plausible(cache.ctx[served]);
    if (c) return { ctx: c, model: served, source: "cached" };
    return null;
  }
  const loaded = catalog.filter((m) => m?.status?.value === "loaded" && positive(m?.meta?.n_ctx));
  const pick = loaded.find((m) => m?.id === cache.last) || loaded[0];
  if (pick) return { ctx: positive(pick.meta.n_ctx), model: String(pick.id || ""), source: "loaded" };
  const c = plausible(cache.ctx[cache.last]);
  if (c) return { ctx: c, model: cache.last, source: "cached" };
  return null;
}

export default async function registerArbiter(pi: any, secrets: Secrets) {
  if (!secrets.arbiterKey) return; // no key: register nothing rather than a broken provider
  const key = secrets.arbiterKey;

  const register = (ctx: number) =>
    pi.registerProvider("arbiter", {
      name: "Arbiter (local GPU)",
      baseUrl: `${ARBITER_URL}/v1`,
      // A literal, not "$ENV": the key never enters pi's environment (secrets.ts).
      apiKey: key,
      api: "openai-completions",
      models: [
        {
          id: "default",
          name: "arbiter default",
          // The default is a reasoning model. The contract's switch is
          // chat_template_kwargs.enable_thinking on the OpenAI route.
          reasoning: true,
          compat: { thinkingFormat: "qwen-chat-template" },
          input: ["text"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: ctx,
          // Claude Code's default max output for a model it doesn't know
          // (32,000; CLAUDE_CODE_MAX_OUTPUT_TOKENS overrides it there,
          // PI_MAX_OUTPUT_TOKENS here). pi also clamps to the room left.
          maxTokens: maxOutputTokens(),
        },
      ],
    });

  // A pin is the user's own choice: any positive number, rounded down.
  const pin = Math.floor(Number(process.env.PI_ARBITER_CTX));
  const forced = pin > 0 ? pin : 0;
  if (forced) {
    register(forced);
    return;
  }

  // Launch: the largest of the guesses (the loaded model, the last confirmed
  // window). Too large is recoverable (pi compacts and retries on overflow);
  // too small compacts a resumed session for nothing.
  let cache = readCache();
  let current = Math.max(
    pickContext(await models(key), "", cache)?.ctx || 0,
    plausible(cache.ctx[cache.last]),
  ) || FALLBACK_CTX;
  register(current);
  // The window the user was last told about. Only a confirmed change (after a
  // reply) is announced, so a guess that a reply then reverts stays quiet.
  let shown = current;

  async function refresh(served: string, ctx: any) {
    const catalog = await models(key);
    const p = pickContext(catalog, served, cache);
    if (!p) return;
    if (p.source === "served" && (cache.last !== served || cache.ctx[served] !== p.ctx)) {
      cache = remember(served, p.ctx);
    }
    if (!served && p.ctx < current) return; // a guess never lowers the window
    if (p.ctx !== current) {
      current = p.ctx;
      register(current);
    }
    if (served && current !== shown) {
      ctx?.ui?.notify?.(`Arbiter context window ${shown} → ${current} tokens (${p.model || "default"})`, "info");
      shown = current;
    }
  }

  // After each reply: message_end runs before pi persists the message and
  // before any compaction check. (Not turn_end: a turn_end handler opts the
  // session into boundary dispatch, which this has no use for.) Returning
  // nothing leaves the message as it is.
  pi.on("message_end", async (event: any, ctx: any) => {
    const m = event?.message;
    if (m?.role !== "assistant" || m?.provider !== "arbiter") return;
    const served = String(m?.responseModel || "");
    if (!served) return;
    try {
      await refresh(served, ctx);
    } catch {
      // Keep the current window; the next turn tries again.
    }
  });

  // Before each new prompt (pi checks compaction before it sends). Not for a
  // steer/follow-up typed mid-stream: the request in flight keeps its model.
  pi.on("input", async (event: any, ctx: any) => {
    if (!event?.streamingBehavior && ctx?.model?.provider === "arbiter") {
      try {
        await refresh("", ctx);
      } catch {
        // as above
      }
    }
    return { action: "continue" };
  });
}
