// node --test tests/
// orchestrator-kit-test-limit (scripts/test-limit.mjs): how many acceptance
// cases may run at once on this computer. That cases follow it is in
// acceptance-queue.test.mjs.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, describe, test } from "node:test";
import { runScript, tempDir } from "./setup-helpers.mjs";

const tmp = tempDir("orch-kit-test-limit-");
after(() => fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3 }));
let n = 0;
const newComputer = () => path.join(tmp, `config-${++n}`);
const run = (config, args, cwd = tmp) => runScript("test-limit.mjs", args, cwd, { CLAUDE_CONFIG_DIR: config });
const limit = (config, ...args) => {
  const r = run(config, args);
  assert.equal(r.status, 0, r.stderr);
  return r.stdout;
};
const threads = os.availableParallelism();
const half = threads < 4 ? 1 : Math.floor(threads / 2);
const cases = (count) => (count === 1 ? "1 acceptance case runs" : `${count} acceptance cases run`);

describe("the test limit", () => {
  test("is half the computer's threads until someone says otherwise", () => {
    assert.equal(limit(newComputer()), `Up to ${cases(half)} at once on this computer, counting every ticket and repo.\nThat is the default, half this computer's ${threads} threads.\n`);
  });
  test("a number sets it, for every folder on the computer, and `default` resets it, also when nothing was set", () => {
    const config = newComputer();
    const other = path.join(tmp, "another repo");
    fs.mkdirSync(other);
    assert.match(limit(config, "900"), new RegExp(`^Up to 900 acceptance cases run at once on this computer \\(it was ${half}\\), .*\\nSet on this computer\\. The default is ${half}, `));
    assert.match(run(config, [], other).stdout, /^Up to 900 acceptance cases run at once on this computer, /);
    assert.match(limit(config, "1"), /^Up to 1 acceptance case runs at once on this computer \(it was 900\), /);
    assert.match(limit(config, "default"), new RegExp(`^Up to ${cases(half)} at once .*\\nThat is the default, `));
    assert.match(limit(config, "default"), new RegExp(`^Up to ${cases(half)} at once .*\\nThat is the default, `));
  });
  test("anything that isn't a number from 1 to 999 is refused, and changes nothing", () => {
    const config = newComputer();
    limit(config, "7");
    for (const bad of [["0"], ["-1"], ["2.5"], ["six"], ["1000"], ["1e2"], [""], ["5", "6"]]) {
      const r = run(config, bad);
      assert.equal(r.status, 1, r.stdout);
      assert.match(r.stderr, /^Usage: /);
    }
    assert.match(limit(config), /^Up to 7 /);
  });
  test("a folder that can't be written to is said, without a stack trace", () => {
    const config = newComputer();
    fs.writeFileSync(config, "a file, not a folder");
    const r = run(config, ["5"]);
    assert.equal(r.status, 1, r.stdout);
    assert.match(r.stderr, /^Couldn't change the limit: .*\n$/);
  });
});
