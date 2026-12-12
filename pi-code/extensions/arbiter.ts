// Arbiter client shared by the provider, classifier, and advisor.
//
// The arbiter is a third-party API to us (ARBITER.md in atlas is the contract):
// Bearer auth only, `model: "default"` always works, and it WAITS rather than
// fails — a request can sit for minutes while a swapped-in model is evicted or
// an image job finishes (its own budget is 600 s). So callers here get one
// helper that retries the contract's retryable codes with backoff until a
// deadline past that budget, and reports waits so the UI can say why it stalls.
//
// That deadline suits the classifier, which must block rather than hang when
// the arbiter can't be reached. The advisor instead asks with `untilAnswered`:
// the answer is streamed, and once the request has been sent there is no
// deadline at all, however long the model thinks (see untilAnswered below).

import http from "node:http";
import https from "node:https";

export const ARBITER_URL = (process.env.PI_ARBITER_URL || "https://ai.mswensen.com").replace(/\/+$/, "");

// Just past the arbiter's own 600 s wait budget: a shorter client deadline only
// abandons requests that would have succeeded.
export const DEFAULT_DEADLINE_MS = 660_000;

// The most tokens an answer may take: Claude Code's default max output for a
// model it doesn't know (32,000), or PI_MAX_OUTPUT_TOKENS when set, as Claude
// Code's CLAUDE_CODE_MAX_OUTPUT_TOKENS (any positive number, rounded down).
// Without max_tokens the arbiter would allow 64k. Shared by the provider
// (arbiter-provider.ts) and the advisor.
export function maxOutputTokens(): number {
  const n = Math.floor(Number(process.env.PI_MAX_OUTPUT_TOKENS));
  return n > 0 ? n : 32_000;
}

// Contract §5: retry these with backoff; everything else is final.
const RETRYABLE = new Set([408, 429, 502, 503, 504]);
// After an untilAnswered request has gone out, only the codes that mean it was
// turned away before any work started: 429 (over a rate limit) and 503 (the
// arbiter is swapping models or busy). 502, 504 and 408 can come from a proxy
// in front that gave up waiting while the arbiter kept working on the
// request, so resending it would have the model answer it twice.
const REFUSED_BEFORE_WORK = new Set([429, 503]);

export type ChatResult = {
  ok: boolean;
  status: number;
  // error.code from either envelope (model_swapping, model_not_found, ...)
  code: string;
  text: string;
  // The model that actually served the request (the arbiter rewrites `model`).
  model: string;
  data: any;
};

type ChatOpts = {
  key: string;
  signal?: AbortSignal;
  deadlineMs?: number;
  // Called before each backoff sleep, e.g. to show "waiting for arbiter".
  onWait?: (why: string, attempt: number) => void;
  // Wait for the answer however long it takes once the request is sent.
  // deadlineMs then bounds only the retries before that (busy codes, an
  // unreachable arbiter); an attempt in flight is never timed out. The
  // request goes through node:http(s), not fetch: fetch (undici) gives up on
  // a response whose headers take more than 300 s (headersTimeout) or whose
  // body pauses that long (bodyTimeout), and neither can be turned off for
  // the global fetch without the undici package, which pi doesn't ship. The
  // answer is streamed, so a proxy in front sees data while the model works.
  // A request that was sent is never sent again: if its connection breaks,
  // that is the result (resending would have the model answer it twice).
  // Only 429 and 503, which turn a request away unprocessed, are retried.
  untilAnswered?: boolean;
};

function errorCode(data: any): string {
  return String(data?.error?.code || data?.error?.type || "");
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(signal.reason ?? new Error("aborted"));
    const t = setTimeout(resolve, ms);
    signal?.addEventListener("abort", () => {
      clearTimeout(t);
      reject(signal.reason ?? new Error("aborted"));
    }, { once: true });
  });
}

export async function chat(body: any, opts: ChatOpts): Promise<ChatResult> {
  const deadline = Date.now() + (opts.deadlineMs ?? DEFAULT_DEADLINE_MS);
  let attempt = 0;
  let last: ChatResult = { ok: false, status: 0, code: "", text: "", model: "", data: null };
  // The long deadline is for an arbiter that is busy (it answers 503/408/504).
  // One that can't be reached at all gets a minute, so a down network doesn't
  // stall every gated command for eleven minutes.
  let unreachableSince = 0;
  const UNREACHABLE_MS = 60_000;
  while (true) {
    attempt++;
    const remaining = deadline - Date.now();
    if (remaining <= 0) return { ...last, ok: false, code: last.code || "deadline" };
    if (opts.untilAnswered) {
      const a = await streamOnce(body, opts.key, opts.signal);
      if (a.sent) {
        last = a.result;
        unreachableSince = 0;
        if (last.ok || !REFUSED_BEFORE_WORK.has(last.status)) return last;
        opts.onWait?.(`${last.status} ${last.code || "busy"}`, attempt);
      } else {
        // Never got as far as sending it: an arbiter that can't be reached.
        last = a.result;
        unreachableSince ||= Date.now();
        if (Date.now() - unreachableSince > UNREACHABLE_MS) return { ...last, code: `unreachable: ${last.code}` };
        opts.onWait?.(`unreachable (${last.code})`, attempt);
      }
      const backoff = Math.min(15_000, 1000 * 2 ** attempt);
      await sleep(Math.max(0, Math.min(backoff, deadline - Date.now())), opts.signal);
      continue;
    }
    // One request may legitimately take most of the budget (the arbiter holds
    // it while it restores the default), so its timeout is whatever is left.
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(new Error("timeout")), remaining);
    const onAbort = () => ac.abort(opts.signal?.reason ?? new Error("aborted"));
    opts.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const res = await fetch(`${ARBITER_URL}/v1/chat/completions`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${opts.key}` },
        body: JSON.stringify(body),
        signal: ac.signal,
      });
      let data: any = null;
      try { data = await res.json(); } catch { /* non-JSON error page */ }
      const msg = data?.choices?.[0]?.message;
      last = {
        ok: res.ok,
        status: res.status,
        code: errorCode(data),
        text: typeof msg?.content === "string" ? msg.content : "",
        model: String(data?.model || ""),
        data,
      };
      unreachableSince = 0;
      if (res.ok || !RETRYABLE.has(res.status)) return last;
      opts.onWait?.(`${res.status} ${last.code || "busy"}`, attempt);
    } catch (err: any) {
      if (opts.signal?.aborted) throw err;
      if (ac.signal.aborted) return { ...last, ok: false, code: "deadline" };
      // Connection-level failure: treat like a transient arbiter outage.
      last = { ok: false, status: 0, code: String(err?.cause?.code || err?.message || err), text: "", model: "", data: null };
      unreachableSince ||= Date.now();
      if (Date.now() - unreachableSince > UNREACHABLE_MS) return { ...last, code: `unreachable: ${last.code}` };
      opts.onWait?.(`unreachable (${last.code})`, attempt);
    } finally {
      clearTimeout(timer);
      opts.signal?.removeEventListener("abort", onAbort);
    }
    // 2, 4, 8, 15, 15, ... seconds, never past the deadline.
    const backoff = Math.min(15_000, 1000 * 2 ** attempt);
    await sleep(Math.max(0, Math.min(backoff, deadline - Date.now())), opts.signal);
  }
}

/** One streamed attempt with no timeout. `sent` is whether the request went
 *  out in full: once it has, whatever happens is the answer (never resent).
 *
 *  "Went out" is the request's "finish" event: the whole body was handed to
 *  the kernel on a connected socket. Node has no event for "the server
 *  accepted it": the response headers are the first sign from the server,
 *  and a streamed answer's headers may come only once the model starts (or a
 *  proxy may hold them back). Waiting for them would treat a request the
 *  arbiter already took, whose connection then broke, as never sent, and
 *  resend it. So "finish" it is: it errs toward never sending twice. A
 *  connection that fails before then (refused, reset while connecting) is
 *  retried as an unreachable arbiter. */
async function streamOnce(body: any, key: string, signal?: AbortSignal): Promise<{ sent: boolean; result: ChatResult }> {
  const url = new URL(`${ARBITER_URL}/v1/chat/completions`);
  const payload = Buffer.from(JSON.stringify({ ...body, stream: true }));
  const fail = (code: string): ChatResult => ({ ok: false, status: 0, code, text: "", model: "", data: null });
  if (signal?.aborted) throw signal.reason ?? new Error("aborted");
  return await new Promise((resolve, reject) => {
    let sent = false;
    let settled = false;
    const done = (v: { sent: boolean; result: ChatResult } | Error) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      if (v instanceof Error) reject(v); else resolve(v);
    };
    const onAbort = () => { req.destroy(); done(signal?.reason ?? new Error("aborted")); };
    const req = (url.protocol === "https:" ? https : http).request(url, {
      method: "POST",
      // A connection of its own, never a kept-alive one from the global agent
      // (Node 19+ keeps sockets alive by default). A server may close an
      // idle kept-alive socket just as a request is written to it; the
      // request then fails after "finish", which this function must count as
      // sent (the arbiter might have it), so it would never be retried. Node's
      // documented way out (retry when req.reusedSocket and ECONNRESET) can't
      // tell that apart from a reused socket the arbiter reset after taking
      // the request, and resending that one has the model answer twice. A
      // fresh socket has no such race; it costs one TCP/TLS handshake per
      // advisor question, nothing next to the answer.
      agent: false,
      // No timeout option: node:http has none unless one is set.
      headers: {
        "Content-Type": "application/json", Accept: "text/event-stream",
        Authorization: `Bearer ${key}`, "Content-Length": payload.length,
      },
    });
    signal?.addEventListener("abort", onAbort, { once: true });
    // TCP keepalive: probes after 30 s of silence, so a peer that is gone
    // (VM reset, cable pulled) fails the request instead of leaving it open
    // forever. A live arbiter answers the probes however long the model
    // thinks, so this bounds nothing about the answer.
    req.on("socket", (s) => s.setKeepAlive(true, 30_000));
    req.on("finish", () => { sent = true; });
    req.on("error", (err: any) => done({ sent, result: fail(String(err?.code || err?.message || err)) }));
    req.on("response", (res) => {
      sent = true;
      const status = res.statusCode || 0;
      const sse = /text\/event-stream/i.test(String(res.headers["content-type"] || ""));
      let raw = "";
      let text = "";
      let model = "";
      let finish = "";
      let usage: any;
      let error: any;
      let ended = false;
      let pending = "";
      const take = (line: string) => {
        if (!line.startsWith("data:")) return;
        const d = line.slice(5).trim();
        if (d === "[DONE]") { ended = true; return; }
        let ev: any;
        try { ev = JSON.parse(d); } catch { return; }
        if (ev?.error) { error = ev; return; }
        if (ev?.model) model = String(ev.model);
        if (ev?.usage) usage = ev.usage;
        const ch = ev?.choices?.[0];
        if (typeof ch?.delta?.content === "string") text += ch.delta.content;
        if (ch?.finish_reason) finish = String(ch.finish_reason);
      };
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => {
        if (!sse) { raw += chunk; return; }
        pending += chunk;
        let i;
        while ((i = pending.indexOf("\n")) >= 0) { take(pending.slice(0, i).replace(/\r$/, "")); pending = pending.slice(i + 1); }
      });
      res.on("error", (err: any) => done({ sent: true, result: { ...fail(`connection lost: ${err?.code || err?.message || err}`), status } }));
      // A close before "end" is a connection that broke mid-answer.
      res.on("close", () => { if (!res.complete) done({ sent: true, result: { ...fail("connection lost"), status } }); });
      res.on("end", () => {
        if (pending) take(pending.replace(/\r$/, ""));
        if (!sse) {
          let data: any = null;
          try { data = JSON.parse(raw); } catch { /* non-JSON error page */ }
          const msg = data?.choices?.[0]?.message;
          done({ sent: true, result: {
            ok: status >= 200 && status < 300, status, code: errorCode(data),
            text: typeof msg?.content === "string" ? msg.content : "", model: String(data?.model || ""), data,
          } });
          return;
        }
        const complete = !error && (ended || !!finish);
        const data = error ?? { model, choices: [{ index: 0, message: { role: "assistant", content: text }, finish_reason: finish || null }], usage };
        done({ sent: true, result: {
          ok: status >= 200 && status < 300 && complete, status,
          code: error ? errorCode(error) || "error" : complete ? "" : "stream ended early",
          text, model, data,
        } });
      });
    });
    req.end(payload);
  });
}

// Catalog: GET /v1/models. Best effort — callers fall back when it fails.
export async function models(key: string, timeoutMs = 4000): Promise<any[]> {
  try {
    const res = await fetch(`${ARBITER_URL}/v1/models`, {
      headers: { Authorization: `Bearer ${key}` },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return [];
    const data: any = await res.json();
    return Array.isArray(data?.data) ? data.data : [];
  } catch {
    return [];
  }
}
