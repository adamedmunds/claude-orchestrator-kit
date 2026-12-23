#!/usr/bin/env node
// Records where a ticket is, and writes the board from every ticket's record:
//
//   orchestrator-kit-status                          prints the board, and how
//                                                    many more tickets fit
//   orchestrator-kit-status <ticket> [options]       changes one ticket
//
// <ticket> is a key (abc-123) or a run folder's name, for a ticket with more
// than one. See USAGE for the options, and status-lib.mjs for the file.
// Exit 1, with nothing written, when a change can't be made.
import fs from "node:fs";
import { ASK_MAX, changeStatus, doingOf, HOLDS, inFlight, kitRepo, limitOf, StatusError, STEPS, WORKERS, writeBoard } from "./status-lib.mjs";
import { LinkError, WriteError } from "./kit-lib.mjs";

const USAGE = `Usage: orchestrator-kit-status
       orchestrator-kit-status <ticket> [options]
  --title <title>       its title, in plain words
  --step <step>         ${STEPS.join(", ")}
  --by <who>            who has it now, when it isn't the step's usual one: ${WORKERS.join(", ")}
  --part <n/m>          building part n of m
  --note <words>        what is happening, when the usual words don't fit
  --ask <words>         what it needs from the owner, in ${ASK_MAX} characters or fewer
  --todo <words>        with --ask: one thing for the owner to do (repeat it for more)
  --detail <words>      with --ask: what they need to know to answer
  --blocked <what>      it waits for something else, like ABC-122
  --answered            the owner answered, or what it waited for is done
  --pr <number>         its pull request
  --port <number|none>  the port its app runs on
  --holds <thing>       it takes ${HOLDS.join(", ")} (one ticket at a time)
  --releases <thing>    it gives one back`;

const TAKES = { "--title": 200, "--step": 20, "--by": 20, "--part": 20, "--note": 120, "--ask": ASK_MAX, "--todo": 300, "--detail": 1000, "--blocked": 80, "--pr": 20, "--port": 20, "--holds": 20, "--releases": 20 };
const REPEATS = ["--todo", "--holds", "--releases"];

function parse(argv) {
  const change = {};
  const rest = [];
  const bad = (msg) => {
    throw new StatusError(`${msg}\n${USAGE}`);
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--answered") {
      change.answered = true;
      continue;
    }
    if (!a.startsWith("--")) {
      rest.push(a);
      continue;
    }
    if (!Object.hasOwn(TAKES, a)) bad(`Unknown option ${a}.`);
    const value = (argv[++i] ?? "").replace(/\s+/g, " ").trim();
    if (!value) bad(`${a} needs a value.`);
    if (value.length > TAKES[a])
      bad(`${a} takes ${TAKES[a]} characters at most, not ${value.length}.${a === "--ask" ? " Put the rest in --detail." : ""}`);
    const key = a.slice(2);
    if (REPEATS.includes(a)) (change[key] ??= []).push(value);
    else if (Object.hasOwn(change, key)) bad(`${a} is given twice.`);
    else change[key] = value;
  }
  if (rest.length > 1) bad(`One ticket at a time, not ${rest.join(" ")}.`);
  const oneOf = (key, list) => {
    for (const v of [change[key] ?? []].flat()) if (!list.includes(v)) bad(`--${key} must be one of ${list.join(", ")}, not ${v}.`);
  };
  oneOf("step", STEPS);
  oneOf("by", WORKERS);
  oneOf("holds", HOLDS);
  oneOf("releases", HOLDS);
  if (change.part) {
    const m = /^(\d+)\/(\d+)$/.exec(change.part);
    if (!m || +m[1] < 1 || +m[1] > +m[2]) bad(`--part must be like 2/4, not ${change.part}.`);
    change.part = [+m[1], +m[2]];
  }
  for (const key of ["pr", "port"]) {
    if (change[key] === undefined) continue;
    if (key === "port" && change.port === "none") change.port = null;
    else if (/^#?[1-9]\d*$/.test(change[key])) change[key] = Number(change[key].replace("#", ""));
    else bad(`--${key} must be a number, not ${change[key]}.`);
  }
  if ((change.todo || change.detail) && !change.ask) bad("--todo and --detail go with --ask.");
  if (change.answered && (change.ask || change.blocked)) bad("--answered can't go with --ask or --blocked.");
  if (change.ask && change.blocked) bad("--ask is for the owner and --blocked for anything else: give one.");
  if (["queued", "merged", "dropped"].includes(change.step) && (change.ask || change.blocked)) bad(`A ticket that is ${change.step} isn't in flight, so it can't wait for anything.`);
  return { id: rest[0], change };
}

const argv = process.argv.slice(2);
if (argv.includes("--help") || argv.includes("-h")) {
  console.log(USAGE);
  process.exit(0);
}
try {
  const { id, change } = parse(argv);
  if (!id && Object.keys(change).length) throw new StatusError(`Which ticket?\n${USAGE}`);
  const repo = kitRepo(process.cwd());
  const room = () => console.log(`${inFlight(repo)} of ${limitOf(repo).limit} tickets in flight.`);
  const moved = (file) => `board.md had been written by hand, so that copy is now ${file}. Cut it down to what the tickets' status files have no place for.`;
  if (!id) {
    const { board, adopted } = writeBoard(repo);
    console.log(fs.readFileSync(board, "utf8").trimEnd());
    console.log("");
    room();
    if (adopted) console.log(moved(adopted));
  } else {
    if (!Object.keys(change).length) throw new StatusError(`Nothing to change for ${id}.\n${USAGE}`);
    if (process.env.CLAUDE_CODE_SESSION_ID) change.session = process.env.CLAUDE_CODE_SESSION_ID;
    const { status, run, exists, adopted } = changeStatus(repo, id, change);
    console.log(`${status.ticket}: ${doingOf(status)}${status.waiting ? " (waits for the owner)" : ""}.${exists ? "" : ` New run folder: ${run}.`}`);
    if (["queued", "agree", "merged", "dropped"].includes(change.step)) room();
    if (adopted) console.log(moved(adopted));
  }
} catch (e) {
  if (!(e instanceof StatusError || e instanceof WriteError || e instanceof LinkError)) throw e;
  console.error(e.message);
  process.exit(1);
}
