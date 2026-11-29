// node --test tests/
// scripts/log-decision.mjs: appends one row to a decision log (TSV). Every
// log here is in a temp folder.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import { fileURLToPath } from "node:url";

const kit = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const script = path.join(kit, "plugins", "orchestrator-kit", "scripts", "log-decision.mjs");
const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "orch-kit-log-")));
after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }));

const HEADER = "ts\tphase\tdecision\twhy\tprinciple\tevidence\tresult";
let n = 0;
const freshLog = () => path.join(tmp, `l${n++}`, "runs", "ABC-1-refunds", "decisions.tsv");
function run(...args) {
  const r = spawnSync(process.execPath, [script, ...args], { encoding: "utf8" });
  if (r.error) assert.fail(r.error.message);
  return r;
}
const ok = (r) => assert.equal(r.status, 0, `${r.stdout}\n${r.stderr}`);
const lines = (file) => fs.readFileSync(file, "utf8").split("\n");
const row = (cells) => ["build", "kept refunds in payments", "no second caller yet", "subtract-before-you-add", "commit 3a9f1c2", "tests green"].map(
  (c, i) => cells[i] ?? c,
);
// The cells of the log's data row `i` (0 is the first row after the header).
const cellsOf = (file, i = 0) => lines(file)[i + 1].split("\t");

describe("log-decision", () => {
  test("a new log gets the header, then the row, stamped with the UTC time to the second", () => {
    const log = freshLog();
    const before = Math.floor(Date.now() / 1000) * 1000;
    ok(run(log, ...row([])));
    const after = Date.now();
    const text = fs.readFileSync(log, "utf8");
    assert.ok(text.endsWith("\n"));
    const [header, first, rest] = [lines(log)[0], cellsOf(log), lines(log).slice(2)];
    assert.equal(header, HEADER);
    assert.deepEqual(rest, [""]);
    assert.match(first[0], /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/);
    const ts = Date.parse(first[0]);
    assert.ok(ts >= before && ts <= after, `${first[0]} is not the time of the run`);
    assert.deepEqual(first.slice(1), row([]));
  });

  test("creates the log's missing folders", () => {
    const log = freshLog();
    assert.ok(!fs.existsSync(path.dirname(log)));
    ok(run(log, ...row([])));
    assert.ok(fs.existsSync(log));
  });

  test("writes the header once: later rows only append", () => {
    const log = freshLog();
    ok(run(log, ...row(["understand"])));
    ok(run(log, ...row(["decide"])));
    ok(run(log, ...row(["build"])));
    const all = lines(log);
    assert.equal(all.filter((l) => l === HEADER).length, 1);
    assert.deepEqual(
      all.slice(1, -1).map((l) => l.split("\t")[1]),
      ["understand", "decide", "build"],
    );
  });

  test("never rewrites what is already in the log, even a log it didn't start", () => {
    const log = freshLog();
    fs.mkdirSync(path.dirname(log), { recursive: true });
    const existing = `${HEADER}\n2026-01-01T00:00:00Z\told\trow\tkept\tnone\tx\topen\nno newline at the end`;
    fs.writeFileSync(log, existing);
    ok(run(log, ...row([])));
    const text = fs.readFileSync(log, "utf8");
    assert.ok(text.startsWith(existing), "the existing bytes changed");
    assert.equal(text.split(HEADER).length - 1, 1, "a second header was added");
  });

  test("an empty file gets the header", () => {
    const log = freshLog();
    fs.mkdirSync(path.dirname(log), { recursive: true });
    fs.writeFileSync(log, "");
    ok(run(log, ...row([])));
    assert.equal(lines(log)[0], HEADER);
  });

  test("tabs, newlines and carriage returns in a cell become spaces, so a row stays one line of 7 cells", () => {
    const log = freshLog();
    ok(run(log, ...row(["a\tb", "line one\nline two", "crlf\r\nend", "x\ry"])));
    const all = lines(log);
    assert.equal(all.length, 3, "the row was split over several lines");
    const cells = cellsOf(log);
    assert.equal(cells.length, 7);
    assert.deepEqual(cells.slice(1, 5), ["a b", "line one line two", "crlf  end", "x y"]);
  });

  for (const cell of ["=HYPERLINK(\"http://x\")", "+1+1", "-2+3", "@SUM(A1)", '"=1"'])
    test(`a cell starting with ${cell[0]} is prefixed with ' so a spreadsheet shows it as text`, () => {
      const log = freshLog();
      ok(run(log, ...row([undefined, undefined, undefined, undefined, cell])));
      assert.equal(cellsOf(log)[5], `'${cell}`);
    });

  // A spreadsheet may trim leading spaces on import, and a tab or newline
  // cleaned to a space would otherwise hide the formula from the check.
  for (const [cell, logged] of [
    ["  =1+1", "'  =1+1"],
    ["\t@SUM(A1)", "' @SUM(A1)"],
    ["\n-2", "' -2"],
  ])
    test(`a formula after leading whitespace (${JSON.stringify(cell)}) is prefixed too`, () => {
      const log = freshLog();
      ok(run(log, ...row([cell])));
      assert.equal(cellsOf(log)[1], logged);
    });

  test("only the first character counts: = or - later in a cell is left alone", () => {
    const log = freshLog();
    ok(run(log, ...row(["a=b", "x - y", "", "re-run", "me@example.test"])));
    assert.deepEqual(cellsOf(log).slice(1, 6), ["a=b", "x - y", "", "re-run", "me@example.test"]);
  });

  for (const count of [0, 1, 6, 8])
    test(`${count} arguments: exit 1 with the usage, and no log written`, () => {
      const log = freshLog();
      const args = [log, ...row([])].slice(0, count);
      while (args.length < count) args.push("extra");
      const r = run(...args);
      assert.equal(r.status, 1);
      assert.match(r.stderr, /Usage: orchestrator-kit-log-decision <logfile> <phase> <decision> <why> <principle> <evidence> <result>/);
      assert.ok(!fs.existsSync(path.dirname(log)), "it created the folder anyway");
    });

  test("an empty log path: exit 1", () => {
    const r = run("", ...row([]));
    assert.equal(r.status, 1);
    assert.match(r.stderr, /log file path is empty/);
  });

  test("a log path it can't write: exit 1 with the reason", () => {
    const dir = path.join(tmp, `l${n++}`);
    fs.mkdirSync(dir);
    const r = run(dir, ...row([])); // a folder, not a file
    assert.equal(r.status, 1);
    assert.match(r.stderr, /Couldn't write to/);
  });

  test("--help prints the usage and exits 0", () => {
    const r = run("--help");
    ok(r);
    assert.match(r.stdout, /^Usage: orchestrator-kit-log-decision /);
  });
});
