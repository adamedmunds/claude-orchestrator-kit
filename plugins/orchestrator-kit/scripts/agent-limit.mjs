#!/usr/bin/env node
// How many tickets the orchestrator may have in flight at once in this repo.
// Each has one implementer at a time, so it is also how many build at once.
//
//   orchestrator-kit-agent-limit            says what the limit is
//   orchestrator-kit-agent-limit 20         sets it, on this computer only
//   orchestrator-kit-agent-limit default    goes back to the repo's maxTickets
//
// See limitOf in status-lib.mjs for where it is kept.
import path from "node:path";
import { inFlight, kitRepo, limitOf, setLimit, StatusError } from "./status-lib.mjs";

const USAGE = "Usage: orchestrator-kit-agent-limit [<number, 1 to 999> | default]";
const args = process.argv.slice(2);
if (args.includes("--help") || args.includes("-h")) {
  console.log(USAGE);
  process.exit(0);
}
try {
  const [want, ...extra] = args;
  if (extra.length || (want !== undefined && want !== "default" && !/^[1-9]\d{0,2}$/.test(want))) throw new StatusError(USAGE);
  const repo = kitRepo(process.cwd());
  const before = limitOf(repo).limit;
  if (want) setLimit(repo, want === "default" ? null : Number(want));
  const { limit, own } = limitOf(repo);
  const flying = inFlight(repo);
  const was = want && before !== limit ? ` (it was ${before})` : "";
  console.log(`${path.basename(repo.main)}: up to ${limit} ${limit === 1 ? "ticket" : "tickets"} at once${was}, with one agent building each. ${flying} in flight now.`);
  console.log(own ? `Set on this computer only. The repo's own default is ${repo.config.maxTickets}.` : "That is the repo's own default (maxTickets in .claude/orchestrator-kit.json).");
  if (flying > limit) console.log("The ones in flight carry on. A new one starts once there is room.");
} catch (e) {
  if (!(e instanceof StatusError)) throw e;
  console.error(e.message);
  process.exit(1);
}
