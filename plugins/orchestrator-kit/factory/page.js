// The factory view: one page, three views of the same tickets, drawn from
// /api/state (scripts/factory-state.mjs) and kept up to date by asking for it
// every two seconds. Everything that comes from a ticket goes through esc().
"use strict";
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const many = (list, fn) => list.map(fn).join("");
const upTo = (n) => [...Array(n).keys()];
const count = (n, one, more) => `${n} ${n === 1 ? one : more}`;

/* ---------- Words and colours */
const STEPS = ["Agree what to build", "Plan it", "Build it", "Test it in the running app", "Final review", "Your check", "Pull request and merge"];
// Board columns. A ticket sits in the column for the step it is on, whoever is holding it
const STAGES = [["lead", "Planning", [1, 2]], ["builder", "Building", [3]], ["tester", "Testing", [4]], ["reviewer", "Reviewing", [5]], ["you", "Your check", [6, 7]]];
const WHO = { lead: "Planning", builder: "Building", tester: "Testing", reviewer: "Reviewing", you: "Waiting for you" };
const HUES = [350, 155, 65, 262, 200, 20, 110, 300];

/* ---------- Times. They are filled in after drawing, so a passing minute doesn't redraw the page */
const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR;
function lasted(ms) {
  if (ms < MIN) return "under a minute";
  if (ms < HOUR) return `${Math.floor(ms / MIN)} min`;
  if (ms < DAY) return `${Math.floor(ms / HOUR)} h${ms % HOUR >= MIN ? ` ${Math.floor((ms % HOUR) / MIN)} min` : ""}`;
  return count(Math.floor(ms / DAY), "day", "days");
}
const time = (since) => `<time data-since="${Number(since)}"></time>`;
const midnight = (t) => new Date(t).setHours(0, 0, 0, 0);
function dayOf(t) {
  const ago = Math.round((midnight(Date.now()) - midnight(t)) / DAY);
  return ago <= 0 ? "Today" : ago === 1 ? "Yesterday" : new Date(t).toLocaleDateString("en-GB", ago < 7 ? { weekday: "long" } : { day: "numeric", month: "short" });
}

/* ---------- Sprites are letter grids: one letter, one pixel */
function sprite(rows, colours, size) {
  const w = Math.max(...rows.map((r) => r.length));
  let out = "";
  rows.forEach((row, y) => {
    for (let i = 0; i < row.length;) {
      let n = i;
      while (n < row.length && row[n] === row[i]) n++;
      if (colours[row[i]]) out += `<path fill="${colours[row[i]]}" d="M${i} ${y}h${n - i}v1h-${n - i}z"/>`;
      i = n;
    }
  });
  return `<svg width="${w * size}" height="${rows.length * size}" viewBox="0 0 ${w} ${rows.length}" aria-hidden="true">${out}</svg>`;
}
const HEAD = ["....HHHHHH....", "...HHhHHHH....", "...HhHHHHHH...", "..DDDDDDDDDD..", "...SSSSSSSS...", "...SSESSESS...", "...SSESSESS...", "...SsSSSSsS...", "....SSSSSS...."];
const ASLEEP = HEAD.map((r, i) => i === 5 ? "...SSSSSSSS..." : i === 6 ? "...SEESSEES..." : r);
const LEGS = ["...LLLLLLLL...", "...LLL..LLL...", "...KKK..KKK..."];
const ARMS_DOWN = ["..BBBWWWWBBB..", ".BBBBBWWBBBBB.", ".BbBBBBBBBBbB.", ".SbBBBBBBBBbS.", ...LEGS];
const ARMS_UP = ["S..BBWWWWBB..S", "BBBBBBWWBBBBBB", "...BBBBBBBB...", "...BBBBBBBB...", ...LEGS];
const ONE_ARM = ["..BBBWWWWBB..S", ".BBBBBWWBBBBBB", ".BbBBBBBBBB...", ".SbBBBBBBBB...", ...LEGS];
const HAT = { lead: ["#f2c230", "#fbe08a", "#c4921a"], builder: ["#3f86e8", "#8dbcf7", "#275bab"], tester: ["#22b3a4", "#7fe0d3", "#137a70"], reviewer: ["#a56be6", "#d2affa", "#7441ae"] };
const SKIN = [["#f1c39c", "#d99d74"], ["#c98a5b", "#a66a40"], ["#8a5a3b", "#6d432a"]];
const clothes = (t) => ({ H: HAT[t.worker][0], h: HAT[t.worker][1], D: HAT[t.worker][2], S: SKIN[t.face % 3][0], s: SKIN[t.face % 3][1], E: "#1d2238", B: HAT[t.worker][2], b: "#1d2238", W: "#f4ead2", L: "#38406a", K: "#1d2238" });
const worker = (head, body, t) => sprite([...head, ...body], clothes(t), 5);
/* Head and shoulders against the repo's wall: the same worker you see at the bench */
const face = (t, size = 2, moves = true) => `<span class="face ${t.hue === undefined ? "p-none" : ""}" style="${t.hue === undefined ? "" : `--p:${t.hue};`}${moves ? `view-transition-name:${t.move}` : ""}">${sprite([...(t.quiet ? ASLEEP : HEAD), ...ARMS_DOWN.slice(0, 3)], clothes(t), size)}</span>`;

const TOOL = {
  builder: ["swing", ["GGGGG", "GgggG", "..W..", "..W..", "..W..", "..W..", "..W.."], { G: "#5b6484", g: "#aab3cc", W: "#a86f3d" }],
  tester: ["", ["KKKKKKKKKKK", "KCCCCCCCCCK", "KCGCCCCCCCK", "KCCGCCWWWCK", "KCGCCCCCCCK", "KCCCCCCCCCK", "KKKKKKKKKKK", "....KKK....", "..KKKKKKK..", "TTTTTTTTTTT", "TTTTTTTTTTT", ".tt.....tt.", ".tt.....tt."], { K: "#1d2238", C: "#124c50", G: "#7ff0c5", W: "#eafff6", T: "#a86f3d", t: "#7b4d27" }],
  reviewer: ["", ["..KKKK..", ".KLLLLK.", "KLWWLLLK", "KLWLLLLK", "KLLLLLLK", "KLLLLLLK", ".KLLLLK.", "..KKKK..", "...WW...", "...WW...", "...WW...", "...WW..."], { K: "#1d2238", L: "#bfe6f5", W: "#f4f0ff" }],
  lead: ["", ["PPPPPPPPP", "PwwwPwwwP", "PPPPPPPPP", "PwPPwwPwP", "PwPPwwPwP", "PPPPPPPPP", "TTTTTTTTT", "TTTTTTTTT", ".tt...tt.", ".tt...tt."], { P: "#3d7fd6", w: "#dcebff", T: "#a86f3d", t: "#7b4d27" }],
};
const TABLE = [["TTTTTTTTTTTTTTTTTT", "TTTTTTTTTTTTTTTTTT", ".tt............tt.", ".tt............tt.", ".tt............tt.", ".tt............tt."], { T: "#a86f3d", t: "#7b4d27" }];
const ZZ = [["....WWWW", "......W.", ".....W..", "WWW.WWWW", ".W......", "WWW....."], { W: "#fdf6e3" }];
const TAIL = [["OWWWWO", "OWWWO.", "OWWO..", "OWO...", "OO...."], { O: "var(--out)", W: "oklch(0.985 0.012 90)" }];
const CRATE = ["OOOOOOOOOO", "OaaaaaaaaO", "OaOccccOaO", "OacOccOcaO", "OaccOOccaO", "OaccOOccaO", "OacOccOcaO", "OaOccccOaO", "OaaaaaaaaO", "OOOOOOOOOO"];
const WOOD = { O: "#7b4d27", a: "#d59a5c", c: "#bb7f45" }, GREEN = { O: "#1d6b45", a: "#7fdca5", c: "#46b87b" }, GREY = { O: "#6b7290", a: "#b9bfd4", c: "#9aa2bd" };
const ICON = {
  shop: [".....XX.", ".....XX.", "X..X.XX.", "XX.XXXX.", "XXXXXXXX", "XX.XX.XX", "XXXXXXXX", "XXXXXXXX"],
  board: ["XX.XX.XX", "XX.XX.XX", "XX.XX.XX", "XX.XX.XX", "XX.XX...", "XX.XX...", "XX......", "XX......"],
  line: ["XXXX....", "XXXX....", "........", "..XXXX..", "..XXXX..", "........", "....XXXX", "....XXXX"],
};
const crate = (state) => state === "on" ? sprite(CRATE, WOOD, 4) : `<svg width="40" height="40" viewBox="0 0 10 10" aria-hidden="true"><rect x=".5" y=".5" width="9" height="9" fill="${state === "cur" ? "rgb(255 236 190 / .4)" : "none"}" stroke="rgb(255 244 220 / .75)" stroke-dasharray="2 1.35"/></svg>`;

/* ---------- Workshop */
const PER_FLOOR = 3;
function bench(t) {
  if (!t) return `<div class="bench free"><div class="room"><div class="table">${sprite(...TABLE, 4)}</div></div><div class="plate"><span>Free</span></div></div>`;
  const [on, all] = t.parts;
  const row = `<span class="parts ${all > 6 ? "small" : ""}">${many(upTo(Math.min(all, 24)), (i) => crate(i < on ? "on" : i === on && t.working ? "cur" : "off"))}</span>`;
  const name = `style="view-transition-name:${t.move}"`;
  let scene;
  if (t.quiet) scene = `<span class="wk" ${name}>${worker(ASLEEP, ARMS_DOWN, t)}</span><span class="zz">${sprite(...ZZ, 4)}</span>${row}`;
  else if (t.ask) scene = `<span class="wk wave" ${name}><span class="a">${worker(HEAD, ARMS_UP, t)}</span><span class="b">${worker(HEAD, ONE_ARM, t)}</span></span>${row}`;
  else if (!t.working) scene = `<span class="wk" ${name}>${worker(HEAD, ARMS_DOWN, t)}</span>${row}`;
  else {
    const [cls, ...tool] = TOOL[t.worker];
    scene = `<span class="wk work" ${name}>${worker(HEAD, ONE_ARM, t)}</span><span class="tool ${cls}">${sprite(...tool, t.worker === "reviewer" ? 4 : 5)}</span>${row}`;
  }
  return `<button class="bench ${t.ask ? "asks" : ""}" data-pick="${esc(t.id)}"><span class="room">${scene}${t.ask ? `<span class="say"><span>${esc(t.ask)}</span>${sprite(...TAIL, 4)}</span>` : ""}</span>
    <span class="plate"><strong>${esc(t.title)}</strong><span>${t.ask ? `${t.quiet ? "Quiet" : "Waiting"} for ${time(t.since)}` : `${esc(t.doing)}, ${time(t.since)}`}</span></span></button>`;
}
function shop(d) {
  const work = d.tickets.some((t) => t.working);
  const floor = (p) => {
    // In the order they started, so a worker stays at the same bench
    const mine = d.tickets.filter((t) => t.repo === p.id).sort((a, b) => a.started - b.started);
    const rows = Math.max(1, Math.ceil(mine.length / PER_FLOOR));
    return `<section class="floor ${mine.length ? "" : "off"}" style="--p:${p.hue};--rows:${rows};--long:${Math.max(...p.name.split(/[-_/ ]/).map((w) => w.length))}"><h2>${esc(p.name)}</h2>${many(upTo(rows * PER_FLOOR), (n) => bench(mine[n]))}</section>`;
  };
  const nexts = d.next.slice(0, 5), done = d.merged.slice(0, 5);
  return `<main class="view shop"><div class="house">
    <div class="stack">${work ? `<i class="puff"></i><i class="puff"></i><i class="puff"></i>` : ""}</div>
    ${many(d.repos, floor)}
    <section class="yard">
      <div><h2>Up next</h2><div class="crates">${many(nexts, () => `<div>${sprite(CRATE, GREY, 5)}</div>`)}</div></div>
      <div><h2>Merged</h2><div class="crates">${many(done, () => `<div>${sprite(CRATE, GREEN, 5)}</div>`)}</div></div>
      <div class="belt ${work ? "on" : ""}"></div>
      <ul class="names">${many(nexts, (t) => `<li>${esc(t.title)}<span>${esc(t.state)}</span></li>`)}</ul>
      <ul class="names">${many(done, (t) => `<li>${esc(t.title)}<span>${dayOf(t.at)}</span></li>`)}</ul>
    </section></div><div class="earth"></div></main>`;
}

/* ---------- Board */
const segments = ([on, all]) => all > 12
  ? `<span class="prog many"><i class="on" style="--n:${on}"></i><i style="--n:${all - on}"></i></span>`
  : `<span class="prog">${many(upTo(all), (i) => `<i class="${i < on ? "on" : i === on ? "cur" : ""}"></i>`)}</span>`;
const tag = (t) => `<span class="tag" style="--p:${t.hue}">${esc(t.repoName)}</span>`;
function board(d) {
  const col = (cls, name, n, cards) => `<section class="col ${cls} ${cards ? "" : "empty"}"><h2>${name}${n ? `<i>${n}</i>` : ""}</h2><ul>${cards}</ul></section>`;
  const live = (t) => `<li><button class="card ${t.ask ? "ask" : ""} ${t.worker}" data-pick="${esc(t.id)}"><strong>${esc(t.title)}</strong>${tag(t)}
    ${t.bar ? segments(t.bar) : ""}<span class="what">${esc(t.ask ?? t.doing)}</span>
    <span class="foot"><span>${esc(t.key)}</span><span class="t">${time(t.since)}</span>${face(t)}</span></button></li>`;
  const still = (t, foot) => `<li class="card"><strong>${esc(t.title)}</strong>${foot}</li>`;
  return `<main class="view board"><div class="cols">
    ${col("wait", "Up next", d.next.length, many(d.next.slice(0, 5), (t) => still(t, `${tag(t)}<span class="foot"><span>${esc(t.key)}</span><span class="t">${esc(t.state)}</span></span>`)) + (d.next.length > 5 ? `<li class="more">${d.next.length - 5} more</li>` : ""))}
    ${many(STAGES, ([cls, name, steps]) => { const list = d.tickets.filter((t) => steps.includes(t.step)); return col(cls, name, list.length, many(list, live)); })}
    ${col("done", "Merged", 0, many(d.merged.slice(0, 5), (t) => still(t, `<span class="foot">${tag(t)}<span class="t">${dayOf(t.at)}</span></span>`)))}
  </div></main>`;
}

/* ---------- Timeline: from when the oldest ticket started, up to a day back */
const clock = (t) => new Date(t).toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
function line(d) {
  const now = Math.floor(Date.now() / MIN) * MIN;
  const start = Math.max(now - DAY, Math.min(now - 2 * HOUR, ...d.tickets.map((t) => t.started)));
  const x = (t) => ((Math.min(Math.max(t, start), now) - start) / (now - start)) * 100;
  const gap = [0.5, 1, 2, 3, 6].map((h) => h * HOUR).find((h) => (now - start) / h <= 8) ?? 6 * HOUR;
  const hours = [];
  for (let t = midnight(start); t < now - gap * 0.4; t += gap) if (t > start) hours.push(t);
  const block = (b) => (b.to ?? now) <= start ? "" : `<span class="blk ${b.who} ${b.to ? "" : "live"}" style="left:${x(b.from).toFixed(2)}%;width:max(3px, calc(${(x(b.to ?? now) - x(b.from)).toFixed(2)}% - ${b.to ? 2 : 0}px))">${b.label ? `<span>${esc(b.label)}</span>` : ""}</span>`;
  const lane = (t) => `<button class="lane" data-pick="${esc(t.id)}"><span class="n"><strong>${esc(t.title)}</strong>${tag(t)}</span>
    <span class="past">${many(t.blocks, block)}</span>
    <span class="state ${t.ask ? "you" : t.working ? t.worker : "held"}">${face(t)}<span><strong>${esc(t.ask ?? t.doing)}</strong><span>${t.quiet ? "Quiet for " : t.ask ? "Waiting " : ""}${time(t.since)}${t.ask ? "" : " so far"}</span></span></span></button>`;
  const chips = (list, more, word) => `${many(list.slice(0, 5), (t) => `<li>${esc(t.title)}<span>${esc(word(t))}</span></li>`)}${more > 0 ? `<li>${more} more</li>` : ""}`;
  return `<main class="view line"><div class="sheet"><div class="key">${many(Object.entries(WHO), ([k, v]) => `<span class="${k}">${v}</span>`)}</div>
    ${d.tickets.length ? `<div class="hours">${many(hours, (h) => `<span style="left:${x(h).toFixed(2)}%">${clock(h)}</span>`)}<span class="nowtag">Now ${clock(now)}</span></div>
      <div class="lanes"><div class="rules">${many(hours, (h) => `<i style="left:${x(h).toFixed(2)}%"></i>`)}<i class="nowline"></i></div>${many(d.tickets, lane)}</div>` : `<p class="calm">Nothing is running, and nothing needs you.</p>`}</div>
    <div class="under">${d.next.length ? `<section><h2>Up next</h2><ul class="chips">${chips(d.next, d.next.length - 5, (t) => t.state)}</ul></section>` : ""}
      ${d.merged.length ? `<section><h2>Merged</h2><ul class="chips done">${chips(d.merged, 0, (t) => dayOf(t.at))}</ul></section>` : ""}</div></main>`;
}

/* ---------- The ticket you clicked on */
const MARK = {
  done: `<circle cx="9" cy="9" r="8" fill="var(--ok)"/><path d="m5.5 9.3 2.3 2.2 4.6-4.8" fill="none" stroke="var(--card)" stroke-width="1.8"/>`,
  cur: `<circle cx="9" cy="9" r="8" fill="var(--cur)"/><circle cx="9" cy="9" r="3" fill="var(--card)"/>`,
  later: `<circle cx="9" cy="9" r="7" fill="none" stroke="var(--dim)" stroke-width="1.5"/>`,
};
const link = (href, words) => `<a href="${esc(href)}" target="_blank" rel="noreferrer">${esc(words)}</a>`;
const why = (list) => `<ul class="why">${many(list, ([a, b]) => `<li>${esc(a)}${b ? `<span>${esc(b)}</span>` : ""}</li>`)}</ul>`;
function drawer(t) {
  const step = (s, i) => {
    const k = i + 1 < t.step ? "done" : i + 1 === t.step ? "cur" : "later";
    const said = t.progress[i] ? esc(t.progress[i]) : "";
    return `<li class="${k}" ${k === "cur" ? 'aria-current="step"' : ""}><svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true">${MARK[k]}</svg><div>${s}${said ? `<span>${said}${k === "cur" && t.working ? `, ${time(t.since)} so far` : ""}</span>` : ""}</div></li>`;
  };
  const facts = [
    t.branch && ["Branch", esc(t.branch)],
    t.pr && ["Pull request", t.pr.url ? link(t.pr.url, `#${t.pr.number} on GitHub`) : `#${Number(t.pr.number)}`],
    t.proof && ["Proof page", link(t.proof, "Open the proof page")],
    t.port && ["App", link(`http://localhost:${Number(t.port)}`, `localhost:${Number(t.port)}`)],
  ].filter(Boolean);
  return `<button class="x" data-close aria-label="Close"><svg width="18" height="18" viewBox="0 0 18 18" aria-hidden="true"><path d="M4 4l10 10M14 4 4 14" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/></svg></button>
    <div class="who">${face(t, 4, false)}<div><h2 id="dt" tabindex="-1">${esc(t.title)}</h2><p>${esc(t.key)}${tag(t)}</p></div></div>
    ${t.ask ? `<section><h3 class="hot">${esc(t.ask)}</h3>${t.detail ? `<p>${esc(t.detail)}</p>` : ""}${t.todo.length ? `<ol class="todo">${many(t.todo, (l) => `<li>${esc(l)}</li>`)}</ol>` : ""}<p class="reply">${esc(t.reply)}</p></section>` : ""}
    <section><h3>Progress</h3><ol class="steps" style="--cur:var(--${t.ask ? "hot" : "fg"})">${STEPS.map(step).join("")}</ol></section>
    ${t.decisions.length ? `<section><h3>Decided without asking you</h3>${why(t.decisions.slice(0, 5))}${t.decisions.length > 5 ? `<details><summary>${t.decisions.length - 5} earlier</summary>${why(t.decisions.slice(5))}</details>` : ""}</section>` : ""}
    ${facts.length ? `<section><h3>Details</h3><dl class="facts">${many(facts, ([k, v]) => `<dt>${k}</dt><dd>${v}</dd>`)}</dl></section>` : ""}`;
}

/* ---------- The key behind the "?": only what's on the view you're looking at */
const BUBBLE = [["..WWWWWWWW..", ".WWWWWWWWWW.", ".WWKKKKKKWW.", ".WWWWWWWWWW.", ".WWKKKKWWWW.", ".WWWWWWWWWW.", "..WWWWWWWW..", "...WW.......", "...W........"], { W: "#fdf6e3", K: "#1d2238" }];
const hat = (w) => face({ worker: w, face: 0 }, 2, false);
const KEY = {
  shop: [
    ["The boxes beside a worker are the parts of that ticket", [[crate("on"), "Built"], [crate("cur"), "Being built now"], [crate("off"), "Not finished yet"]]],
    ["The boxes on the belt are whole tickets", [[sprite(CRATE, GREY, 3), "Up next"], [sprite(CRATE, GREEN, 3), "Merged"]]],
    ["Signs to look for", [[sprite(...BUBBLE, 2), "Needs you"], [sprite(...ZZ, 3), "Gone quiet, so check that session"], [sprite(HEAD, clothes({ worker: "builder", face: 0 }), 2), "Hands down: waits for something else, not for you"]]],
  ],
  board: [
    ["On a card", [['<i class="orange"></i>', "An orange card needs you"], [`<span class="builder">${segments([1, 3])}</span>`, "Parts built, or checks passed while testing"], ["<b>9 min</b>", "Time on this step, or time waiting for you"]]],
  ],
  line: [
    ["On a row", [['<i class="blk builder"></i>', "Someone worked on it. The colours are listed above the rows"], ['<i class="blk you"></i>', "It was waiting for you"], ['<i class="now"></i>', "Now. What's happening to the ticket is on the right"]]],
  ],
};
const keyFor = (v) => many([...KEY[v], ["Hats show the kind of work", [[hat("lead"), "Planning"], [hat("builder"), "Building"], [hat("tester"), "Testing"], [hat("reviewer"), "Reviewing"]]]],
  ([title, rows]) => `<section><h2>${title}</h2><ul>${many(rows, ([icon, words]) => `<li><span class="ico" aria-hidden="true">${icon}</span>${words}</li>`)}</ul></section>`);

/* ---------- One page, three views of the same tickets */
const VIEWS = { shop: ["Workshop", shop], board: ["Board", board], line: ["Timeline", line] };
const saved = { get() { try { return localStorage.factoryView; } catch { return null; } }, set(v) { try { localStorage.factoryView = v; } catch { /* storage is off: open on the workshop */ } } };
const calm = matchMedia("(prefers-reduced-motion: reduce)"), night = matchMedia("(prefers-color-scheme: dark)");
const $ = (id) => document.getElementById(id);
const panel = document.querySelector(".drawer");
let view = [location.hash.slice(1), saved.get()].find((v) => Object.hasOwn(VIEWS, v ?? "")) ?? "shop";
let state = null, repo = "", picked = null, lost = 0;

$("tabs").innerHTML = many(Object.entries(VIEWS), ([k, [name]]) => `<button data-view="${k}">${sprite(ICON[k], { X: "currentColor" }, 2)}${name}</button>`);

/* What the server sent, as the views use it */
function read({ repos }) {
  const faceOf = (key) => [...key].reduce((n, c) => (n * 31 + c.charCodeAt(0)) % 997, 7) % 3;
  const all = { repos: repos.map((r, i) => ({ id: r.id, name: r.name, hue: HUES[i % HUES.length] })), tickets: [], next: [], merged: [], problems: [] };
  repos.forEach((r, i) => {
    const mine = { repo: r.id, repoName: r.name, hue: all.repos[i].hue };
    for (const k of ["next", "merged"]) all[k].push(...r[k].map((t) => ({ ...t, ...mine })));
    all.tickets.push(...r.tickets.map((t) => ({ ...t, ...mine, worker: t.by, quiet: t.state === "quiet", working: t.state === "working", face: faceOf(t.key), move: `w-${t.id.replace(/[^\w-]/g, "_")}` })));
    all.problems.push(...r.problems.map((p) => `${r.name}: ${p}`));
  });
  all.merged.sort((a, b) => b.at - a.at);
  // What needs you comes first, longest waiting at the top
  all.tickets.sort((a, b) => !a.ask - !b.ask || (a.ask ? a.since - b.since : a.started - b.started));
  return all;
}

/* Puts `html` in `el` only when it changed, keeping the scroll place, what was opened and what had focus */
const drawn = new Map();
function put(el, html) {
  if (drawn.get(el) === html) return;
  drawn.set(el, html);
  const at = el.contains(document.activeElement) ? document.activeElement : null, held = at && Object.entries(at.dataset)[0];
  const words = !held && at?.matches("a, summary") ? at.textContent : null, opened = [...el.querySelectorAll("details")].map((d) => d.open);
  const scroller = el.id === "view" ? el.firstElementChild : el, [top, left] = [scroller?.scrollTop, scroller?.scrollLeft];
  const inTitle = at?.id === "dt";
  el.innerHTML = html;
  el.querySelectorAll("details").forEach((d, i) => (d.open = opened[i] ?? false));
  const now = el.id === "view" ? el.firstElementChild : el;
  if (now && top !== undefined) [now.scrollTop, now.scrollLeft] = [top, left];
  if (held) [...el.querySelectorAll(`[data-${held[0]}]`)].find((b) => b.dataset[held[0]] === held[1])?.focus({ preventScroll: true });
  if (words) [...el.querySelectorAll("a, summary")].find((b) => b.textContent === words)?.focus({ preventScroll: true });
  if (inTitle) $("dt")?.focus({ preventScroll: true });
}
function tick() {
  for (const t of document.querySelectorAll("time[data-since]")) {
    const words = lasted(Math.max(0, Date.now() - Number(t.dataset.since)));
    if (t.textContent !== words) t.textContent = words;
  }
}

function draw() {
  document.documentElement.dataset.theme = night.matches ? "dark" : "light";
  const problems = [...(lost > 1 ? ["This page has stopped updating. Type /factory in Claude Code to start it again."] : []), ...(state?.problems ?? [])];
  put($("notes"), many(problems, (p) => `<li>${esc(p)}</li>`));
  if (!state) return;
  if (!state.repos.some((r) => r.id === repo)) repo = "";
  const keep = (list) => list.filter((t) => !repo || t.repo === repo);
  const shown = keep(state.tickets), asks = state.tickets.filter((t) => t.ask), n = keep(asks).length, busy = shown.filter((t) => t.working).length;
  put($("projects"), state.repos.length < 2 ? "" : many([{ id: "", name: "All repos" }, ...state.repos], (p) => `<button data-repo="${esc(p.id)}">${esc(p.name)}${asks.some((t) => t.repo === p.id) ? `<i title="Something here needs you"></i>` : ""}</button>`));
  $("projects").hidden = state.repos.length < 2;
  for (const [attr, value] of [["data-view", view], ["data-repo", repo]]) for (const b of document.querySelectorAll(`[${attr}]`)) b.setAttribute("aria-pressed", b.getAttribute(attr) === value);
  put($("sum"), n || busy ? `${n ? `<b>${count(n, "needs", "need")} you</b>` : ""}${busy ? `<span>${busy} working</span>` : ""}` : "<span>Nothing is running</span>");
  document.title = `${asks.length ? `(${asks.length}) ` : ""}Factory`;
  put($("view"), VIEWS[view][1]({ repos: state.repos.filter((r) => !repo || r.id === repo), tickets: shown, next: keep(state.next), merged: keep(state.merged) }));
  const open = shown.find((t) => t.id === picked);
  if (open) put(panel, drawer(open));
  else if (picked) closeTicket();
  tick();
}
/* The workers walk from one view to the next, so you can follow a ticket across */
const redraw = () => document.startViewTransition && !calm.matches ? document.startViewTransition(draw) : draw();

function openTicket(id) {
  picked = id;
  put(panel, ""); // nothing opened in the last ticket stays open in this one
  draw();
  panel.scrollTop = 0;
  panel.classList.add("open");
  $("dt").focus({ preventScroll: true });
}
function closeTicket() {
  const id = picked;
  picked = null;
  panel.classList.remove("open");
  [...document.querySelectorAll("[data-pick]")].find((b) => b.dataset.pick === id)?.focus({ preventScroll: true });
}
document.addEventListener("click", (e) => {
  const at = e.target.closest("button")?.dataset ?? {};
  if (at.view) { view = at.view; saved.set(view); if (picked) closeTicket(); redraw(); }
  else if (at.repo !== undefined) { repo = at.repo; redraw(); }
  else if (at.pick) at.pick === picked ? closeTicket() : openTicket(at.pick);
  else if (picked && (at.close !== undefined || !e.target.closest(".drawer, #key, .ask-key"))) closeTicket();
});
document.addEventListener("keydown", (e) => { if (e.key === "Escape" && picked && !$("key").matches(":popover-open")) closeTicket(); });
$("key").addEventListener("beforetoggle", (e) => {
  if (e.newState !== "open") return;
  const at = document.querySelector(".ask-key").getBoundingClientRect();
  $("key").innerHTML = keyFor(view);
  $("key").style.top = `${at.bottom + 8}px`;
  $("key").style.right = `${Math.max(12, document.documentElement.clientWidth - at.right)}px`;
});
night.addEventListener("change", draw);

let tagged = "", timer = 0;
async function ask() {
  clearTimeout(timer);
  try {
    const r = await fetch("api/state", { headers: tagged ? { "if-none-match": tagged } : {}, signal: AbortSignal.timeout(5000) });
    if (r.status === 200) {
      state = read(await r.json());
      tagged = r.headers.get("etag") ?? "";
    } else if (r.status !== 304) throw new Error(`answered ${r.status}`);
    lost = 0;
  } catch {
    lost++;
  }
  draw();
  timer = setTimeout(ask, 2000);
}
document.addEventListener("visibilitychange", () => { if (!document.hidden) ask(); });
draw();
ask();
