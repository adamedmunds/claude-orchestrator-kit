// The command guard's logic, kept separate from the hook entry point so it can
// be tested directly. See command-guard.mjs for what is enforced.
import os from "node:os";
import path from "node:path";
import { PatternError, prCreateGate, pushGate, ticketRun } from "./pr-gate.mjs";
import { branchOf, fromBashPath, git, GitUnknown, gitYesNo } from "./worktrees.mjs";

// A branch switch the guard can't follow (`git checkout -`, a variable):
// later git commands in that checkout on the same line can't be judged.
const UNKNOWN = Symbol("unknown branch");
// Not a branch switch (`git checkout -- file`).
const NONE = Symbol("no switch");

// Thrown when a git command needs the branch of a checkout whose branch an
// earlier command on the same line changed in a way the guard can't follow.
class BranchUnknown extends Error {
  constructor(top, how) {
    super(`can't tell which branch ${top} is on after \`${how}\``);
    this.top = top;
    this.how = how;
  }
}

const key = (p) => (process.platform === "win32" ? path.resolve(p).toLowerCase() : path.resolve(p));

/**
 * @param {string} command  the Bash or PowerShell command line
 * @param {string} cwd      where it starts running
 * @param {boolean} ps      true for the PowerShell tool
 * @param {object} config   loaded .claude/orchestrator-kit.json
 * @param {number} depth    nesting of `bash -c` / `pwsh -Command` (internal)
 * @param {string} home     the session's folder: a git command whose folder
 *                          can't be known (a variable, or not a checkout) is
 *                          judged by this folder's branch. Defaults to `cwd`.
 * @param {object} deps     test seams: { openPr(branch, dir) } replaces the
 *                          gh lookup of a branch's open PR
 * @returns {{decision: "deny"|"ask", reason: string} | null}
 *
 * If git gives no answer where the branch matters (it can't run, dies, or
 * fails with anything but "not a git repository"), the command is denied:
 * an unknown branch never falls back to the session's folder or to "allow".
 */
export function check(command, cwd, ps, config, depth = 0, home = cwd, deps = {}) {
  // folder -> checked-out branch ("" when detached, null: not a checkout).
  // When git can't tell, branchOf throws GitUnknown, which ends the check.
  const branches = new Map();
  // folder -> its checkout's top folder (null: not a checkout)
  const tops = new Map();
  const topOf = (dir) => {
    const k = key(dir);
    if (!tops.has(k)) {
      const top = git(["rev-parse", "--show-toplevel"], path.resolve(dir));
      tops.set(k, top ? key(top) : null);
    }
    return tops.get(k);
  };
  // Commands earlier on the line run first: a checkout's branch after a
  // `git checkout`/`git switch` there (top folder -> branch, "" detached, or
  // UNKNOWN), and the first command that moves a branch (a commit, merge,
  // checkout...), after which no pushed commit can be known in advance.
  const switched = new Map();
  const ctx = {
    deps,
    switched,
    moved: null,
    // ticket branch -> the commit a push earlier on the line sends to it
    // (null when it can't be known), for a `gh pr create` after it
    pushed: new Map(),
    topOf,
    branchAt(dir) {
      if (switched.size) {
        const top = topOf(dir);
        if (top && switched.has(top)) {
          const b = switched.get(top);
          if (b.branch === UNKNOWN) throw new BranchUnknown(top, b.how);
          return b.branch;
        }
      }
      const k = path.resolve(dir);
      if (!branches.has(k)) branches.set(k, branchOf(k));
      return branches.get(k);
    },
  };
  try {
    return walk(command, cwd, ps, config, depth, home, ctx);
  } catch (e) {
    if (e instanceof GitUnknown)
      return {
        decision: "deny",
        reason: `Couldn't read the branch in ${e.dir}: git didn't run (${e.reason}). Run the command again.`,
      };
    if (e instanceof BranchUnknown)
      return {
        decision: "deny",
        reason: `\`${e.how}\` earlier on this command line changes the branch in ${e.top} to one the guard can't know in advance, so the git command after it can't be checked. Run them as separate commands.`,
      };
    if (e instanceof PatternError) return { decision: "deny", reason: `${e.message} The command is blocked until then.` };
    throw e;
  }
}

// `dir` follows cd / Set-Location / pushd with literal paths, and is reset when
// a ( ... ) subshell closes or on popd. null means unknown, in which case git
// commands are judged by `home`.
function walk(command, cwd, ps, config, depth, home, ctx) {
  let dir = cwd;
  const subshells = [];
  const pushed = [];
  let ask = null;
  for (const words of simpleCommands(command, ps)) {
    if (words === OPEN) {
      subshells.push(dir);
      continue;
    }
    if (words === CLOSE) {
      if (subshells.length) dir = subshells.pop();
      continue;
    }
    const nav = cdTarget(words, ps);
    if (nav) {
      if (nav.kind === "pop") dir = pushed.length ? pushed.pop() : null;
      else {
        if (nav.kind === "push") pushed.push(dir);
        dir = nav.to === null || dir === null ? null : path.resolve(dir, nav.to);
      }
      continue;
    }
    const verdict = checkOne(words, dir, home, ps, config, depth, ctx);
    if (verdict?.decision === "deny") return verdict;
    if (verdict) ask = verdict;
  }
  return ask;
}

// Git Bash writes Windows paths as /c/Users/...; PowerShell doesn't.
const toPath = (p, ps) => (ps ? p : fromBashPath(p));
// A folder we can't know before it runs: a variable, ~user, a glob, `cd -`.
const unknowable = (p) => /[$`~*?]/.test(p) || p === "-";

// cd / Set-Location / pushd / popd (and PowerShell aliases): what it does to
// the folder, with the literal target or null when unknowable; null for any
// other command.
function cdTarget(words, ps) {
  let w = dropRedirects(words);
  while (w.length && LEAD.has(w[0].toLowerCase())) w = w.slice(1); // `if cd x; then`
  if (!w.length) return null;
  const c = w[0].toLowerCase();
  if (["popd", "pop-location", "popl"].includes(c)) return { kind: "pop" };
  const push = ["pushd", "push-location", "pushl"].includes(c);
  if (!push && !["cd", "set-location", "sl", "chdir"].includes(c)) return null;
  const args = w
    .slice(1)
    .filter((x) => !/^-(path|literalpath)$/i.test(x) && !/^-[PLe@]+$|^--$/.test(x) && !/^\/d$/i.test(x)); // cmd's cd /d
  const arg = args.length === 1 ? args[0].replace(/^~(?=[\\/]|$)/, os.homedir()) : null;
  const to = arg !== null && !unknowable(arg) ? toPath(arg, ps) : null;
  return { kind: push ? "push" : "cd", to };
}

const LEAD = new Set(
  "then do else elif if while until ! exec command time sudo nohup env &".split(" "),
);
const base = (w) =>
  w
    .split(/[\\/]/)
    .pop()
    .toLowerCase()
    .replace(/\.(exe|cmd|bat|ps1)$/, "");

// Commands that run the rest of their words as a command (`timeout 60 git
// push`, `nice -n 5 git push`, `xargs gh pr create`, `stdbuf -oL git push`):
// that command's words, or null.
function runsRest(w) {
  const c = base(w[0]);
  const valued = {
    timeout: ["-s", "--signal", "-k", "--kill-after"],
    nice: ["-n", "--adjustment"],
    xargs: ["-I", "-n", "-P", "-L", "-d", "-E", "-s", "-a", "--max-args", "--max-procs", "--max-lines", "--delimiter", "--eof", "--max-chars", "--arg-file", "--replace"],
    stdbuf: ["-i", "-o", "-e"],
  }[c];
  if (!valued) return null;
  let k = 1;
  while (k < w.length && w[k].startsWith("-") && w[k] !== "--") k += valued.includes(w[k]) ? 2 : 1;
  if (w[k] === "--") k++;
  if (c === "timeout") k++; // the duration
  return k < w.length ? w.slice(k) : null;
}

// Remove redirections: `2>&1`, `>file`, `2>/dev/null`, `> file` (operator + target word).
function dropRedirects(words) {
  const out = [];
  for (let k = 0; k < words.length; k++) {
    const x = words[k];
    if (/^\d*(>>?|<)$/.test(x) || /^\d*>>?&$/.test(x)) {
      k++; // operator alone: its target is the next word
      continue;
    }
    if (/^\d*(>>?|<)/.test(x) || /^\d*>&/.test(x)) continue;
    out.push(x);
  }
  return out;
}

// Flags that carry on or abandon a stopped merge/cherry-pick/revert/am.
const CONTROL = ["--abort", "--continue", "--skip", "--quit"];

function checkOne(words, cwd, home, ps, config, depth, ctx) {
  const next = words.next; // the separator after this command (simpleCommands)
  let w = dropRedirects(words);
  for (;;) {
    if (!w.length) return null;
    if (LEAD.has(w[0].toLowerCase()) || /^[A-Za-z_]\w*=/.test(w[0])) w = w.slice(1);
    else if (/^\$[\w:]+$/.test(w[0]) && w[1] === "=") w = w.slice(2); // PowerShell $x = cmd
    else if (/^\$[\w:]+=$/.test(w[0])) w = w.slice(1);
    else if (runsRest(w)) w = runsRest(w);
    else break;
  }
  const cmd = base(w[0]);

  // --- shell wrappers: bash -c "...", pwsh -Command "..." ---------------------
  if (depth < 3) {
    const flag = { bash: "-c", sh: "-c", zsh: "-c", pwsh: "-command", powershell: "-command", cmd: "/c" }[cmd];
    if (flag) {
      const posix = ["bash", "sh", "zsh"].includes(cmd);
      const k = w.findIndex(
        (x, i) =>
          i > 0 &&
          (x.toLowerCase() === flag ||
            (cmd === "cmd" ? x.toLowerCase() === "/k" : x.toLowerCase() === "-c") ||
            (posix && /^-[a-zA-Z]*c[a-zA-Z]*$/.test(x))), // bash -lc
      );
      if (k !== -1 && w[k + 1] !== undefined) {
        // cmd /c is read like PowerShell: a backslash there is a path separator.
        const nestedPs = !posix;
        return walk(w[k + 1], cwd ?? home, nestedPs, config, depth + 1, home, ctx);
      }
    }
  }

  // --- blocked commands, possibly via a package runner (npx, npm exec, ...) ---
  let run = w;
  if (["npx", "bunx", "pnpx"].includes(cmd)) run = dropRunner(w.slice(1));
  else if (cmd === "npm" && w[1] === "exec") run = dropRunner(w.slice(2));
  else if (["pnpm", "yarn"].includes(cmd) && ["dlx", "exec"].includes(w[1]))
    run = dropRunner(w.slice(2));
  if (run.length) {
    const tool = base(run[0]);
    const rest = run.slice(1).filter((x) => !x.startsWith("-"));
    for (const rule of config.blockedCommands ?? []) {
      const name = String(rule.command).toLowerCase();
      if (tool !== name && !tool.startsWith(name + "@")) continue;
      const args = rule.args ?? [];
      const hit =
        args.length === 0 ||
        rest.some((_, i) => args.every((a, j) => rest[i + j] === a));
      if (hit) {
        return { decision: "deny", reason: rule.reason || `\`${[rule.command, ...args].join(" ")}\` is blocked in this project.` };
      }
    }
  }

  // --- gh pr merge, gh pr create --------------------------------------------
  if (cmd === "gh") {
    const pos = [];
    for (let j = 1; j < w.length; j++) {
      if (w[j] === "-R" || w[j] === "--repo") j++; // skip the repo value
      else if (!w[j].startsWith("-")) pos.push(w[j]);
    }
    if (pos[0] === "pr" && pos[1] === "merge") {
      const squash = w.some(
        (x) => x === "--squash" || x.startsWith("--squash=") || /^-[a-z]*s[a-z]*$/.test(x),
      );
      if (squash && config.merge?.blockSquash) {
        return {
          decision: "deny",
          reason: "Merges here use `gh pr merge --merge`, never `--squash` (the project keeps full history).",
        };
      }
      if (config.merge?.askOwner) {
        return { decision: "ask", reason: "Merging a PR needs the owner's explicit OK." };
      }
    }
    if (pos[0] === "pr" && (pos[1] === "create" || pos[1] === "new")) return prCreate(w, cwd, home, config, ctx);
    return null;
  }

  // --- git: protected branches, branch switches, pushes to ticket branches ---
  if (cmd !== "git") return null;
  const protectedBranches = config.protectedBranches ?? [];
  const isProtected = (b) => !!b && protectedBranches.includes(b.replace(/^refs\/heads\//, ""));
  const denyPush = {
    decision: "deny",
    reason: `Never push to ${protectedBranches.join(" or ")}. Push the feature branch and open a PR.`,
  };

  let i = 1;
  let gitDir = cwd;
  while (i < w.length && w[i].startsWith("-")) {
    if (w[i] === "-C" && w[i + 1] !== undefined)
      gitDir =
        gitDir === null || unknowable(w[i + 1]) ? null : path.resolve(gitDir, toPath(w[i + 1], ps));
    const takesValue = [
      "-C",
      "-c",
      "--git-dir",
      "--work-tree",
      "--namespace",
      "--exec-path",
      "--config-env",
    ].includes(w[i]);
    i += takesValue ? 2 : 1;
  }
  // The branch where this git command runs. If that folder is unknown (a
  // variable) or not a checkout (missing, or git says it isn't a repo), judge
  // by the session's folder instead. If git can't answer, branchAt throws
  // GitUnknown: that never falls back, it denies (see check()).
  let branch; // looked up lazily, once
  const current = () =>
    (branch ??= (gitDir === null ? null : ctx.branchAt(gitDir)) ?? ctx.branchAt(home) ?? "");
  // The folder git questions about this command are asked in, by the same rule.
  const at = () => (gitDir !== null && ctx.topOf(gitDir) ? gitDir : home);
  const onProtected = () => protectedBranches.length > 0 && isProtected(current());

  const sub = w[i];
  const subArgs = w.slice(i + 1);
  const control = subArgs.some((x) => CONTROL.includes(x));

  if (sub === "checkout" || sub === "switch") {
    // Later commands on the line run on the branch this switches to.
    const to = switchTarget(sub, subArgs, at);
    if (to !== NONE) {
      const top = ctx.topOf(at());
      if (top) ctx.switched.set(top, { branch: to, how: ["git", sub, ...subArgs].join(" ") });
      ctx.moved ??= `git ${sub}`;
    }
    return null;
  }
  if (["commit", "cherry-pick", "revert", "am", "merge", "pull", "rebase", "reset"].includes(sub)) {
    // `git rebase <upstream> <branch>` checks out and rebases <branch>.
    const named = sub === "rebase" ? rebaseArgs(subArgs).pos[1]?.replace(/^refs\/heads\//, "") : undefined;
    if (named !== undefined) {
      const top = ctx.topOf(at());
      if (top) ctx.switched.set(top, { branch: unknowable(named) ? UNKNOWN : named, how: ["git", sub, ...subArgs].join(" ") });
    }
    const b = named ?? (protectedBranches.length ? current() : "");
    const verdict = isProtected(b) || (named !== undefined && unknowable(named) && protectedBranches.length)
      ? onProtectedBranch(sub, subArgs, control, b, at)
      : null;
    ctx.moved ??= `git ${sub}`;
    return verdict;
  }
  if (sub === "branch" || sub === "update-ref") {
    // Moving a branch by hand: `git branch -f <b> <commit>`, `git branch -M
    // <old> <b>`, `git update-ref refs/heads/<b> <commit>`.
    let target = setsBranch(sub, subArgs);
    // `git update-ref HEAD <commit>` moves the checked-out branch.
    if (target === "HEAD") target = subArgs.includes("--no-deref") ? null : current() || null;
    if (sub === "branch" && protectedBranches.length) {
      // `git branch -m <protected> <new>` renames the protected branch away.
      const from = renamedFrom(subArgs);
      if (from && (unknowable(from) || isProtected(from))) return rewriteDenial(from);
    }
    if (target === null) return null;
    ctx.moved ??= `git ${sub}`;
    if (protectedBranches.length && (unknowable(target) || isProtected(target))) return rewriteDenial(target);
    return null;
  }

  if (sub !== "push") return null;
  const args = subArgs;

  const positional = [];
  for (let j = 0; j < args.length; j++) {
    const a = args[j];
    if (["-o", "--push-option", "--repo", "--receive-pack", "--exec"].includes(a)) {
      j++; // skip its value
      continue;
    }
    if (!a.startsWith("-")) positional.push(a);
  }
  const refspecs = positional.slice(1); // first positional is the remote
  const deleting = args.some((x) => x === "--delete" || x === "-d");
  // A later `gh pr create` on the line can rely on this push only when it
  // goes to origin for real and the next command runs only if it worked.
  const reachesOrigin =
    next === "&&" && positional[0] === "origin" && !args.some((x) => x === "--dry-run" || /^-[a-zA-Z]*n[a-zA-Z]*$/.test(x));
  // Every branch at once (`--all`, `--branches`, `--mirror`, or the
  // matching refspec `:`): neither a protected branch nor a ticket branch's
  // evidence can be checked, so it's blocked.
  if (args.some((x) => ["--all", "--branches", "--mirror"].includes(x)) || refspecs.some((r) => r.replace(/^\+/, "") === ":"))
    return protectedBranches.length
      ? denyPush
      : { decision: "deny", reason: "That pushes every branch at once, so ticket branches can't be checked against their evidence. Push each branch by name." };

  // What's pushed where: { src, dst } with dst a branch name.
  const pushes = [];
  if (refspecs.length === 0) {
    if (args.includes("--tags")) return null; // pushes tags, no branch
    if (onProtected()) return denyPush;
    if (!deleting && current()) pushes.push({ src: "HEAD", dst: current() });
  }
  for (let r of refspecs) {
    r = r.replace(/^\+/, "");
    // A branch or commit computed when the command runs ($B, a loop
    // variable, $(...)) could be anything, a protected branch or another
    // ticket's: the guard can't check it, so it denies.
    if (/[$`]/.test(r))
      return {
        decision: "deny",
        reason: "Can't tell which branch or commit this push sends (it's computed when the command runs), so it can't be checked against protected branches or the ticket's evidence. Name the branch itself, or push HEAD.",
      };
    const colon = r.indexOf(":");
    let src = colon === -1 ? r : r.slice(0, colon);
    let dst = colon === -1 ? r : r.slice(colon + 1);
    // HEAD and @ are the current branch.
    if (dst === "HEAD" || dst === "@") dst = current();
    if (isProtected(dst)) return denyPush;
    if (deleting || src === "") continue; // a deletion
    if (src === "@") src = "HEAD";
    dst = dst.replace(/^refs\/heads\//, "");
    if (dst && !dst.startsWith("refs/")) pushes.push({ src, dst });
  }
  // A push to a ticket branch with an open PR needs evidence for the commit.
  for (const { src, dst } of pushes) {
    if (!ticketRun(dst, config)) continue;
    let sha = null;
    if (!ctx.moved) {
      const r = gitYesNo(["rev-parse", "--verify", "--quiet", `${src}^{commit}`], at());
      if (!r.ok) {
        ctx.pushed.set(dst, null);
        continue; // nothing by that name: git push fails on its own
      }
      sha = r.out;
    }
    ctx.pushed.set(dst, reachesOrigin ? sha : null);
    const verdict = pushGate({ branch: dst, sha, dir: at(), config, moved: ctx.moved, deps: ctx.deps });
    if (verdict) return verdict;
  }
  return null;
}

// A commit, merge, pull, rebase or reset in a checkout on protected branch
// `b`: a deny, or null when it only brings `b` up to date with its upstream
// (or carries on or abandons one that stopped). `at()` is the folder to ask
// git in.
function onProtectedBranch(sub, subArgs, control, b, at) {
  const denyCommit = {
    decision: "deny",
    reason: `That would commit to ${b}. Ticket work goes on the ticket's branch in its worktree (\`git -C <worktree> ...\` or \`cd <worktree> && ...\`, with the literal path); the main checkout stays on ${b}.`,
  };
  const denyRewrite = rewriteDenial(b);
  const upstream = [`origin/${b}`, `refs/remotes/origin/${b}`, "@{u}", "@{upstream}"];
  if (["commit", "cherry-pick", "revert", "am"].includes(sub)) return control ? null : denyCommit;
  if (sub === "merge") {
    // Updating the branch from its upstream is fine; merging anything else into it isn't.
    if (control) return null;
    const valued = ["-m", "-F", "-s", "-X", "--message", "--file", "--strategy", "--strategy-option"];
    const pos = [];
    for (let j = 0; j < subArgs.length; j++) {
      if (valued.includes(subArgs[j])) j++;
      else if (subArgs[j] === "-" || !subArgs[j].startsWith("-")) pos.push(subArgs[j]);
    }
    return pos.every((x) => [...upstream, "@"].includes(x)) ? null : denyCommit;
  }
  if (sub === "pull") {
    // `git pull [remote] [<this branch>]` updates it; pulling another branch merges it in.
    const pos = subArgs.filter((x) => !x.startsWith("-"));
    const same = [b, `refs/heads/${b}`];
    return pos.slice(1).some((x) => !same.includes(x)) ? denyCommit : null;
  }
  if (sub === "rebase") {
    if (control) return null;
    if (subArgs.includes("--root")) return denyRewrite;
    const { onto, pos } = rebaseArgs(subArgs);
    // `git rebase <upstream> <branch>` rebases <branch>, not the current one.
    if (pos[1] !== undefined && pos[1] !== b && pos[1] !== `refs/heads/${b}`) return null;
    return [...pos.slice(0, 1), ...onto].every((x) => upstream.includes(x)) ? null : denyRewrite;
  }
  // reset: moving the branch anywhere but its upstream (or where it is).
  const dd = subArgs.indexOf("--");
  const pos = (dd === -1 ? subArgs : subArgs.slice(0, dd)).filter((x) => !x.startsWith("-"));
  if (!pos.length) return null; // resets to HEAD
  const x = pos[0];
  if ([...upstream, "HEAD", "@"].includes(x)) return null;
  if (unknowable(x)) return denyRewrite;
  // Without `--`, the first word may be a file: only a commit moves the branch.
  if (dd === -1 && !gitYesNo(["rev-parse", "--verify", "--quiet", `${x}^{commit}`], at()).ok) return null;
  return denyRewrite;
}

// "That would move <b> onto other commits", for a protected branch `b`.
function rewriteDenial(b) {
  if (unknowable(b))
    return {
      decision: "deny",
      reason: "Can't tell which branch that moves (it's computed when the command runs), so it might be a protected one. Name the branch itself.",
    };
  return {
    decision: "deny",
    reason: `That would move ${b} onto other commits. ${b} only moves to its own upstream (\`git rebase origin/${b}\`, \`git reset --hard origin/${b}\`); ticket work goes on the ticket's branch in its worktree.`,
  };
}

// `git rebase`'s arguments: { onto: [--onto values], pos: [upstream, branch] }.
function rebaseArgs(subArgs) {
  const valued = ["-s", "--strategy", "-X", "--strategy-option", "-x", "--exec"];
  const onto = [];
  const pos = [];
  for (let j = 0; j < subArgs.length; j++) {
    const a = subArgs[j];
    if (a === "--onto") onto.push(subArgs[++j]);
    else if (a.startsWith("--onto=")) onto.push(a.slice("--onto=".length));
    else if (valued.includes(a)) j++;
    else if (!a.startsWith("-")) pos.push(a);
  }
  return { onto, pos };
}

// The branch `git branch -m|-M|--move <old> <new>` renames, or null (one
// name renames the current branch, which the target check covers).
function renamedFrom(subArgs) {
  if (!subArgs.some((x) => ["-m", "-M", "--move"].includes(x))) return null;
  const pos = subArgs.filter((x) => !x.startsWith("-"));
  return pos.length >= 2 ? pos[0].replace(/^refs\/heads\//, "") : null;
}

// The branch a `git branch` or `git update-ref` sets to a commit, or null
// when it sets none (listing, creating a new branch without --force,
// deleting).
function setsBranch(sub, subArgs) {
  const valued = sub === "branch"
    ? ["-u", "--set-upstream-to", "--format", "--sort", "--points-at", "--contains", "--no-contains", "--merged", "--no-merged", "--column"]
    : ["-m"];
  const pos = [];
  for (let j = 0; j < subArgs.length; j++) {
    const a = subArgs[j];
    if (valued.includes(a)) j++;
    else if (a === "--") continue;
    else if (!a.startsWith("-")) pos.push(a);
  }
  const strip = (b) => b?.replace(/^refs\/heads\//, "") ?? null;
  if (sub === "update-ref") return subArgs.includes("--stdin") ? "$" : strip(pos[0]);
  const has = (...f) => subArgs.some((x) => f.includes(x));
  if (has("-m", "-M", "--move", "-c", "-C", "--copy")) return pos.length ? strip(pos[pos.length - 1]) : null;
  if (has("-f", "--force")) return strip(pos[0]);
  return null;
}

// Where `git checkout|switch <args>` leaves the checkout: a branch name, ""
// (detached), UNKNOWN (`-`, a variable), or NONE (it checks out files, or
// nothing). `at()` is the folder to ask git in.
function switchTarget(sub, args, at) {
  const creates = sub === "switch" ? ["-c", "-C", "--create", "--force-create", "--orphan"] : ["-b", "-B", "--orphan"];
  let created = null;
  let detach = false;
  let files = false;
  let track = false;
  const pos = [];
  for (let j = 0; j < args.length; j++) {
    const a = args[j];
    if (a === "--") {
      files = true;
      break;
    }
    if (creates.includes(a)) created = args[++j] ?? "";
    else if (/^--(create|force-create|orphan)=/.test(a)) created = a.slice(a.indexOf("=") + 1);
    else if (a === "--detach" || (sub === "switch" && a === "-d")) detach = true;
    else if (a === "-t" || a === "--track" || a.startsWith("--track=")) track = true;
    else if (a === "-" || !a.startsWith("-")) pos.push(a);
  }
  if (created !== null) return unknowable(created) || !created ? UNKNOWN : created;
  if (sub === "checkout" && files) return NONE; // `git checkout [<commit>] -- <files>`
  if (detach) return "";
  if (!pos.length) return NONE;
  const x = pos[0];
  // `-` and @{-N} are an earlier branch, which the guard doesn't know.
  if (x === "-" || /^@\{-\d+\}$/.test(x) || unknowable(x)) return UNKNOWN;
  if (x === "@" || x === "HEAD") return NONE; // stays where it is
  // `--track origin/<b>` makes and checks out <b>.
  if (track) return x.replace(/^refs\/remotes\//, "").replace(/^[^/]+\//, "");
  if (sub === "switch") return x.replace(/^refs\/heads\//, "");
  // checkout: a local branch, a commit (detached), a branch only on origin
  // (git makes a local one), or else files.
  const yes = (ref) => gitYesNo(["rev-parse", "--verify", "--quiet", ref], at()).ok;
  if (yes(`refs/heads/${x}`)) return x;
  if (yes(`${x}^{commit}`)) return "";
  if (pos.length === 1 && yes(`refs/remotes/origin/${x}`)) return x;
  return NONE;
}

// `gh pr create`: the PR gate for its head branch (--head, or the branch
// checked out where it runs).
function prCreate(w, cwd, home, config, ctx) {
  let head;
  let base;
  for (let j = 1; j < w.length; j++) {
    const a = w[j];
    if (a === "--head" || a === "-H") head = w[++j];
    else if (a.startsWith("--head=")) head = a.slice("--head=".length);
    else if (/^-H./.test(a)) head = a.slice(2).replace(/^=/, ""); // -Hx, -H=x
    else if (a === "--base" || a === "-B") base = w[++j];
    else if (a.startsWith("--base=")) base = a.slice("--base=".length);
    else if (/^-B./.test(a)) base = a.slice(2).replace(/^=/, "");
  }
  if (head === undefined && cwd === null)
    return {
      decision: "deny",
      reason: "Can't tell which folder this `gh pr create` runs in (a `cd` to a variable), so not which branch it's for. Give `--head` the branch name, or `cd` to the literal path.",
    };
  const dir = cwd !== null && ctx.topOf(cwd) ? cwd : home;
  if (head !== undefined) {
    if (unknowable(head))
      return {
        decision: "deny",
        reason: "Can't tell which branch this PR is for, so it can't be checked against the ticket's evidence. Give `--head` the branch name itself.",
      };
    head = head.slice(head.indexOf(":") + 1); // owner:branch
  }
  if (head === undefined || head === "HEAD" || head === "@") head = ctx.branchAt(dir) ?? "";
  if (!head) return null; // detached: gh fails on its own
  if (base !== undefined && unknowable(base)) base = undefined;
  const pushed = ctx.pushed.has(head) ? ctx.pushed.get(head) : undefined;
  return prCreateGate({ branch: head, base, dir, config, moved: ctx.moved, pushed });
}

// Drop a package runner's own options (and a `--`) to reach the real command.
function dropRunner(rest) {
  let k = 0;
  while (k < rest.length && rest[k].startsWith("-")) {
    if (rest[k] === "--") {
      k++;
      break;
    }
    k += ["-p", "--package", "-c", "--call"].includes(rest[k]) ? 2 : 1;
  }
  return rest.slice(k);
}

// Markers for `(` and `)` in simpleCommands' output, so a `cd` inside a
// subshell ends with it. Compare by identity.
export const OPEN = Object.freeze(["("]);
export const CLOSE = Object.freeze([")"]);

// Split a Bash or PowerShell command line into simple commands (arrays of
// words, quotes removed), with OPEN/CLOSE markers where `(` and `)` are.
// Each command array's `next` is the separator after it: "&&", "||", ";",
// "|", "&", "(", ")" or null at the end, so a later command can tell whether
// it runs only when this one succeeded.
// Order matters: here-string and heredoc bodies are dropped first (they are
// data), then line continuations are joined. Separators outside quotes:
// && || ; | & newline ( ) and, in PowerShell, { }. In Bash, `{` is a group
// only when a blank follows it and `}` only standing alone; inside a word an
// unquoted {a,b} is expanded as Bash does (`main{,}` is `main main`), while
// ${x}, @{u} and {} stay as they are. `#` starting a word begins a comment.
// Escapes: the backtick in PowerShell; `\` in Bash, which inside double
// quotes only escapes $ ` " \ and newline (so "C:\Users" keeps its
// backslashes).
export function simpleCommands(src, ps) {
  let s = src.replace(/@(['"])\r?\n[\s\S]*?\r?\n\1@/g, " "); // PowerShell here-strings
  s = stripHeredocs(s);
  s = ps ? s.replace(/`\r?\n/g, " ") : s.replace(/\\\r?\n/g, " ");
  // The checked-out branch's name, computed (`$(git branch --show-current)`
  // and the like), is HEAD: in a refspec it pushes the same thing.
  s = s.replace(CURRENT_BRANCH, "HEAD");
  const esc = ps ? "`" : "\\";

  const cmds = [];
  let words = [];
  let word = "";
  let inWord = false;
  let braces = 0; // open unquoted {...} in this word (brace expansion)
  let params = 0; // open ${...} in this word
  const endWord = () => {
    if (inWord) words.push(...(word.includes(OB) ? expandBraces(word) : [word]));
    word = "";
    inWord = false;
    braces = 0;
    params = 0;
  };
  const endCmd = (sep) => {
    endWord();
    if (words.length) {
      words.next = sep;
      cmds.push(words);
    }
    words = [];
  };
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === "'") {
      // single quotes: literal; PowerShell doubles '' for a quote inside
      let j = i + 1;
      for (;;) {
        const k = s.indexOf("'", j);
        if (k === -1) {
          word += s.slice(j);
          j = s.length;
          break;
        }
        word += s.slice(j, k);
        if (ps && s[k + 1] === "'") {
          word += "'";
          j = k + 2;
          continue;
        }
        j = k;
        break;
      }
      inWord = true;
      i = j;
    } else if (c === '"') {
      let j = i + 1;
      while (j < s.length && s[j] !== '"') {
        if (s[j] === esc && j + 1 < s.length && (ps || '$`"\\\n'.includes(s[j + 1]))) {
          word += s[j + 1];
          j += 2;
        } else word += s[j++];
      }
      inWord = true;
      i = j;
    } else if (c === esc && i + 1 < s.length) {
      word += s[++i];
      inWord = true;
    } else if (c === "#" && !inWord) {
      while (i + 1 < s.length && s[i + 1] !== "\n") i++; // comment to end of line
    } else if (c === "&" && /[<>]$/.test(word)) {
      word += c; // 2>&1, >&2
    } else if (/\s/.test(c) && c !== "\n") {
      endWord();
    } else if (!ps && c === "{" && (inWord || (i + 1 < s.length && !/\s/.test(s[i + 1])))) {
      // Part of a word: ${x} or a brace expansion.
      if (word.endsWith("$")) {
        params++;
        word += c;
      } else {
        braces++;
        word += OB;
      }
      inWord = true;
    } else if (!ps && c === "}" && (inWord || params || braces)) {
      if (params) {
        params--;
        word += c;
      } else if (braces) {
        braces--;
        word += CB;
      } else word += c; // a stray } inside a word
      inWord = true;
    } else if (c === "(" || c === ")") {
      endCmd(c);
      cmds.push(c === "(" ? OPEN : CLOSE);
    } else if ("\n;|&{}".includes(c)) {
      let sep = c === "\n" || c === "{" || c === "}" ? ";" : c;
      if ((c === "&" || c === "|") && s[i + 1] === c) {
        sep = c + c;
        i++;
      }
      endCmd(sep);
    } else {
      word += !ps && c === "," && braces ? CM : c;
      inWord = true;
    }
  }
  endCmd(null);
  return cmds;
}

const CURRENT_BRANCH =
  /\$\(\s*git\s+(?:branch\s+--show-current|rev-parse\s+--abbrev-ref\s+HEAD|symbolic-ref\s+--short\s+HEAD)\s*\)|`\s*git\s+(?:branch\s+--show-current|rev-parse\s+--abbrev-ref\s+HEAD|symbolic-ref\s+--short\s+HEAD)\s*`/g;

// Stand-ins for the unquoted { } , of a brace expansion while a word is read.
const OB = "\u0001";
const CB = "\u0002";
const CM = "\u0003";
const LITERAL = { [OB]: "{", [CB]: "}", [CM]: "," };

// Bash brace expansion of one word read by simpleCommands: `a{b,c}d` is
// `abd acd`. A {...} with no comma at its own level stays as written
// (`{}`, `@{u}`, `{1..3}`). At most 64 words come out.
function expandBraces(w) {
  // Many groups multiply out to more words than are worth building: read
  // the word as computed ($), which a push or a branch rule denies.
  if (w.split(OB).length - 1 > 8) return [`$${w.replace(/[\u0001-\u0003]/g, (c) => LITERAL[c])}`];
  for (let i = 0; i < w.length; i++) {
    if (w[i] !== OB) continue;
    let depth = 0;
    let last = i + 1;
    const parts = [];
    let j = i;
    for (; j < w.length; j++) {
      if (w[j] === OB) depth++;
      else if (w[j] === CB && --depth === 0) break;
      else if (w[j] === CM && depth === 1) {
        parts.push(w.slice(last, j));
        last = j + 1;
      }
    }
    if (j >= w.length) break; // no matching }
    if (!parts.length) continue; // no comma: literal
    parts.push(w.slice(last, j));
    const pre = w.slice(0, i);
    const post = w.slice(j + 1);
    return parts.flatMap((p) => expandBraces(pre + p + post)).slice(0, 64);
  }
  return [w.replace(/[\u0001-\u0003]/g, (c) => LITERAL[c])];
}

function stripHeredocs(s) {
  const lines = s.split(/\r?\n/);
  const out = [];
  for (let i = 0; i < lines.length; i++) {
    out.push(lines[i]);
    // A heredoc tag is quoted ('EOF', "EOF") or all capitals (EOF), and `<<`
    // follows a space, `(` or the line start; this skips bit shifts like
    // `1 << n` in `node -e` and `<<<` here-strings.
    const tags = [
      ...lines[i].matchAll(
        /(?<=^|[\s(])<<(?!<)(-?)\s*(?:(['"])([A-Za-z_]\w*)\2|([A-Z][A-Z0-9_]*)\b)/g,
      ),
    ].map((m) => [m[1], m[3] ?? m[4]]);
    for (const [dash, tag] of tags) {
      i++;
      while (i < lines.length && (dash ? lines[i].trim() : lines[i]) !== tag) i++;
    }
  }
  return out.join("\n");
}
