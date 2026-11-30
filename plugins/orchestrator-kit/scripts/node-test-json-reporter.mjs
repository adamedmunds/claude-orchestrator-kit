// A reporter for Node's own test runner (node:test) that writes the same
// JSON report jest and vitest write, so the kit's tests-fail-before check
// (prove-tests) reads all three with one parser. Node has no JSON reporter of
// its own.
//
//   node --test --test-reporter=<file URL of this file> --test-reporter-destination=<report.json> <test files>
//
// The report (the jest shape, the parts prove-tests reads):
//   { success, numTotalTests, numPassedTests, numFailedTests, numPendingTests, numTodoTests,
//     testResults: [ { name: <test file, absolute>, status: "passed" | "failed", message,
//       assertionResults: [ { ancestorTitles, title, fullName, status, failureMessages, failureDetails } ] } ] }
// status is "passed", "failed", "pending" (skipped) or "todo". A suite
// (describe) or a test with subtests is an ancestor of its subtests, not a
// result of its own, unless it failed for a reason of its own (a hook, say).
//
// A file that fails before any of its tests run (it throws on import, or an
// export it imports is missing) is a failed testResults entry with no
// assertionResults, and its error output (stderr) as the message: what jest
// and vitest report for a file that couldn't load.
//
// Needs Node 18.17+ (the reporter API with file names in its events).

// The error a failed test event carries is node's own wrapper
// (ERR_TEST_FAILURE); what the test threw is its cause.
function thrown(error) {
  if (!error) return null;
  const cause = error.cause;
  if (cause && typeof cause === "object") return cause;
  if (cause !== undefined && cause !== null && String(cause) !== "undefined") return { message: String(cause) };
  return error;
}

function failureText(error) {
  const e = thrown(error);
  if (!e) return "failed";
  const stack = typeof e.stack === "string" && e.stack !== "undefined" ? e.stack : "";
  const message = typeof e.message === "string" ? e.message : "";
  if (stack && (!message || stack.includes(message.split("\n")[0]))) return stack;
  const head = e.name ? `${e.name}${e.code ? ` [${e.code}]` : ""}: ${message}` : message;
  return stack ? `${head}\n${stack}` : head || "failed";
}

// What the parser needs to tell an assertion from anything else: the
// error's name and code; where it failed (failureType: "hookFailed" when a
// beforeEach or the like failed, not the test's body); and, for an assertion
// about an error (assert.throws, assert.rejects), the name of the error it
// got (actualName: a TypeError there means the code isn't there).
function failureDetail(error) {
  const e = thrown(error);
  const detail = {};
  if (typeof error?.failureType === "string") detail.failureType = error.failureType;
  if (!e) return detail;
  for (const k of ["name", "code", "message"]) if (typeof e[k] === "string") detail[k] = e[k];
  if (e.actual && typeof e.actual === "object" && typeof e.actual.name === "string") detail.actualName = e.actual.name;
  return detail;
}

const slashes = (p) => String(p ?? "").replace(/\\/g, "/");

export default async function* jsonReporter(source) {
  // Per file: its results, stderr, and the children each nesting level has
  // collected so far. node:test reports a test after its subtests, so when a
  // test at nesting n arrives, everything collected at n+1 is its children.
  const files = new Map();
  const fileOf = (name) => {
    if (!files.has(name)) files.set(name, { name, fileError: null, levels: [] });
    return files.get(name);
  };
  // stderr names the file as it was given on the command line, and comes
  // before the file's own events: kept apart, matched up at the end.
  const stderr = new Map();
  let lastFile = null;

  for await (const event of source) {
    const data = event.data ?? {};
    if (event.type === "test:stderr" || event.type === "test:stdout") {
      if (event.type === "test:stderr" && data.file) {
        const key = slashes(data.file).replace(/^\.\//, "");
        stderr.set(key, (stderr.get(key) ?? "") + (data.message ?? ""));
      }
      continue;
    }
    if (event.type !== "test:pass" && event.type !== "test:fail") continue;

    const file = data.file ?? lastFile ?? "(unknown file)";
    lastFile = file;
    const f = fileOf(file);
    const n = data.nesting ?? 0;
    const children = f.levels[n + 1] ?? [];
    f.levels[n + 1] = [];
    const node = {
      name: data.name,
      passed: event.type === "test:pass",
      skip: data.skip !== undefined && data.skip !== false,
      todo: data.todo !== undefined && data.todo !== false,
      error: data.details?.error,
      children,
    };

    // The file itself failed (it couldn't load, or crashed outside a test):
    // node reports it as a failed top-level test named after the file.
    const isFileItself =
      n === 0 && !node.passed && !children.length && [slashes(file), slashes(file).split("/").pop()].some((p) => slashes(data.name) === p || slashes(file).endsWith(`/${slashes(data.name)}`));
    if (isFileItself) {
      if (node.error?.failureType !== "subtestsFailed") f.fileError = node.error ?? {};
      continue;
    }
    (f.levels[n] ??= []).push(node);
  }

  const results = [];
  for (const f of files.values()) {
    const assertionResults = [];
    const walk = (node, ancestors) => {
      if (node.children.length) {
        for (const c of node.children) walk(c, [...ancestors, node.name]);
        // A parent that failed for a reason of its own (not just because a
        // subtest failed) is a result too.
        const own = node.error?.failureType;
        if (node.passed || own === "subtestsFailed" || own === "cancelledByParent") return;
      }
      const status = node.todo ? "todo" : node.skip ? "pending" : node.passed ? "passed" : "failed";
      assertionResults.push({
        ancestorTitles: ancestors,
        title: node.name,
        fullName: [...ancestors, node.name].join(" "),
        status,
        failureMessages: status === "failed" ? [failureText(node.error)] : [],
        failureDetails: status === "failed" ? [failureDetail(node.error)] : [],
      });
    };
    for (const node of f.levels[0] ?? []) walk(node, []);
    const failed = !!f.fileError || assertionResults.some((a) => a.status === "failed");
    let message = "";
    const name = slashes(f.name);
    const errText = [...stderr].filter(([k]) => name === k || name.endsWith(`/${k}`)).map(([, v]) => v).join("").trim();
    if (f.fileError) message = errText || failureText(f.fileError);
    results.push({ name: f.name, status: failed ? "failed" : "passed", message, assertionResults });
  }

  const all = results.flatMap((r) => r.assertionResults);
  const count = (s) => all.filter((a) => a.status === s).length;
  const report = {
    success: !results.some((r) => r.status === "failed"),
    numTotalTests: all.length,
    numPassedTests: count("passed"),
    numFailedTests: count("failed"),
    numPendingTests: count("pending"),
    numTodoTests: count("todo"),
    testResults: results,
  };
  yield `${JSON.stringify(report, null, 2)}\n`;
}
