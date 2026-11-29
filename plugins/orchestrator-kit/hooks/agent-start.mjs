// SubagentStart hook (matcher: the kit's implementer and verifier). Records
// where the repo stands as the agent starts (every checkout's HEAD and
// uncommitted files, and the evidence files; see scope.mjs), so its stop gate
// can tell what it changed by any tool, Bash and PowerShell included.
//
// It never stops an agent starting and prints nothing. With no
// .claude/orchestrator-kit.json (not a kit repo), for any other agent, or with
// no agent_id, it does nothing. If the record can't be made (git gives no
// answer, say), an old one for the same agent is removed, and the stop gate
// lets the agent stop loudly, saying it couldn't check. Each run also
// removes start records more than a day old.
import fs from "node:fs";
import { findConfigRoot, IMPLEMENTER, projectRoot, readStdin, VERIFIER } from "./config.mjs";
import { pruneStarts, recordStart, startFile } from "./scope.mjs";

let input = {};
try {
  input = JSON.parse(await readStdin()) ?? {};
} catch {}
try {
  pruneStarts(); // records over a day old, from any project
} catch {}
try {
  const root = projectRoot(input);
  if (findConfigRoot(root) && [IMPLEMENTER, VERIFIER].includes(input.agent_type) && input.agent_id) {
    try {
      recordStart(root, input.agent_id);
    } catch {
      fs.rmSync(startFile(root, input.agent_id), { force: true });
    }
  }
} catch {}
process.exit(0);
