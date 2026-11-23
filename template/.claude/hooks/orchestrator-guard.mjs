// PreToolUse hook (Edit|Write|NotebookEdit). The orchestrator session
// (claude --agent orchestrator) decides and delegates; it never edits code.
// It may write only its own notes: the notes folder from guard-config.json,
// its scratchpad, and the project's auto-memory folder.
// Subagents report their own agent_type, so implementers are unaffected.
import os from "node:os";
import path from "node:path";
import { emitDecision, loadConfig, projectRoot, readStdin } from "./config.mjs";

const raw = await readStdin();
let input;
try {
  input = JSON.parse(raw);
} catch {
  process.exit(0);
}
if (input.agent_type !== "orchestrator") process.exit(0);

const root = projectRoot(input);
const { notesDir } = loadConfig(root);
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

if (inside(path.join(root, notesDir)) || inside(input.scratchpad_dir) || inside(memoryDir)) {
  process.exit(0);
}

const rel = path.relative(path.resolve(root), abs).split(path.sep).join("/");
emitDecision(
  "deny",
  `The orchestrator doesn't edit ${rel || target}. Put the change in a brief and send it to the implementer agent. (The orchestrator may only write under ${notesDir}, its scratchpad and its memory folder.)`,
);
process.exit(0);
