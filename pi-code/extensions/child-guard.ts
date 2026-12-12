// The guard every pi-subagents child loads (registered as a required child
// extension by subagents.ts, for every runner).
//
// Foreground children are sessions inside pi's own process: they never load
// the ambient extensions (index.ts), so without this file their bash and
// fetches would be judged by nobody. This gives each child the same gates
// the main session has, in the same order:
//   plan mode (plan-mode.ts)   edits and non-read-only bash blocked while /plan is on
//   memory (memory.ts)         nothing but remember/forget touches project memory
//   classifier                 every non-trivial bash command and every fetch judged
//   subagent launches          a child's own launches get the same checks: no
//                              keyless background runner, no agent definition
//                              that loads code, no gate/acceptance commands
//   plugin gate (plugins.ts)   no GH_TOKEN: no gated prflow skill read, no prflow agent launched
// plus our Brave web_search (the key is on fd 3, so pi-web-access can't have it).
//
// The keys, plan mode and the memory folder live on globalThis, which a
// foreground child shares with the main session. A background child runs in
// a detached runner process that has no keys: there this guard refuses to
// load, which makes pi-subagents reject the launch (fail closed) instead of
// running a child whose every bash call would be blocked.

import registerClassifier from "./bash-classifier.ts";
import registerPlugins from "./plugins.ts";
import { isWebUse, memoryGate } from "./memory.ts";
import { planGate } from "./plan-mode.ts";
import { readSecrets } from "./secrets.ts";
import { launchGate } from "./subagents.ts";
import registerWebSearch from "./web-search.ts";

export const NO_KEYS =
  "homelab child guard: this subagent has no arbiter key (background subagents run in a detached " +
  "process that the keys never reach), so its commands can't be classified. Run it in the foreground (async: false).";

export default function childGuard(pi: any) {
  const secrets = readSecrets();
  if (!secrets.arbiterKey) throw new Error(NO_KEYS);
  const launches = launchGate();
  // Plan mode, subagent launches and memory first: a call they block
  // shouldn't wait on a classifier verdict.
  pi.on("tool_call", async (event: any, ctx: any) => {
    try {
      const plan = planGate(event);
      if (plan) return plan;
      const launch = await launches(event, ctx);
      if (launch) return launch;
      // Web text a child reads reaches the main session through its result.
      if (isWebUse(event)) (globalThis as any)[Symbol.for("homelab.pi.memory.webTaint")]?.();
      return memoryGate(event, ctx?.cwd || process.cwd());
    } catch (err: any) {
      return { block: true, reason: `child guard error: ${String(err?.message || err)} (failing closed)` };
    }
  });
  registerClassifier(pi, secrets);
  // The same GH_TOKEN gate as the main session. A child shares pi's
  // environment, so it has GH_TOKEN exactly when the parent does (github.ts).
  registerPlugins(pi);
  registerWebSearch(pi, secrets);
}
