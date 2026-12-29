// node --test tests/
// What Playwright gets of NODE_OPTIONS when the kit starts it
// (scripts/playwright-env.mjs). That the commands use it is tested in
// reverify.test.mjs, reverify-library.test.mjs and doctor.test.mjs.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { describe, test } from "node:test";
import { pathToFileURL } from "node:url";
import { playwrightEnv } from "../plugins/orchestrator-kit/scripts/playwright-env.mjs";
import { script } from "./setup-helpers.mjs";

const optionsFor = (NODE_OPTIONS) => playwrightEnv({ PATH: "p", NODE_OPTIONS }).NODE_OPTIONS;

describe("a TypeScript loader is left out", () => {
  for (const options of [
    "--import=tsx",
    "--import tsx",
    "--import=tsx/esm",
    "--require tsx/cjs",
    "-r ts-node/register",
    "--require=ts-node/register/transpile-only",
    "--loader ts-node/esm/transpile-only",
    "--loader=ts-node/esm",
    "--experimental-loader tsx",
    "--experimental_loader=ts-node/esm",
    "--import @swc-node/register/esm-register",
    "-r @swc-node/register",
    "-r esbuild-register",
    '--import="tsx"',
    '"--import=tsx"',
    '--import "tsx"',
    "--require ./node_modules/tsx/dist/preflight.cjs",
    "--import=file:///C:/repo/node_modules/tsx/dist/loader.mjs",
    "--import file:///repo/node_modules/%40swc-node/register/esm/esm-register.mjs",
    '--require "C:\\\\my repo\\\\node_modules\\\\tsx\\\\dist\\\\preflight.cjs"',
    "--import=/repo/node_modules/.pnpm/tsx@4.23.15/node_modules/tsx/dist/loader.mjs",
    "-r ts-node/register --import=tsx",
  ])
    test(options, () => assert.deepEqual(playwrightEnv({ PATH: "p", NODE_OPTIONS: options }), { PATH: "p" }));
});

describe("everything else stays as written", () => {
  for (const options of [
    "",
    "--max-old-space-size=4096",
    "--require dotenv/config",
    "--import ./own.mjs",
    "--import=./tsx/own.mjs",
    "-r tsx-extras",
    "--conditions tsx",
    "--require ./node_modules/tsx/node_modules/dotenv/config.js",
    '--require "./my own.cjs"  --no-warnings',
  ])
    test(JSON.stringify(options), () => assert.equal(optionsFor(options), options));
  test("no NODE_OPTIONS: none is added", () => assert.deepEqual(playwrightEnv({ PATH: "p" }), { PATH: "p" }));
  test("beside a loader, before and after it, quotes included", () => {
    assert.equal(optionsFor("--max-old-space-size=4096 --import=tsx --require dotenv/config"), "--max-old-space-size=4096 --require dotenv/config");
    assert.equal(optionsFor('--import tsx --require "./my own.cjs" -r ts-node/register --import ./own.mjs'), '--require "./my own.cjs" --import ./own.mjs');
  });
});

test("stderr says what was left out, once however many times Playwright is started, and nothing when nothing was", () => {
  const twice = (options) =>
    spawnSync(
      process.execPath,
      ["--input-type=module", "-e", `import { playwrightEnv } from ${JSON.stringify(pathToFileURL(script("playwright-env.mjs")).href)}; for (const n of [1, 2]) playwrightEnv({ NODE_OPTIONS: ${JSON.stringify(options)} });`],
      { encoding: "utf8" },
    ).stderr;
  assert.equal(twice("--no-warnings --import tsx"), "Playwright runs without --import tsx from NODE_OPTIONS: it compiles TypeScript itself.\n");
  assert.equal(twice("--no-warnings"), "");
});
