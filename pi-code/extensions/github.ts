// GitHub access for gh and git push inside the sandbox: a seam, off by default.
//
// The sandbox hides gh's login (~/.config/gh), the SSH agent and git
// credentials, so nothing in pi can reach GitHub as you. If, and only if,
// pi.sh passed a GH_TOKEN on fd 3 (you set PI_GH_TOKEN in
// ~/.config/pi-agent/env), this puts it where gh and git look:
//   - GH_TOKEN in the environment pi's bash inherits (gh reads it);
//   - git config through GIT_CONFIG_COUNT/KEY/VALUE (the repo's .git/config is
//     read-only in the sandbox): a credential helper for https://github.com
//     that answers with the token, and github.com SSH remotes rewritten to
//     https, since there is no SSH agent here.
// Anything running in the sandbox can then read the token, so it should be a
// fine-grained token limited to the repos pi works on. Without one, nothing
// changes here, and prflow stops at its first step and says it needs one
// (plugins.ts).

import type { Secrets } from "./secrets.ts";

// `get` is the only operation answered; store/erase are no-ops.
const HELPER = `!f() { test "$1" = get || return 0; echo username=x-access-token; echo "password=$GH_TOKEN"; }; f`;

/** The environment additions for a token, appended after any GIT_CONFIG_* already set. */
export function githubEnv(token: string, env: NodeJS.ProcessEnv = process.env): Record<string, string> {
  if (!token) return {};
  const pairs: [string, string][] = [
    // An empty value first clears helpers configured elsewhere for this URL.
    ["credential.https://github.com.helper", ""],
    ["credential.https://github.com.helper", HELPER],
    ["url.https://github.com/.insteadOf", "git@github.com:"],
    ["url.https://github.com/.insteadOf", "ssh://git@github.com/"],
  ];
  const start = Number(env.GIT_CONFIG_COUNT || "") || 0;
  const out: Record<string, string> = { GH_TOKEN: token, GIT_CONFIG_COUNT: String(start + pairs.length) };
  pairs.forEach(([k, v], i) => {
    out[`GIT_CONFIG_KEY_${start + i}`] = k;
    out[`GIT_CONFIG_VALUE_${start + i}`] = v;
  });
  return out;
}

export default function registerGithub(_pi: any, secrets: Secrets) {
  // Once per process: /reload re-runs this, and GIT_CONFIG_COUNT must not grow.
  const g = globalThis as any;
  const DONE = Symbol.for("homelab.pi.github-env");
  if (g[DONE] || !secrets.ghToken) return;
  Object.assign(process.env, githubEnv(secrets.ghToken));
  g[DONE] = true;
}
