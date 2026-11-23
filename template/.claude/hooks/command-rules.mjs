// The command guard's logic, kept separate from the hook entry point so it can
// be tested directly. See command-guard.mjs for what is enforced.
import { spawnSync } from "node:child_process";

/**
 * @param {string} command  the Bash or PowerShell command line
 * @param {string} cwd      where it runs (for the current branch)
 * @param {boolean} ps      true for the PowerShell tool
 * @param {object} config   loaded guard-config.json
 * @returns {{decision: "deny"|"ask", reason: string} | null}
 */
export function check(command, cwd, ps, config, depth = 0) {
  let branch; // looked up lazily, once
  const current = () => (branch ??= currentBranch(cwd));
  let ask = null;
  for (const words of simpleCommands(command, ps)) {
    const verdict = checkOne(words, current, ps, cwd, config, depth);
    if (verdict?.decision === "deny") return verdict;
    if (verdict) ask = verdict;
  }
  return ask;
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

function checkOne(words, current, ps, cwd, config, depth) {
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
        return check(w[k + 1], cwd, cmd === "pwsh" || cmd === "powershell", config, depth + 1);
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

  // --- git push --------------------------------------------------------------
  if (cmd !== "git") return null;
  const protectedBranches = config.protectedBranches ?? [];
  if (!protectedBranches.length) return null;
  const isProtected = (b) => protectedBranches.includes(b.replace(/^refs\/heads\//, ""));
  const denyProtected = {
    decision: "deny",
    reason: `Never push to ${protectedBranches.join(" or ")}. Push the feature branch and open a PR.`,
  };

  let i = 1;
  while (i < w.length && w[i].startsWith("-")) {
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
  if (w[i] !== "push") return null;
  const args = w.slice(i + 1);
  if (args.some((x) => x === "--all" || x === "--mirror")) return denyProtected;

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
    return isProtected(current()) ? denyProtected : null;
  }
  for (let r of refspecs) {
    r = r.replace(/^\+/, "");
    let dst = r.includes(":") ? r.slice(r.indexOf(":") + 1) : r;
    // HEAD, @, or anything computed at run time ($var, $(...), `...`) is the
    // current branch as far as we can tell.
    if (dst === "HEAD" || dst === "@" || /[$`]/.test(dst)) dst = current();
    if (isProtected(dst)) return denyProtected;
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

// Split a Bash or PowerShell command line into simple commands (arrays of
// words, quotes removed). Order matters: here-string and heredoc bodies are
// dropped first (they are data), then line continuations are joined.
// Separators outside quotes: && || ; | & newline ( ) { }. `#` starting a word
// begins a comment. Escapes: `\` in Bash, the backtick in PowerShell.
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
        if (s[j] === esc && j + 1 < s.length) {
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
    } else if ("\n;|&(){}".includes(c)) {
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

function currentBranch(cwd) {
  const res = spawnSync("git", ["branch", "--show-current"], { cwd, encoding: "utf8" });
  return res.status === 0 ? res.stdout.trim() : "";
}
