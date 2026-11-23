// PreToolUse hook (Bash|PowerShell). Enforces the project's "never" rules for
// every session and agent, from .claude/hooks/guard-config.json:
//   - blockedCommands: e.g. `supabase db push`, also via npx/npm exec/bunx/pnpm dlx
//   - protectedBranches: no push to them (explicit refspec, HEAD/@ or a $(...)
//     branch while on one, --all/--mirror, or a bare push while on one), and
//     no commit, cherry-pick, revert or am on one (--abort/--continue/--skip/
//     --quit are fine). No merging another branch into one, or pulling another
//     branch into one; updating it from its upstream (`git pull`,
//     `git merge origin/<it>`, `@{u}`) is fine.
//   - merge.blockSquash: no `gh pr merge --squash`
//   - merge.askOwner: every other `gh pr merge` asks the owner
//
// The branch is the one checked out where the git command runs: literal
// `cd`/`Set-Location`/`pushd`/`popd`, ( ... ) subshells and `git -C <dir>` are
// followed (Git Bash /c/... paths too), so `git -C <worktree> push origin HEAD`
// from the main checkout is judged by the worktree's branch. A folder that
// can't be known (a variable) or isn't a checkout is judged by the session's.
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
const session = input.cwd || root; // where the session's commands start
const verdict = check(
  String(input.tool_input?.command ?? ""),
  session,
  input.tool_name === "PowerShell",
  loadConfig(root),
  0,
  session,
);
if (verdict) emitDecision(verdict.decision, verdict.reason);
process.exit(0);
