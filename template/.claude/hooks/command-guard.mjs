// PreToolUse hook (Bash|PowerShell). Enforces the project's "never" rules for
// every session and agent, from .claude/hooks/guard-config.json:
//   - blockedCommands: e.g. `supabase db push`, also via npx/npm exec/bunx/pnpm dlx
//   - protectedBranches: no push to them (explicit refspec, HEAD/@ or a $(...)
//     branch while on one, --all/--mirror, or a bare push while on one)
//   - merge.blockSquash: no `gh pr merge --squash`
//   - merge.askOwner: every other `gh pr merge` asks the owner
//
// Only commands that would actually run count. The command line is parsed
// (quotes, escapes, comments, redirections, line continuations, heredoc and
// here-string bodies) into simple commands, each checked from its command
// word, so commit messages, PR bodies and echo text that mention these
// commands pass. This guards against accidents, not deliberate obfuscation.
import { check } from "./command-rules.mjs";
import { emitDecision, loadConfig, projectRoot, readStdin } from "./config.mjs";

const raw = await readStdin();
let input;
try {
  input = JSON.parse(raw);
} catch {
  process.exit(0);
}
const root = projectRoot(input);
const verdict = check(
  String(input.tool_input?.command ?? ""),
  input.cwd || root,
  input.tool_name === "PowerShell",
  loadConfig(root),
);
if (verdict) emitDecision(verdict.decision, verdict.reason);
process.exit(0);
