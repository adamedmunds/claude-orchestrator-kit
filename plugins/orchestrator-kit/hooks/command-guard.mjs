// PreToolUse hook (Bash|PowerShell). Enforces the project's "never" rules for
// every session and agent, from .claude/orchestrator-kit.json (in the project
// folder or the nearest folder above it that has one):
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
// can't be known (a variable) or isn't a checkout is judged by the session's;
// a folder where git gives no answer is a deny.
//
// Only commands that would actually run count. The command line is parsed
// (quotes, escapes, comments, redirections, line continuations, heredoc and
// here-string bodies) into simple commands, each checked from its command
// word, so commit messages, PR bodies and echo text that mention these
// commands pass. This guards against accidents, not deliberate obfuscation.
//
// With no .claude/orchestrator-kit.json in the project folder or above it
// (not a kit repo) it does nothing. In a kit repo, if it can't tell, it blocks: unreadable hook input,
// an orchestrator-kit.json that exists but can't be used, git not giving an
// answer where the branch matters, or an error in the guard itself is a deny,
// never an allow.
import { check } from "./command-rules.mjs";
import { ConfigError, emitDecision, findConfigRoot, loadConfig, projectRoot, readStdin } from "./config.mjs";

let verdict;
try {
  const raw = await readStdin();
  let input;
  try {
    input = JSON.parse(raw);
  } catch {}
  const root = projectRoot(input);
  const kitRoot = findConfigRoot(root);
  const config = kitRoot ? loadConfig(kitRoot) : null; // null: not a kit repo
  if (!config) {
    // nothing to guard
  } else if (!input || typeof input !== "object" || Array.isArray(input)) {
    verdict = {
      decision: "deny",
      reason: "The command guard couldn't read the hook input, so the command is blocked. Run it again.",
    };
  } else {
    const session = input.cwd || root; // where the session's commands start
    verdict = check(String(input.tool_input?.command ?? ""), session, input.tool_name === "PowerShell", config, 0, session);
  }
} catch (e) {
  verdict = {
    decision: "deny",
    reason:
      e instanceof ConfigError
        ? `${e.message} The command is blocked until then.`
        : `The command guard failed (${e?.message ?? e}), so the command is blocked. Run it again.`,
  };
}
if (verdict) emitDecision(verdict.decision, verdict.reason);
process.exit(0);
