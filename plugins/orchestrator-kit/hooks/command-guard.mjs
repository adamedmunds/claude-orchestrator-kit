// PreToolUse hook (Bash|PowerShell). Enforces the project's "never" rules for
// every session and agent, from .claude/orchestrator-kit.json (in the project
// folder or the nearest folder above it that has one):
//   - blockedCommands: e.g. `supabase db push`, also via npx/npm exec/bunx/pnpm dlx
//   - protectedBranches: no push to them (explicit refspec, HEAD/@ or a $(...)
//     branch while on one, --all/--mirror, or a bare push while on one), and
//     no commit, cherry-pick, revert or am on one (--abort/--continue/--skip/
//     --quit are fine). No merging another branch into one, or pulling another
//     branch into one; updating it from its upstream (`git pull`,
//     `git merge origin/<it>`, `@{u}`) is fine. No rebasing or resetting one
//     onto anything but its upstream (`git rebase origin/<it>`,
//     `git reset --hard origin/<it>`, and resets to HEAD or of files, are fine).
//   - merge.blockSquash: no `gh pr merge --squash`
//   - merge.askOwner: every other `gh pr merge` asks the owner
//   - the PR gates (pr-gate.mjs): `gh pr create` for a ticket branch, and a
//     push to a ticket branch with an open PR, need the ticket's evidence to
//     cover the commit
//
// The branch is the one checked out where the git command runs: literal
// `cd`/`Set-Location`/`pushd`/`popd`, ( ... ) subshells and `git -C <dir>` are
// followed (Git Bash /c/... paths too), so `git -C <worktree> push origin HEAD`
// from the main checkout is judged by the worktree's branch. A folder that
// can't be known (a variable) or isn't a checkout is judged by the session's;
// a folder where git gives no answer is a deny. A `git checkout`/`git switch`
// earlier on the line is followed too (`git checkout main && git commit` is
// a commit on main); one the guard can't follow (`git checkout -`) makes a
// later git command in that checkout that needs the branch a deny. After a
// command that moves a branch (a commit, merge, checkout...), a gated push or
// `gh pr create` on the same line is a deny: its commit doesn't exist yet. A
// push whose branch or commit is computed when it runs ($B, a loop variable)
// is a deny; `$(git branch --show-current)` and the like are read as HEAD.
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
