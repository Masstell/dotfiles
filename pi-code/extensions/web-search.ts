// web_search: the Brave Search API, with our key.
//
// Registers only when a Brave key is configured (BRAVE_API_KEY in
// ~/.dotfiles/.env). The key reaches pi on fd 3 (secrets.ts), never the
// environment or a file the agent can read, which is why this stays ours
// rather than pi-web-access's search (that reads keys from env or its config
// file). Reading pages is pi-web-access's fetch_content (see
// pi-code/packages/web-search.json); subagent children get this tool too
// (child-guard.ts).

import { Type } from "typebox";
import type { Secrets } from "./secrets.ts";

const BRAVE_URL = "https://api.search.brave.com/res/v1/web/search";

function htmlToText(html: string): string {
  return html
    .replace(/<(script|style|noscript|svg|head)[\s\S]*?<\/\1>/gi, "")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/[ \t]{2,}/g, " ")
    .trim();
}

export default function registerWebSearch(pi: any, secrets: Secrets) {
  if (secrets.braveKey) {
    const key = secrets.braveKey;
    pi.registerTool({
      name: "web_search",
      label: "Web search",
      description:
        "Search the web (Brave Search). Returns titles, URLs and snippets; use fetch_content to read a result. " +
        "Use for current docs, error messages, release notes and anything newer than your training data.",
      promptSnippet: "Search the web for current documentation and answers",
      parameters: Type.Object({
        query: Type.String({ description: "Search query" }),
        count: Type.Optional(Type.Number({ description: "Results to return, 1-20 (default 8)" })),
        freshness: Type.Optional(Type.String({ description: "Limit by age: pd (day), pw (week), pm (month), py (year)" })),
      }),
      async execute(_id: string, params: any, signal: AbortSignal) {
        const count = Math.max(1, Math.min(20, Number(params.count) || 8));
        const qs = new URLSearchParams({ q: params.query, count: String(count) });
        if (params.freshness && /^p[dwmy]$/.test(params.freshness)) qs.set("freshness", params.freshness);
        const res = await fetch(`${BRAVE_URL}?${qs}`, {
          headers: { Accept: "application/json", "X-Subscription-Token": key },
          signal: AbortSignal.any([signal, AbortSignal.timeout(20_000)].filter(Boolean)),
        });
        if (!res.ok) throw new Error(`Brave search failed: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
        const data: any = await res.json();
        const results = (data?.web?.results ?? []).slice(0, count);
        if (!results.length) return { content: [{ type: "text", text: `No results for: ${params.query}` }], details: { count: 0 } };
        const text = results
          .map((r: any, i: number) => `${i + 1}. ${r.title}\n   ${r.url}${r.age ? `  (${r.age})` : ""}\n   ${htmlToText(r.description || "")}`)
          .join("\n\n");
        return { content: [{ type: "text", text }], details: { count: results.length } };
      },
    });
  }
}
