// The sample app's HTTP handler: one page, a JSON API for refunds, and a
// health route.
//   GET  /             the refund page
//   GET  /health       { "ok": true }
//   GET  /api/refunds  the refunds issued so far
//   POST /api/refunds  { "amount": "12.50" } -> 201 { id, amount, status }, or 400 { error }
import { greet } from "./greet.mjs";
import { createStore, parseAmount } from "./refunds.mjs";

const json = (res, status, body) => {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8" });
  res.end(JSON.stringify(body));
};

function readBody(req) {
  return new Promise((resolve, reject) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", (c) => {
      raw += c;
      if (raw.length > 10000) reject(new Error("body too large"));
    });
    req.on("end", () => resolve(raw));
    req.on("error", reject);
  });
}

export function createApp({ store = createStore() } = {}) {
  return async (req, res) => {
    const { pathname } = new URL(req.url, "http://localhost");
    try {
      if (req.method === "GET" && pathname === "/") {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        return res.end(page());
      }
      if (req.method === "GET" && pathname === "/health") return json(res, 200, { ok: true });
      if (pathname === "/api/refunds") {
        if (req.method === "GET") return json(res, 200, { refunds: store.list() });
        if (req.method === "POST") {
          let body;
          try {
            body = JSON.parse((await readBody(req)) || "{}");
          } catch {
            return json(res, 400, { error: "Send JSON like { \"amount\": \"12.50\" }" });
          }
          const amount = parseAmount(body?.amount);
          if (amount.error) return json(res, 400, { error: amount.error });
          return json(res, 201, store.add(amount.pence));
        }
        res.writeHead(405, { allow: "GET, POST" });
        return res.end();
      }
      return json(res, 404, { error: "Not found" });
    } catch (e) {
      return json(res, 500, { error: e.message });
    }
  };
}

const page = () => `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Refunds</title>
<style>
  body { font: 16px/1.5 system-ui, sans-serif; max-width: 32rem; margin: 2rem auto; padding: 0 1rem; color: #1d1d1f; }
  form { display: flex; gap: .5rem; align-items: end; flex-wrap: wrap; }
  label { display: block; font-weight: 600; }
  input { font: inherit; padding: .4rem .6rem; width: 8rem; }
  button { font: inherit; padding: .45rem 1rem; background: #0b57d0; color: #fff; border: 0; border-radius: 4px; cursor: pointer; }
  #status { min-height: 1.5em; font-weight: 600; }
  #status.error { color: #b3261e; }
  #status.ok { color: #146c2e; }
</style>
</head>
<body>
<h1>Refunds</h1>
<p>${greet("support team")}</p>
<form id="refund-form" novalidate>
  <div>
    <label for="amount">Amount</label>
    <input id="amount" name="amount" inputmode="decimal" autocomplete="off">
  </div>
  <button type="submit">Refund</button>
</form>
<p id="status" role="status" aria-live="polite"></p>
<h2>Issued refunds</h2>
<ul id="refunds" aria-label="Issued refunds"></ul>
<script>
  const form = document.getElementById("refund-form");
  const status = document.getElementById("status");
  const list = document.getElementById("refunds");
  const show = (refunds) => {
    list.replaceChildren(...refunds.map((r) => Object.assign(document.createElement("li"), { textContent: "Refund " + r.id + ": " + r.amount })));
  };
  fetch("/api/refunds").then((r) => r.json()).then((b) => show(b.refunds));
  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    status.className = "";
    status.textContent = "Sending...";
    const res = await fetch("/api/refunds", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ amount: form.amount.value }),
    });
    const body = await res.json();
    if (res.ok) {
      status.className = "ok";
      status.textContent = "Refund issued: " + body.amount;
      form.reset();
      show((await (await fetch("/api/refunds")).json()).refunds);
    } else {
      status.className = "error";
      status.textContent = body.error;
    }
  });
</script>
</body>
</html>
`;
