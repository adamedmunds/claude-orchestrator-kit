// PreToolUse hook (Edit|Write|NotebookEdit). The orchestrator session
// (claude --agent orchestrator) decides and delegates; it never edits code.
// It may write only its own notes: the notes folder from
// .claude/orchestrator-kit.json (relative to the folder that holds it), its
// scratchpad, and the project's auto-memory folder. Only the kit's own orchestrator (agent_type
// "orchestrator-kit:orchestrator") is checked. Subagents report their own
// agent_type, so implementers are unaffected.
//
// With no .claude/orchestrator-kit.json in the project folder or above it
// (not a kit repo) it does nothing. In a kit repo, if it can't tell, it blocks: unreadable hook input,
// an orchestrator-kit.json that exists but can't be used, or an error in the
// guard itself is a deny, never an allow.
import os from "node:os";
import path from "node:path";
import { ConfigError, emitDecision, findConfigRoot, loadConfig, ORCHESTRATOR, projectRoot, readStdin } from "./config.mjs";

let reason;
try {
  reason = decide(await readStdin());
} catch (e) {
  reason =
    e instanceof ConfigError
      ? `${e.message} The edit is blocked until then.`
      : `The orchestrator guard failed (${e?.message ?? e}), so the edit is blocked. Try it again.`;
}
if (reason) emitDecision("deny", reason);
process.exit(0);

// Why the edit is denied, or null to allow it.
function decide(raw) {
  let input;
  try {
    input = JSON.parse(raw);
  } catch {}
  const root = projectRoot(input);
  const kitRoot = findConfigRoot(root);
  if (!kitRoot) return null; // not a kit repo: nothing to guard
  if (!input || typeof input !== "object" || Array.isArray(input))
    return "The orchestrator guard couldn't read the hook input, so the edit is blocked. Try it again.";
  if (input.agent_type !== ORCHESTRATOR) return null;

  const config = loadConfig(kitRoot);
  if (!config) return null; // removed since the check above
  const { notesDir } = config;
  const target = input.tool_input?.file_path ?? input.tool_input?.notebook_path ?? "";
  const abs = path.resolve(root, target);

  const inside = (dir) => {
    if (!dir) return false;
    const r = path.relative(path.resolve(dir), abs);
    return r !== "" && !r.startsWith("..") && !path.isAbsolute(r);
  };
  // Claude Code names a project's folder after its path, non-alphanumerics as "-".
  const projectSlug = path.resolve(root).replace(/[^a-zA-Z0-9]/g, "-");
  const memoryDir = path.join(os.homedir(), ".claude", "projects", projectSlug, "memory");

  if (inside(path.join(kitRoot, notesDir)) || inside(input.scratchpad_dir) || inside(memoryDir))
    return null;

  const rel = path.relative(path.resolve(kitRoot), abs).split(path.sep).join("/");
  return `The orchestrator doesn't edit ${rel || target}. Put the change in a brief and send it to the implementer agent. (The orchestrator may only write under ${notesDir}, its scratchpad and its memory folder.)`;
}
