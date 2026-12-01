// Reading acceptance specs (Playwright test files) well enough to compare
// two versions of one: its tests, their steps and their assertions. Used by
// changed-cases.
//
//   parseSpec(text)                   -> { tests, outside } (throws SpecError when it can't)
//   compareSpecs(oldText, newText)    -> { flagged: [...], maintenance: [...] } for one file
//
// Not a JavaScript parser: a small tokenizer that knows strings (' " and
// template literals), comments, regular expressions and bracket nesting,
// which is enough to find
//   - tests: test("title", …), test.skip / .fixme / .fail / .only / .slow("title", …),
//     inside any number of test.describe("title", …) blocks;
//   - steps: ac(page, "label", …) and test.step("label", …);
//   - assertion statements: every statement with an expect(, expect.soft( or
//     expect.poll( call in it (a multi-line one is one statement). An
//     expect( inside a string or a comment is not a call;
//   - every other statement, each on its own: a statement's { } blocks (a
//     function body, with or without a TypeScript return type, an if's or a
//     try's) hold statements of their own.
// Statements are compared with whitespace, comments, quote style and
// trailing commas ignored.
//
// What is flagged (a change to agreed behaviour; each needs a reason):
//   step-renamed       a step's label changed, at the same position with the same body
//   assertion-changed  an assertion statement changed or went (the locator inside an
//                      expect() included: it is part of what is checked), a test
//                      became skipped, fixme or expected to fail, or any other
//                      statement changed that isn't one of the safe shapes below
//   step-removed       a step went
//   case-removed       a test went
//   case-renamed       a test's title changed, with the same steps (or the same body)
// Maintenance (one entry per test, or one for the code outside the tests) is
// only a change to a statement the code can see is harmless as a whole (a
// safe shape, on both sides of the change); anything it can't read is
// flagged. Every argument and const value must itself be harmless: a
// literal, an object or array of literals, a plain name, or a locator chain
// (getBy…/locator/filter/nth/first/last…) with harmless arguments. Any other
// call (page.evaluate, waitForFunction, expect.extend, route, request.*, a
// helper) is not. The safe shapes:
//   - navigation: page.goto("/a/path" or a name), reload(), goBack(), goForward();
//   - an action on a locator: <locator>.click/dblclick/fill/press/type/check/
//     uncheck/selectOption/hover/focus/setInputFiles(…), page.keyboard.* and
//     page.mouse.*, without { trial } or { force };
//   - a wait for the page: waitFor, waitForURL, waitForLoadState,
//     waitForSelector, waitForResponse, waitForRequest (not waitForFunction
//     or waitForTimeout);
//   - const x = <locator chain> when x is only used by actions and waits (not
//     by an assertion, another const, or any other call), in its test, or in
//     the file for one outside the tests;
//   - a step's own call: await ac(page, "<label>", async () => { … }) or
//     await test.step("<label>", async () => { … }), awaited;
//   - a bare `return` that ends its function (see below);
//   - outside the tests only: an import from @playwright/test or the kit's
//     _kit/ helper, a test.describe(…) block (serial or parallel at most),
//     and a const of a harmless value nothing in the file uses (a template
//     literal's ${} counts as a use).
// Everything else that changed is flagged: an if or try around assertions, a
// return with a value, a skip, a loop's data, a test's options or fixtures, a
// hook.
// An added test, step or assertion is not flagged (it is new agreed
// behaviour, covered by the ticket's checklist), unless the new test is
// switched off or switches checks off: test.skip / fixme / fail,
// testInfo.skip and the like, test.info().skip, or a return that can skip a
// check. A statement that switches checks off now and didn't before (or the
// other way round, or in another function) is a changed statement, even
// with its text unchanged.
// When a return can skip a check (returnSkips):
//   - a return that ends its function never does: it is the statement
//     itself, the last one directly in a function's body (a test's, a
//     step's, a helper's, a method's);
//   - a return in a finally or catch block always does: it throws away the
//     failure of a check in the try;
//   - any other return (more statements after it in its function, or a
//     conditional one: if (…) return;, a return in an if's, a loop's or a
//     switch's block) does whenever anything follows it but a bare
//     `return;` that ends the function or a locator const. What it can
//     skip: the statements after it in its function and, inside a loop, the
//     whole loop. An expect, a step, any call, a wait or an action (often
//     the real check), a throw, a returned value (the caller may check it)
//     all count;
//   - a break or continue does the same within its loop; a break that
//     leaves a switch skips nothing;
//   - a return inside an assertion's own callback (expect(async () => …)
//     .toPass(), expect.poll(…)) switches that assertion off;
//   - a return, break or continue outside any function, or where the parser
//     can't see what it is in (an object literal, a labelled block or break,
//     a loop without braces, a return type it can't read), always does.
// A function body is recognised only when it clearly is one: after =>, after
// function [name] (…), or a method's head (a name, or a computed [name],
// with type parameters and a return type) in a class body or an object
// literal; a { on the line after a call is a bare block, as in JavaScript.
// A line break after return ends it, whatever the next line starts with. One
// rule for a new file, a new test and a changed one. When unsure, it flags.

export class SpecError extends Error {}

// --- tokens ------------------------------------------------------------------
const PUNCTUATORS = [
  ">>>=", "...", "===", "!==", "**=", "<<=", ">>=", ">>>", "&&=", "||=", "??=",
  "=>", "==", "!=", "<=", ">=", "&&", "||", "??", "?.", "++", "--", "+=", "-=", "*=", "/=", "%=", "&=", "|=", "^=", "**", "<<", ">>",
  "{", "}", "(", ")", "[", "]", ";", ",", "<", ">", "+", "-", "*", "/", "%", "&", "|", "^", "!", "~", "?", ":", "=", ".", "@", "#",
];
// After these a `/` starts a regular expression, not a division.
const BEFORE_REGEX = new Set(["return", "typeof", "instanceof", "in", "of", "new", "delete", "void", "throw", "case", "do", "else", "yield", "await"]);
const ID_START = /[\p{ID_Start}$_]/u;
const ID_PART = /[\p{ID_Continue}$‌‍]/u;

function cook(body) {
  return body.replace(/\\(u\{[0-9a-fA-F]+\}|u[0-9a-fA-F]{4}|x[0-9a-fA-F]{2}|\r\n|[\s\S])/g, (_, e) => {
    if (e[0] === "u" && e[1] === "{") return String.fromCodePoint(parseInt(e.slice(2, -1), 16));
    if (e[0] === "u" || e[0] === "x") return String.fromCharCode(parseInt(e.slice(1), 16));
    return { n: "\n", t: "\t", r: "\r", b: "\b", f: "\f", v: "\v", 0: "\0", "\n": "", "\r\n": "" }[e] ?? e;
  });
}

// The tokens of `text`: { type: "id" | "num" | "str" | "tpl" | "regex" | "punct",
// raw, value (a string's text), start, end, line, nl (a line break before it) }.
export function tokenize(text) {
  const tokens = [];
  let i = 0;
  let line = 1;
  let nl = false;
  const fail = (msg) => {
    throw new SpecError(`${msg} on line ${line}`);
  };
  const lineAt = (from, to) => {
    for (let k = from; k < to; k++) if (text[k] === "\n") line++;
  };
  const prevAllowsRegex = () => {
    const p = tokens.at(-1);
    if (!p) return true;
    if (p.type === "punct") return ![")", "]", "}"].includes(p.raw);
    if (p.type === "id") return BEFORE_REGEX.has(p.raw);
    return false;
  };
  // The end of the template literal starting at `start` (a backtick), and
  // whether it has ${} parts.
  const templateEnd = (start) => {
    let k = start + 1;
    let expr = false;
    while (k < text.length) {
      const c = text[k];
      if (c === "\\") k += 2;
      else if (c === "`") return { end: k + 1, expr };
      else if (c === "$" && text[k + 1] === "{") {
        expr = true;
        k = skipExpression(k + 2);
      } else k++;
    }
    return fail("a template literal isn't closed");
  };
  // From just inside a ${, the index just after its closing }.
  const skipExpression = (k) => {
    let depth = 0;
    while (k < text.length) {
      const c = text[k];
      if (c === "'" || c === '"') k = stringEnd(k);
      else if (c === "`") k = templateEnd(k).end;
      else if (c === "/" && text[k + 1] === "/") k = text.indexOf("\n", k) === -1 ? text.length : text.indexOf("\n", k);
      else if (c === "/" && text[k + 1] === "*") {
        const e = text.indexOf("*/", k + 2);
        if (e === -1) fail("a comment isn't closed");
        k = e + 2;
      } else if (c === "{") {
        depth++;
        k++;
      } else if (c === "}") {
        if (depth === 0) return k + 1;
        depth--;
        k++;
      } else k++;
    }
    return fail("a ${ in a template literal isn't closed");
  };
  const stringEnd = (start) => {
    const q = text[start];
    let k = start + 1;
    while (k < text.length) {
      const c = text[k];
      if (c === "\\") k += text[k + 1] === "\r" && text[k + 2] === "\n" ? 3 : 2;
      else if (c === q) return k + 1;
      else if (c === "\n" || c === "\r") break;
      else k++;
    }
    return fail("a string isn't closed");
  };

  while (i < text.length) {
    const c = text[i];
    if (c === "\n") {
      line++;
      nl = true;
      i++;
      continue;
    }
    if (/\s/.test(c)) {
      i++;
      continue;
    }
    if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      continue;
    }
    if (c === "/" && text[i + 1] === "*") {
      const e = text.indexOf("*/", i + 2);
      if (e === -1) fail("a comment isn't closed");
      const before = line;
      lineAt(i, e);
      if (line !== before) nl = true;
      i = e + 2;
      continue;
    }
    const start = i;
    const startLine = line;
    let tok;
    if (c === "'" || c === '"') {
      i = stringEnd(i);
      tok = { type: "str", value: cook(text.slice(start + 1, i - 1)) };
      lineAt(start, i);
    } else if (c === "`") {
      const { end, expr } = templateEnd(i);
      i = end;
      tok = { type: "tpl", value: expr ? null : cook(text.slice(start + 1, i - 1)) };
      lineAt(start, i);
    } else if (/[0-9]/.test(c) || (c === "." && /[0-9]/.test(text[i + 1] ?? ""))) {
      const m = /^(?:0[xXbBoO][0-9a-fA-F_]+n?|[0-9][0-9_]*(?:\.[0-9_]*)?(?:[eE][+-]?[0-9]+)?n?|\.[0-9][0-9_]*(?:[eE][+-]?[0-9]+)?)/.exec(text.slice(i));
      i += m[0].length;
      tok = { type: "num" };
    } else if (ID_START.test(c) || c === "\\") {
      i++;
      while (i < text.length && ID_PART.test(text[i])) i++;
      tok = { type: "id" };
    } else if (c === "/" && prevAllowsRegex()) {
      let k = i + 1;
      let inClass = false;
      for (;;) {
        const d = text[k];
        if (d === undefined || d === "\n") fail("a regular expression isn't closed");
        if (d === "\\") k += 2;
        else if (d === "[") (inClass = true), k++;
        else if (d === "]") (inClass = false), k++;
        else if (d === "/" && !inClass) break;
        else k++;
      }
      i = k + 1;
      while (i < text.length && /[a-z]/i.test(text[i])) i++;
      tok = { type: "regex" };
    } else {
      const p = PUNCTUATORS.find((x) => text.startsWith(x, i)) ?? c;
      i += p.length;
      tok = { type: "punct" };
    }
    tokens.push({ ...tok, raw: text.slice(start, i), start, end: i, line: startLine, nl });
    nl = false;
  }
  return tokens;
}

// --- structure ---------------------------------------------------------------
const OPEN = { "(": ")", "[": "]", "{": "}" };
const isP = (t, raw) => t?.type === "punct" && t.raw === raw;
const isOpen = (t) => t?.type === "punct" && Object.hasOwn(OPEN, t.raw);

// For each opening bracket, the index of its closing one (and back).
function matchBrackets(tokens) {
  const match = new Array(tokens.length).fill(-1);
  const stack = [];
  tokens.forEach((t, i) => {
    if (t.type !== "punct") return;
    if (Object.hasOwn(OPEN, t.raw)) stack.push(i);
    else if (t.raw === ")" || t.raw === "]" || t.raw === "}") {
      const o = stack.pop();
      if (o === undefined || OPEN[tokens[o].raw] !== t.raw) throw new SpecError(`a "${t.raw}" doesn't match an opening bracket on line ${t.line}`);
      match[o] = i;
      match[i] = o;
    }
  });
  if (stack.length) throw new SpecError(`a "${tokens[stack.at(-1)].raw}" on line ${tokens[stack.at(-1)].line} is never closed`);
  return match;
}

// Whether a line break between `prev` and `next` ends a statement (automatic
// semicolon insertion, roughly): not when either side can't end or start one.
// A line break after return, break or continue always ends the statement,
// whatever the next line starts with: what follows doesn't belong to it
// (after a return, it doesn't run).
const CONTINUES_AFTER = new Set(["new", "typeof", "void", "delete", "await", "in", "of", "instanceof", "const", "let", "var", "extends", "yield", "throw", "case", "export", "import"]);
const ENDS_AT_LINE_BREAK = new Set(["return", "break", "continue"]);
function lineBreakEnds(prev, next) {
  if (prev.type === "id" && ENDS_AT_LINE_BREAK.has(prev.raw)) return true;
  if (next.type === "punct" && !["!", "~", "++", "--", "@", "#"].includes(next.raw)) return false;
  if (next.type === "tpl") return false;
  if (next.type === "id" && ["in", "of", "instanceof"].includes(next.raw)) return false;
  if (prev.type === "punct" && ![")", "]", "}", "++", "--"].includes(prev.raw)) return false;
  if (prev.type === "id" && CONTINUES_AFTER.has(prev.raw)) return false;
  return true;
}

// The ) before a TypeScript return type that ends just before the { at i
// (`function f(page: Page): Promise<number> {`), or -1. A type here is
// names, literals and . < > [ ] | & , between the `):` and the {.
const TYPE_PUNCT = new Set([".", "<", ">", ">>", ">>>", "[", "]", "|", "&", ","]);
function returnTypeParen(tokens, i) {
  let k = i - 1;
  while (k >= 0) {
    const t = tokens[k];
    if (isP(t, ":")) return k < i - 1 && isP(tokens[k - 1], ")") ? k - 1 : -1;
    if (!["id", "str", "num"].includes(t.type) && !(t.type === "punct" && TYPE_PUNCT.has(t.raw))) return -1;
    k--;
  }
  return -1;
}

// Whether the { at i opens a block of statements (a function body, an if's,
// a try's, a bare block) rather than an object literal or a destructuring
// pattern, which are part of the statement they're in.
const BLOCK_AFTER_WORD = new Set(["else", "try", "finally", "do", "catch"]);
function isBlockBrace(tokens, i) {
  if (!isP(tokens[i], "{")) return false;
  const p = tokens[i - 1];
  if (!p) return true;
  if (p.type === "punct" && ["=>", ")", ";", "{", "}"].includes(p.raw)) return true;
  if (p.type === "id" && BLOCK_AFTER_WORD.has(p.raw)) return true;
  return returnTypeParen(tokens, i) !== -1;
}

// The innermost bracket around token k (its index), or -1.
function enclosing(tokens, match, k) {
  for (let j = k - 1; j >= 0; j--) {
    const t = tokens[j];
    if (t.type !== "punct") continue;
    if (t.raw === ")" || t.raw === "]" || t.raw === "}") j = match[j];
    else if (isOpen(t)) return j;
  }
  return -1;
}

// Whether the block { at i is a function's body, only when it clearly is
// one: after =>, after `function [*] [name] (…)`, or after a method's head
// (`name(…) {`, `get name(): T {`, `*name() {`) directly in a class body or
// an object literal. Not an if's, a loop's or a catch's block, and not a
// bare block after a call on the line before (`page.goto("/")` then `{`):
// a ( after a `.`, or after a name in a block of statements, is a call.
const CONTROL_WORDS = new Set(["if", "for", "while", "switch", "catch", "with", "await"]);
const GENERIC_TOKENS = new Set([",", ".", "[", "]", "{", "}", ";", "|", "&", "=", "?", ":"]);
function isFunctionBody(tokens, match, i) {
  if (isP(tokens[i - 1], "=>")) return true;
  const close = isP(tokens[i - 1], ")") ? i - 1 : returnTypeParen(tokens, i);
  if (close === -1) return false;
  let k = match[close] - 1; // the token before the parameter list's (
  if ([">", ">>", ">>>"].includes(tokens[k]?.raw) && tokens[k].type === "punct") {
    // Type parameters, f<T, U extends X>(…): back to their <.
    let depth = 0;
    for (; k >= 0; k--) {
      const t = tokens[k];
      if (t.type === "punct" && [">", ">>", ">>>"].includes(t.raw)) depth += t.raw.length;
      else if (isP(t, "<")) {
        if (--depth === 0) break;
      } else if (!(["id", "str", "num"].includes(t.type) || (t.type === "punct" && GENERIC_TOKENS.has(t.raw)))) return false;
    }
    if (k < 0) return false;
    k--;
  }
  // A computed method name, ["name"]() or [Symbol.x](): judged from its [.
  if (isP(tokens[k], "]")) {
    const around = enclosing(tokens, match, match[k]);
    return around !== -1 && isP(tokens[around], "{") && !isBlockBrace(tokens, around);
  }
  const t = tokens[k];
  if (isP(t, "*")) return tokens[k - 1]?.raw === "function"; // function* (…)
  if (t?.type !== "id" || CONTROL_WORDS.has(t.raw)) return false;
  if (t.raw === "function") return true; // function (…)
  const p = isP(tokens[k - 1], "*") ? k - 2 : k - 1;
  if (tokens[p]?.raw === "function" && tokens[p].type === "id") return true; // function [*] name(…)
  // A method: its name directly inside a { that isn't a block of statements.
  // A call (page.goto(…), f(…)) is in a block, or inside ( or [.
  const around = enclosing(tokens, match, k);
  return around !== -1 && isP(tokens[around], "{") && !isBlockBrace(tokens, around);
}

// Every statement, at every block level: { from, to (exclusive, without its
// `;`), semi, block (the index of the { of the block it is in, -1 at the top
// level), last (whether it is its block's last statement) }. A statement's
// nested blocks hold statements of their own. Also parentOf: each block's {
// -> the { of the block it is in (-1 at the top level).
function statements(tokens, match) {
  const all = [];
  const parentOf = new Map();
  const block = (a, b, open) => {
    const mine = [];
    let start = a;
    let i = a;
    while (i < b) {
      const t = tokens[i];
      if (i > start && t.nl && lineBreakEnds(tokens[i - 1], t)) {
        mine.push({ from: start, to: i, semi: false, block: open, last: false });
        start = i;
      }
      if (isP(t, ";")) {
        if (i > start) mine.push({ from: start, to: i, semi: true, block: open, last: false });
        start = i + 1;
        i++;
        continue;
      }
      i = isOpen(t) ? match[i] + 1 : i + 1;
    }
    if (b > start) mine.push({ from: start, to: b, semi: false, block: open, last: false });
    if (mine.length) mine.at(-1).last = true;
    all.push(...mine);
    for (const s of mine)
      for (let k = s.from; k < s.to; k++)
        if (isBlockBrace(tokens, k)) {
          parentOf.set(k, open);
          block(k + 1, match[k], k);
          k = match[k];
        }
  };
  block(0, tokens.length, -1);
  return { list: all.sort((x, y) => x.from - y.from), parentOf };
}

// The call starting at token i: an identifier (not after a dot) followed by
// .names and an opening parenthesis. { chain: "test.describe.skip", open }.
function callAt(tokens, i) {
  const t = tokens[i];
  if (t?.type !== "id" || isP(tokens[i - 1], ".") || isP(tokens[i - 1], "?.")) return null;
  const names = [t.raw];
  let k = i + 1;
  while (isP(tokens[k], ".") && tokens[k + 1]?.type === "id") {
    names.push(tokens[k + 1].raw);
    k += 2;
  }
  return isP(tokens[k], "(") ? { chain: names.join("."), open: k } : null;
}

// The arguments of the call whose `(` is at `open`: [from, to) ranges.
function argsOf(tokens, match, open) {
  const close = match[open];
  const args = [];
  let start = open + 1;
  for (let i = open + 1; i < close; i++) {
    if (isOpen(tokens[i])) i = match[i];
    else if (isP(tokens[i], ",")) {
      args.push([start, i]);
      start = i + 1;
    }
  }
  if (close > start) args.push([start, close]);
  return args;
}

// A string-literal argument's text, or null when the argument is anything else.
const literal = (tokens, [a, b]) => (b - a === 1 && (tokens[a].type === "str" || (tokens[a].type === "tpl" && tokens[a].value !== null)) ? tokens[a].value : null);
// A title: a string literal's text, or a template literal with ${} parts as
// written (a test made in a loop).
const titleOf = (tokens, [a, b]) => literal(tokens, [a, b]) ?? (b - a === 1 && tokens[a].type === "tpl" ? tokens[a].raw : null);

// How a token reads when comparing: strings by their text (quote style
// ignored), the rest as written.
const norm = (t) => (t.type === "str" || (t.type === "tpl" && t.value !== null) ? JSON.stringify(t.value) : t.raw);
// A trailing comma (before a closing bracket) is left out.
const trailingComma = (tokens, i) => isP(tokens[i], ",") && [")", "]", "}"].includes(tokens[i + 1]?.raw);
function keyOf(tokens, a, b, skip = null) {
  const parts = [];
  for (let i = a; i < b; i++) if (!skip?.has(i) && !trailingComma(tokens, i)) parts.push(norm(tokens[i]));
  return parts.join(" ");
}
// How a statement reads on the page: on one line, as written.
function display(tokens, a, b, semi) {
  let s = "";
  for (let i = a; i < b; i++) {
    if (trailingComma(tokens, i)) continue;
    const t = tokens[i];
    const p = tokens[i - 1];
    const gap = i > a && t.start > p.end && ![".", "?.", ")", "]", ",", ";"].includes(t.raw) && !["(", "[", ".", "?."].includes(p.raw);
    s += (gap ? " " : "") + t.raw.replace(/\s*\r?\n\s*/g, " ");
  }
  return semi ? `${s};` : s;
}

// A statement's own tokens: its blocks' contents left out (they are
// statements of their own), the braces kept.
function ownTokens(tokens, match, s) {
  const idx = [];
  for (let k = s.from; k < s.to; k++) {
    idx.push(k);
    if (isBlockBrace(tokens, k)) {
      idx.push(match[k]);
      k = match[k];
    }
  }
  return idx;
}
// How a statement reads on the page, its blocks shown as { … }.
function displayOwn(tokens, idx, semi) {
  let s = "";
  idx.forEach((i, n) => {
    if (trailingComma(tokens, i)) return;
    const t = tokens[i];
    const p = n ? tokens[idx[n - 1]] : null;
    if (p && isBlockBrace(tokens, idx[n - 1]) && t.raw === "}") {
      s += " … }";
      return;
    }
    const gap = p && t.start > p.end && ![".", "?.", ")", "]", ",", ";"].includes(t.raw) && !["(", "[", ".", "?."].includes(p.raw);
    s += (gap ? " " : "") + t.raw.replace(/\s*\r?\n\s*/g, " ");
  });
  return semi ? `${s};` : s;
}

const TEST_CALLS = new Set(["test", "test.only", "test.skip", "test.fixme", "test.fail", "test.slow"]);
const OFF_SWITCHES = ["skip", "fixme", "fail"];
const EXPECTS = new Set(["expect", "expect.soft", "expect.poll"]);
const LABEL = "◊"; // a step label's place in a statement's key

// --- the safe shapes -----------------------------------------------------------
// A statement is maintenance only when the code can see that the whole of
// it is harmless; anything it can't read is flagged.
const LOCATOR_METHODS = new Set([
  "getByRole", "getByText", "getByLabel", "getByPlaceholder", "getByAltText", "getByTitle", "getByTestId",
  "locator", "frameLocator", "contentFrame", "first", "last", "nth", "filter", "and", "or",
]);
const ACTIONS = new Set(["click", "dblclick", "fill", "press", "pressSequentially", "type", "check", "uncheck", "selectOption", "hover", "focus", "setInputFiles", "clear", "tap"]);
// Options that make an action not happen (trial) or skip its checks (force).
const UNSAFE_OPTIONS = new Set(["trial", "force"]);
// Waits for something the page shows; not waitForFunction (it runs code in
// the page) or waitForTimeout (a fixed pause in place of a check).
const WAITS = new Set(["waitFor", "waitForURL", "waitForLoadState", "waitForSelector", "waitForResponse", "waitForRequest"]);
const NAVIGATION = new Set(["goto", "reload", "goBack", "goForward"]);
const LITERAL_WORDS = new Set(["true", "false", "null", "undefined"]);
const isId = (p) => typeof p === "string" && /^[A-Za-z_$][\w$]*$/.test(p) && !LITERAL_WORDS.has(p);
const isString = (p) => typeof p === "string" && p.startsWith('"');
// A template literal whose ${} parts are plain names.
const plainTemplate = (p) => typeof p === "string" && p.startsWith("`") && [...p.matchAll(/\$\{([^}]*)\}/g)].every((m) => isId(m[1].trim()));

// `id(.name(args)?)*` from parts[i]: { segs: [{ name, call, args: [from, to] }], end } or null.
function chainOf(parts, i) {
  if (!isId(parts[i])) return null;
  const segs = [{ name: parts[i], call: false }];
  i++;
  while (parts[i] === "." && isId(parts[i + 1])) {
    const seg = { name: parts[i + 1], call: false };
    i += 2;
    if (parts[i] === "(") {
      let depth = 0;
      let j = i;
      for (; j < parts.length; j++) {
        if (parts[j] === "(") depth++;
        else if (parts[j] === ")" && --depth === 0) break;
      }
      if (j >= parts.length) return null;
      seg.call = true;
      seg.args = [i + 1, j];
      i = j + 1;
    }
    segs.push(seg);
  }
  return { segs, end: i };
}

// One harmless value from parts[i]: a literal, an object or array of them,
// a plain name, a property of one, or a locator chain with harmless
// arguments. Returns the index after it, or -1. `keys` collects the object
// keys seen.
function harmlessValue(p, i, keys) {
  const x = p[i];
  if (x === undefined) return -1;
  if (isString(x) || /^(\d|\.\d)/.test(x) || /^\/.+\/[a-z]*$/s.test(x) || LITERAL_WORDS.has(x) || plainTemplate(x)) return i + 1;
  if (x === "-" && /^(\d|\.\d)/.test(p[i + 1] ?? "")) return i + 2;
  if (x === "{") {
    let j = i + 1;
    while (p[j] !== "}") {
      const key = p[j];
      if (!isId(key) && !isString(key)) return -1;
      keys.add(isString(key) ? JSON.parse(key) : key);
      if (p[j + 1] === ":") j = harmlessValue(p, j + 2, keys);
      else if (isId(key)) j += 1;
      else return -1;
      if (j < 0) return -1;
      if (p[j] === ",") j++;
      else if (p[j] !== "}") return -1;
    }
    return j + 1;
  }
  if (x === "[") {
    let j = i + 1;
    while (p[j] !== "]") {
      j = harmlessValue(p, j, keys);
      if (j < 0) return -1;
      if (p[j] === ",") j++;
      else if (p[j] !== "]") return -1;
    }
    return j + 1;
  }
  const c = chainOf(p, i);
  if (!c || p[c.end] === "(") return -1;
  for (const s of c.segs.slice(1)) if (s.call && !(LOCATOR_METHODS.has(s.name) && harmlessArgs(p, s.args, keys))) return -1;
  return c.end;
}
// Whether parts [from, to) are a list of harmless values.
function harmlessArgs(p, [from, to], keys = new Set()) {
  let j = from;
  while (j < to) {
    j = harmlessValue(p, j, keys);
    if (j < 0 || j > to) return false;
    if (j === to) return true;
    if (p[j] !== ",") return false;
    j++;
  }
  return true;
}
// A locator chain: something.getByRole(…).first() with harmless arguments.
const isLocatorChain = (p) => {
  const c = chainOf(p, 0);
  return !!c && c.end === p.length && c.segs.length >= 2 && c.segs.slice(1).every((s) => s.call && LOCATOR_METHODS.has(s.name) && harmlessArgs(p, s.args));
};
const STEP_SHAPES = [/^await ac \( [\w$]+ , ◊ , async \( \) => \{ \} \)$/, /^await test \. step \( ◊ , async \( \) => \{ \} \)$/];
const DESCRIBE_SHAPE = /^test \. describe( \. (serial|parallel))* \( (, )?(async )?\( \) => \{ \} \)$/;
// A URL goto may open: a path in the app ("/payments/1"), starting with one
// slash and holding no backslash; not a data:, javascript: or other site's
// URL, and not a protocol-relative one ("//elsewhere", "/\elsewhere").
const appPath = (x) => isString(x) && /^\/(?![/\\])[^\\]*$/.test(JSON.parse(x));

// The safe shape a statement (its key's parts) has, or null: "step",
// "action", "wait", "navigation", "import", "describe", or "const" (a const
// whose own safety depends on where its name is used: see constOf).
function shapeOf(parts, outside) {
  const key = parts.join(" ");
  if (STEP_SHAPES.some((r) => r.test(key))) return "step";
  const p = parts[0] === "await" ? parts.slice(1) : parts;
  const c = chainOf(p, 0);
  if (c && c.end === p.length && c.segs.length >= 2 && c.segs.at(-1).call) {
    const last = c.segs.at(-1);
    const middle = c.segs.slice(1, -1);
    const keys = new Set();
    const argsOk = harmlessArgs(p, last.args, keys) && ![...keys].some((k) => UNSAFE_OPTIONS.has(k));
    const middleOk = middle.every((s) => s.call && LOCATOR_METHODS.has(s.name) && harmlessArgs(p, s.args));
    if (WAITS.has(last.name) && middleOk && argsOk) return "wait";
    if (c.segs.length === 2 && NAVIGATION.has(last.name) && argsOk) {
      const [from, to] = last.args;
      if (last.name !== "goto" || appPath(p[from]) || (isId(p[from]) && (p[from + 1] === "," || from + 1 === to))) return "navigation";
    }
    if (ACTIONS.has(last.name) && middleOk && argsOk) return "action";
    if (c.segs.length === 3 && ["keyboard", "mouse"].includes(c.segs[1].name) && !c.segs[1].call && argsOk) return "action";
  }
  if ((p[0] === "const" || p[0] === "let") && isId(p[1]) && p[2] === "=") return "const";
  if (outside && p[0] === "import") {
    let from = null;
    try {
      from = JSON.parse(p.at(-1));
    } catch {}
    if (typeof from === "string" && (from === "@playwright/test" || /(^|\/)_kit\//.test(from))) return "import";
  }
  if (outside && DESCRIBE_SHAPE.test(key)) return "describe";
  return null;
}
// A const's name, and whether its value is a locator chain or any other
// harmless value.
function constOf(parts) {
  const p = parts[0] === "await" ? parts.slice(1) : parts;
  const value = p.slice(3);
  const end = harmlessValue(value, 0, new Set());
  return { name: p[1], locator: isLocatorChain(value), harmless: end === value.length };
}
// Whether a statement's parts call .skip( / .fixme( / .fail( (test.skip(),
// testInfo.skip(), test.info().skip(), …).
const callsOffSwitch = (parts) => parts.some((x, i) => x === "." && OFF_SWITCHES.includes(parts[i + 1]) && parts[i + 2] === "(");

// Whether a statement holds a return (or a break or continue) that can skip
// a check. `ctx` is the file's { tokens, match, parentOf, all (every
// statement), skippable } (see parseSpec). The rule:
//   - A return that ends its function skips nothing: it is the statement
//     itself (not inside an if, a loop, a switch case), the last one,
//     directly in a function's body.
//   - A return, break or continue in a finally or catch block always does:
//     it throws away the failure of a check in the try.
//   - Any other return skips a check unless everything it can skip can't be
//     one: a bare `return;` that ends the function, or a locator const.
//     What it can skip: the statements after it in its function, and,
//     inside a loop, the whole loop (the next turns). So an early or
//     conditional return is flagged whenever anything else follows it: an
//     expect, a step, a call, a wait (often the real check), a returned
//     value (the caller may check it).
//   - A break or continue does the same within its loop (the whole loop). A
//     break that leaves a switch skips nothing; a labelled one always does.
//   - A return, break or continue outside any function, or inside a bracket
//     the parser didn't read as a block (an object literal, a type it can't
//     read, a labelled block), always does: the parser can't see what it
//     skips.
const JUMPS = new Set(["return", "break", "continue"]);
function returnSkips(ctx, s) {
  const { tokens, match } = ctx;
  let found = false;
  let jump = null; // "break" or "continue"
  let depth = 0;
  for (let k = s.from; k < s.to; k++) {
    const t = tokens[k];
    if (isBlockBrace(tokens, k)) k = match[k];
    else if (isOpen(t)) depth++;
    else if (t.type === "punct" && (t.raw === ")" || t.raw === "]" || t.raw === "}")) depth--;
    else if (t.type === "id" && JUMPS.has(t.raw) && !isP(tokens[k - 1], ".") && !isP(tokens[k - 1], "?.") && !isP(tokens[k + 1], ":")) {
      if (depth > 0) return true;
      if (t.raw === "return") found = true;
      else if (k + 1 < s.to && tokens[k + 1].type === "id") return true; // break label;
      else jump ??= t.raw;
    }
  }
  if (!found && !jump) return false;
  const fn = functionOf(ctx, s);
  if (fn === -1 || inFinallyOrCatch(ctx, s, fn)) return true;
  const around = (x) => x.from <= s.from && x.to >= s.to; // the if or loop it is in
  const anyCheck = (skipped) => ctx.all.some((x) => x !== s && !around(x) && skipped(x) && functionOf(ctx, x) === fn && !ctx.skippable(x));
  if (found && !endsFunction(ctx, s)) {
    const loop = loopAround(ctx, s, fn);
    if (anyCheck((x) => x.from > s.from || (loop !== null && x.from >= loop.from && x.to <= loop.to))) return true;
  }
  if (jump) {
    const target = jumpTarget(ctx, s, fn, jump);
    if (target === null) return true; // no loop the parser can see
    if (target.loop && anyCheck((x) => x.from >= target.from && x.to <= target.to)) return true;
  }
  return false;
}
// Whether a block between statement s and its function's body at fn is a
// finally's or a catch's.
function inFinallyOrCatch({ tokens, match, parentOf }, s, fn) {
  for (let b = s.block; b >= 0 && b !== fn; b = parentOf.get(b) ?? -1) {
    const p = tokens[b - 1];
    if (p?.type === "id" && (p.raw === "finally" || p.raw === "catch")) return true;
    if (isP(p, ")") && tokens[match[b - 1] - 1]?.raw === "catch") return true;
  }
  return false;
}
// The loop's body or switch's body a break (or the loop a continue) in
// statement s leaves, inside the function body at fn: { loop (false for a
// switch), from (its for, while, do or switch), to }, or null.
function jumpTarget({ tokens, match, parentOf }, s, fn, jump) {
  for (let b = s.block; b >= 0 && b !== fn; b = parentOf.get(b) ?? -1) {
    const r = loopOrSwitch(tokens, match, b);
    if (r && (r.loop || jump === "break")) return { ...r, to: match[b] };
  }
  return null;
}
// Whether the block { at b is a loop's or a switch's body: { loop, from }, or null.
function loopOrSwitch(tokens, match, b) {
  if (tokens[b - 1]?.raw === "do" && tokens[b - 1].type === "id") return { loop: true, from: b - 1 };
  if (!isP(tokens[b - 1], ")")) return null;
  const o = match[b - 1];
  const w = tokens[o - 1]?.raw;
  if (w === "for" || w === "while") return { loop: true, from: o - 1 };
  if (w === "await" && tokens[o - 2]?.raw === "for") return { loop: true, from: o - 2 };
  if (w === "switch") return { loop: false, from: o - 1 };
  return null;
}
// Whether the statement is a return that ends its function (see returnSkips).
const endsFunction = ({ tokens, match }, s) => tokens[s.from].raw === "return" && tokens[s.from].type === "id" && s.last && s.block >= 0 && isFunctionBody(tokens, match, s.block);
// The { of the function body statement s is in, or -1 when it is in none.
function functionOf({ tokens, match, parentOf }, s) {
  for (let b = s.block; b >= 0; b = parentOf.get(b) ?? -1) if (isFunctionBody(tokens, match, b)) return b;
  return -1;
}
// The outermost loop around statement s inside the function body at fn, as
// a token range { from (its for, while or do), to }, or null.
function loopAround({ tokens, match, parentOf }, s, fn) {
  let loop = null;
  for (let b = s.block; b >= 0 && b !== fn; b = parentOf.get(b) ?? -1) {
    const r = loopOrSwitch(tokens, match, b);
    if (r?.loop) loop = { from: r.from, to: match[b] };
  }
  return loop;
}

// The tests, steps and statements of a spec. Throws SpecError when the file
// can't be read this way.
export function parseSpec(text) {
  const tokens = tokenize(String(text).replace(/^﻿/, ""));
  const match = matchBrackets(tokens);
  const describes = [];
  const tests = [];
  const steps = [];
  for (let i = 0; i < tokens.length; i++) {
    const call = callAt(tokens, i);
    if (!call) continue;
    const args = () => argsOf(tokens, match, call.open);
    const close = match[call.open];
    if (call.chain.startsWith("test.describe") && call.chain !== "test.describe.configure") {
      const a = args();
      const title = a.length ? titleOf(tokens, a[0]) : null;
      describes.push({ from: i, to: close, title, chain: call.chain, mods: call.chain.split(".").slice(2), titleTok: title !== null ? a[0][0] : -1 });
    } else if (TEST_CALLS.has(call.chain)) {
      const a = args();
      const title = a.length >= 2 ? titleOf(tokens, a[0]) : null;
      if (title !== null) tests.push({ from: i, to: close, title, chain: call.chain, mods: call.chain.split(".").slice(1), titleTok: a[0][0], chainEnd: call.open });
    } else if (call.chain === "ac" || call.chain === "test.step") {
      const a = args();
      const arg = call.chain === "ac" ? a[1] : a[0];
      if (!arg) continue;
      const lit = literal(tokens, arg);
      const labelTokens = new Set();
      for (let k = arg[0]; k < arg[1]; k++) labelTokens.add(k);
      steps.push({
        from: i,
        to: close,
        label: lit ?? display(tokens, arg[0], arg[1], false),
        labelKey: lit !== null ? JSON.stringify(lit) : keyOf(tokens, arg[0], arg[1]),
        bodyKey: keyOf(tokens, i, close + 1, labelTokens),
        labelTokens,
      });
    }
  }
  const labelTokens = new Set(steps.flatMap((s) => [...s.labelTokens]));

  // Assertion statements: an expect call at the statement's own level, not
  // inside one of its blocks (that block's own statements hold it). One
  // inside another is part of the outer one. Every other statement is
  // compared on its own.
  const assertions = [];
  const others = [];
  const { list, parentOf } = statements(tokens, match);
  for (const s of list) {
    let found = false;
    for (let k = s.from; k < s.to && !found; k++) {
      if (isBlockBrace(tokens, k)) {
        k = match[k];
        continue;
      }
      const call = callAt(tokens, k);
      if (call && EXPECTS.has(call.chain)) found = true;
    }
    if (assertions.some((x) => s.from >= x.from && s.to <= x.to)) continue;
    if (found) {
      assertions.push({ from: s.from, to: s.to, key: keyOf(tokens, s.from, s.to), text: display(tokens, s.from, s.to, s.semi), stmt: s });
    } else others.push(s);
  }
  const inside = (x, r) => x.from >= r.from && x.from <= r.to;
  const testOf = (x) => tests.find((t) => inside(x, t)) ?? null;
  // A statement's parts, label tokens marked, `skip` tokens left out.
  const partsOf = (s, skip = new Set()) => {
    const raw = ownTokens(tokens, match, s)
      .filter((k) => !skip.has(k) && !trailingComma(tokens, k))
      .map((k) => (labelTokens.has(k) ? LABEL : norm(tokens[k])));
    return raw.filter((x, i) => x !== LABEL || raw[i - 1] !== LABEL);
  };
  // The names a statement uses: identifiers not after a dot and not an
  // object key, and the names in a template literal's ${} parts.
  const refsOf = (idx) => {
    const names = new Set();
    for (const k of idx) {
      const t = tokens[k];
      if (t.type === "id" && !isP(tokens[k - 1], ".") && !(isP(tokens[k + 1], ":") && (isP(tokens[k - 1], "{") || isP(tokens[k - 1], ",")))) names.add(t.raw);
      if (t.type === "tpl")
        for (const m of t.raw.matchAll(/\$\{([^}]*)\}/g)) for (const n of m[1].matchAll(/(?<![.\w$])[A-Za-z_$][\w$]*/g)) names.add(n[0]);
    }
    return names;
  };
  // Every statement's shape and names, then whether each const is safe:
  // a locator const whose name is only used by actions and waits (not an
  // assertion, another const, a helper call), or, outside the tests, a
  // harmless value nothing uses.
  const indexes = (from, to) => Array.from({ length: to - from }, (_, k) => from + k);
  const info = new Map();
  const describeTitles = new Set(describes.filter((d) => d.titleTok >= 0).map((d) => d.titleTok));
  for (const s of others) {
    const parts = partsOf(s, describeTitles);
    // A bare return that ends its function does nothing: a safe shape.
    const shape = shapeOf(parts, !testOf(s)) ?? (parts.length === 1 && parts[0] === "return" && endsFunction({ tokens, match }, s) ? "return" : null);
    info.set(s, { parts, shape, refs: refsOf(ownTokens(tokens, match, s)), test: testOf(s) });
  }
  for (const a of assertions) info.set(a, { shape: null, refs: refsOf(indexes(a.from, a.to)), test: testOf(a) });
  const HARMLESS_USES = new Set(["action", "wait", "navigation"]);
  const safe = (s) => {
    const me = info.get(s);
    if (me.shape !== "const") return me.shape !== null;
    const { name, locator, harmless } = constOf(me.parts);
    const users = [...info].filter(([x, i]) => x !== s && i.refs.has(name) && (!me.test || i.test === me.test)).map(([, i]) => i);
    if (locator) return users.every((u) => HARMLESS_USES.has(u.shape));
    return !me.test && harmless && users.length === 0;
  };

  // Which statements switch checks off by a return, break or continue (see
  // returnSkips). The only statements one may skip without skipping a
  // check: a bare `return;` that ends its function, and a locator const
  // (its uses are judged on their own).
  const ctx = { tokens, match, parentOf, all: list };
  ctx.skippable = (s) => {
    const me = others.includes(s) ? info.get(s) : null;
    if (!me) return false;
    if (me.shape === "return") return true;
    return me.shape === "const" && constOf(me.parts).locator;
  };
  const skips = new Map(list.map((s) => [s, returnSkips(ctx, s)]));
  // An assertion switches checks off too when a statement inside it does: a
  // return in an expect(async () => { … }).toPass() or expect.poll() callback.
  const holdsSkip = (a) => list.some((x) => x !== a.stmt && x.from >= a.from && x.to <= a.to && skips.get(x));
  for (const a of assertions) a.off = callsOffSwitch(ownTokens(tokens, match, a.stmt).map((k) => norm(tokens[k]))) || skips.get(a.stmt) || holdsSkip(a);
  // The function a statement is in, for telling apart two statements that
  // switch checks off with the same text: the statement that holds that
  // function (a step's call, a helper's declaration), as it reads, or "" at
  // the top level.
  const scopeOf = (s) => {
    const fn = functionOf(ctx, s);
    const owner = fn === -1 ? null : list.filter((x) => x.from <= fn && fn < x.to).at(-1);
    return owner ? displayOwn(tokens, ownTokens(tokens, match, owner), owner.semi) : "";
  };

  const unit = (title, range, skip) => {
    const within = (x) => (range ? inside(x, range) : !tests.some((t) => inside(x, t)));
    const mySteps = steps.filter(within);
    const myAssertions = assertions.filter(within);
    const stmts = others.filter(within).map((s) => {
      const parts = partsOf(s, skip);
      return { key: parts.join(" "), text: displayOwn(tokens, ownTokens(tokens, match, s), s.semi), safe: safe(s), off: callsOffSwitch(parts) || skips.get(s), scope: scopeOf(s) };
    });
    const all = [];
    const [a, b] = range ? [range.from, range.to + 1] : [0, tokens.length];
    for (let k = a; k < b; k++) if ((range || !tests.some((t) => k >= t.from && k <= t.to)) && !skip.has(k) && !trailingComma(tokens, k) && !isP(tokens[k], ";")) all.push(norm(tokens[k]));
    return {
      title,
      steps: mySteps.map(({ label, labelKey, bodyKey }) => ({ label, labelKey, bodyKey })),
      assertions: myAssertions.map((x) => ({ key: x.key, text: x.text, off: x.off, scope: scopeOf(x.stmt), step: mySteps.reduce((best, st, idx) => (x.from > st.from && x.from <= st.to ? idx : best), null) })),
      stmts,
      bodyKey: all.join(" "),
    };
  };

  const outTests = tests.map((t) => {
    const chain = describes.filter((d) => t.from > d.from && t.from < d.to);
    const fullTitle = [...chain.filter((d) => d.title !== null).map((d) => d.title), t.title].join(" > ");
    const off = new Set([...t.mods, ...chain.flatMap((d) => d.mods)].filter((m) => OFF_SWITCHES.includes(m)));
    const shown =
      `${t.chain}(${JSON.stringify(t.title)}, …)` +
      chain
        .filter((d) => d.mods.some((m) => OFF_SWITCHES.includes(m)))
        .map((d) => ` inside ${d.chain}(${d.title !== null ? JSON.stringify(d.title) : ""}, …)`)
        .join("");
    // The test's own call is compared without its name and title (a rename
    // is a case-renamed; test.skip is the switched-off check).
    const skip = new Set([t.titleTok]);
    for (let k = t.from; k < t.chainEnd; k++) skip.add(k);
    return { ...unit(fullTitle, t, skip), off, declared: shown };
  });
  return { tests: outTests, outside: unit(null, null, describeTitles) };
}

// --- comparing ---------------------------------------------------------------
// What the diff compares a statement by: its text, and, when it switches
// checks off, that and the function it is in (so an early return in one
// function isn't matched with one of the same text in another).
const diffKey = (s) => (s.off ? `${s.key} ◊off ◊in ${s.scope}` : s.key);

// A longest-common-subsequence diff of two lists of keys, as hunks: runs of
// [removed indexes in a, added indexes in b] between the common parts.
function hunks(a, b) {
  const dp = Array.from({ length: a.length + 1 }, () => new Array(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--)
    for (let j = b.length - 1; j >= 0; j--) dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const out = [];
  let cur = null;
  let i = 0;
  let j = 0;
  const open = () => (cur ??= { removed: [], added: [] });
  const close = () => {
    if (cur) out.push(cur);
    cur = null;
  };
  while (i < a.length || j < b.length) {
    if (i < a.length && j < b.length && a[i] === b[j]) {
      close();
      i++;
      j++;
    } else if (j < b.length && (i >= a.length || dp[i][j + 1] >= dp[i + 1][j])) open().added.push(j++);
    else open().removed.push(i++);
  }
  close();
  return out;
}

// The flags and the count of maintenance statements between two versions of
// one test (or of a file's code outside its tests).
function compareUnits(o, n) {
  const flags = [];
  const flag = (change, old, now) => flags.push({ change, old, new: now });

  // A test switched off (skipped, fixme, expected to fail).
  if (o.off && [...n.off].some((m) => !o.off.has(m))) flag("assertion-changed", o.declared, n.declared);

  // Steps: the same label is the same step; a changed label at the same
  // position with the same body is a rename; anything else is a removal.
  const pairOf = new Array(o.steps.length).fill(-1);
  const used = new Set();
  o.steps.forEach((s, i) => {
    const j = n.steps.findIndex((x, k) => !used.has(k) && x.labelKey === s.labelKey);
    if (j !== -1) {
      pairOf[i] = j;
      used.add(j);
    }
  });
  o.steps.forEach((s, i) => {
    if (pairOf[i] !== -1) return;
    if (i < n.steps.length && !used.has(i) && n.steps[i].bodyKey === s.bodyKey) {
      pairOf[i] = i;
      used.add(i);
      flag("step-renamed", s.label, n.steps[i].label);
    } else flag("step-removed", s.label, null);
  });

  // Assertions: each old one must still be there, word for word (whitespace
  // aside), and switching checks off only if it did before. One that isn't
  // is flagged, shown next to a new one from the same step when there is
  // one. Those that went with a removed step are covered by that step's flag.
  const left = new Map();
  n.assertions.forEach((a, k) => left.set(diffKey(a), [...(left.get(diffKey(a)) ?? []), k]));
  const gone = [];
  for (const a of o.assertions) {
    const ks = left.get(diffKey(a));
    if (ks?.length) ks.shift();
    else gone.push(a);
  }
  const added = new Set([...left.values()].flat());
  for (const a of gone) {
    if (a.step !== null && pairOf[a.step] === -1) continue;
    const step = a.step === null ? null : pairOf[a.step];
    const k = [...added].sort((x, y) => x - y).find((x) => n.assertions[x].step === step);
    if (k !== undefined) added.delete(k);
    flag("assertion-changed", a.text, k === undefined ? null : n.assertions[k].text);
  }

  // Every other statement: a change is maintenance only when the statements
  // on both sides of it are of a safe shape (each in the version it comes
  // from); anything else is flagged, old and new side by side. A statement
  // that now switches checks off and didn't before (or the other way round)
  // is a changed statement, though its text is the same: a return that ended
  // its function, with statements added after it.
  let maintenance = 0;
  for (const h of hunks(o.stmts.map(diffKey), n.stmts.map(diffKey))) {
    for (let k = 0; k < Math.max(h.removed.length, h.added.length); k++) {
      const was = o.stmts[h.removed[k]];
      const now = n.stmts[h.added[k]];
      if ((was && !was.safe) || (now && !now.safe)) flag("assertion-changed", was?.text ?? null, now?.text ?? null);
      else maintenance++;
    }
  }
  return { flags, maintenance };
}

// A unit's statements that switch checks off, assertions included.
const offStatements = (u) => [...u.stmts, ...u.assertions].filter((s) => s.off);

const plural = (n, word) => `${n} ${word}${n === 1 ? "" : "s"}`;
const EMPTY = { tests: [], outside: { title: null, steps: [], assertions: [], stmts: [], bodyKey: "" } };

// The flagged changes and maintenance edits between two versions of one spec
// file. `oldText` or `newText` null: the file was added or removed. `file`
// names it in the entries (the new path); `movedFrom` the old path of a
// renamed file.
export function compareSpecs(oldText, newText, { file, movedFrom = null } = {}) {
  const flagged = [];
  const maintenance = [];
  const add = (test, list) => list.forEach((f) => flagged.push({ file, test, ...f }));
  // New tests switched off, or switching checks off, aren't new agreed
  // behaviour: flagged.
  const switchedOff = (t) => {
    if (t.off.size) add(t.title, [{ change: "assertion-changed", old: null, new: t.declared }]);
    for (const s of offStatements(t)) add(t.title, [{ change: "assertion-changed", old: null, new: s.text }]);
  };
  let o;
  let n;
  try {
    o = oldText === null ? EMPTY : parseSpec(oldText);
  } catch (e) {
    if (!(e instanceof SpecError)) throw e;
    flagged.push({ file, test: null, change: newText === null ? "case-removed" : "assertion-changed", old: `the base's version couldn't be read as a spec (${e.message}), so all of it is treated as changed`, new: newText === null ? null : "the whole file: check it by hand" });
    return { flagged, maintenance };
  }
  try {
    n = newText === null ? EMPTY : parseSpec(newText);
  } catch (e) {
    if (!(e instanceof SpecError)) throw e;
    if (oldText !== null) flagged.push({ file, test: null, change: "assertion-changed", old: "the whole file at the base", new: `this version couldn't be read as a spec (${e.message}), so all of it is treated as changed: check it by hand` });
    return { flagged, maintenance };
  }
  if (oldText === null) {
    // A new file: its tests are new, but not ones switched off.
    n.tests.forEach(switchedOff);
    for (const s of offStatements(n.outside)) add(null, [{ change: "assertion-changed", old: null, new: s.text }]);
    return { flagged, maintenance };
  }

  // Pair the tests: the same full title is the same test.
  const pairs = [];
  const usedNew = new Set();
  const unpaired = [];
  for (const t of o.tests) {
    const j = n.tests.findIndex((x, k) => !usedNew.has(k) && x.title === t.title);
    if (j === -1) unpaired.push(t);
    else {
      usedNew.add(j);
      pairs.push([t, n.tests[j]]);
    }
  }
  // A test that went, and a new one with the same steps or the same body:
  // renamed.
  const sameSteps = (a, b) => a.steps.length > 0 && a.steps.length === b.steps.length && a.steps.every((s, i) => s.labelKey === b.steps[i].labelKey);
  for (const t of unpaired) {
    const j = n.tests.findIndex((x, k) => !usedNew.has(k) && (sameSteps(t, x) || x.bodyKey === t.bodyKey));
    if (j === -1) {
      add(t.title, [{ change: "case-removed", old: t.title, new: null }]);
      continue;
    }
    usedNew.add(j);
    add(n.tests[j].title, [{ change: "case-renamed", old: t.title, new: n.tests[j].title }]);
    pairs.push([t, n.tests[j]]);
  }
  for (const [a, b] of pairs) {
    const { flags, maintenance: count } = compareUnits(a, b);
    add(b.title, flags);
    if (count) maintenance.push({ file, test: b.title, summary: `${plural(count, "statement")} changed outside assertions (actions, locators, navigation or waits)` });
  }
  n.tests.forEach((t, k) => usedNew.has(k) || switchedOff(t));

  // The code outside any test: imports, helpers, hooks.
  const { flags, maintenance: count } = compareUnits(o.outside, n.outside);
  add(null, flags);
  if (newText !== null) {
    const notes = [];
    if (movedFrom) notes.push(`moved from ${movedFrom}`);
    if (count) notes.push(`${plural(count, "statement")} changed outside the tests (imports, unused locators or constants)`);
    if (notes.length) maintenance.push({ file, test: null, summary: notes.join("; ") });
  }
  return { flagged, maintenance };
}
