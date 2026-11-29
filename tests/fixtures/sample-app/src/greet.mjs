// The greeting the sample app shows on its page.
export function greet(name) {
  const who = String(name ?? "").trim();
  return who ? `Hello, ${who}!` : "Hello, stranger!";
}
