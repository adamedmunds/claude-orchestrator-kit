// Refunds: checking an amount the user typed, and an in-memory store. The
// store lives as long as the server process; restarting it empties it.

// The amount in pence from what the user typed ("12", "12.5", "12.50"), or
// { error } with the message the page shows.
export function parseAmount(input) {
  const text = String(input ?? "").trim();
  if (!/^\d+(\.\d{1,2})?$/.test(text)) return { error: "Enter an amount like 12.50" };
  const pence = Math.round(Number(text) * 100);
  if (pence <= 0) return { error: "Enter an amount greater than 0" };
  if (pence > 100000) return { error: "Refunds over 1000.00 need a manager" };
  return { pence };
}

// "12.50" from 1250.
export const formatPence = (pence) => `${Math.floor(pence / 100)}.${String(pence % 100).padStart(2, "0")}`;

export function createStore() {
  const refunds = [];
  return {
    add(pence) {
      const refund = { id: refunds.length + 1, amount: formatPence(pence), status: "issued" };
      refunds.push(refund);
      return refund;
    },
    list: () => refunds.slice(),
  };
}
