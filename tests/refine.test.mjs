// node --test tests/
// The /refine skill (design §15): its frontmatter, the checklist format it
// tells the model to write, and that its example refined.md is read by the PR
// gate's parser (briefChecklistIds) exactly as the brief's will be.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { DEFAULTS } from "../plugins/orchestrator-kit/hooks/config.mjs";
import { briefChecklistIds, ticketRun } from "../plugins/orchestrator-kit/hooks/pr-gate.mjs";
import { KINDS } from "../plugins/orchestrator-kit/scripts/evidence-format.mjs";

const kit = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const plugin = path.join(kit, "plugins", "orchestrator-kit");
const skillFile = path.join(plugin, "skills", "refine", "SKILL.md");
const skill = fs.readFileSync(skillFile, "utf8");

const frontmatter = (text) => /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(text)?.[1];
// The skill's example refined.md: its one ```markdown block.
const examples = [...skill.matchAll(/^```markdown\r?\n([\s\S]*?)^```$/gm)].map((m) => m[1]);
const example = examples[0] ?? "";
// A section of a Markdown text, from its `## ` heading to the next one.
const section = (text, heading) => new RegExp(`^## ${heading}\\r?\\n([\\s\\S]*?)(?=^## |(?![\\s\\S]))`, "m").exec(text)?.[1];
const step = (n) => new RegExp(`^## ${n}\\. [^\\n]*\\n([\\s\\S]*?)(?=^## )`, "m").exec(skill)?.[1] ?? "";

describe("the refine skill's frontmatter", () => {
  const front = frontmatter(skill);
  test("names the skill after its folder, with a description that says when to use it", () => {
    assert.ok(front, "no frontmatter");
    assert.equal(/^name:\s*(.+)$/m.exec(front)?.[1].trim(), "refine");
    const desc = /^description:\s*(.+)$/m.exec(front)?.[1] ?? "";
    assert.match(desc, /ready ticket/);
    assert.match(desc, /Use for "\/refine"/);
  });
  test("every frontmatter line is a key Claude Code reads for skills", () => {
    const keys = front.split(/\r?\n/).map((l) => /^([a-z-]+):/.exec(l)?.[1]);
    assert.deepEqual(keys, ["name", "description", "argument-hint"]);
  });
  // claude plugin validate doesn't parse a skill's YAML, so check here that
  // each value is one YAML string: a single-quoted one, or a plain one that
  // can't be read as anything else (no leading indicator, no ": " or " #").
  test("every value is a YAML string on one line", () => {
    for (const line of front.split(/\r?\n/)) {
      const value = /^[a-z-]+: (.*)$/.exec(line)?.[1];
      assert.ok(value, line);
      const quoted = /^'(?:[^']|'')*'$/.test(value);
      const plain = !/^[[\]{}&*!|>'"%@`#,?:-]/.test(value) && !/: | #/.test(value) && !/:$/.test(value);
      assert.ok(quoted || plain, line);
    }
  });
  // The orchestrator runs it as orchestrator-kit:refine, so the model must
  // be able to invoke it.
  test("the model can invoke it", () => assert.doesNotMatch(front, /disable-model-invocation:\s*true/));
});

describe("claude plugin validate", () => {
  // A scratch config folder: the CLI must never read or write the real ~/.claude.
  const config = fs.mkdtempSync(path.join(os.tmpdir(), "orch-kit-refine-config-"));
  after(() => fs.rmSync(config, { recursive: true, force: true, maxRetries: 3 }));
  const claude = (args) =>
    spawnSync("claude", args, { encoding: "utf8", env: { ...process.env, CLAUDE_CONFIG_DIR: config }, timeout: 110000 });
  const skip = claude(["--version"]).status === 0 ? false : "claude isn't on the PATH";
  test("the marketplace and the plugin validate, and the plugin provides orchestrator-kit:refine", { skip, timeout: 240000 }, () => {
    for (const dir of [kit, plugin]) {
      const r = claude(["plugin", "validate", dir]);
      const out = `${r.stdout}\n${r.stderr}`;
      assert.equal(r.status, 0, out);
      assert.match(out, /Validation passed/, out);
      if (dir === plugin) assert.match(out, /skills: orchestrator-kit:refine$/m, out);
    }
  });
});

describe("the checklist format the skill states", () => {
  test("names the heading, the item line, the ids and the parser", () => {
    assert.ok(skill.includes("the heading is exactly `## Done checklist`"));
    assert.ok(skill.includes("`- AC1 (web): <the item in plain words>`"));
    assert.ok(skill.includes("ids `AC1`, `AC2`, ... in order, never reused (a gap left by a dropped id is fine)"));
    assert.ok(skill.includes("`briefChecklistIds` in the kit's `hooks/pr-gate.mjs`"));
    assert.ok(skill.includes("never inside a code block"));
  });
  // The gate accepts gaps, so the skill mustn't demand there are none.
  test("allows gaps in the ids, as the gate does", () => {
    assert.doesNotMatch(skill, /no gaps/);
    assert.deepEqual(briefChecklistIds("## Done checklist\n\n- AC1 (web): a\n- AC3 (unit): b\n"), { ids: ["AC1", "AC3"], unlabelled: [] });
  });
  test("names the evidence format's ways to check, in its order, in its table", () => {
    const rows = [...skill.matchAll(/^\| `([a-z]+)` \|/gm)].map((m) => m[1]);
    assert.deepEqual(rows, KINDS);
    assert.ok(skill.includes(KINDS.map((k) => `\`${k}\``).join(", ").replace(/, (`[a-z]+`)$/, " or $1")));
  });
  test("the file goes to <notesDir>/runs/<ticket>-<slug>/refined.md in the main checkout", () => {
    assert.ok(skill.includes("`<notesDir>/runs/<ticket>-<slug>/refined.md` in the main checkout"));
    assert.ok(skill.includes("git rev-parse --path-format=absolute --git-common-dir"));
  });
  test("without a kit config it doesn't write into the repo, and suggests keys with the kit's default pattern", () => {
    const settings = step(1);
    assert.ok(settings.includes("don't write into the repo: at the end, give `refined.md` as text, or ask the owner where to save it"));
    assert.ok(settings.includes(`the kit's default \`ticketPattern\`, \`${DEFAULTS.ticketPattern}\``));
    assert.doesNotMatch(settings, /use `docs\/agents\/`/);
  });
});

// The worktree script lowercases the key when it names the branch, and the
// gate finds the run folder from the branch, so the folder must use the
// lowercased key whatever case the tracker writes it in.
describe("the ticket key in the folder name", () => {
  const key = /^Ticket: ([^,\s]+)/m.exec(example)?.[1];
  const branch = /such as `([^`]+)`\)/.exec(skill.slice(skill.indexOf("**`<ticket>`**")))?.[1];
  const slug = /such as `([^`]+)`\./.exec(skill.slice(skill.indexOf("**`<slug>`**")))?.[1];
  test("the skill says the key is always lower case, in the folder and in the lookup", () => {
    assert.ok(skill.includes("**`<ticket>`** is the key, always in lower case: `ABC-123` becomes `abc-123`."));
    assert.ok(step(2).includes("`<ticket>-*` with the key in lower case"));
  });
  test("the example's key is upper case in the tracker and lower case in the heading", () => {
    assert.equal(key, "ABC-123");
    assert.equal(/^# (\S+): /m.exec(example)?.[1], key.toLowerCase());
  });
  test("the skill's branch example leads the gate to the folder the skill writes", () => {
    assert.match(slug, /^[a-z0-9][a-z0-9-]*$/);
    assert.equal(branch, `${DEFAULTS.branchPrefix}${key.toLowerCase()}-${slug}`);
    assert.deepEqual(ticketRun(branch, DEFAULTS), { ticket: key.toLowerCase(), run: `${key.toLowerCase()}-${slug}` });
    assert.ok(new RegExp(DEFAULTS.ticketPattern).test(key.toLowerCase()));
  });
});

describe("the example refined.md", () => {
  test("there is exactly one", () => assert.equal(examples.length, 1));
  test("briefChecklistIds reads its checklist: AC1 to AC5, nothing unlabelled", () => {
    assert.deepEqual(briefChecklistIds(example), { ids: ["AC1", "AC2", "AC3", "AC4", "AC5"], unlabelled: [] });
  });
  test("every checklist line is `- ACn (kind): text`, numbered from 1, with a kind the evidence knows", () => {
    const body = section(example, "Done checklist");
    assert.ok(body, "no ## Done checklist section");
    const lines = body.split(/\r?\n/).filter((l) => l.trim());
    assert.ok(lines.length >= 2);
    lines.forEach((line, i) => {
      const m = /^- AC(\d+) \(([a-z]+)\): (\S.+)$/.exec(line);
      assert.ok(m, line);
      assert.equal(Number(m[1]), i + 1, line);
      assert.ok(KINDS.includes(m[2]), line);
    });
  });
  // Each AC is read on its own: by the verifier, on the proof page.
  test("no item leans on another item", () => {
    assert.doesNotMatch(section(example, "Done checklist"), /\bAC\d+\b.*\b(AC\d+|same page|above|previous)\b/);
  });
  // Storage and schema are the orchestrator's choices, never fixed in an AC.
  test("no item fixes how it's built", () => {
    assert.doesNotMatch(section(example, "Done checklist"), /\b(table|column|row|schema|pence)\b/i);
  });
  test("pasted into a brief under other sections, the gate reads the same ids", () => {
    const brief = `# Brief\n\n## Scope\n\n- src/refunds.mjs\n\n## Done checklist\n${section(example, "Done checklist")}\n## Notes\n\n- not an item\n`;
    assert.deepEqual(briefChecklistIds(brief), briefChecklistIds(example));
  });
  test("has every part of a ready ticket, and says it's ready", () => {
    assert.match(example, /^Status: ready$/m);
    for (const h of ["Goal", "Why", "Done checklist", "Out of scope", "Open questions", "Decisions", "Tracker"])
      assert.ok(section(example, h)?.trim(), h);
    assert.equal(section(example, "Open questions").trim(), "None.");
  });
});

describe("the rest of the skill", () => {
  test("carries the Product and UX principles, which exist", () => {
    for (const p of ["experience-first", "exhaust-the-design-space"]) {
      assert.ok(skill.includes(`\`orchestrator-kit:principle-${p}\``), p);
      assert.ok(fs.existsSync(path.join(plugin, "skills", `principle-${p}`, "SKILL.md")), p);
    }
    assert.ok(skill.includes("You carry the **Product and UX** group"));
  });
  // ref-1's end-to-end run: two ACs started from "no refunds issued" in an
  // app that can't delete one, so whichever check ran second failed.
  test("an AC's starting point must be one the checks can reach, and the ready-ticket rules check it", () => {
    const rules = section(skill, "Checkable ACs");
    assert.ok(rules, "no ## Checkable ACs section");
    assert.ok(rules.includes("The starting point has to be one the checks can reach. They all run against one running app, in any order and possibly at the same time"));
    assert.ok(rules.includes("sets up its own starting state through the app, the way a user would"));
    assert.ok(rules.includes('worded relative to what\'s there: "refunding £12.50 makes the total go up by £12.50", as long as no other AC\'s check changes that total too.'));
    assert.ok(rules.includes('"With no refunds issued" works only if the app can get back to that state, or the verification guide gives each check a fresh one.'));
    assert.ok(rules.includes("When it can't, word the AC relatively, or ask the owner."));
    assert.ok(section(skill, "The ready-ticket rules").includes(`- Every AC's starting point is one the checks can reach (see "Checkable ACs").`));
  });
  test("keeps the conversation rules", () => {
    for (const rule of ["Ask one question at a time.", "Restate the goal in your own words", "Never invent an answer.", "Ask instead of picking a number."])
      assert.ok(skill.includes(rule), rule);
  });
  test("leaves engineering choices to the orchestrator", () => {
    assert.ok(skill.includes("**Ask only product and UX questions:** what users see and what the product does."));
    assert.ok(skill.includes("Never ask the owner about them, and never fix them in an AC."));
    assert.ok(skill.includes("Lay out two or three options that differ in what the user sees or does"));
    assert.ok(skill.includes("- No AC fixes how it's built: storage, schema, internal endpoints or libraries."));
    for (const kind of ["api", "db"])
      assert.match(skill, new RegExp(`^\\| \`${kind}\` \\| [^|]*that the product defines or that already exists`, "m"), kind);
  });
  test("a repo with no acceptance library gets no web or api criteria", () => {
    assert.match(skill, /In a repo whose `\.claude\/orchestrator-kit\.json` has `"acceptance": false`, only `unit`, `db` or `owner`/);
  });
  test("tags owner only for the project file's owner-only checks, or what truly needs a person", () => {
    assert.ok(step(1).includes("`## Owner-only checks` lists what only the owner can check."));
    assert.match(skill, /^\| `owner` \| a check that the project file's `## Owner-only checks` lists, or that truly needs a person/m);
    assert.ok(skill.includes("a needless one holds the PR until they do"));
  });
  test("drafts, then posts only what the owner approved; paste-ready text when it can't post", () => {
    const w = step(4);
    assert.ok(w, "no write-back section");
    assert.ok(w.includes("Post only after the owner approves the draft. If they edit it, show the edited draft and ask again."));
    assert.ok(w.includes("Never post a draft the owner hasn't seen."));
    assert.ok(w.includes("If the tracker is unreachable, or the comment or create call fails, give the approved draft as paste-ready text"));
    assert.ok(w.includes("the key it returns is the ticket's key"));
  });
  test("asks the owner for a key only when there isn't one yet", () => {
    const k = step(5);
    assert.ok(k.startsWith("\nSkip this step when the ticket already has a key, or when step 4 created it."));
    assert.match(k, /Ask the owner which of these to use/);
    assert.equal([...k.matchAll(/^\d\. /gm)].length, 2);
    assert.ok(step(2).includes("If the text has no key, ask the owner for it once."));
  });
  test("when the ticket is being built, says the orchestrator must update brief.md", () =>
    assert.ok(step(6).includes("the orchestrator must update `brief.md` to match: the PR gate compares the evidence with `brief.md`")));
  test("reads the project file by absolute path", () => {
    assert.ok(step(1).includes("`.claude/orchestrator-kit/project.md` in the main checkout. Read it by its absolute path"));
    assert.ok(step(1).includes("`## Tracker` names where tickets live"));
  });
});

describe("templates/project.md tracker section", () => {
  const text = fs.readFileSync(path.join(plugin, "templates", "project.md"), "utf8");
  test("asks for how to read, comment on and create a ticket", () => {
    const body = section(text, "Tracker");
    assert.ok(body, "no ## Tracker section");
    assert.match(body, /reads a ticket, comments on one and creates one/);
    assert.match(body, /`\/refine`/);
    assert.match(body, /Or: none\./);
  });
});
