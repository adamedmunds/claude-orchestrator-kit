import assert from "node:assert/strict";
import { test } from "node:test";
import { createStore, formatPence, parseAmount } from "../src/refunds.mjs";

test("reads amounts with up to two decimals, in pence", () => {
  assert.deepEqual(parseAmount("12"), { pence: 1200 });
  assert.deepEqual(parseAmount(" 12.5 "), { pence: 1250 });
  assert.deepEqual(parseAmount("0.07"), { pence: 7 });
});
test("refuses what isn't a positive amount up to 1000", () => {
  assert.equal(parseAmount("abc").error, "Enter an amount like 12.50");
  assert.equal(parseAmount("1.234").error, "Enter an amount like 12.50");
  assert.equal(parseAmount("0").error, "Enter an amount greater than 0");
  assert.equal(parseAmount("1000.01").error, "Refunds over 1000.00 need a manager");
});
test("formats pence", () => assert.equal(formatPence(1205), "12.05"));
test("the store numbers refunds in order", () => {
  const store = createStore();
  store.add(100);
  assert.deepEqual(store.add(250), { id: 2, amount: "2.50", status: "issued" });
  assert.equal(store.list().length, 2);
});
