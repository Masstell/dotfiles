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
//   - before every prompt, ahead of pi's pre-run compaction check;
//   - the last confirmed n_ctx per model is remembered across launches, so a
//     session resumed while nothing is loaded doesn't compact at 32k.
// A change re-registers the provider; pi rebinds the session's current model
// to the new definition by itself (no setModel, no model-change entry).
// PI_ARBITER_CTX pins the window and turns all of this off.

import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { ARBITER_URL, models } from "./arbiter.ts";
import type { Secrets } from "./secrets.ts";

const FALLBACK_CTX = 32768;

// Bounds for any n_ctx we act on, from the catalog or the cache file. The
// cache sits where the agent can write, and a wrong value only moves when
// compaction happens, but there is no reason to take an absurd one.
function sane(n: unknown): number {
  const v = Number(n);
  return Number.isInteger(v) && v >= 4096 && v <= 4_194_304 ? v : 0;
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
    for (const [id, n] of Object.entries(raw?.ctx || {})) if (sane(n)) ctx[id] = Number(n);
    return { last: typeof raw?.last === "string" ? raw.last : "", ctx };
  } catch {
    return { last: "", ctx: {} };
  }
}

function writeCache(c: Cache) {
  try {
    mkdirSync(dirname(CACHE_FILE), { recursive: true });
    const tmp = `${CACHE_FILE}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify(c) + "\n", { mode: 0o600 });
    renameSync(tmp, CACHE_FILE);
  } catch {
    // Best effort: without the cache the next launch just starts from the catalog.
  }
}

export type Pick = { ctx: number; model: string; source: "served" | "cached" | "loaded" };

// Which context window applies, given the catalog and the model that served
// (or last served) us. The served model wins, from the catalog or the cache;
// the `loaded` entry is only a guess, because it may be a model a swap key
// brought in briefly. null: nothing to go on, keep what we have.
export function pickContext(catalog: any[], served: string, cache: Cache): Pick | null {
  if (served) {
    const entry = catalog.find((m) => m?.id === served);
    const n = sane(entry?.meta?.n_ctx);
    if (n) return { ctx: n, model: served, source: "served" };
    const c = sane(cache.ctx[served]);
    if (c) return { ctx: c, model: served, source: "cached" };
  }
  const loaded = catalog.find((m) => m?.status?.value === "loaded");
  const n = sane(loaded?.meta?.n_ctx);
  if (n) return { ctx: n, model: String(loaded?.id || ""), source: "loaded" };
  const c = sane(cache.ctx[cache.last]);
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
          maxTokens: Math.max(4096, Math.min(16384, Math.floor(ctx / 4))),
        },
      ],
    });

  // A pin is the user's own choice: any positive whole number is taken as is.
  const pin = Number(process.env.PI_ARBITER_CTX);
  const forced = Number.isInteger(pin) && pin > 0 ? pin : 0;
  if (forced) {
    register(forced);
    return;
  }

  let cache = readCache();
  let current = pickContext(await models(key), cache.last, cache)?.ctx || FALLBACK_CTX;
  register(current);

  async function refresh(served: string, ctx: any) {
    const catalog = await models(key);
    const p = pickContext(catalog, served || cache.last, cache);
    if (!p) return;
    if (p.source === "served" && served && (cache.last !== served || cache.ctx[served] !== p.ctx)) {
      cache = { last: served, ctx: { ...cache.ctx, [served]: p.ctx } };
      writeCache(cache);
    }
    if (p.ctx === current) return;
    const was = current;
    current = p.ctx;
    register(current);
    ctx?.ui?.notify?.(`Arbiter context window ${was} → ${current} tokens (${p.model || "default"})`, "info");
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
