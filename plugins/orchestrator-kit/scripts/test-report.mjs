// Reading a test run's JSON report, and sorting a test by how it did on the
// base (the tests-fail-before check, prove-tests). One parser for the report
// shape jest and vitest both write, which the kit's node:test reporter
// (node-test-json-reporter.mjs) writes too:
//
//   jest:   jest <file> --json --outputFile=<report>
//   vitest: vitest run <file> --reporter=json --outputFile=<report>
//
//   { testResults: [ { name, status, message,
//       assertionResults: [ { ancestorTitles, title, fullName, status, failureMessages, failureDetails? } ] } ] }
//
// (jest documents it as its `--json` output, the AggregatedResult type in
// @jest/test-result; vitest's json reporter writes the same shape "for
// compatibility with jest".)
//
//   isTestFile(path)              -> whether a repo-relative path is a unit or integration test file
//   isTestSupportFile(path)       -> whether it is in a test folder (fixtures, helpers too)
//   readReport(text)              -> [{ name, status, message, tests: [{ titlePath, status, messages, details }] }]
//   resultsForFile(report, rel)   -> the report's entry for one test file, or null
//   baseBucket(test, fileEntry)   -> { bucket, excerpt }: failed-on-base, could-not-run-on-base or passed-on-base
//   isAssertionFailure(test)      -> whether a failed test failed on an assertion
//   failedBeforeItsCheck(test)    -> whether it failed in a hook, or on code that isn't there
//   excerptOf(text)               -> the line or two of an error that say what went wrong
//
// Every rule that decides a bucket is in this file.

export class ReportError extends Error {}

const EXTENSIONS = ["js", "mjs", "cjs", "ts", "mts", "cts", "jsx", "tsx"];
const TEST_NAME = new RegExp(`\\.(test|spec)\\.(${EXTENSIONS.join("|")})$`);
const HAS_EXTENSION = new RegExp(`\\.(${EXTENSIONS.join("|")})$`);
const TEST_FOLDERS = ["test", "tests", "__tests__"];

// Whether a repo-relative path is a unit or integration test file: a
// *.test.* or *.spec.* file, or a file in a test/, tests/ or __tests__/
// folder, with a JS or TS extension; never one in the repo's own acceptance/
// folder (the acceptance library; a nested folder of that name is like any
// other) or in node_modules/.
export function isTestFile(file) {
  const parts = file.split("/");
  if (parts[0] === "acceptance" || parts.includes("node_modules")) return false;
  if (!HAS_EXTENSION.test(file)) return false;
  return TEST_NAME.test(parts.at(-1)) || parts.slice(0, -1).some((p) => TEST_FOLDERS.includes(p));
}

// Whether a repo-relative path is in a test/, tests/ or __tests__/ folder,
// whatever its extension (fixtures and helpers too), outside the repo's own
// acceptance/ folder and node_modules/. The base run gets the branch's versions of these.
export function isTestSupportFile(file) {
  const parts = file.split("/");
  if (parts[0] === "acceptance" || parts.includes("node_modules")) return false;
  return parts.slice(0, -1).some((p) => TEST_FOLDERS.includes(p));
}

const isObj = (v) => !!v && typeof v === "object" && !Array.isArray(v);
const slashes = (p) => String(p ?? "").replace(/\\/g, "/");
// Colour codes jest and vitest put in their messages.
// eslint-disable-next-line no-control-regex
const stripAnsi = (s) => String(s ?? "").replace(/\u001b\[[0-9;]*m/g, "");

// The report's files and their tests. Throws ReportError when it isn't JSON
// of the jest shape.
export function readReport(text) {
  let data;
  try {
    data = JSON.parse(String(text).replace(/^﻿/, ""));
  } catch (e) {
    throw new ReportError(`the report isn't JSON: ${e.message}`);
  }
  if (!isObj(data) || !Array.isArray(data.testResults)) throw new ReportError("the report has no testResults list (is it jest's --json or vitest's json reporter?)");
  return data.testResults.map((file, i) => {
    if (!isObj(file)) throw new ReportError(`testResults[${i}] isn't an object`);
    const tests = Array.isArray(file.assertionResults) ? file.assertionResults : [];
    return {
      name: typeof file.name === "string" ? file.name : "",
      status: String(file.status ?? ""),
      message: typeof file.message === "string" ? file.message : typeof file.failureMessage === "string" ? file.failureMessage : "",
      tests: tests.map((t, j) => {
        if (!isObj(t) || typeof t.title !== "string") throw new ReportError(`testResults[${i}].assertionResults[${j}] has no title`);
        const ancestors = Array.isArray(t.ancestorTitles) ? t.ancestorTitles.map(String) : [];
        return {
          titlePath: [...ancestors, t.title],
          status: String(t.status ?? ""),
          messages: Array.isArray(t.failureMessages) ? t.failureMessages.map(String) : [],
          details: Array.isArray(t.failureDetails) ? t.failureDetails : [],
        };
      }),
    };
  });
}

// The entry for test file `rel` (repo-relative) in a report of a run of
// that one file: the entry whose path ends with it. Never another file's,
// even when it is the only entry (a runner that ran the wrong file).
export function resultsForFile(report, rel) {
  const want = slashes(rel).replace(/^\.\//, "");
  const match = report.filter((f) => {
    const name = slashes(f.name);
    return name === want || name.endsWith(`/${want}`);
  });
  if (match.length) return { ...match[0], tests: match.flatMap((f) => f.tests), status: match.some((f) => f.status === "failed") ? "failed" : match[0].status };
  return null;
}

// The part of an error message before its stack trace, without colour codes.
function head(message) {
  const lines = stripAnsi(message).split(/\r?\n/);
  const stack = lines.findIndex((l) => /^\s*at\s/.test(l));
  return stack === -1 ? lines : lines.slice(0, stack);
}
// Lines that say nothing about what went wrong: blanks, the ^^^ under a
// source line, node's version line, jest's "Test suite failed to run"
// heading, and the legend above a diff ("+ actual - expected").
const meaningful = (l) =>
  l.trim() &&
  !/^\s*\^+\s*$/.test(l) &&
  !/^Node\.js v\d/.test(l.trim()) &&
  !/^\s*●\s*Test suite failed to run\s*$/.test(l) &&
  !/^\s*[-+] (actual|expected)\s+[-+] (actual|expected)\s*$/i.test(l) &&
  !/^\s*- Expected\s+(-\s*\d+\s+)?\+ Received/.test(l);

// The errors that mean the code under test isn't there (or broke) rather
// than that it gave the wrong answer, and what their messages say.
const CODE_ERRORS = ["TypeError", "ReferenceError", "SyntaxError"];
const CODE_ERROR_NAME = /\b(TypeError|ReferenceError|SyntaxError)\b/;
const CODE_ERROR_TEXT = /is not a function|is not a constructor|is not defined|Cannot read propert|Cannot set propert|is not iterable|Cannot destructure|Cannot find module|does not provide an export named/;

// Whether a failure happened before the test's own check could say
// anything about the change:
//   - in a hook (beforeEach and the like), not the test's body: node:test
//     says so (failureType hookFailed);
//   - an assertion about an error (assert.throws / rejects, jest's or
//     vitest's toThrow) whose error was a TypeError, ReferenceError or
//     SyntaxError: the code the test calls isn't there. Found from the kit
//     reporter's actualName, node's "Input: 'TypeError: …'" and
//     'Received "TypeError"', jest's "Received constructor: TypeError" and
//     "Received message: … is not a function", vitest's "but got '… is not
//     a function'";
//   - any assertion whose message (before its stack trace) says what a
//     missing piece of code says: "… is not a function", "… is not defined",
//     "Cannot read properties of undefined", "Cannot find module", "does not
//     provide an export named" and the like. That catches the try/catch
//     form too (assert.match(e.message, /Insufficient/) given "… is not a
//     function"). It errs toward "proves less", the safe side.
export function failedBeforeItsCheck(test) {
  for (const d of test.details ?? []) {
    if (!isObj(d)) continue;
    if (d.failureType === "hookFailed" || d.failureType === "hookFailure") return true;
    if (CODE_ERRORS.includes(d.actualName)) return true;
  }
  for (const m of test.messages ?? []) {
    const text = head(m).join("\n");
    if (CODE_ERROR_TEXT.test(text)) return true;
    if (/Input:\s*['"`]?(TypeError|ReferenceError|SyntaxError)\b/.test(text)) return true;
    if (/^\s*Received constructor:\s*(TypeError|ReferenceError|SyntaxError)\b/m.test(text)) return true;
    const got = /\bbut got (.*)$/m.exec(text);
    if (got && CODE_ERROR_NAME.test(got[1])) return true;
  }
  return false;
}

// Whether a failed test failed on an assertion (the check ran and the
// answer was wrong) rather than on any other error (the code it tests isn't
// there, an import failed, a TypeError, a hook failed):
//   - not when it failed before its check (failedBeforeItsCheck);
//   - jest's failureDetails carry a matcherResult for an expect() failure;
//   - where the report names the error (the kit's node:test reporter, and
//     jest for node's assert), it is one when that is an AssertionError /
//     ERR_ASSERTION, and nothing else is;
//   - otherwise from the message: before its stack trace it names
//     AssertionError or ERR_ASSERTION, or its first line is an expect()
//     failure: jest's "expect(received)…", vitest's (chai's) "expected … to …".
export function isAssertionFailure(test) {
  if (failedBeforeItsCheck(test)) return false;
  const details = (test.details ?? []).filter(isObj);
  if (details.some((d) => isObj(d.matcherResult))) return true;
  const named = details.filter((d) => typeof d.name === "string" || typeof d.code === "string");
  if (named.length) return named.some((d) => d.name === "AssertionError" || d.code === "ERR_ASSERTION");
  for (const m of test.messages ?? []) {
    const lines = head(m).filter(meaningful);
    if (lines.some((l) => /\bAssertionError\b|\bERR_ASSERTION\b/.test(l))) return true;
    const first = (lines[0] ?? "").trim();
    if (/^(Error:\s*)?expect(\.\w+)?\(/.test(first) || /^expected\s.+\sto\s/i.test(first)) return true;
  }
  return false;
}

// The line or two of an error that say what went wrong: from the first line
// naming an error (SyntaxError: …, Cannot find module …), or the first line
// with something on it, up to the stack trace; at most three lines.
export function excerptOf(text) {
  const lines = head(text).filter(meaningful).map((l) => l.trim());
  const start = lines.findIndex((l) => /\b\w*(Error|Exception)\b[^:]*:|Cannot find module|does not provide an export/.test(l));
  return lines
    .slice(start === -1 ? 0 : start, (start === -1 ? 0 : start) + 3)
    .map((l) => (l.length > 200 ? `${l.slice(0, 197)}...` : l))
    .join("\n");
}

// Which bucket a test lands in from how it did on the base. `test` is its
// entry in the base report (null when it isn't there), `fileEntry` its
// file's entry (null when the file isn't in the report at all).
//   passed                         -> passed-on-base
//   failed on an assertion         -> failed-on-base
//   failed on anything else        -> could-not-run-on-base
//   missing, skipped, or its file didn't load -> could-not-run-on-base
export function baseBucket(test, fileEntry) {
  if (!test) {
    const why = fileEntry?.message ? excerptOf(fileEntry.message) : "";
    return {
      bucket: "could-not-run-on-base",
      excerpt: why || (fileEntry ? "the test wasn't in the base run's report" : "the test file wasn't in the base run's report"),
    };
  }
  if (test.status === "passed") return { bucket: "passed-on-base", excerpt: "" };
  if (test.status === "failed") {
    const excerpt = excerptOf(test.messages.join("\n")) || "failed, with no message";
    return { bucket: isAssertionFailure(test) ? "failed-on-base" : "could-not-run-on-base", excerpt };
  }
  return { bucket: "could-not-run-on-base", excerpt: `the test was ${test.status || "not run"} on the base` };
}
