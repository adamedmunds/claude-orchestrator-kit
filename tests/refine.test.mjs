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
import { briefChecklistIds } from "../plugins/orchestrator-kit/hooks/pr-gate.mjs";

const kit = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const plugin = path.join(kit, "plugins", "orchestrator-kit");
const skillFile = path.join(plugin, "skills", "refine", "SKILL.md");
const skill = fs.readFileSync(skillFile, "utf8");
const TAGS = ["unit", "web", "api", "db", "owner"];

const frontmatter = (text) => /^---\r?\n([\s\S]*?)\r?\n---\r?\n/.exec(text)?.[1];
// The skill's example refined.md: its one ```markdown block.
const examples = [...skill.matchAll(/^```markdown\r?\n([\s\S]*?)^```$/gm)].map((m) => m[1]);
const example = examples[0] ?? "";
// A section of a Markdown text, from its `## ` heading to the next one.
const section = (text, heading) => new RegExp(`^## ${heading}\\r?\\n([\\s\\S]*?)(?=^## |(?![\\s\\S]))`, "m").exec(text)?.[1];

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
    assert.ok(skill.includes("ids `AC1`, `AC2`, ... in order"));
    assert.ok(skill.includes("`briefChecklistIds` in the kit's `hooks/pr-gate.mjs`"));
    assert.ok(skill.includes("never inside a code block"));
  });
  test("names the five ways to check, in the gate's order, in its table", () => {
    const rows = [...skill.matchAll(/^\| `([a-z]+)` \|/gm)].map((m) => m[1]);
    assert.deepEqual(rows, TAGS);
    assert.ok(skill.includes("`unit`, `web`, `api`, `db` or `owner`"));
  });
  test("the file goes to <notesDir>/runs/<ticket>-<slug>/refined.md in the main checkout", () => {
    assert.ok(skill.includes("`<notesDir>/runs/<ticket>-<slug>/refined.md` in the main checkout"));
    assert.ok(skill.includes("git rev-parse --path-format=absolute --git-common-dir"));
  });
  // The defaults the skill falls back on are the kit's, so a repo without a
  // config still gets folders the orchestrator and the gate find.
  test("its defaults for notesDir and ticketPattern are the kit's", () => {
    assert.ok(skill.includes(`use \`${DEFAULTS.notesDir}\` and \`${DEFAULTS.ticketPattern}\`, the kit's defaults`));
  });
});

describe("the example refined.md", () => {
  test("there is exactly one", () => assert.equal(examples.length, 1));
  test("briefChecklistIds reads its checklist: AC1 to AC5, nothing unlabelled", () => {
    assert.deepEqual(briefChecklistIds(example), { ids: ["AC1", "AC2", "AC3", "AC4", "AC5"], unlabelled: [] });
  });
  test("every checklist line is `- ACn (tag): text`, numbered from 1, with one of the five tags", () => {
    const body = section(example, "Done checklist");
    assert.ok(body, "no ## Done checklist section");
    const lines = body.split(/\r?\n/).filter((l) => l.trim());
    assert.ok(lines.length >= 2);
    lines.forEach((line, i) => {
      const m = /^- AC(\d+) \(([a-z]+)\): (\S.+)$/.exec(line);
      assert.ok(m, line);
      assert.equal(Number(m[1]), i + 1, line);
      assert.ok(TAGS.includes(m[2]), line);
    });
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
  test("its folder name fits the kit's ticket pattern and the worktree script's slug rule", () => {
    const m = /^# (\S+): /m.exec(example);
    assert.ok(m, "no `# <ticket>: <title>` heading");
    assert.ok(new RegExp(DEFAULTS.ticketPattern).test(m[1]), m[1]);
    const slug = /such as `([^`]+)`\./.exec(skill.slice(skill.indexOf("**`<slug>`**")))?.[1];
    assert.match(slug, /^[a-z0-9][a-z0-9-]*$/);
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
  test("keeps the conversation rules", () => {
    for (const rule of ["Ask one question at a time.", "Restate the goal in your own words", "Never invent an answer.", "Ask instead of picking a number."])
      assert.ok(skill.includes(rule), rule);
  });
  test("drafts, then posts only after the owner approves; paste-ready text when the tracker is unreachable", () => {
    const w = /^## 4\. Draft and write back[^\n]*\n([\s\S]*?)(?=^## )/m.exec(skill)?.[1] ?? "";
    assert.ok(w, "no write-back section");
    assert.ok(w.includes("Post only after the owner approves it or their edits."));
    assert.ok(w.includes("paste-ready text"));
    assert.ok(w.includes("Never post a draft the owner hasn't seen."));
  });
  test("asks the owner about the key for a new idea", () => {
    const k = /^## 5\. The ticket key for a new idea\n([\s\S]*?)(?=^## )/m.exec(skill)?.[1] ?? "";
    assert.match(k, /ask the owner/);
    assert.equal([...k.matchAll(/^\d\. /gm)].length, 3);
  });
  test("reads the tracker from the project file, by absolute path", () => {
    assert.ok(skill.includes("`## Tracker` section of `.claude/orchestrator-kit/project.md`"));
    assert.ok(skill.includes("Read it by its absolute path"));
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
