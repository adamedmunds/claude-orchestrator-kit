// The command guard's logic, kept separate from the hook entry point so it can
// be tested directly. See command-guard.mjs for what is enforced.
import os from "node:os";
import path from "node:path";
import { branchOf, fromBashPath, GitUnknown } from "./worktrees.mjs";

/**
 * @param {string} command  the Bash or PowerShell command line
 * @param {string} cwd      where it starts running
 * @param {boolean} ps      true for the PowerShell tool
 * @param {object} config   loaded .claude/orchestrator-kit.json
 * @param {number} depth    nesting of `bash -c` / `pwsh -Command` (internal)
 * @param {string} home     the session's folder: a git command whose folder
 *                          can't be known (a variable, or not a checkout) is
 *                          judged by this folder's branch. Defaults to `cwd`.
 * @returns {{decision: "deny"|"ask", reason: string} | null}
 *
 * If git gives no answer where the branch matters (it can't run, dies, or
 * fails with anything but "not a git repository"), the command is denied:
 * an unknown branch never falls back to the session's folder or to "allow".
 */
export function check(command, cwd, ps, config, depth = 0, home = cwd) {
  // folder -> checked-out branch ("" when detached, null: not a checkout).
  // When git can't tell, branchOf throws GitUnknown, which ends the check.
  const branches = new Map();
  const branchAt = (dir) => {
    const key = path.resolve(dir);
    if (!branches.has(key)) branches.set(key, branchOf(key));
    return branches.get(key);
  };
  try {
    return walk(command, cwd, ps, config, depth, home, branchAt);
  } catch (e) {
    if (!(e instanceof GitUnknown)) throw e;
    return {
      decision: "deny",
      reason: `Couldn't read the branch in ${e.dir}: git didn't run (${e.reason}). Run the command again.`,
    };
  }
}

// `dir` follows cd / Set-Location / pushd with literal paths, and is reset when
// a ( ... ) subshell closes or on popd. null means unknown, in which case git
// commands are judged by `home`.
function walk(command, cwd, ps, config, depth, home, branchAt) {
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
    const verdict = checkOne(words, dir, home, ps, config, depth, branchAt);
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
    .filter((x) => !/^-(path|literalpath)$/i.test(x) && !/^-[PLe@]+$|^--$/.test(x));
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

function checkOne(words, cwd, home, ps, config, depth, branchAt) {
  let w = dropRedirects(words);
  for (;;) {
    if (!w.length) return null;
    if (LEAD.has(w[0].toLowerCase()) || /^[A-Za-z_]\w*=/.test(w[0])) w = w.slice(1);
    else if (/^\$[\w:]+$/.test(w[0]) && w[1] === "=") w = w.slice(2); // PowerShell $x = cmd
    else if (/^\$[\w:]+=$/.test(w[0])) w = w.slice(1);
    else break;
  }
  const cmd = base(w[0]);

  // --- shell wrappers: bash -c "...", pwsh -Command "..." ---------------------
  if (depth < 3) {
    const flag = { bash: "-c", sh: "-c", zsh: "-c", pwsh: "-command", powershell: "-command" }[cmd];
    if (flag) {
      const k = w.findIndex(
        (x, i) => i > 0 && (x.toLowerCase() === flag || x.toLowerCase() === "-c"),
      );
      if (k !== -1 && w[k + 1] !== undefined) {
        const nestedPs = cmd === "pwsh" || cmd === "powershell";
        return walk(w[k + 1], cwd ?? home, nestedPs, config, depth + 1, home, branchAt);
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

  // --- gh pr merge -----------------------------------------------------------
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
    return null;
  }

  // --- git: pushes to a protected branch, commits and merges on one ----------
  if (cmd !== "git") return null;
  const protectedBranches = config.protectedBranches ?? [];
  if (!protectedBranches.length) return null;
  const isProtected = (b) => !!b && protectedBranches.includes(b.replace(/^refs\/heads\//, ""));
  const denyPush = {
    decision: "deny",
    reason: `Never push to ${protectedBranches.join(" or ")}. Push the feature branch and open a PR.`,
  };
  const denyCommit = (b) => ({
    decision: "deny",
    reason: `That would commit to ${b}. Ticket work goes on the ticket's branch in its worktree (\`git -C <worktree> ...\` or \`cd <worktree> && ...\`, with the literal path); the main checkout stays on ${b}.`,
  });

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
    (branch ??= (gitDir === null ? null : branchAt(gitDir)) ?? branchAt(home) ?? "");

  const sub = w[i];
  const subArgs = w.slice(i + 1);
  const control = subArgs.some((x) => CONTROL.includes(x));
  if (["commit", "cherry-pick", "revert", "am"].includes(sub)) {
    return !control && isProtected(current()) ? denyCommit(current()) : null;
  }
  if (sub === "merge") {
    // Updating the branch from its upstream is fine; merging anything else into it isn't.
    if (control || !isProtected(current())) return null;
    const valued = ["-m", "-F", "-s", "-X", "--message", "--file", "--strategy", "--strategy-option"];
    const pos = [];
    for (let j = 0; j < subArgs.length; j++) {
      if (valued.includes(subArgs[j])) j++;
      else if (subArgs[j] === "-" || !subArgs[j].startsWith("-")) pos.push(subArgs[j]);
    }
    const upstream = [`origin/${current()}`, "@", "@{u}", "@{upstream}"];
    return pos.every((x) => upstream.includes(x)) ? null : denyCommit(current());
  }
  if (sub === "pull") {
    // `git pull [remote] [<this branch>]` updates it; pulling another branch merges it in.
    if (!isProtected(current())) return null;
    const pos = subArgs.filter((x) => !x.startsWith("-"));
    const same = [current(), `refs/heads/${current()}`];
    return pos.slice(1).some((x) => !same.includes(x)) ? denyCommit(current()) : null;
  }

  if (sub !== "push") return null;
  const args = subArgs;
  if (args.some((x) => x === "--all" || x === "--mirror")) return denyPush;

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

  if (refspecs.length === 0) {
    if (args.includes("--tags")) return null; // pushes tags, no branch
    return isProtected(current()) ? denyPush : null;
  }
  for (let r of refspecs) {
    r = r.replace(/^\+/, "");
    let dst = r.includes(":") ? r.slice(r.indexOf(":") + 1) : r;
    // HEAD, @, or anything computed at run time ($var, $(...), `...`) is the
    // current branch as far as we can tell.
    if (dst === "HEAD" || dst === "@" || /[$`]/.test(dst)) dst = current();
    if (isProtected(dst)) return denyPush;
  }
  return null;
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
// Order matters: here-string and heredoc bodies are dropped first (they are
// data), then line continuations are joined. Separators outside quotes:
// && || ; | & newline ( ) { }. `#` starting a word begins a comment. Escapes:
// the backtick in PowerShell; `\` in Bash, which inside double quotes only
// escapes $ ` " \ and newline (so "C:\Users" keeps its backslashes).
export function simpleCommands(src, ps) {
  let s = src.replace(/@(['"])\r?\n[\s\S]*?\r?\n\1@/g, " "); // PowerShell here-strings
  s = stripHeredocs(s);
  s = ps ? s.replace(/`\r?\n/g, " ") : s.replace(/\\\r?\n/g, " ");
  const esc = ps ? "`" : "\\";

  const cmds = [];
  let words = [];
  let word = "";
  let inWord = false;
  const endWord = () => {
    if (inWord) words.push(word);
    word = "";
    inWord = false;
  };
  const endCmd = () => {
    endWord();
    if (words.length) cmds.push(words);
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
    } else if (c === "(" || c === ")") {
      endCmd();
      cmds.push(c === "(" ? OPEN : CLOSE);
    } else if ("\n;|&{}".includes(c)) {
      endCmd();
    } else {
      word += c;
      inWord = true;
    }
  }
  endCmd();
  return cmds;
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
