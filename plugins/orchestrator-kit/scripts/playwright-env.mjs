// The environment for every Playwright the kit starts.
//
//   playwrightEnv(env) -> env, with no TypeScript loader in its NODE_OPTIONS
//
// A repo may load its TypeScript unit tests with NODE_OPTIONS=--import=tsx.
// Playwright compiles TypeScript itself, and a loader gets in its way: tsx
// adds a helper to the functions a test runs in the page, and the page fails
// with "__name is not defined". So the loaders are left out for Playwright,
// and stderr says so once per command. The rest of NODE_OPTIONS stays as
// written, and unit tests get all of it.
const LOADERS = ["tsx", "ts-node", "@swc-node/register", "esbuild-register"];
const LOADING_FLAGS = ["--import", "--require", "-r", "--loader", "--experimental-loader"];

// NODE_OPTIONS split as Node splits it: at spaces outside double quotes, in
// which a backslash escapes the next character. `raw` is an argument as
// written, `value` as Node reads it.
const split = (options) =>
  [...options.matchAll(/(?:"(?:\\.|[^"\\])*"|[^ "])+/gs)].map(([raw]) => ({
    raw,
    value: raw.replace(/"((?:\\.|[^"\\])*)"/gs, (_, quoted) => quoted.replace(/\\(.)/gs, "$1")),
  }));

// Whether `target` (a package, a path or a file URL) is one of the loaders:
// its name, a subpath of it, or a file in node_modules/<its name>/.
function isLoader(target) {
  if (/^data:/i.test(target)) return false;
  const file = (/^file:/i.test(target) ? decodeURIComponent(target) : target).replaceAll("\\", "/");
  const inPackage = file.split(/(?:^|\/)node_modules\//).at(-1);
  return LOADERS.some((l) => inPackage === l || inPackage.startsWith(`${l}/`));
}

let said = false;

export function playwrightEnv(env) {
  const args = split(env.NODE_OPTIONS ?? "");
  const kept = [];
  const left = [];
  for (let i = 0; i < args.length; i++) {
    const [, flag, inline] = /^([^=]*)(?:=(.*))?$/s.exec(args[i].value);
    // Node reads _ in an option's name as -.
    const loads = LOADING_FLAGS.includes(flag.replaceAll("_", "-"));
    const target = inline ?? args[i + 1]?.value ?? "";
    const raw = [args[i].raw];
    if (loads && inline === undefined && args[i + 1]) raw.push(args[++i].raw);
    (loads && isLoader(target) ? left : kept).push(...raw);
  }
  if (!left.length) return env;
  if (!said) process.stderr.write(`Playwright runs without ${left.join(" ")} from NODE_OPTIONS: it compiles TypeScript itself.\n`);
  said = true;
  const { NODE_OPTIONS, ...rest } = env;
  return kept.length ? { ...rest, NODE_OPTIONS: kept.join(" ") } : rest;
}
