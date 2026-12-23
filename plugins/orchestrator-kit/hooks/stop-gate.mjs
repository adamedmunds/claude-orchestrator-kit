// Shared by the kit's stop gates (implementer-stop.mjs, verifier-stop.mjs):
// sending an agent back, letting it stop loudly, finding its report and the
// WORKTREE line in it, and the worktrees its spawn prompt names.
import fs from "node:fs";
import path from "node:path";

export const BLOCKED = /^[\s>*_-]*BLOCKED:/m;

// The scope warnings file: one per repo, in the main checkout's notes folder,
// read by the orchestrator after every implementer and verifier run.
export const scopeWarningsFile = (main, notesDir) => path.join(main, notesDir, "runs", "scope-warnings.md");

// Lets the agent stop, but loudly, for when a stop gate can't tell or has
// given up sending it back (`lines`: what wasn't checked, or is still wrong,
// with the paths). Appends an entry to the scope warnings file, and prints a
// systemMessage, which Claude Code shows the user (a SubagentStop hook has no
// way to reach the orchestrator's model; the orchestrator reads the file).
export function warnLoudly({ main, notesDir, agent, agentId, worktree, lines }) {
  const head = `${agent}${agentId ? ` ${agentId}` : ""} in ${worktree ?? "(no worktree named)"}`;
  let where;
  try {
    const file = scopeWarningsFile(main, notesDir);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, `\n## ${new Date().toISOString()}: ${head}\n\n${lines.map((l) => `- ${l}`).join("\n")}\n`);
    where = `Written to ${file}.`;
  } catch (e) {
    where = `Couldn't write the scope warnings file (${e?.message ?? e}).`;
  }
  const message = `Orchestrator kit scope check, ${head}:\n${lines.map((l) => `- ${l}`).join("\n")}\n${where}`;
  const buf = Buffer.from(JSON.stringify({ systemMessage: message }));
  for (let off = 0; off < buf.length; ) off += fs.writeSync(1, buf, off);
  process.exit(0);
}

// The text of the agent's spawn prompt: the first user entry in its
// transcript ("" when there's none).
export function spawnPrompt(input) {
  const first = transcript(input.agent_transcript_path).find((e) => e.type === "user");
  const c = first?.message?.content;
  return Array.isArray(c) ? c.filter((b) => b?.type === "text").map((b) => b.text).join("\n") : String(c ?? "");
}

// The checkouts in `candidates` that `text` names by absolute path (Windows or
// Git Bash spelling, followed by the end of the path or a "/"), so .../abc-1
// isn't read in .../abc-12.
export function namedCheckouts(text, candidates) {
  const fold = (s) => {
    const t = String(s).replace(/\\/g, "/");
    return process.platform === "win32" ? t.toLowerCase() : t;
  };
  const hay = fold(text);
  // Found at i, and what follows ends the path or goes into it ("/"): not
  // more of a name, and not a "." that starts an extension.
  const at = (form) => {
    for (let i = hay.indexOf(form); i !== -1; i = hay.indexOf(form, i + 1)) {
      const next = hay.slice(i + form.length, i + form.length + 2);
      if (!/^[\w-]/.test(next) && !/^\.\w/.test(next)) return true;
    }
    return false;
  };
  return candidates.filter((c) => {
    const win = fold(path.resolve(c)).replace(/\/+$/, "");
    const bash = win.replace(/^([a-z]):/i, (_, d) => `/${d.toLowerCase()}`);
    return at(win) || (bash !== win && at(bash));
  });
}

// The warning for an agent that worked in `dir`, a folder in another repo.
// This repo's stop checks can't judge it there (no start record, another
// verify command), and sending the agent back can't change that.
export const elsewhereWarning = (dir) =>
  `${dir} is in another repo, so its changes there weren't checked and verify didn't run: read the diff there and run that repo's own checks`;

// Keeps the agent working and hands it `reason` as its next
// instruction: {"decision":"block","reason"} on stdout, exit 0, nothing on
// stderr. Not exit 2 with the reason on stderr: Claude Code reads an exit 2
// with empty stdout whose stderr says a file is missing ("No such file or
// directory", which verify output can easily contain) as a non-blocking
// error, and would let the implementer stop unverified.
export function sendBack(reason) {
  // fs.writeSync, not process.stdout.write: a long verify report must be
  // written in full before exit, and stdout to a pipe isn't always synchronous.
  const buf = Buffer.from(JSON.stringify({ decision: "block", reason }));
  for (let off = 0; off < buf.length; ) {
    try {
      off += fs.writeSync(1, buf, off);
    } catch (e) {
      if (e.code !== "EAGAIN") throw e;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10); // a full pipe: wait for the reader
    }
  }
  process.exit(0);
}

// The implementer's report, as the texts to search for its WORKTREE (or
// BLOCKED) line, in this order:
//   1. its final message (last_assistant_message);
//   2. the last report it handed over with the SubagentHandback tool in this
//      run. From Claude Code v2.1.271 the report goes there, and
//      last_assistant_message holds only the closing text after it. The last
//      one, so an older report can't stand in for a newer one;
//   3. when the hook input has no final message, the last text in its
//      transcript in this run.
// Never throws: an unreadable transcript just adds nothing, and the gate then
// asks for the line as it would without one.
export function reports(input) {
  const own = typeof input.last_assistant_message === "string";
  const entries = currentRun(transcript(input.agent_transcript_path));
  return [own ? input.last_assistant_message : "", lastHandback(entries), own ? "" : lastText(entries)].filter((t) =>
    t.trim(),
  );
}

// The transcript entries after the latest coordinator message. A SendMessage
// resume adds to the same transcript, so a report from an earlier run (a
// BLOCKED handback, say) is still in it and mustn't stand in for this run's.
// Only a coordinator message starts a new run: stop-hook feedback and the
// handback reminder are user entries too, but a report written after them is
// this run's. A WORKTREE line from an earlier run is still remembered in the
// per-agent folder file.
function currentRun(entries) {
  for (let i = entries.length - 1; i >= 0; i--)
    if (entries[i].type === "user" && entries[i].origin?.kind === "coordinator") return entries.slice(i + 1);
  return entries;
}

// The agent's own transcript entries (agent_transcript_path), oldest first.
// A line that isn't JSON is skipped rather than hiding the rest.
function transcript(file) {
  let text;
  try {
    if (typeof file !== "string" || !file) return [];
    text = fs.readFileSync(file, "utf8");
  } catch {
    return []; // no transcript: no entries
  }
  const entries = [];
  for (const line of text.split(/\r?\n/)) {
    try {
      const e = JSON.parse(line);
      if (e && typeof e === "object") entries.push(e);
    } catch {}
  }
  return entries;
}

// What the agent says in its own turns ("assistant" entries; other entries,
// such as api-request-blob, can hold copies of the same blocks). Function
// declarations, not consts: the gate runs at the top of this module, before
// a const further down is set.
function blocks(e) {
  return e.type === "assistant" && Array.isArray(e.message?.content) ? e.message.content : [];
}

// The `message` input of the agent's last SubagentHandback call.
function lastHandback(entries) {
  for (let i = entries.length - 1; i >= 0; i--) {
    const calls = blocks(entries[i]).filter(
      (b) => b?.type === "tool_use" && b.name === "SubagentHandback" && typeof b.input?.message === "string",
    );
    if (calls.length) return calls[calls.length - 1].input.message;
  }
  return "";
}

// The agent's last non-empty text in the transcript.
function lastText(entries) {
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i];
    if (e.type !== "assistant") continue;
    const c = e.message?.content;
    const text = Array.isArray(c)
      ? c
          .filter((b) => b?.type === "text")
          .map((b) => b.text)
          .join("\n")
      : String(c ?? "");
    if (text.trim()) return text;
  }
  return "";
}

// The first WORKTREE line found, going through the reports in order: in each,
// the last `WORKTREE: <path>` line, markdown decoration (bold, code, bullets)
// allowed.
export function worktreeLine(texts) {
  for (const text of texts) {
    const m = [...String(text).matchAll(/^[\s>*_`-]*WORKTREE:[\s*_`]*(.+?)[\s*_`]*$/gim)].pop();
    if (m) return m[1].trim();
  }
  return null;
}

export function blocked(texts) {
  return texts.some((t) => BLOCKED.test(t));
}
