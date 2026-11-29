import assert from "node:assert/strict";
import { test } from "node:test";
import { greet } from "../src/greet.mjs";

test("greets by name", () => assert.equal(greet("Ada"), "Hello, Ada!"));
test("greets a stranger when there's no name", () => assert.equal(greet("  "), "Hello, stranger!"));
