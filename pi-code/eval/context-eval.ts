// Offline tests for the arbiter provider's live context window: which n_ctx
// it picks from the catalog, and that it re-registers when the served model or
// its n_ctx changes. The arbiter is faked (global fetch), pi is a stub.
// No model calls, no keys needed. Run: ./context-eval.sh

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

let pass = 0;
let fail = 0;
function check(name: string, ok: boolean, detail: unknown = "") {
  if (ok) pass++; else fail++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${ok || !detail ? "" : `  -- ${String(detail)}`}`);
}

// The cache path is fixed at import, so point the agent dir at a temp folder first.
const agentDir = fs.mkdtempSync(path.join(os.tmpdir(), "ctx-eval-"));
process.env.PI_CODING_AGENT_DIR = agentDir;
delete process.env.PI_ARBITER_CTX;
const cacheFile = path.join(agentDir, "sessions", ".arbiter-ctx.json");

const { default: registerArbiter, pickContext } = await import("../extensions/arbiter-provider.ts");

const QWEN = "Qwen3.8-27B";
const GEMMA = "gemma-4";
const entry = (id: string, loaded: boolean, n_ctx?: number) =>
  ({ id, status: { value: loaded ? "loaded" : "unloaded" }, meta: n_ctx ? { n_ctx } : null });
const empty = { last: "", ctx: {} as Record<string, number> };

// ---- pickContext
check("served + loaded -> its n_ctx",
  pickContext([entry(QWEN, true, 131072)], QWEN, empty)?.ctx === 131072);
check("served unloaded, cached -> cache, not the swap model that is loaded",
  pickContext([entry(QWEN, false), entry(GEMMA, true, 8192)], QWEN, { last: QWEN, ctx: { [QWEN]: 131072 } })?.ctx === 131072);
check("served unloaded, nothing cached -> null, not the swap model that is loaded",
  pickContext([entry(QWEN, false), entry(GEMMA, true, 8192)], QWEN, empty) === null);
check("before a prompt: the loaded model beats the last served model's cache",
  pickContext([entry(QWEN, false), entry("Qwen5", true, 524288)], "", { last: QWEN, ctx: { [QWEN]: 131072 } })?.ctx === 524288);
check("before a prompt, several loaded: the last served one wins",
  pickContext([entry(GEMMA, true, 8192), entry(QWEN, true, 131072)], "", { last: QWEN, ctx: {} })?.ctx === 131072);
check("served unknown -> loaded entry is the guess",
  pickContext([entry(GEMMA, true, 65536)], "", empty)?.source === "loaded");
check("nothing loaded, cache.last -> cached",
  pickContext([entry(QWEN, false)], "", { last: QWEN, ctx: { [QWEN]: 98304 } })?.ctx === 98304);
check("nothing loaded, no cache -> null (keep current)",
  pickContext([entry(QWEN, false)], "", empty) === null);
check("catalog n_ctx above 4M taken as given",
  pickContext([entry(QWEN, true, 8_388_608)], QWEN, empty)?.ctx === 8_388_608);
check("catalog n_ctx below 4096 taken as given",
  pickContext([entry(QWEN, true, 2048)], QWEN, empty)?.ctx === 2048);
check("non-positive n_ctx ignored",
  pickContext([entry(QWEN, true, -1)], QWEN, empty) === null);
check("non-integer n_ctx ignored",
  pickContext([entry(QWEN, true, "lots" as any)], QWEN, empty) === null);

// ---- live behaviour, with a fake arbiter and a stub pi
let catalog: any[] = [];
let fetches = 0;
(globalThis as any).fetch = async (url: string) => {
  fetches++;
  if (!String(url).endsWith("/v1/models")) throw new Error(`unexpected fetch ${url}`);
  return { ok: true, json: async () => ({ data: catalog }) };
};

let lastMaxTokens = 0;
function stubPi() {
  const handlers: Record<string, Function[]> = {};
  const windows: number[] = [];
  const notes: string[] = [];
  const pi = {
    registerProvider: (_name: string, cfg: any) => { windows.push(cfg.models[0].contextWindow); lastMaxTokens = cfg.models[0].maxTokens; },
    on: (ev: string, fn: Function) => ((handlers[ev] ||= []).push(fn)),
  };
  const ctx = { model: { provider: "arbiter", id: "default" }, ui: { notify: (m: string) => notes.push(m) } };
  const emit = async (ev: string, event: any) => {
    let out: any;
    for (const fn of handlers[ev] || []) out = await fn(event, ctx);
    return out;
  };
  return { pi, windows, notes, emit, handlers };
}
const reply = (responseModel: string, provider = "arbiter") =>
  ({ message: { role: "assistant", provider, model: "default", responseModel } });

const secrets = { arbiterKey: "k" } as any;

// 1. GPU busy at startup, no cache: fallback, then the real window after the first reply.
fs.rmSync(cacheFile, { force: true });
catalog = [entry(QWEN, false)];
let s = stubPi();
await registerArbiter(s.pi, secrets);
check("busy GPU, no cache: starts on the 32768 fallback", s.windows.at(-1) === 32768, s.windows);
check("max output is Claude Code's default, 32000", lastMaxTokens === 32000, lastMaxTokens);
process.env.PI_MAX_OUTPUT_TOKENS = "64000";
await registerArbiter(stubPi().pi, secrets);
check("PI_MAX_OUTPUT_TOKENS overrides max output", lastMaxTokens === 64000, lastMaxTokens);
delete process.env.PI_MAX_OUTPUT_TOKENS;
catalog = [entry(QWEN, true, 131072)];
await s.emit("message_end", reply(QWEN));
check("after first reply: re-registered at the served model's n_ctx", s.windows.at(-1) === 131072, s.windows);
check("user told about the change", s.notes.some((n) => n.includes("32768 → 131072")), s.notes);
check("confirmed n_ctx cached to sessions/", JSON.parse(fs.readFileSync(cacheFile, "utf8")).ctx[QWEN] === 131072);

// 2. Same model, same n_ctx: no re-register.
let before = s.windows.length;
await s.emit("message_end", reply(QWEN));
check("unchanged window: no re-register", s.windows.length === before, s.windows);

// 3. Operator swaps the default mid-run: next reply comes from a new model.
catalog = [entry(QWEN, false), entry("Qwen4-32B", true, 262144)];
await s.emit("message_end", reply("Qwen4-32B"));
check("default swapped mid-run: follows the new model", s.windows.at(-1) === 262144, s.windows);

// 4. The operator sets a new default while we're idle: the input refresh
//    picks it up before the prompt is sent, ahead of the cached window.
catalog = [entry("Qwen4-32B", false), entry("Qwen5", true, 524288)];
const r = await s.emit("input", { text: "hi" });
check("input handler passes the prompt through", r?.action === "continue", JSON.stringify(r));
check("new default loaded while idle: input refresh follows it", s.windows.at(-1) === 524288, s.windows);

// 4a. A smaller swap model is loaded before the next prompt: a guess never
//     lowers the window (that would compact the session for nothing).
catalog = [entry("Qwen5", false), entry(GEMMA, true, 8192)];
before = s.windows.length;
await s.emit("input", { text: "next" });
check("smaller swap model loaded before a prompt: window kept", s.windows.length === before && s.windows.at(-1) === 524288, s.windows);

// 4-. A bigger swap model sits loaded between prompts while replies come from
//     the default: the guess raises and the reply lowers, with no notices.
{
  catalog = [entry("Qwen5", true, 524288)];
  await s.emit("message_end", reply("Qwen5"));
  check("guess-raised window announced once a reply confirms it", s.notes.at(-1)?.includes("→ 524288"), s.notes);
  const n0 = s.notes.length;
  catalog = [entry("Qwen5", false), entry("Huge-Swap", true, 1048576)];
  await s.emit("input", { text: "a" });
  catalog = [entry("Qwen5", true, 524288)];
  await s.emit("message_end", reply("Qwen5"));
  catalog = [entry("Qwen5", false), entry("Huge-Swap", true, 1048576)];
  await s.emit("input", { text: "b" });
  catalog = [entry("Qwen5", true, 524288)];
  await s.emit("message_end", reply("Qwen5"));
  check("guess raised then reverted by the reply: no notices", s.notes.length === n0 && s.windows.at(-1) === 524288, s.notes.slice(n0));
}

// 4b. After a reply, only the served model counts: a swap model that is
//     loaded doesn't set the window when the served one's size is unknown.
catalog = [entry("Qwen5", true, 524288)];
await s.emit("message_end", reply("Qwen5"));
catalog = [entry("Qwen6", false), entry(GEMMA, true, 8192)];
before = s.windows.length;
await s.emit("message_end", reply("Qwen6"));
check("reply from an unconfirmed model, swap model loaded: window kept", s.windows.length === before, s.windows);

// 4c. Back to Qwen4-32B for the cases below.
catalog = [entry("Qwen4-32B", true, 262144)];
await s.emit("message_end", reply("Qwen4-32B"));
check("reply from the old default: back to its window", s.windows.at(-1) === 262144, s.windows);

// 5. Another provider's reply is ignored.
before = fetches;
await s.emit("message_end", reply("gpt-x", "openai"));
check("non-arbiter reply: no catalog fetch", fetches === before);

// 6. Steer typed mid-stream: no refresh.
before = fetches;
await s.emit("input", { text: "wait", streamingBehavior: "steer" });
check("mid-stream steer: no catalog fetch", fetches === before);

// 7. Arbiter unreachable: keeps the current window, doesn't throw. The reply
//    is from the model already in use (a reply from another model would
//    rightly switch to that model's cached window).
(globalThis as any).fetch = async () => { throw new Error("ECONNREFUSED"); };
before = s.windows.length;
await s.emit("message_end", reply("Qwen4-32B"));
check("arbiter unreachable: window kept", s.windows.length === before, s.windows);
(globalThis as any).fetch = async (url: string) => { fetches++; return { ok: true, json: async () => ({ data: catalog }) }; };

// 8. New launch while the GPU is busy: opens at the cached window, not 32k.
catalog = [entry("Qwen4-32B", false)];
s = stubPi();
await registerArbiter(s.pi, secrets);
check("busy GPU, cached: new launch opens at the last confirmed window", s.windows.at(-1) === 262144, s.windows);

// 8b. New launch after the operator changed the default while pi was closed:
//     the loaded model's window, not the cached one.
catalog = [entry("Qwen4-32B", false), entry("Qwen5", true, 524288)];
s = stubPi();
await registerArbiter(s.pi, secrets);
check("new default loaded while closed: launch opens at its window", s.windows.at(-1) === 524288, s.windows);

// 8b'. Launch with only a smaller swap model loaded: the cached window wins.
catalog = [entry("Qwen5", false), entry(GEMMA, true, 8192)];
s = stubPi();
await registerArbiter(s.pi, secrets);
check("launch with a smaller swap model loaded: opens at the cached window", s.windows.at(-1) === 262144, s.windows);
catalog = [entry("Qwen4-32B", false), entry("Qwen5", true, 524288)];

// 8c. Another pi process writes the cache meanwhile: its entry survives our write.
const other = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
other.ctx["Other-Model"] = 65536;
fs.writeFileSync(cacheFile, JSON.stringify(other));
await s.emit("message_end", reply("Qwen5"));
const merged = JSON.parse(fs.readFileSync(cacheFile, "utf8"));
check("cache write merges entries from other processes",
  merged.ctx["Other-Model"] === 65536 && merged.ctx["Qwen5"] === 524288 && merged.last === "Qwen5", JSON.stringify(merged));

// 9. A tampered cache value is ignored.
catalog = [entry(QWEN, false)];
fs.writeFileSync(cacheFile, JSON.stringify({ last: QWEN, ctx: { [QWEN]: 1e12 } }));
s = stubPi();
await registerArbiter(s.pi, secrets);
check("tampered cache: falls back to 32768", s.windows.at(-1) === 32768, s.windows);

// 10. PI_ARBITER_CTX pins it: no hooks, no fetch.
process.env.PI_ARBITER_CTX = "65536";
before = fetches;
s = stubPi();
await registerArbiter(s.pi, secrets);
check("PI_ARBITER_CTX: pinned window", s.windows.at(-1) === 65536 && s.windows.length === 1, s.windows);
check("PI_ARBITER_CTX: no live hooks", !s.handlers.message_end && !s.handlers.input);
check("PI_ARBITER_CTX: no catalog fetch", fetches === before);
process.env.PI_ARBITER_CTX = "65536.7";
s = stubPi();
await registerArbiter(s.pi, secrets);
check("PI_ARBITER_CTX non-integer: rounded down, still pinned", s.windows.at(-1) === 65536 && s.windows.length === 1, s.windows);
delete process.env.PI_ARBITER_CTX;

fs.rmSync(agentDir, { recursive: true, force: true });
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
