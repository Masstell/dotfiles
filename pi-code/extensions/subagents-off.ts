// Registered by subagents.ts as the required child extension in place of
// child-guard.ts when the guard itself can't be registered. pi-subagents
// rejects a launch whose required extension fails to load, on every path
// (the subagent tool, /run, /chain, /parallel, /prompt-workflow, RPC), so
// this one always throws: no child runs without the guard.

export default function subagentsOff() {
  throw new Error("homelab: subagents are off for this session (the child guard could not be registered), so no child may start.");
}
