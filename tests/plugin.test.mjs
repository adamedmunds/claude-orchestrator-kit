// node --test tests/
// The plugin's own files: the marketplace and plugin manifests, hooks.json,
// the example config, and the bin/ commands that run the worktree script.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { DEFAULTS, IMPLEMENTER, loadConfig, ORCHESTRATOR, PLUGIN, VERIFIER } from "../plugins/orchestrator-kit/hooks/config.mjs";
import { latestText } from "../plugins/orchestrator-kit/scripts/legacy-kit.mjs";

const kit = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const plugin = path.join(kit, "plugins", "orchestrator-kit");
const readJson = (file) => JSON.parse(fs.readFileSync(file, "utf8"));
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "orch-kit-plugin-test-")));
after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }));

describe("manifests", () => {
  const manifest = readJson(path.join(plugin, ".claude-plugin", "plugin.json"));
  const market = readJson(path.join(kit, ".claude-plugin", "marketplace.json"));
  test("the plugin's name is what the hooks expect in agent_type", () => {
    assert.equal(manifest.name, PLUGIN);
    assert.equal(ORCHESTRATOR, `${manifest.name}:orchestrator`);
    assert.equal(IMPLEMENTER, `${manifest.name}:implementer`);
  });
  test("the marketplace lists the plugin by the same name, at its folder", () => {
    assert.ok(market.name && market.owner?.name, "marketplace needs name and owner");
    const entry = market.plugins.find((p) => p.name === manifest.name);
    assert.ok(entry, "no marketplace entry for the plugin");
    assert.equal(path.resolve(kit, entry.source), plugin);
  });
  // Claude Code only fetches a plugin again when its version changes. With no
  // version it goes by the commit, so every merge to main reaches installs.
  test("no fixed version: it would keep installed copies on old code", () => {
    assert.equal(manifest.version, undefined);
    for (const p of market.plugins) assert.equal(p.version, undefined, p.name);
  });
  test("the four agents are in agents/, named as the hooks and prompts expect", () => {
    const names = fs
      .readdirSync(path.join(plugin, "agents"))
      .map((f) => /^name:\s*(\S+)/m.exec(fs.readFileSync(path.join(plugin, "agents", f), "utf8"))?.[1])
      .sort();
    assert.deepEqual(names, ["implementer", "orchestrator", "reviewer", "verifier"]);
  });
  test("the orchestrator keeps its effort line", () =>
    assert.match(fs.readFileSync(path.join(plugin, "agents", "orchestrator.md"), "utf8"), /^effort: high$/m));
  test("no agent or plugin file still names the old config or npm run wt", () => {
    const files = ["agents", "hooks", "scripts", "templates", "bin"].flatMap((d) =>
      fs.readdirSync(path.join(plugin, d), { recursive: true }).map((f) => path.join(plugin, d, f)).filter((f) => fs.statSync(f).isFile()),
    );
    // kit-init names guard-config.json only to spot the old per-repo kit;
    // kit-migrate and the old kit's version manifest are about the old kit.
    const aboutOldKit = ["kit-migrate.mjs", "legacy-kit.json"];
    for (const f of files.filter((x) => !aboutOldKit.includes(path.basename(x))))
      assert.doesNotMatch(fs.readFileSync(f, "utf8"), path.basename(f) === "kit-init.mjs" ? /npm run wt/ : /guard-config|npm run wt/, f);
    assert.match(fs.readFileSync(path.join(plugin, "scripts", "kit-init.mjs"), "utf8"), /old per-repo kit/);
  });
  // Workflow facts live in the kit's project file, read by absolute path
  // (it may be gitignored, so worktrees may not have it); CLAUDE.md is only
  // for architecture and conventions.
  test("every agent reads the kit's project file, not CLAUDE.md's workflow facts", () => {
    for (const f of fs.readdirSync(path.join(plugin, "agents"))) {
      const text = fs.readFileSync(path.join(plugin, "agents", f), "utf8");
      assert.match(text, /`\.claude\/orchestrator-kit\/project\.md`/, f);
      assert.match(text, /absolute path/, f);
      assert.doesNotMatch(text, /Agent workflow facts|CLAUDE\.md (marks|asks|describes|lists)|(named|in) CLAUDE\.md\)?[.,;]/, f);
    }
  });
});

// The kit's two fact files: the project file (workflow facts) and the
// verification guide (verification facts). Each fact is a heading holding a
// placeholder, in exactly one of them (design §1).
const WORKFLOW_FACTS = ["Tracker", "Notes folder", "Shared local database", "Owner-only checks", "PR release notes must cover", "Merge style", "Never run"];
const VERIFICATION_FACTS = [
  "Local stack start",
  "Dev server per port",
  "Health check",
  "Default port and other ports",
  "Sign-in",
  "Test data",
  "Where data-testids exist",
  "Read-only DB command",
  "Where evidence goes",
  "Video settings",
  "Single-test command (JSON report)",
  "Cleanup",
];
// { heading: section text } for ## and ### headings.
function sectionsOf(text) {
  const out = {};
  const parts = text.split(/^#{2,3} (.+)$/m);
  for (let i = 1; i < parts.length; i += 2) out[parts[i]] = parts[i + 1];
  return out;
}
const factHeadings = (text) =>
  Object.entries(sectionsOf(text))
    .filter(([, body]) => body.includes("<fill in>"))
    .map(([h]) => h);
const projectText = fs.readFileSync(path.join(plugin, "templates", "project.md"), "utf8");
const guideText = fs.readFileSync(path.join(plugin, "templates", "verify-app", "SKILL.md"), "utf8");

describe("templates/project.md", () => {
  const headings = [...projectText.matchAll(/^#{2,3} (.+)$/gm)].map((m) => m[1]);
  test("has a heading, a placeholder and an example for each workflow fact, each fact once", () => {
    assert.deepEqual(headings, WORKFLOW_FACTS);
    const sections = Object.values(sectionsOf(projectText));
    for (const s of sections) {
      assert.equal(s.split("<fill in>").length - 1, 1, s);
      assert.match(s, /Example: |Or: none/, s);
    }
  });
  test("no longer holds the verification facts, and says where they are", () => {
    for (const h of [...VERIFICATION_FACTS, "Test account env var names", "Single-test command", "Verification facts (moving to the verification guide)"])
      assert.ok(!headings.includes(h), h);
    assert.doesNotMatch(projectText, /moving to the verification guide/);
    assert.match(projectText, /verification guide, `\.claude\/skills\/verify-app\/SKILL\.md`, not here/);
  });
  test("only the placeholders say <fill in> (the doctor counts them)", () =>
    assert.equal(projectText.split("<fill in>").length - 1, WORKFLOW_FACTS.length));
});

describe("templates/verify-app (the verification guide)", () => {
  const dir = path.join(plugin, "templates", "verify-app");
  test("SKILL.md is the verify-app skill, with a description", () => {
    const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(guideText);
    assert.ok(m, "no frontmatter");
    assert.equal(/^name:\s*(.+)$/m.exec(m[1])?.[1].trim(), "verify-app");
    assert.ok(/^description:\s*\S.{20,}$/m.test(m[1]), "description missing or too short");
  });
  test("has Launch, Health check, Drive, Evidence and Cleanup, in that order, then the feature map", () =>
    assert.deepEqual([...guideText.matchAll(/^## (.+)$/gm)].map((m) => m[1]), ["Launch", "Health check", "Drive", "Evidence", "Cleanup", "Features"]));
  test("Drive covers sign-in, test data, ports and where data-testids exist; Evidence covers where files go and video", () => {
    const under = (h2) => [...(guideText.split(new RegExp(`^## ${h2}$`, "m"))[1].split(/^## /m)[0].matchAll(/^### (.+)$/gm))].map((m) => m[1]);
    assert.deepEqual(under("Launch"), ["Local stack start", "Dev server per port"]);
    assert.deepEqual(under("Drive"), ["Default port and other ports", "Sign-in", "Test data", "Where data-testids exist", "Read-only DB command"]);
    assert.deepEqual(under("Evidence"), ["Where evidence goes", "Video settings", "Single-test command (JSON report)"]);
  });
  test("has a placeholder and an example for each verification fact", () => {
    assert.deepEqual(factHeadings(guideText), VERIFICATION_FACTS);
    for (const h of VERIFICATION_FACTS) {
      const s = sectionsOf(guideText)[h];
      assert.equal(s.split("<fill in>").length - 1, 1, h);
      assert.match(s, /Example: |Or: none/, h);
    }
    assert.equal(guideText.split("<fill in>").length - 1, VERIFICATION_FACTS.length);
  });
  test("the sign-in section names the test account env vars, and the JSON-mode test command is there", () => {
    assert.match(sectionsOf(guideText)["Sign-in"], /env var names/);
    assert.match(sectionsOf(guideText)["Single-test command (JSON report)"], /JSON report/);
  });
  test("an example in the template is never itself a placeholder the doctor would flag", () => {
    const PLACEHOLDER = /<[^<>\s][^<>\n]*\s[^<>\n]*>|\bTODO\b|\bTBD\b/;
    for (const [h, body] of Object.entries(sectionsOf(guideText)))
      for (const line of body.split("\n").filter((l) => l.trim() !== "<fill in>")) assert.doesNotMatch(line, PLACEHOLDER, `${h}: ${line}`);
  });
  test("Cleanup closes the browser for every run, from the folder it was opened in, which the verifier inherits; screenshots go to the evidence folder", () => {
    const cleanup = sectionsOf(guideText).Cleanup;
    assert.match(cleanup.split("<fill in>")[0], /Every run ends with these, whatever happened: close the browser \(`cd '<evidence-folder>' && playwright-cli -s=<session> close`\), and check with `playwright-cli list`, run from that same folder, that it's gone/);
    assert.match(guideText, /`cd '<evidence-folder>' && playwright-cli -s=<session> screenshot --filename=<path>`, with the full path/);
  });
  test("a browser of this run's own: named after the ticket, or the evidence folder without one, in the guide and both guide skills", () => {
    const drive = sectionsOf(guideText).Drive;
    assert.match(drive, /`cd '<evidence-folder>' && playwright-cli -s=<session> open http:\/\/localhost:<port>`/);
    assert.match(drive, /every command for it/);
    assert.match(drive, /The name is the ticket's \(`abc-123`\), or `guide-` and the evidence folder's name for a run without a ticket/);
    assert.match(drive, /Names must differ between tickets/);
    assert.match(drive, /never use `close-all` or `kill-all`, which stop other tickets' browsers/);
    const skill = (s) => fs.readFileSync(path.join(plugin, "skills", s, "SKILL.md"), "utf8");
    for (const [name, text] of Object.entries({ guide: guideText, create: skill("kit-verify-guide"), maintain: skill("kit-maintain-guide") })) {
      // Every close is shown with its cd: from another folder it can miss the browser.
      const closes = [...text.matchAll(/`([^`\n]*playwright-cli -s=<session> close)`/g)].map((m) => m[1]);
      assert.ok(closes.length, name);
      for (const c of closes) assert.match(c, /^cd '<evidence[ -]folder>' && playwright-cli /, name);
      assert.doesNotMatch(text, /shared by the whole computer/, name);
      assert.doesNotMatch(text, /browser_close|the Playwright browser tools/, name);
    }
    assert.match(skill("agent-limit"), /building, reviewing and testing all speed up/);
  });
  test("each run without a ticket gets its own <yyyy-mm-dd-hhmm> evidence folder, never an existing one", () => {
    for (const [name, text] of [
      ["template", guideText],
      ["kit-verify-guide", fs.readFileSync(path.join(plugin, "skills", "kit-verify-guide", "SKILL.md"), "utf8")],
      ["kit-maintain-guide", fs.readFileSync(path.join(plugin, "skills", "kit-maintain-guide", "SKILL.md"), "utf8")],
    ]) {
      assert.match(
        text,
        /a new folder named `<yyyy-mm-dd-hhmm>` \(24-hour, local time\); if that folder already exists, add `-2`, `-3` and so on, and never write into an existing run's folder/,
        name,
      );
      assert.doesNotMatch(text, /dated folder|a new folder for this run/, name);
    }
    assert.equal(guideText.split("never write into an existing run's folder").length - 1, 1, "the template says it once");
  });
  test("Launch guards the shared database and points at the project file for migrations", () => {
    const launch = sectionsOf(guideText).Launch;
    assert.match(launch, /never-run list/);
    assert.match(launch, /in the main checkout\) if you have it; otherwise ask the repo's kit user/);
    assert.match(launch, /"Shared local database" section, which says how migrations are applied and holds the migration-slot rule \(that is their one home/);
    // A ticket's verification follows the slot rule (the orchestrator's step 6
    // applies the slot holder's migrations); a run with no ticket never does.
    assert.match(launch, /^- \*\*Verifying a ticket:\*\* follow the migration-slot rule: only the ticket holding the slot applies its migrations, in its own worktree\.$/m);
    assert.match(launch, /^- \*\*A run with no ticket\*\* \(writing or maintaining this guide\): never apply migrations\.$/m);
    assert.match(launch, /^- \*\*Always:\*\* never reset, drop or re-seed the shared local database\. If launching would need any of that, stop and say why instead of launching\.$/m);
    assert.doesNotMatch(launch, /migrations applied|says it is safe/);
    assert.match(fs.readFileSync(path.join(plugin, "agents", "orchestrator.md"), "utf8"), /Apply the ticket's migrations, run in its worktree, only while it holds the migration slot/);
  });
  test("features/: an index, and a feature template with the four headings", () => {
    assert.deepEqual(fs.readdirSync(path.join(dir, "features")).sort(), ["README.md", "_template.md"]);
    const feature = fs.readFileSync(path.join(dir, "features", "_template.md"), "utf8");
    assert.deepEqual([...feature.matchAll(/^## (.+)$/gm)].map((m) => m[1]), ["Sub-features", "How to get to it (user's view)", "Driving it", "Gotchas"]);
    const index = fs.readFileSync(path.join(dir, "features", "README.md"), "utf8");
    assert.match(index, /_template\.md/);
    assert.match(index, /acceptance\/<feature>\//);
  });
});

describe("each fact in exactly one place", () => {
  test("every fact heading is in exactly one of the two templates", () => {
    const project = factHeadings(projectText);
    const guide = factHeadings(guideText);
    assert.deepEqual(project, WORKFLOW_FACTS);
    assert.deepEqual(guide, VERIFICATION_FACTS);
    for (const h of [...project, ...guide]) assert.equal(Number(project.includes(h)) + Number(guide.includes(h)), 1, h);
    const allHeadings = (text) => Object.keys(sectionsOf(text));
    assert.deepEqual(allHeadings(projectText).filter((h) => allHeadings(guideText).includes(h)), []);
  });
});

describe("agents and the verification guide", () => {
  const agent = (name) => fs.readFileSync(path.join(plugin, "agents", `${name}.md`), "utf8");
  test("the verifier preloads the guide as a skill, and falls back to reading it by absolute path", () => {
    const front = /^---\r?\n([\s\S]*?)\r?\n---/.exec(agent("verifier"))[1];
    assert.match(front, /^skills: verify-app$/m);
    assert.match(agent("verifier"), /If it isn't in your context, read `SKILL\.md` there by the absolute path you're given/);
  });
  for (const name of ["orchestrator", "implementer", "reviewer", "verifier"])
    test(`${name} reads verification facts from the guide, not the project file`, () => {
      const text = agent(name);
      assert.match(text, /`\.claude\/skills\/verify-app\/`/);
      assert.doesNotMatch(text, /verification guide arrives|(ports?|test account env vars?|read-only database command|single-test command|local stack)[^.]*\bin the project file\b/i);
      assert.doesNotMatch(text, /project file \([^)]*(single-test|ports|test account)[^)]*\)/i);
    });
});

describe("skills", () => {
  const dirs = fs.readdirSync(path.join(plugin, "skills"), { withFileTypes: true }).filter((d) => d.isDirectory());
  test("there are skills", () => assert.ok(dirs.length >= 2));
  test("the guide's create and maintain skills are there", () => {
    const read = (s) => fs.readFileSync(path.join(plugin, "skills", s, "SKILL.md"), "utf8");
    const create = read("kit-verify-guide");
    assert.match(create, /Interview the repo, not the user/);
    assert.match(create, /Prove it with a real run/);
    assert.match(create, /Confirm cleanup, and that the evidence survived it/);
    assert.match(create, /stand-in did that the real target won't/);
    assert.match(create, /A guide that was never run is a draft, not a deliverable\./);
    const maintain = read("kit-maintain-guide");
    assert.match(maintain, /Edit only `\.claude\/skills\/verify-app\/`/);
    assert.match(maintain, /\*\*Never edit product code\*\*/);
    for (const o of ["clean", "changed", "blocked"]) assert.match(maintain, new RegExp(`^- \\*\\*${o}\\*\\*: `, "m"));
    assert.match(maintain, /Health check before the first drive/);
    assert.match(maintain, /Evidence survives cleanup/);
    assert.match(maintain, /Nothing a drive started outlives it/);
    assert.match(maintain, /Run every command for it from this run's evidence folder/);
    assert.match(maintain, /\*\*Report it; don't change the guide to route around it\.\*\*/);
    assert.match(read("kit-init"), /kit-verify-guide/);
  });
  test("both guide skills close the browser, guard the shared database, and retry a failed fix only once", () => {
    const read = (s) => fs.readFileSync(path.join(plugin, "skills", s, "SKILL.md"), "utf8");
    for (const s of ["kit-verify-guide", "kit-maintain-guide"]) {
      const text = read(s);
      assert.match(text, /close the browser \(`cd '<evidence folder>' && playwright-cli -s=<session> close`\) and check with `playwright-cli list`, run from that same folder, that it's gone/i, s);
      assert.match(text, /never-run list/, s);
      assert.match(text, /migration-slot rule/, s);
      assert.match(text, /if you have the project file; otherwise ask the repo's kit user\. This (run|pass) has no ticket, so it never applies migrations\. Never reset, drop or re-seed the shared local database\./, s);
      assert.doesNotMatch(text, /says it is safe/, s);
      assert.match(text, /\*\*once( more)?\*\*/, s);
      assert.match(text, /full path/, s);
    }
  });
  test("kit-verify-guide ends every path with one PROOF RUN line, and never runs the full init", () => {
    const text = fs.readFileSync(path.join(plugin, "skills", "kit-verify-guide", "SKILL.md"), "utf8");
    assert.match(text, /^ {2}- `PROOF RUN: PASSED`: every proof step in step 4 ran and passed, the browser drive included/m);
    assert.match(text, /^ {2}- `PROOF RUN: FAILED \(<step>: <reason>\)`: .*couldn't be proven/m);
    assert.match(text, /^ {2}- `PROOF RUN: NOT RUN \(<reason>\)`: the proof run never started/m);
    assert.match(text, /on every path, including when you stop early/);
    for (const path_ of ["already filled in", "the app doesn't start", "write was refused", "touch the shared database"]) assert.match(text, new RegExp(`NOT RUN[^\\n]*${path_}|${path_}[^\\n]*NOT RUN`), path_);
    // Kit commands run from the Bash tool with each argument single-quoted.
    assert.match(text, /`orchestrator-kit-init '--guide-only'` from the main checkout, from the Bash tool with each argument in single quotes, never from PowerShell/);
    assert.match(text, /Never run the full `orchestrator-kit-init` from this skill/);
    assert.doesNotMatch(text.replace(/`orchestrator-kit-init '--guide-only'`|full `orchestrator-kit-init`/g, ""), /orchestrator-kit-init/);
  });
  test("kit-maintain-guide: one OUTCOME line, and unreachable features are listed, never a failure", () => {
    const text = fs.readFileSync(path.join(plugin, "skills", "kit-maintain-guide", "SKILL.md"), "utf8");
    assert.match(text, /first line exactly `OUTCOME: clean`, `OUTCOME: changed` or `OUTCOME: blocked` \(nothing else on that line\)/);
    assert.match(text, /\*\*Unreachable features:\*\*.*never a failure and never a reason for `blocked`, and it is never silently dropped: the outcome is still `clean` or `changed`, and the report lists it under \*\*Unreachable:\*\*/);
    assert.match(text, /^ {3}- \*\*Unreachable:\*\* each unreachable feature with the missing prerequisite and what you tried, or "none"\.$/m);
  });
  test("kit-maintain-guide: a missing prerequisite the guide provides is blocked, and nothing driven is never clean", () => {
    const text = fs.readFileSync(path.join(plugin, "skills", "kit-maintain-guide", "SKILL.md"), "utf8");
    assert.match(text, /\*\*Unreachable features:\*\* a feature the guide says can't be driven from here \(a phone app, hardware, a third-party UI\) is unreachable\./);
    assert.match(
      text,
      /\*\*A missing prerequisite the guide itself provides is not "unreachable"\.\*\* If the guide's test account env vars aren't set, its seed data or test data isn't there, or its local stack won't start, the features behind it weren't driven: the outcome is `blocked`, naming the missing prerequisite/,
    );
    assert.match(text, /If no feature at all was driven live, the outcome can't be `clean` or `changed`: it is `blocked`\./);
    assert.match(text, /^- \*\*clean\*\*: .*\(at least one feature was driven live\)/m);
    assert.doesNotMatch(text, /an account this run doesn't have/);
  });
  test("kit-init's guide step reports the PROOF RUN line, NOT RUN included", () => {
    const text = fs.readFileSync(path.join(plugin, "skills", "kit-init", "SKILL.md"), "utf8");
    assert.match(text, /`PROOF RUN: PASSED`, `PROOF RUN: FAILED \(\.\.\.\)` or `PROOF RUN: NOT RUN \(\.\.\.\)`/);
    assert.match(text, /A guide whose proof run failed or never ran is a draft/);
  });
  for (const d of dirs)
    test(`${d.name}/SKILL.md has name and description frontmatter, named after its folder`, () => {
      const file = path.join(plugin, "skills", d.name, "SKILL.md");
      assert.ok(fs.existsSync(file), `missing ${file}`);
      const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(fs.readFileSync(file, "utf8"));
      assert.ok(m, "no frontmatter");
      assert.equal(/^name:\s*(.+)$/m.exec(m[1])?.[1].trim(), d.name);
      assert.ok(/^description:\s*\S.{20,}$/m.test(m[1]), "description missing or too short");
    });
});

// The principles (design §14): the index skill lists all 24 in the design's
// groups, each a skill of its own; each agent's prompt names its groups.
const PRINCIPLE_GROUPS = {
  Everyone: [
    "prove-it-works",
    "test-behavior-not-implementation",
    "fix-root-causes",
    "sequence-verifiable-units",
    "laziness-protocol",
    "subtract-before-you-add",
    "encode-lessons-in-structure",
  ],
  "Shaping code": [
    "foundational-thinking",
    "model-the-domain",
    "boundary-discipline",
    "type-system-discipline",
    "minimize-reader-load",
    "redesign-from-first-principles",
    "migrate-callers-then-delete-legacy-apis",
    "make-operations-idempotent",
    "separate-before-serializing-shared-state",
  ],
  "Stuck or measuring": ["attack-the-premise", "explain-the-number", "build-the-lever", "outcome-oriented-execution"],
  "Product and UX": ["experience-first", "exhaust-the-design-space"],
  "Running agents": ["guard-the-context-window", "never-block-on-the-human"],
};
const AGENT_GROUPS = {
  orchestrator: Object.keys(PRINCIPLE_GROUPS),
  implementer: ["Everyone", "Shaping code", "Stuck or measuring"],
  reviewer: ["Everyone", "Shaping code"],
  verifier: ["Everyone"],
};

describe("principles", () => {
  const skills = path.join(plugin, "skills");
  const leaves = fs.readdirSync(skills).filter((d) => d.startsWith("principle-"));
  const index = fs.readFileSync(path.join(skills, "principles", "SKILL.md"), "utf8");
  const all = Object.values(PRINCIPLE_GROUPS).flat();

  test("there are 24 principle skills, one per principle, plus the index", () => {
    assert.equal(all.length, 24);
    assert.deepEqual(leaves.sort(), all.map((p) => `principle-${p}`).sort());
    assert.ok(fs.existsSync(path.join(skills, "principles", "SKILL.md")));
  });
  test("the index lists every principle under its group, in the design's order", () => {
    const sections = index.split(/^## /m).slice(1);
    assert.deepEqual(
      sections.map((s) => s.split("\n")[0].trim()),
      Object.keys(PRINCIPLE_GROUPS),
    );
    for (const s of sections) {
      const group = s.split("\n")[0].trim();
      const named = [...s.matchAll(/`principle-([a-z-]+)`/g)].map((m) => m[1]);
      assert.deepEqual(named, PRINCIPLE_GROUPS[group], group);
    }
  });
  test("every principle the index names is a skill that exists", () => {
    const named = [...index.matchAll(/principle-([a-z][a-z-]*[a-z])/g)].map((m) => m[1]);
    assert.ok(named.length >= 24);
    for (const p of named) assert.ok(fs.existsSync(path.join(skills, `principle-${p}`, "SKILL.md")), `principle-${p}`);
  });
  test("the index carries the naming rule", () =>
    assert.match(index, /Name each principle that shaped a decision and the specific choice it changed\. Cite only principles read in full this session\./));
  // A model can't read a skill file outside the repo without permission, so
  // the principles must be reachable through the Skill tool.
  test("the index and every principle can be invoked by the model", () => {
    for (const d of ["principles", ...leaves])
      assert.doesNotMatch(fs.readFileSync(path.join(skills, d, "SKILL.md"), "utf8"), /^disable-model-invocation:\s*true/m, d);
  });
  // Thin in pstack, filled out here: each gives its rule, when it applies,
  // and a test.
  for (const p of ["exhaust-the-design-space", "migrate-callers-then-delete-legacy-apis", "guard-the-context-window", "encode-lessons-in-structure"])
    test(`principle-${p} says when it applies and gives a test`, () => {
      const body = fs.readFileSync(path.join(skills, `principle-${p}`, "SKILL.md"), "utf8").split(/^---$/m)[2];
      assert.match(body, /^\*\*When (it|this) applies:\*\*/m);
      assert.match(body, /^The test: .+\?/m);
      assert.ok(body.split(/\n\s*\n/).length >= 5, "still thin");
    });
  for (const [agent, groups] of Object.entries(AGENT_GROUPS))
    test(`the ${agent} prompt names its principles groups and the index skill`, () => {
      const text = fs.readFileSync(path.join(plugin, "agents", `${agent}.md`), "utf8");
      const section = /^## Principles\n([\s\S]*?)(?=^## |(?![\s\S]))/m.exec(text)?.[1];
      assert.ok(section, "no ## Principles section");
      assert.match(section, /`orchestrator-kit:principles`/);
      for (const g of Object.keys(PRINCIPLE_GROUPS))
        if (groups.includes(g)) assert.match(section, new RegExp(`\\*\\*${g}\\*\\*`), g);
        else assert.doesNotMatch(section, new RegExp(`\\*\\*${g}\\*\\*`), `${g} isn't the ${agent}'s`);
    });
  test("the orchestrator and the reviewer carry the naming rule; the orchestrator logs with the kit's command", () => {
    const read = (a) => fs.readFileSync(path.join(plugin, "agents", `${a}.md`), "utf8");
    for (const a of ["orchestrator", "reviewer"])
      assert.match(read(a), /Name each principle that shaped a decision and the specific choice it changed; cite only principles read in full this session\./, a);
    const m = /`(orchestrator-kit-log-decision) <[^`]*decisions\.tsv> <phase> <decision> <why> <principle> <evidence> <result>`/.exec(read("orchestrator"));
    assert.ok(m, "no decision log command line");
    assert.ok(fs.existsSync(path.join(plugin, "bin", m[1])));
  });
});

// Claude Code puts the plugin's bin/ on the Bash and PowerShell tools' PATH:
// the sh form for Bash (and macOS/Linux), the .cmd form for Windows.
describe("bin/", () => {
  const bin = path.join(plugin, "bin");
  const files = fs.readdirSync(bin);
  const commands = files.filter((f) => !f.endsWith(".cmd"));
  const tracked = spawnSync("git", ["ls-files", "-s", "plugins/orchestrator-kit/bin"], { cwd: kit, encoding: "utf8" }).stdout;
  test("every command has both an sh and a .cmd form", () => {
    assert.ok(commands.length >= 4);
    assert.deepEqual(files.filter((f) => f.endsWith(".cmd")).sort(), commands.map((c) => `${c}.cmd`).sort());
  });
  for (const c of commands) {
    test(`${c}: the sh form is mode 100755 in git, LF, and runs a script that exists`, () => {
      assert.match(tracked, new RegExp(`^100755 \\S+ 0\\tplugins/orchestrator-kit/bin/${c}$`, "m"));
      const text = fs.readFileSync(path.join(bin, c), "utf8");
      assert.ok(text.startsWith("#!/bin/sh\n"));
      assert.doesNotMatch(text, /\r/);
      const m = /^exec node "\$\(dirname "\$0"\)\/\.\.\/(scripts\/[\w-]+\.mjs)" "\$@"$/m.exec(text);
      assert.ok(m, "no exec node line");
      assert.ok(fs.existsSync(path.join(plugin, m[1])), m[1]);
    });
    test(`${c}.cmd: CRLF, and runs the same script`, () => {
      const text = fs.readFileSync(path.join(bin, `${c}.cmd`), "utf8");
      assert.ok(text.endsWith("\r\n"));
      assert.doesNotMatch(text.replaceAll("\r\n", ""), /[\r\n]/, "a line without CRLF");
      const sh = /\.\.\/scripts\/([\w-]+\.mjs)/.exec(fs.readFileSync(path.join(bin, c), "utf8"))[1];
      assert.match(text, new RegExp(`^node "%~dp0\\.\\.\\\\scripts\\\\${sh.replace(".", "\\.")}" %\\*\\r$`, "m"));
    });
  }
  const env = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` };
  const sh = spawnSync("sh", ["-c", "exit 0"]).status === 0;
  for (const c of commands.filter((x) => x !== "orchestrator-kit-wt"))
    test(`${c} --help runs from PATH`, { skip: process.platform !== "win32" && !sh && "no shell" }, () => {
      const forms = [];
      if (sh) forms.push(spawnSync("sh", ["-c", `${c} --help`], { cwd: tmp, encoding: "utf8", env }));
      if (process.platform === "win32") forms.push(spawnSync(`${c} --help`, { cwd: tmp, encoding: "utf8", env, shell: true }));
      for (const r of forms) {
        assert.equal(r.status, 0, r.stderr);
        assert.match(r.stdout, new RegExp(`^Usage: ${c}`));
      }
    });
});

describe("hooks/hooks.json", () => {
  const file = path.join(plugin, "hooks", "hooks.json");
  const { hooks } = readJson(file); // throws if it isn't valid JSON
  const handlers = Object.entries(hooks).flatMap(([event, groups]) =>
    groups.flatMap((g) => g.hooks.map((h) => ({ event, matcher: g.matcher, ...h }))),
  );

  test("is valid JSON with a hooks object", () => assert.equal(typeof hooks, "object"));
  test("the stop gate's matcher names the namespaced implementer, not the bare name", () => {
    const stop = (hooks.SubagentStop ?? []).filter((g) => g.hooks.some((h) => h.command.includes("implementer-stop.mjs")));
    assert.ok(stop.length, "no SubagentStop hook");
    for (const { matcher } of stop) {
      const re = new RegExp(matcher);
      assert.match(IMPLEMENTER, re);
      assert.doesNotMatch("implementer", re);
      assert.doesNotMatch("other-kit:implementer", re);
      assert.doesNotMatch(`${IMPLEMENTER}-2`, re);
    }
  });
  test("the verifier's stop gate matches only the namespaced verifier", () => {
    const groups = (hooks.SubagentStop ?? []).filter((g) => g.hooks.some((h) => h.command.includes("verifier-stop.mjs")));
    assert.equal(groups.length, 1);
    const re = new RegExp(groups[0].matcher);
    assert.match(VERIFIER, re);
    for (const other of ["verifier", "other-kit:verifier", `${VERIFIER}-2`, IMPLEMENTER]) assert.doesNotMatch(other, re);
  });
  test("SubagentStart records the start for the kit's implementer and verifier only", () => {
    const groups = (hooks.SubagentStart ?? []).filter((g) => g.hooks.some((h) => h.command.includes("agent-start.mjs")));
    assert.equal(groups.length, 1);
    const re = new RegExp(groups[0].matcher);
    for (const agent of [IMPLEMENTER, VERIFIER]) assert.match(agent, re);
    for (const other of [ORCHESTRATOR, "implementer", "verifier", "other-kit:verifier"]) assert.doesNotMatch(other, re);
  });
  test("every guard fails closed (onFailure: block)", () => {
    const guards = handlers.filter((h) => h.event === "PreToolUse");
    assert.equal(guards.length, 4);
    for (const h of guards) assert.equal(h.onFailure, "block", h.command);
  });
  test("the verifier guard runs on every file-writing tool, next to the other file guards", () => {
    const h = handlers.find((x) => x.command.includes("/hooks/verifier-guard.mjs"));
    assert.ok(h, "verifier-guard.mjs isn't wired");
    assert.equal(h.event, "PreToolUse");
    assert.equal(h.matcher, "Edit|Write|NotebookEdit");
    assert.equal(h.onFailure, "block");
    assert.equal(h.timeout, 10);
  });
  test("every command runs a script that exists in the plugin, through ${CLAUDE_PLUGIN_ROOT}", () => {
    for (const h of handlers) {
      assert.equal(h.type, "command");
      const m = /^node "\$\{CLAUDE_PLUGIN_ROOT\}\/([^"]+)"$/.exec(h.command);
      assert.ok(m, `not a node "\${CLAUDE_PLUGIN_ROOT}/..." command: ${h.command}`);
      assert.ok(fs.existsSync(path.join(plugin, m[1])), `missing: ${m[1]}`);
    }
  });
  // The plugin's hooks are the old per-repo kit's, moved: same events,
  // matchers, timeouts, onFailure and status message, with the scripts run
  // from the plugin and the stop gate matching the namespaced implementer.
  // The old kit's last settings.json comes from the version manifest
  // (template/ itself was removed in phase 10).
  test("wires the same hooks as the old kit's last .claude/settings.json", () => {
    const legacy = JSON.parse(latestText(".claude/settings.json")).hooks;
    const moved = JSON.parse(
      JSON.stringify(legacy)
        .replaceAll('\\"$CLAUDE_PROJECT_DIR/.claude/hooks/', '\\"${CLAUDE_PLUGIN_ROOT}/hooks/')
        .replaceAll('"matcher":"implementer"', `"matcher":"^${IMPLEMENTER}$"`),
    );
    // New since: the verifier guard, after the other file guards.
    moved.PreToolUse[0].hooks.push({ type: "command", command: 'node "${CLAUDE_PLUGIN_ROOT}/hooks/verifier-guard.mjs"', timeout: 10, onFailure: "block" });
    // Changed since: the command guard may ask gh about a branch's open PR (the PR gates).
    moved.PreToolUse[1].hooks[0].timeout = 30;
    // New since: the start record and the verifier's stop gate.
    const added = ["SubagentStart", "SubagentStop"].map((e) => [e, hooks[e].filter((g) => !JSON.stringify(g).includes("implementer-stop.mjs"))]);
    for (const [event, groups] of added) assert.equal(groups.length, 1, event);
    const { SubagentStart, ...rest } = hooks;
    assert.deepEqual({ ...rest, SubagentStop: hooks.SubagentStop.filter((g) => JSON.stringify(g).includes("implementer-stop.mjs")) }, moved);
  });
});

// The acceptance library's files, checked as text: running them needs
// Playwright, which this repo doesn't install (the real run is in a scratch
// copy of the sample app).
describe("templates/acceptance", () => {
  const read = (f) => fs.readFileSync(path.join(plugin, "templates", "acceptance", f), "utf8");
  const config = read("playwright.config.ts");
  const helper = read("_kit/ac.ts");
  test("the config records video, takes its base URL from ACCEPTANCE_BASE_URL (no default), and writes under .results/", () => {
    assert.match(config, /video: \{ mode: "on"/);
    assert.match(config, /const baseURL = process\.env\.ACCEPTANCE_BASE_URL;\nif \(!baseURL\)\n\s+throw new Error/);
    assert.match(config, /outputDir: "\.\/\.results\/test-output"/);
    assert.match(config, /testIgnore: \["\*\*\/_kit\/\*\*", "\*\*\/\.results\/\*\*"\]/);
  });
  test("the helper exports test, expect and ac, and writes acceptance-results.json", () => {
    for (const name of [/export \{ expect \}/, /export const test = base\.extend/, /export async function ac</]) assert.match(helper, name);
    assert.match(helper, /"acceptance-results\.json"/);
  });
  test("the banner can't catch clicks, shift the layout, or be found by the page's locators", () => {
    assert.match(helper, /pointer-events: none/);
    assert.match(helper, /position: fixed/);
    assert.match(helper, /attachShadow\(\{ mode: "closed" \}\)/);
    assert.match(helper, /aria-hidden/);
  });
});

describe("templates/orchestrator-kit.json", () => {
  test("has every known key, and loads as a repo's config", () => {
    const example = readJson(path.join(plugin, "templates", "orchestrator-kit.json"));
    assert.deepEqual(Object.keys(example).sort(), Object.keys(DEFAULTS).sort());
    const d = path.join(tmp, "example");
    fs.mkdirSync(path.join(d, ".claude"), { recursive: true });
    fs.writeFileSync(path.join(d, ".claude", "orchestrator-kit.json"), JSON.stringify(example));
    assert.deepEqual(loadConfig(d), { ...DEFAULTS, ...example });
  });
});

// The orchestrator runs the worktree script as `orchestrator-kit-wt`: Claude
// Code puts the plugin's bin/ on the Bash and PowerShell tools' PATH. Here
// each form runs `list` in a fresh kit repo and must reach the script.
describe("bin/orchestrator-kit-wt", () => {
  const bin = path.join(plugin, "bin");
  const repo = path.join(tmp, "repo");
  fs.mkdirSync(path.join(repo, ".claude"), { recursive: true });
  fs.copyFileSync(path.join(plugin, "templates", "orchestrator-kit.json"), path.join(repo, ".claude", "orchestrator-kit.json"));
  spawnSync("git", ["init", "-q", "-b", "main"], { cwd: repo });
  const reached = (r) => {
    assert.equal(r.status, 0, `${r.error?.message ?? ""}${r.stderr}`);
    assert.match(r.stdout, /main checkout {2}main /);
  };
  const env = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}` };

  test("the sh command is executable in git", () => {
    const r = spawnSync("git", ["ls-files", "-s", "plugins/orchestrator-kit/bin/orchestrator-kit-wt"], { cwd: kit, encoding: "utf8" });
    assert.match(r.stdout, /^100755 /);
  });
  const sh = spawnSync("sh", ["-c", "exit 0"]).status === 0;
  test("sh: runs the worktree script from PATH", { skip: !sh && "no sh on PATH" }, () =>
    reached(spawnSync("sh", ["-c", "orchestrator-kit-wt list"], { cwd: repo, encoding: "utf8", env })));
  test("Windows: the .cmd runs the worktree script from PATH", { skip: process.platform !== "win32" && "Windows only" }, () =>
    reached(spawnSync("orchestrator-kit-wt list", { cwd: repo, encoding: "utf8", env, shell: true })));
  test("a failure's exit code comes through", { skip: process.platform !== "win32" && !sh && "no shell" }, () => {
    const r =
      process.platform === "win32"
        ? spawnSync("orchestrator-kit-wt nonsense", { cwd: repo, encoding: "utf8", env, shell: true })
        : spawnSync("sh", ["-c", "orchestrator-kit-wt nonsense"], { cwd: repo, encoding: "utf8", env });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /Usage: orchestrator-kit-wt/);
  });
});

// Where proof pages go is per repo (the owner's decision, 2026-11-30):
// `proofPages` in the kit config, "local" unless the repo is a work repo.
describe("proof pages: local or published, per repo", () => {
  const orch = fs.readFileSync(path.join(plugin, "agents", "orchestrator.md"), "utf8");
  const section = /^## Publishing the proof page\n([\s\S]*?)(?=^## )/m.exec(orch)?.[1] ?? "";
  test("the orchestrator reads proofPages, and never publishes in a local repo", () => {
    assert.ok(section, "no ## Publishing the proof page section");
    assert.match(section, /`proofPages` in `\.claude\/orchestrator-kit\.json`/);
    assert.match(section, /`local` \(the default, also when the key is missing\): the page stays in the evidence folder and is never published, even when the Artifact tool is available/);
    assert.match(section, /The PR body gives the page's path in the notes folder/);
    assert.match(section, /`publish` \(a work repo\): do every step/);
    // Each publishing step is marked as publish-only.
    for (const step of ["Publish it", "Republish to the same page", "Record the page's URL as `pageUrl`"])
      assert.ok(section.includes(`**${step}** (\`publish\` only)`), step);
    assert.match(section, /orchestrator-kit-proof-page '/);
    assert.match(section, /orchestrator-kit-pr-body '/);
  });
  test("the orchestrator re-verifies with the kit's command, then updates the page, the PR body and the PR", () => {
    const rv = /^## Re-verifying\n([\s\S]*?)(?=^## )/m.exec(orch)?.[1] ?? "";
    assert.ok(rv, "no ## Re-verifying section");
    const m = /`(orchestrator-kit-reverify) --worktree '[^`]*--runner 'node-test'`/.exec(rv);
    assert.ok(m, "no reverify command line");
    assert.ok(fs.existsSync(path.join(plugin, "bin", m[1])));
    assert.match(rv, /Restart the ticket's app from the worktree after every new commit/);
    for (const part of [
      "**Needs the verifier:**",
      "**Needs the owner:**",
      "`proofPages` is `publish`",
      "push the commit first",
      "gh pr edit <number> --body-file",
      "gh pr comment <number> --body-file",
      "Evidence updated for commit",
      'End the comment with "🤖 Sent via Claude Code"',
    ])
      assert.ok(rv.includes(part), part);
  });
  test("the example config says local; kit-init asks work or personal and passes --proof-pages", () => {
    assert.equal(readJson(path.join(plugin, "templates", "orchestrator-kit.json")).proofPages, "local");
    const skill = fs.readFileSync(path.join(plugin, "skills", "kit-init", "SKILL.md"), "utf8");
    assert.match(skill, /Is this a work repo \(proof pages are published as private claude\.ai pages to share with teammates\) or a personal one \(proof pages stay in the notes folder\)\?/);
    assert.match(skill, /`--proof-pages local`/);
    assert.match(skill, /`--proof-pages publish`/);
  });
});
