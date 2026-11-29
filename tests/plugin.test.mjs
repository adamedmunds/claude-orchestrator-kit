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
import { DEFAULTS, IMPLEMENTER, loadConfig, ORCHESTRATOR, PLUGIN } from "../plugins/orchestrator-kit/hooks/config.mjs";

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
      fs.readdirSync(path.join(plugin, d)).map((f) => path.join(plugin, d, f)),
    );
    // kit-init names guard-config.json only to spot the old per-repo kit.
    for (const f of files)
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

describe("templates/project.md", () => {
  const text = fs.readFileSync(path.join(plugin, "templates", "project.md"), "utf8");
  const headings = [...text.matchAll(/^#{2,3} (.+)$/gm)].map((m) => m[1]);
  test("has a heading, a placeholder and an example for each fact, each fact once", () => {
    const facts = [
      "Tracker",
      "Notes folder",
      "Shared local database",
      "Owner-only checks",
      "PR release notes must cover",
      "Merge style",
      "Never run",
      "Local stack start",
      "Dev server per port",
      "Default port and other ports",
      "Test account env var names",
      "Read-only DB command",
      "Single-test command",
    ];
    assert.deepEqual(headings.filter((h) => !h.startsWith("Verification facts")), facts);
    assert.equal(new Set(headings).size, headings.length);
    const sections = text.split(/^#{2,3} .+$/m).slice(1);
    const factSections = sections.filter((s) => s.trim()).filter((s) => !/^\s*These move/.test(s));
    assert.equal(factSections.length, facts.length);
    for (const s of factSections) {
      assert.equal(s.split("<fill in>").length - 1, 1, s);
      assert.match(s, /Example: |Or: none/, s);
    }
  });
  test("the verification facts sit under their own heading, last", () =>
    assert.match(text, /^## Verification facts \(moving to the verification guide\)$[\s\S]*^### Local stack start$/m));
  test("only the placeholders say <fill in> (the doctor counts them)", () =>
    assert.equal(text.split("<fill in>").length - 1, 13));
});

describe("skills", () => {
  const dirs = fs.readdirSync(path.join(plugin, "skills"), { withFileTypes: true }).filter((d) => d.isDirectory());
  test("there are skills", () => assert.ok(dirs.length >= 2));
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
    const stop = hooks.SubagentStop;
    assert.ok(stop?.length, "no SubagentStop hook");
    for (const { matcher } of stop) {
      const re = new RegExp(matcher);
      assert.match(IMPLEMENTER, re);
      assert.doesNotMatch("implementer", re);
      assert.doesNotMatch("other-kit:implementer", re);
      assert.doesNotMatch(`${IMPLEMENTER}-2`, re);
    }
  });
  test("every guard fails closed (onFailure: block)", () => {
    const guards = handlers.filter((h) => h.event === "PreToolUse");
    assert.equal(guards.length, 3);
    for (const h of guards) assert.equal(h.onFailure, "block", h.command);
  });
  test("every command runs a script that exists in the plugin, through ${CLAUDE_PLUGIN_ROOT}", () => {
    for (const h of handlers) {
      assert.equal(h.type, "command");
      const m = /^node "\$\{CLAUDE_PLUGIN_ROOT\}\/([^"]+)"$/.exec(h.command);
      assert.ok(m, `not a node "\${CLAUDE_PLUGIN_ROOT}/..." command: ${h.command}`);
      assert.ok(fs.existsSync(path.join(plugin, m[1])), `missing: ${m[1]}`);
    }
  });
  // The plugin's hooks are the legacy install's, moved: same events,
  // matchers, timeouts, onFailure and status message, with the scripts run
  // from the plugin and the stop gate matching the namespaced implementer.
  test("wires the same hooks as the legacy template/.claude/settings.json", () => {
    const legacy = readJson(path.join(kit, "template", ".claude", "settings.json")).hooks;
    const moved = JSON.parse(
      JSON.stringify(legacy)
        .replaceAll('\\"$CLAUDE_PROJECT_DIR/.claude/hooks/', '\\"${CLAUDE_PLUGIN_ROOT}/hooks/')
        .replaceAll('"matcher":"implementer"', `"matcher":"^${IMPLEMENTER}$"`),
    );
    assert.deepEqual(hooks, moved);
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
