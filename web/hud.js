"use strict";

/* ================================================================ state + helpers */

const S = {
  mode: null, day: null, clock: null, phase: null, scan: {}, picks: [], radar: [], strip: [],
  feed: [], calendar: { macro: [], earnings: [] }, voice: { on: false }, jarvis: {}, sources: {},
  focus: null, detail: null, filter: "all", sectors: [],
};
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
const NY_HMS = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23" });
const NY_HM = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
const NY_DAY = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", month: "short", day: "numeric" });

const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const icon = (id, cls = "") => `<svg class="${cls}" aria-hidden="true"><use href="#${id}"/></svg>`;
const px = (v) => v == null || !isFinite(v) ? "—" : Math.abs(v) >= 1000 ? v.toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 }) : Math.abs(v) >= 1 ? v.toFixed(2) : v.toFixed(3);
const pct = (v, d = 1) => v == null || !isFinite(v) ? "—" : (v * 100).toFixed(d) + "%";
const spct = (v, d = 1) => v == null || !isFinite(v) ? "—" : (v >= 0 ? "+" : "−") + Math.abs(v * 100).toFixed(d) + "%";
const rr = (v) => v == null ? "—" : (v >= 0 ? "+" : "−") + Math.abs(v).toFixed(2) + "R";
const big$ = (v) => { if (v == null) return "—"; const a = Math.abs(v), s = v < 0 ? "−" : "+"; return s + "$" + (a >= 1e9 ? (a / 1e9).toFixed(2) + "B" : a >= 1e6 ? (a / 1e6).toFixed(1) + "M" : (a / 1e3).toFixed(0) + "K"); };
const etTime = (iso) => iso ? NY_HM.format(new Date(iso)) : "";
const simNow = () => { const c = S.clock; if (!c) return Date.now(); return c.frozen ? c.now : c.now + (Date.now() - c.recv) * c.speed; };
const mkClock = (c) => ({ now: Date.parse(c.now), recv: Date.now(), speed: c.speed || 1, frozen: !!c.frozen });
const pickOf = (t) => S.picks.find((p) => p.ticker === t);
// a top setup, or a watchlist ticker that has its own trigger levels today
const trackedOf = (t) => pickOf(t) || (S.strats || []).find((x) => x.ticker === t) || (S.watch || []).find((w) => w.ticker === t && w.entry != null);
// a setup's id: a ticker can be a scanner pick and a strategy setup (SPY 30-minute) at once
const keyOf = (p) => p.key || p.ticker;
const findKey = (k) => S.picks.find((p) => keyOf(p) === k) || (S.strats || []).find((p) => keyOf(p) === k) || (S.watch || []).find((p) => keyOf(p) === k);
const STATUS = { forming: "Range forming", armed: "Armed", triggered: "Triggered", win: "Target", loss: "Stopped", timeout: "Flat 3:30", no_trigger: "Expired", no_setup: "No setup" };
// Trade-plan clock from config.py (sent as S.rules); defaults match config if it's missing.
const RULES = () => S.rules || { trigger_min: 720, trigger: "12:00", trigger_words: "noon", flat: "3:30", exit_words: "flat by 3:30", timeout_label: "Flat 3:30" };
function applyRules() {
  const R = RULES();
  STATUS.timeout = R.timeout_label;
  if (RIB.cut !== R.trigger_min) { RIB.cut = R.trigger_min; RIB.dirty = true; }
}
const chip = (st) => `<span class="chip ${st}">${STATUS[st] || st}</span>`;
const post = (url, body) => fetch(url, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body || {}) }).then((r) => r.json()).catch(() => ({}));
const title = (s) => String(s || "").toLowerCase().replace(/\b\w/g, (c) => c.toUpperCase());

class Spring {
  constructor(v, k = 26, c = 10.2) { this.v = v; this.t = v; this.vel = 0; this.k = k; this.c = c; }
  // small sub-steps: one big step after dropped frames (a background tab) makes the spring blow up
  step(dt) { while (dt > 1e-6) { const h = Math.min(dt, 1 / 90); const a = (this.t - this.v) * this.k - this.vel * this.c; this.vel += a * h; this.v += this.vel * h; dt -= h; } }
  set(t) { this.t = t; }
  snap(t) { this.v = this.t = t; this.vel = 0; }
  get busy() { return Math.abs(this.t - this.v) > 0.0015 || Math.abs(this.vel) > 0.0015; }
}

/* ================================================================ the world: pages are scenes in one 3D space
   Jarvis sits to the left of the deck and the wire to the right. Sectors are one step deeper, tickers two.
   Moving between them flies the camera, so the old page's glass slides or rushes past while the new one arrives. */

const POS = { premarket: [-2, 0], jarvis: [-1, 0], command: [0, 0], wire: [1, 0], history: [2, 0], sector: [0, 1], ticker: [0, 2] };
const SC = {};
let route = { page: "command" };
let flat = false;

function sceneInit() {
  for (const el of $$(".scene")) {
    SC[el.dataset.scene] = {
      el, name: el.dataset.scene, on: false, dirty: true,
      panels: [...el.children].map((p) => ({ el: p, d: +p.dataset.d || 1, base: p.dataset.base || "" })),
      x: new Spring(0), z: new Spring(0),
    };
  }
}

function showScene(s) { s.on = true; s.dirty = true; s.el.classList.add("on"); s.el.classList.remove("leaving"); s.el.removeAttribute("aria-hidden"); }
function hideScene(s) { s.on = false; s.el.classList.remove("on", "leaving"); s.el.setAttribute("aria-hidden", "true"); }

function applyScene(s) {
  s.dirty = false;
  const W = innerWidth;
  for (const p of s.panels) {
    if (flat) { p.el.style.transform = ""; p.el.style.opacity = ""; continue; }
    const xv = s.x.v * p.d, zv = s.z.v * p.d;
    const o = Math.max(0, Math.min(1, 1 - Math.abs(xv) * 1.45 - (zv < 0 ? -zv * 2.3 : zv * 1.55)));
    const tx = reduced ? 0 : xv * W * 0.56, tz = reduced ? 0 : -zv * 820;
    p.el.style.transform = `translate3d(${tx.toFixed(1)}px,0,${tz.toFixed(1)}px) ${p.base}`;
    p.el.style.opacity = o.toFixed(3);
  }
}

function stepScenes(dt) {
  for (const s of Object.values(SC)) {
    if (!s.on) continue;
    const active = s.name === route.page;
    const moving = s.x.busy || s.z.busy;
    if (moving) { s.x.step(dt); s.z.step(dt); }
    if (!active && (!moving || flat)) { hideScene(s); continue; }
    if (moving || s.dirty) applyScene(s);
  }
}

const sameRoute = (a, b) => a.page === b.page && (a.ticker || "") === (b.ticker || "") && (a.sector || "") === (b.sector || "");

function go(next, { push = true } = {}) {
  if (sameRoute(next, route)) return;
  const prev = route;
  route = next;
  const A = SC[prev.page], B = SC[next.page];
  let v = A === B ? [0, 0.75] : [POS[next.page][0] - POS[prev.page][0], POS[next.page][1] - POS[prev.page][1]];
  v = v.map((c) => Math.max(-1, Math.min(1, c)));
  if (A !== B) { A.x.set(-v[0]); A.z.set(-v[1]); A.el.classList.add("leaving"); }
  if (!B.on || A === B) { B.x.snap(v[0]); B.z.snap(v[1]); }
  B.x.set(0); B.z.set(0);
  if (next.page === "ticker") S.focus = next.ticker;
  if (next.page !== "history" && S.tt) EXT.tt(null);
  showScene(B);
  document.body.dataset.page = next.page;
  renderRoute();
  World.view(next);
  updateNav();
  if (push) history.pushState(next, "", hashOf(next));
  if (next.page === "ticker" && next.ticker) { post("/api/focus", { ticker: next.ticker }); loadDetail(next.ticker); }
}

function dive(t) {
  if (!t) return;
  if (route.page === "ticker" && route.ticker === t) return;
  const from = route.page === "ticker" ? route.from : route.page;
  const sector = route.page === "sector" ? route.sector : route.page === "ticker" ? route.sector : undefined;
  if (t !== S.focus) { S.focus = t; S.detail = null; }
  go({ page: "ticker", ticker: t, from, sector });
  renderPicks();
}

/* flying over another district while inside one swaps the side panel without moving the camera */
function roamTo(sec) {
  if (route.page !== "sector" || route.sector === sec) return;
  route = { page: "sector", sector: sec };
  history.replaceState(route, "", hashOf(route));
  renderRoute();
  updateNav();
}

function back() {
  if (route.page === "ticker") {
    if (route.from === "sector" && route.sector) go({ page: "sector", sector: route.sector });
    else go({ page: route.from && route.from !== "ticker" ? route.from : "command" });
  } else if (route.page !== "command") go({ page: "command" });
}

function hashOf(r) {
  if (r.page === "ticker") return `#/ticker/${encodeURIComponent(r.ticker)}`;
  if (r.page === "sector") return `#/sector/${encodeURIComponent(r.sector)}`;
  if (r.page === "command") return "#/";
  return `#/${r.page}`;
}
function parseHash() {
  const [, a, b] = (location.hash || "").split("/");
  if (a === "ticker" && b) return { page: "ticker", ticker: decodeURIComponent(b).toUpperCase(), from: "command" };
  if (a === "sector" && b) return { page: "sector", sector: decodeURIComponent(b) };
  if (a === "wire" || a === "jarvis" || a === "history" || a === "premarket") return { page: a };
  return { page: "command" };
}

function updateNav() {
  const tab = route.page === "sector" || route.page === "ticker" ? "command" : route.page;
  const btns = $$("#nav button");
  btns.forEach((b, i) => {
    const on = b.dataset.go === tab;
    if (on) b.setAttribute("aria-current", "page"); else b.removeAttribute("aria-current");
    if (on) $("#nav-ind").style.transform = `translateX(${i * 80}px)`;
  });
}

// where things sit on screen, ignoring the 3D transforms (so we always measure the resting layout)
function layoutRect(el) {
  let x = 0, y = 0, n = el;
  while (n) { x += n.offsetLeft; y += n.offsetTop; n = n.offsetParent; }
  return { x, y, w: el.offsetWidth, h: el.offsetHeight };
}
const slotOf = (page) => SC[page].el.querySelector(".brain-slot");
function areaFor(r) {
  const slot = slotOf(r.page);
  const a = layoutRect(slot);
  if (flat) return { x: 0, y: 0, w: innerWidth, h: Math.min(innerHeight, 460) };
  return a;
}
function blockedFor(r) {
  const out = [layoutRect($("#top"))];
  for (const p of SC[r.page].panels) if (!p.el.classList.contains("brain-slot")) out.push(layoutRect(p.el));
  for (const h of slotOf(r.page).children) if (h.offsetWidth && h.textContent.trim()) out.push(layoutRect(h));
  return out;
}

/* ================================================================ history: every past day the scanner could have run
   The server grades the scanner's rules on each past day (top 10 by score, as it would have ranked them) and writes a
   few notes on what separated that day's winners from its stops. The page loads it once, on first visit. */

const H = { data: null, loading: false, sel: null, idx: new Map(), built: false };
const HRES = { w: ["win", "Target"], l: ["loss", "Stopped"], t: ["timeout", "Stalled"], n: ["no_trigger", "No breakout"] };
const MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const DAY_NAMES = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const ymd = (s) => { const [y, m, d] = s.split("-").map(Number); return new Date(Date.UTC(y, m - 1, d)); };
const longDate = (s) => { const t = ymd(s); return `${DAY_NAMES[t.getUTCDay()]}, ${MONTH_NAMES[t.getUTCMonth()].slice(0, 3)} ${t.getUTCDate()} ${t.getUTCFullYear()}`; };
const signR = (v) => (v > 0 ? "+" : v < 0 ? "−" : "") + Math.abs(v).toFixed(1) + "R";

function heat(d) {
  if (d.hit + d.stop + d.out === 0) return "h-none";
  if (d.hit === 0) return d.stop >= 3 ? "h-bad" : "h-0";
  return d.hit <= 2 ? "h-1" : d.hit <= 4 ? "h-2" : "h-3";
}

function loadHistory(force = false) {
  if (H.loading || (H.data && !force)) return;
  H.loading = true;
  renderHistory();
  fetch("/api/history").then((r) => r.json()).then((d) => {
    if (!d || !d.days || !d.days.length) return;
    H.data = d; H.built = false;
    H.idx = new Map(d.days.map((x, i) => [x.d, i]));
    if (!H.sel || !H.idx.has(H.sel)) H.sel = d.days[0].d;
  }).catch(() => {}).finally(() => { H.loading = false; renderHistory(); });
}

function renderHistory() {
  const d = H.data;
  if (!d) {
    const msg = H.loading || S.history_ready ? `<b>Loading history</b>Grading every past day...`
      : S.scan?.status === "error" ? `<b>No history</b>The scan failed, so there's nothing graded yet.`
      : `<b>Grading past days</b>History fills in a few seconds after the scan grades the last three years.`;
    $("#hist-months").innerHTML = `<div class="hist-empty">${msg}</div>`;
    $("#hist-day").innerHTML = "";
    $("#hist-pat").innerHTML = "";
    $("#hist-stat").innerHTML = $("#hist-recent").innerHTML = $("#hist-note").textContent = $("#hist-pat-note").textContent = "";
    $("#hist-key").innerHTML = "";
    return;
  }
  const T = d.total;
  $("#hist-note").textContent = `${T.days} days · top ${d.top_n} each`;
  $("#hist-stat").innerHTML = `<div class="stat-k">Days graded</div><div class="stat-v"><b>${T.days}</b><span>trading days</span></div>
    <div class="stat-s">Backtest: the scanner's rules on each day,<br>its top ${d.top_n} by score.</div>`;
  const recent = T.recent_hits_per_day, avg = T.hits_per_day;
  $("#hist-recent").innerHTML = `<div class="stat-k">Targets hit a day</div><div class="stat-v"><span>average</span><b>${avg.toFixed(1)}</b></div>
    <div class="stat-s">Last 20 days <b>${recent.toFixed(1)}</b> · best day <b>${T.best}</b><br>${pct(T.win, 0)} of breakouts hit · ${T.zero_days} days with none</div>`;
  if (!H.built) {
    H.built = true;
    $("#hist-key").innerHTML = `<span><i class="h-none"></i>No breakout</span><span><i class="h-bad"></i>Stops won</span><span><i class="h-1"></i>1–2 hit</span><span><i class="h-2"></i>3–4</span><span><i class="h-3"></i>5+</span>`;
    renderHistCal();
    renderHistPatterns();
  }
  renderHistDay();
}

function renderHistCal() {
  const months = new Map();
  for (const day of H.data.days) {
    const k = day.d.slice(0, 7);
    if (!months.has(k)) months.set(k, []);
    months.get(k).push(day);
  }
  let html = "";
  for (const [k, list] of months) {
    const t = ymd(list[0].d), hits = list.reduce((a, x) => a + x.hit, 0), r = list.reduce((a, x) => a + x.r, 0);
    const byDate = new Map(list.map((x) => [x.d, x]));
    // weeks, Monday first; holidays and missing days stay as gaps so columns line up with weekdays
    const days = [...list].reverse(), first = ymd(days[0].d), last = ymd(days[days.length - 1].d);
    const start = new Date(first); start.setUTCDate(start.getUTCDate() - ((start.getUTCDay() + 6) % 7));
    let cells = "";
    for (let c = new Date(start); c <= last; c.setUTCDate(c.getUTCDate() + 1)) {
      const wd = c.getUTCDay();
      if (wd === 0 || wd === 6) continue;
      const key = c.toISOString().slice(0, 10), x = byDate.get(key);
      if (!x) { cells += `<span class="hc gap"></span>`; continue; }
      const lab = `${longDate(x.d)}: ${x.hit} hit target, ${x.stop} stopped, ${x.out} stalled, ${x.none} no breakout`;
      cells += `<button class="hc ${heat(x)}" data-hday="${x.d}" aria-pressed="${x.d === H.sel}" aria-label="${lab}" title="${lab}"><i>${c.getUTCDate()}</i><b>${x.hit}</b></button>`;
    }
    html += `<section class="hm"><div class="hm-head"><b>${MONTH_NAMES[t.getUTCMonth()]} ${t.getUTCFullYear()}</b>
      <span><em>${(hits / list.length).toFixed(1)}</em> a day · <em>${signR(r)}</em></span></div><div class="hm-grid">${cells}</div></section>`;
  }
  $("#hist-months").innerHTML = html;
  const cur = $(`.hc[data-hday="${H.sel}"]`);
  if (cur) cur.scrollIntoView({ block: "nearest" });
}

function renderHistPatterns() {
  const d = H.data, base = d.total.win;
  $("#hist-pat-note").textContent = `${d.total.triggered.toLocaleString()} breakouts · line = ${pct(base, 0)} average`;
  $("#hist-pat").innerHTML = d.patterns.map((p) => {
    const rows = p.rows.filter((r) => r.n >= 20);
    const wins = rows.map((r) => r.win), hi = Math.max(...wins), lo = Math.min(...wins);
    const top = Math.max(0.5, hi + 0.05);
    const spread = hi - lo >= 0.05;
    return `<div class="hp"><h3>${esc(p.title)}</h3><p>${esc(p.note || "Hit rate of breakouts that triggered")}</p>${rows.map((r) => {
      const cls = spread && r.win === hi ? "best" : spread && r.win === lo ? "worst" : "";
      return `<div class="hp-row ${cls}" title="${esc(r.label)}: ${r.n.toLocaleString()} breakouts, ${pct(r.win, 1)} hit target, average ${rr(r.avg_r)}">
        <span class="lb">${esc(r.label)}</span><span class="hp-bar"><i style="width:${(r.win / top * 100).toFixed(1)}%"></i><u style="left:${(base / top * 100).toFixed(1)}%"></u></span>
        <span class="v">${pct(r.win, 0)}</span><span class="n">${r.n >= 1000 ? (r.n / 1000).toFixed(1) + "k" : r.n}</span></div>`;
    }).join("")}</div>`;
  }).join("");
}

function renderHistDay() {
  if (EXT.hist === "mine") return;
  const i = H.idx.get(H.sel), day = H.data?.days[i];
  if (!day) return;
  if (route.page === "history") EXT.tt(day);
  for (const b of $$(".hc[aria-pressed=true]")) b.setAttribute("aria-pressed", "false");
  const cell = $(`.hc[data-hday="${day.d}"]`);
  if (cell) cell.setAttribute("aria-pressed", "true");
  const spy = day.spy > 0 ? `<span class="spy-up">SPY opened up</span>` : day.spy < 0 ? `<span class="spy-down">SPY opened down</span>` : `<span>SPY opened flat</span>`;
  const z = (v) => (v ? "" : " zero");
  const rows = day.picks.map(([t, dir, res, r, rvol, orr], k) => {
    const [cls, label] = HRES[res] || HRES.n;
    const rc = res === "n" ? "" : r > 0 ? "pos" : r < 0 ? "neg" : "";
    return `<div class="hd-row"><span class="rk">${k + 1}</span>
      <span class="tk">${esc(t)}<small>${rvol.toFixed(1)}× vol · ${Math.round(orr * 100)}% range</small></span>
      <span class="sd ${dir > 0 ? "up" : "down"}">${icon(dir > 0 ? "i-up" : "i-down")}${dir > 0 ? "Calls" : "Puts"}</span>
      <span class="rs"><span class="rr ${rc}">${res === "n" ? "—" : rr(r)}</span><span class="chip ${cls}">${label}</span></span></div>`;
  }).join("");
  $("#hist-day").innerHTML = `<div class="hd">
    <div class="hd-top"><span class="hd-date">${longDate(day.d)}</span>
      <span class="hd-nav"><button class="icon-btn small prev" data-hstep="1" aria-label="Day before" title="Day before (←)" ${i >= H.data.days.length - 1 ? "disabled" : ""}>${icon("i-back")}</button>
      <button class="icon-btn small next" data-hstep="-1" aria-label="Day after" title="Day after (→)" ${i <= 0 ? "disabled" : ""}>${icon("i-back")}</button></span></div>
    <div class="hd-tag">${esc(day.tag)}</div>
    <div class="hd-sub">${spy}<span>·</span><span>${day.hit} of ${day.picks.length} hit target</span></div>
    <div class="hd-strip" aria-hidden="true">${day.picks.map(([t, , res], k) => `<span class="${res}" title="#${k + 1} ${esc(t)}: ${(HRES[res] || HRES.n)[1]}">${k + 1}</span>`).join("")}</div>
    <div class="hd-score">
      <div class="s-win${z(day.hit)}"><b>${day.hit}</b><span>Target</span></div>
      <div class="s-loss${z(day.stop)}"><b>${day.stop}</b><span>Stopped</span></div>
      <div class="${z(day.out)}"><b>${day.out}</b><span>Stalled</span></div>
      <div class="${z(day.none)}"><b>${day.none}</b><span>No break</span></div>
      <div class="${day.r > 0 ? "pos" : day.r < 0 ? "neg" : "zero"}"><b>${signR(day.r)}</b><span>Net</span></div></div>
    <div><div class="hd-h">What it showed</div><ul class="hd-lessons">${day.notes.map((n) => `<li>${esc(n)}</li>`).join("")}</ul></div>
    <div><div class="hd-h">The top ${day.picks.length}<em>vol and range: first 5 minutes vs normal</em></div><div class="hd-rows">${rows}</div></div>
    <button class="dive-btn" data-hask>${icon("i-dive")}Ask Jarvis about this day</button>
    <div class="hd-note">Simulated on 5-minute bars: entry on the breakout before ${RULES().trigger_words}, stop at the middle of the opening range, target at 1R (1:1), otherwise out ${RULES().exit_words}. One day is a small sample; the patterns under the city show what holds over all ${H.data.total.days}.</div>
  </div>`;
}

function stepHistory(dir) {
  if (!H.data) return;
  const i = H.idx.get(H.sel) + dir;
  if (i < 0 || i >= H.data.days.length) return;
  H.sel = H.data.days[i].d;
  renderHistDay();
  const cell = $(`.hc[data-hday="${H.sel}"]`);
  if (cell) cell.scrollIntoView({ block: "nearest" });
}

function askAboutDay() {
  const day = H.data?.days[H.idx.get(H.sel)];
  if (!day) return;
  const name = (res) => (HRES[res] || HRES.n)[1].toLowerCase();
  const list = day.picks.filter((p) => p[2] !== "n").map(([t, dir, res, r]) => `${t} ${dir > 0 ? "calls" : "puts"} ${name(res)} (${rr(r)})`).join(", ");
  ask(`Backtest of ${longDate(day.d)} (SPY opened ${day.spy > 0 ? "up" : day.spy < 0 ? "down" : "flat"}): the scanner's top ${day.picks.length} ORB setups went ${day.hit} target, ${day.stop} stopped, ${day.out} stalled, ${day.none} no breakout. ${list ? "Breakouts: " + list + "." : ""} What does a day like that teach about trading opening range breakouts, and what could have flagged it early?`);
}

/* ================================================================ live connection */

function connect() {
  const es = new EventSource("/api/stream");
  const on = (name, fn) => es.addEventListener(name, (e) => fn(JSON.parse(e.data)));
  es.onopen = () => setLink(true);
  es.onerror = () => setLink(false);
  on("state", (d) => {
    const keep = route.page === "ticker" ? route.ticker : null;
    Object.assign(S, d);
    if (keep) S.focus = keep;
    applyRules();
    S.clock = mkClock(d.clock);
    World.sync();
    renderAll();
    if (S.focus) loadDetail(S.focus);
  });
  on("clock", (d) => { S.clock = mkClock(d.clock); S.phase = d.phase; renderPhase(); });
  on("scan", (d) => {
    S.scan = d.scan;
    if (d.picks) S.picks = d.picks;
    if (d.skipped) S.skipped = d.skipped;
    if (d.watch) S.watch = d.watch;
    if (d.strats) S.strats = d.strats;
    if (d.strat_state) S.strat_state = d.strat_state;
    if (d.earn_cal) S.earn_cal = d.earn_cal;
    if (d.radar || d.watch) { if (d.radar) S.radar = d.radar; World.sync(); }
    if (d.focus && !S.focus) setFocus(d.focus, false);
    renderPicks(); renderRadarOverlay(); renderFocus(); renderSuggestions(); renderCtx();
    if (route.page === "sector") renderSector();
  });
  on("picks", (list) => {
    for (const u of list) {
      const p = findKey(u.key || u.ticker);
      if (!p) continue;
      if (u.status && p.status && u.status !== p.status) EXT.fx(u.ticker, u.status);
      Object.assign(p, u);
    }
    renderPicks(); renderRadarOverlay(); renderCtx();
    if (pickOf(S.focus)) renderFocus();
    if (route.page === "sector") renderSector();
  });
  on("strats", (d) => {
    S.strats = d.strats || [];
    if (d.state) S.strat_state = d.state;
    if (d.budget) S.budget = d.budget;
    if (d.earn_cal) S.earn_cal = d.earn_cal;
    World.sync(); renderWorlds();
    renderPicks(); renderCtx(); EXT.renderJarvisDay();
    if (trackedOf(S.focus)) renderFocus();
  });
  on("budget", (b) => { S.budget = b; renderPicks(); });
  on("runners", (lst) => { S.runners = lst; if (World.world === "news") { World.sync(); CITY.render(); } renderWorlds(); EXT.renderJarvisDay(); });
  on("pick", (p) => {
    const arr = p.strat ? (S.strats || (S.strats = [])) : p.watch ? (S.watch || (S.watch = [])) : S.picks;
    const i = arr.findIndex((x) => keyOf(x) === keyOf(p));
    if (i >= 0) { if (arr[i].status !== p.status) EXT.fx(p.ticker, p.status); arr[i] = p; }
    renderPicks(); ribbonDirty();
    if (p.ticker === S.focus) renderFocus();
  });
  on("strip", (s) => { S.strip = s; renderStrip(); });
  on("feed", (item) => { addFeedItem(item); if (item.tickers?.length && World.world === "news") World.sync(); });
  on("history", () => { S.history_ready = true; if (route.page === "history") loadHistory(true); else H.data = null; });
  on("detail", (d) => { if (d.ticker === S.focus && S.detail) { S.detail.options = d.options; renderFocus(); } });
  on("sources", (s) => { S.sources = s; renderSources(); });
  on("calendar", (c) => { S.calendar = c; renderToday(); renderCtx(); ribbonDirty(); });
  on("voice", (v) => { S.voice = v; renderVoice(); });
  on("jarvis", (m) => onJarvis(m));
  EXT.wire(on);
}

function setLink(ok) {
  const el = $("#link");
  el.className = "link " + (ok ? "on" : "off");
  el.title = ok ? "Connected to the JARVIS server" : "Lost connection; reconnecting";
}

/* ================================================================ header */

function renderAll() {
  renderMode(); renderPhase(); renderStrip(); renderVoice(); renderPicks(); renderToday();
  renderRadarOverlay(); renderFocus(); renderFeed(); renderMiniFeed(); renderSources(); renderJarvisHead();
  renderSuggestions(); renderCtx(); renderRoute(); ribbonDirty();
  EXT.renderAll();
}

function renderMode() {
  const el = $("#mode");
  if (S.mode === "replay") {
    el.className = "mode replay"; document.body.dataset.mode = "replay";
    $("#mode-text").textContent = `Replay · ${NY_DAY.format(new Date(S.day + "T12:00:00"))} · ${S.clock.speed}×`;
  } else {
    el.className = "mode live"; document.body.dataset.mode = "live";
    $("#mode-text").textContent = "Live";
  }
}

function renderPhase() {
  if (!S.phase) return;
  $("#phase-label").textContent = S.clock?.frozen ? "Replay finished" : S.phase.label;
  $("#phase-until-label").textContent = S.clock?.frozen ? "" : S.phase.until_label;
}

function tick() {
  const now = simNow();
  $("#clock").innerHTML = `${NY_HMS.format(new Date(now))}<small>ET</small>`;
  if (S.phase && !S.clock?.frozen) {
    let ms = Math.max(0, Date.parse(S.phase.until) - now);
    const h = Math.floor(ms / 3.6e6), m = Math.floor(ms / 6e4) % 60, s = Math.floor(ms / 1e3) % 60;
    $("#phase-count").textContent = (h ? h + ":" : "") + String(m).padStart(2, "0") + ":" + String(s).padStart(2, "0");
  } else {
    $("#phase-count").textContent = "";
  }
  if (!S.picks.length) renderRadarCenter();
  if (RIB.dirty || Date.now() - RIB.lastDraw > 1000) renderRibbon();
}

function renderStrip() {
  $("#strip").innerHTML = S.strip.filter((x) => x.last != null).map((x) => {
    const up = (x.chg ?? 0) >= 0;
    const val = x.label === "10Y" ? x.last.toFixed(2) + "%" : x.label === "BTC" ? Math.round(x.last).toLocaleString("en-US") : px(x.last);
    const chg = x.label === "10Y" && x.bp != null ? (x.bp >= 0 ? "+" : "−") + Math.abs(x.bp).toFixed(0) + "bp" : spct(x.chg, 2);
    return `<div class="tick"><span class="tick-label">${esc(x.label)}</span><span class="tick-val">${val}<span class="chg ${up ? "up" : "down"}">${icon(up ? "i-up" : "i-down")}${chg}</span></span></div>`;
  }).join("");
}

function renderVoice() {
  const b = $("#voice-btn");
  const on = !!S.voice?.on;
  b.setAttribute("aria-pressed", on);
  b.innerHTML = icon(on ? "i-speaker" : "i-mute");
  b.title = S.voice?.name ? `Voice alerts ${on ? "on" : "off"} (${S.voice.name}) · V` : "No system voice found";
}

/* ================================================================ deck: setups + today */

function renderPicks() {
  if (World.world !== "scan") CITY.render();
  const el = $("#picks-list");
  const sc = S.scan || {};
  $("#picks-note").textContent = sc.status === "done" ? `${sc.passed} of ${sc.seen} passed · ${etTime(sc.at)}` : "";
  if (!S.picks.length) {
    if (sc.status === "running" || sc.status === "ready") {
      el.innerHTML = `<div class="skeleton"></div><div class="skeleton"></div><div class="skeleton"></div><div class="empty">${esc(sc.status === "ready" ? "Scan is ready. It releases at 9:36 ET." : sc.message || "Scanning...")}</div>`;
    } else if (sc.status === "error") {
      el.innerHTML = `<div class="empty"><strong>The scan didn't run.</strong> ${esc(sc.message)}</div>`;
    } else if (sc.status === "done") {
      el.innerHTML = topHtml() + `<div class="empty"><strong>No setups passed the filters today.</strong> No signal means no trade.</div>` + stratsHtml();
    } else {
      el.innerHTML = `<div class="empty"><strong>The scan runs at 9:36 ET</strong>, after the first 5-minute candle closes. Meanwhile the wire, the calendar and the option chains are live, and you can ask Jarvis anything. ${esc(sc.message || "")}</div>`;
    }
    return;
  }
  let h = topHtml() + `<div class="list-h">Scanner picks</div>` + S.picks.map((p) => pickRow(p, { current: p.ticker === S.focus, attr: `data-t="${p.ticker}"` })).join("");
  h += stratsHtml();
  const W = S.watch || [];
  if (W.length) {
    h += `<div class="list-h">Your watchlist</div>` + W.map((w) => w.entry != null
      ? pickRow({ ...w, rank: "★" }, { current: w.ticker === S.focus, attr: `data-t="${w.ticker}"` })
      : `<button class="pick watch-off" data-dive="${esc(w.ticker)}" title="Open ${esc(w.ticker)}"><span class="pick-rank">★</span><span class="pick-main"><span class="pick-ticker">${esc(w.ticker)}</span></span><span class="pick-sub">${esc(w.why || "no setup today")}</span><span class="pick-status">${chip("no_setup")}</span></button>`).join("");
  }
  const K = S.skipped || [];
  if (K.length) {
    h += `<div class="list-h">Skipped: option too thin</div>` + K.map((k) => `<button class="skip-row" data-dive="${esc(k.ticker)}" title="Open ${esc(k.ticker)}"><span class="tk">${esc(k.ticker)}</span><span class="why">${esc(k.skipped_why || "contract failed the check")}</span></button>`).join("");
  }
  el.innerHTML = h;
}

// The day's top N (the budget trades): ranked by tested edge, with how often a daily top N hit in the backtest.
function topHtml() {
  const b = S.budget;
  if (!b?.top?.length) return "";
  const info = S.strat_info || {}, n = b.top.length;
  const rows = b.top.map((x, i) => {
    const v = info[x.strategy] || info.top || { short: "TOP", name: "Scanner pick" };
    const side = x.dir === 0 ? `<span class="side either">${x.ranged ? "EITHER" : "AT " + esc(x.or_end || "10:00")}</span>`
      : `<span class="side ${x.dir > 0 ? "calls" : "puts"}">${icon(x.dir > 0 ? "i-up" : "i-down")}${x.dir > 0 ? "CALLS" : "PUTS"}</span>`;
    return `<button class="t3-row" data-t="${esc(x.ticker)}" aria-current="${x.ticker === S.focus}" title="Open ${esc(x.ticker)}">
      <span class="t3-n">${i + 1}</span><span class="t3-main"><span class="t3-tk">${esc(x.ticker)}</span>${side}</span>${chip(x.status)}
      <span class="t3-sub">${esc(v.name)}${x.strategy ? "" : " #" + x.rank}${x.slot && b.on ? ` · <b>trade ${x.slot} of ${b.max}</b>` : ""}</span></button>`;
  }).join("");
  return `<section class="top3" aria-label="Top ${n} today">
    <div class="t3-head"><h3>Top ${n} today</h3>${b.on ? `<span class="bud-s">$${Math.round(b.daily)} a day · $${Math.round(b.per_trade)} a trade</span>` : ""}</div>
    <div class="t3-list">${rows}</div>${topOdds(n)}</section>`;
}

function topOdds(n) {
  const O = S.top_odds || {}, keys = Object.keys(O);
  const r = O[keys.find((k) => /alert/.test(k))]?.find((x) => x.n === n);
  const o = O[keys.find((k) => /older/.test(k))]?.find((x) => x.n === n);
  if (!r) return "";
  const cell = (label, a, b) => `<div><b class="num">${Math.round(a * 100)}%</b><span>${label}</span>${b != null ? `<small class="num">older ${Math.round(b * 100)}%</small>` : ""}</div>`;
  return `<div class="t3-odds" title="Backtest of the same top ${n} every day. Big number: the last 12 months, bought after the alert. Small: the older two years on 5-minute bars.">
      ${cell("1+ hit target", r.p_ge1, o?.p_ge1)}${cell("2+ hit target", r.p_ge2, o?.p_ge2)}${cell("days green", r.p_net_pos, o?.p_net_pos)}</div>
    <div class="t3-note">At 1:1, one target and two stops is a losing day. Average day ${rr(r.net_r_day)}${o ? `, ${rr(o.net_r_day)} in the older years` : ""}.</div>`;
}

function stratsHtml() {
  const L = S.strats || [], st = S.strat_state || {}, info = S.strat_info || {};
  if (!L.length && st.status !== "running" && !st.note) return "";
  let h = `<div class="list-h">Strategy setups${st.status === "running" ? " · checking" : ""}</div>`;
  h += L.map((x) => pickRow({ ...x, rank: info[x.strategy]?.short || "" }, { current: x.ticker === S.focus, attr: `data-t="${x.ticker}"` })).join("");
  if (!L.length && st.status === "done") h += `<div class="strat-none">${esc(st.note || "No strategy setups today.")}</div>`;
  return h;
}

// tested hit rate for a strategy setup (last 12 months, bought after the alert)
function stratHit(p) {
  const v = (S.strat_info || {})[p.strategy];
  const row = v?.tested.find((r) => /Last 12 months, alert/i.test(r[0]) && (p.strategy !== "index30" || r[0].startsWith(p.ticker)));
  return row ? Math.round(row[1] * 100) + "%" : "—";
}

function budgetBadge(p) {
  const b = p?.budget;
  if (!S.budget?.on || !b) return "";
  if (b.slot) return `<span class="bud-b in" title="Budget trade ${b.slot} of ${S.budget.max}">${b.slot}/${S.budget.max}</span>`;
  if (b.over) return `<span class="bud-b over" title="Broke out after your ${S.budget.max} budget trades were used">over</span>`;
  if (b.eligible && (p.status === "armed" || p.status === "forming")) return `<span class="bud-b ok" title="Counts toward your budget if it breaks out"></span>`;
  return "";
}

// levels for one side of a first-break setup (mirrors strategies.set_side)
function sideOf(p, d) {
  const h = p.or_high, l = p.or_low, e = d > 0 ? h : l, m = S.settings?.target_mult ?? 0.5;
  return { dir: d, side: d > 0 ? "CALLS" : "PUTS", entry: e, stop: (h + l) / 2, target: e + d * m * (h - l) };
}

function pickRow(c, { current = false, attr = "" } = {}) {
  const p = c.strat ? c : trackedOf(c.ticker);
  const dir = (p || c).dir, up = dir > 0;
  const info = (S.strat_info || {})[p?.strategy];
  const cert = c.strat ? stratHit(c) : c.certainty == null ? "—" : Math.round(c.certainty * 100) + "%";
  let sub;
  if (p && p.either && p.or_high == null) sub = esc((p.reasons || [])[0] || "Range forming");
  else if (p && dir === 0) sub = `above ${px(p.or_high)} calls · below ${px(p.or_low)} puts`;
  else if (p) {
    const last = p.last != null ? ` → ${px(p.last)}` : "";
    const r = p.status === "triggered" ? ` · ${rr(p.r_now)}` : "";
    const o = p.opt?.pnl != null ? ` · <span class="${p.opt.pnl >= 0 ? "pos" : "neg"}">opt ${spct(p.opt.pnl, 0)}</span>` : "";
    sub = `${px(p.entry)}${last}${r}${o}`;
  } else sub = `volume ${c.rvol.toFixed(1)}× normal · score ${c.score.toFixed(2)}`;
  const side = dir === 0 ? `<span class="side either">EITHER</span>` : `<span class="side ${up ? "calls" : "puts"}">${icon(up ? "i-up" : "i-down")}${up ? "CALLS" : "PUTS"}</span>`;
  const tag = info && !c.strat ? `<span class="strat-tag" title="${esc(info.name)}">${info.short}</span>` : "";
  return `<button class="pick${c.strat ? " strat" : ""}" role="listitem" ${attr} aria-current="${current}" title="${current ? "Open" : "Focus"} ${c.ticker}${info ? " · " + esc(info.name) : ""}">
    <span class="pick-rank">${c.rank}</span>
    <span class="pick-main"><span class="pick-ticker">${c.ticker}</span>${side}${tag}${budgetBadge(p)}</span>
    <span class="pick-cert" title="${c.strat ? "Tested hit rate, last 12 months, bought after the alert" : "Certainty"}">${cert}</span>
    <span class="pick-sub">${sub}</span>
    <span class="pick-status">${p ? chip(p.status) : `<span class="chip waiting">Candidate</span>`}</span>
    <span class="pick-node" aria-hidden="true"></span>
  </button>`;
}

function renderToday() {
  const cal = S.calendar || { macro: [], earnings: [] };
  const KEY = /CPI|Payroll|PCE|GDP|Fed|FOMC|Unemployment|Jobless|PPI|Retail Sales|ISM|Powell/i;
  const seen = new Set();
  const macro = cal.macro.filter((e) => KEY.test(e.name) && !seen.has(e.name) && seen.add(e.name)).slice(0, 9);
  const rows = macro.map((e) => {
    const res = e.actual ? `: ${esc(e.actual)}${e.consensus ? " vs " + esc(e.consensus) : ""}` : e.consensus ? ` (exp ${esc(e.consensus)})` : "";
    const soon = Date.parse(e.ts) - simNow();
    return `<div class="today-row ${soon > -9e5 && soon < 3.6e6 ? "hot" : ""}"><span class="num">${etTime(e.ts)}</span><span>${esc(e.name)}${res}</span></div>`;
  });
  for (const e of cal.earnings) rows.push(`<div class="today-row"><span class="num">${e.when === "before open" ? "pre" : e.when === "after close" ? "post" : "—"}</span><span>${esc(e.ticker)} earnings ${esc(e.when)}${e.eps_forecast ? ", EPS est " + esc(e.eps_forecast) : ""}</span></div>`);
  const html = rows.join("") || `<div class="today-row"><span class="num">—</span><span>No major US data or tracked earnings today.</span></div>`;
  for (const el of $$(".today-list")) el.innerHTML = html;
}

/* ================================================================ deck: hud around the brain */

/* one city per strategy: the switcher across the top of the deck */
function worldCounts() {
  const strats = S.strats || [], n = (k) => strats.filter((p) => p.strategy === k).length;
  const uni = new Set(Object.values(S.universe || {}).flat()), seen = new Set();
  for (const it of S.feed || []) for (const t of it.tickers || []) if (uni.has(t)) seen.add(t);
  return { scan: S.radar.length, earnings: n("earnings") + S.picks.filter((p) => p.strategy === "earnings").length, fda: n("fda") + (S.fda_cal || []).length,
    index: n("index30"), news: (S.runners || []).length || seen.size };
}
const WORLD_TIP = { scan: "Every candidate from the 9:36 scan", earnings: "Earnings-gap setups and this fortnight's reports", fda: "Upcoming FDA decisions and trial readouts, height = measured odds of a good outcome",
  index: "SPY and IWM 30-minute range setups", news: "Small-cap catalysts from SEC filings and press wires, height = how often that kind of news ran 50%+" };
function renderWorlds(leaving = null) {
  const el = $("#worlds");
  if (!el || !World.worlds) return;
  const cur = leaving || World.world, c = worldCounts();
  el.classList.toggle("flying", !!leaving);
  el.innerHTML = Object.entries(World.worlds).map(([k, w]) => `<button type="button" class="wd" data-world="${k}" style="--wc:${w.color}" aria-pressed="${k === cur}" title="${esc(w.name)}: ${esc(WORLD_TIP[k])}"><i></i>${esc(w.short)}<span class="n">${c[k] ?? 0}</span></button>`).join("");
}

function renderRadarOverlay() {
  renderWorlds();
  const sc = S.scan || {};
  $("#core-stat").innerHTML = sc.status === "done"
    ? `<div class="stat-k">Skyline</div><div class="stat-v"><b>${S.radar.length}</b><span>candidates</span></div><div class="stat-s">of ${sc.seen} stocks · scanned ${etTime(sc.at)} ET</div>`
    : `<div class="stat-k">Skyline</div><div class="stat-s">Towers rise here after the 9:36 scan</div>`;
  const h = sc.header;
  $("#track").innerHTML = h ? `<div class="stat-k">Track record</div>
    <div class="stat-v"><span>hit target</span><b>${Math.round(h.base_rate * 100)}<small>%</small></b></div>
    <div class="stat-s">${h.triggered.toLocaleString()} breakouts · ${h.days} days · ${esc(sc.source)}<br>Top ${h.top_n} averaged <b>${rr(h.top.avg_r)}</b><br><span class="num">95% range ${rr(h.top_lo)} to ${rr(h.top_hi)}</span></div>
    ${h.predictive ? "" : `<div class="warn-chip">${icon("i-warn")}Ranking not proven yet</div>`}` : "";
  const c = { triggered: 0, win: 0, loss: 0, wait: 0 };
  for (const p of S.picks) { if (p.status in c) c[p.status]++; else if (p.status === "armed" || p.status === "waiting") c.wait++; }
  const cell = (cls, n, label) => `<div class="${cls}${n ? "" : " zero"}"><b>${n}</b><span>${label}</span></div>`;
  $("#counts").innerHTML = S.picks.length ? cell("s-live", c.triggered, "Live") + cell("s-win", c.win, "Target") + cell("s-loss", c.loss, "Stopped") + cell("s-wait", c.wait, "Armed") : "";
  if (World.world !== "scan") CITY.hud();
  renderRadarCenter();
  ribbonDirty();
  World.measure();
}

function renderRadarCenter() {
  const el = $("#radar-msg");
  const sc = S.scan || {};
  if (S.radar.length) { if (el.innerHTML) el.innerHTML = ""; return; }
  let big = "Scan at 9:36 ET", small = "";
  if (sc.status === "running") { big = "Scanning"; small = sc.message || ""; }
  else if (sc.status === "ready") { big = "Scan ready"; small = "Releases at 9:36 ET"; }
  else if (sc.status === "error") { big = "No scan"; small = sc.message || ""; }
  else if (sc.status === "done") { big = "No candidates today"; }
  else if (sc.message) small = sc.message;
  const html = `<div class="big">${esc(big)}</div>${small ? `<div class="small">${esc(small)}</div>` : ""}`;
  if (el.innerHTML !== html) el.innerHTML = html;
}

/* ================================================================ deck: the session ribbon
   The whole day on one line: news flow as a histogram, economic data as gold diamonds, and every setup's
   life from trigger to target or stop as a short lane under it. The playhead is now. */

const ET_PARTS = new Intl.DateTimeFormat("en-US", { timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
function etOf(ms) {
  const o = {};
  for (const p of ET_PARTS.formatToParts(new Date(ms))) o[p.type] = p.value;
  return { day: `${o.year}-${o.month}-${o.day}`, min: (+o.hour % 24) * 60 + +o.minute };
}
const etCache = (it, key) => it[key] || (it[key] = it.ts ? etOf(Date.parse(it.ts)) : { day: "", min: -1 });
const RIB = { t0: 480, open: 570, t1: 960, cut: 720, pre: 0.12, dirty: true, hits: [], lastDraw: 0, hover: null };
const RIB_STOPS = [[480, 0], [570, 0.08], [720, 0.62], [960, 1]];
function ribX(min, w) {
  const m = Math.max(RIB_STOPS[0][0], Math.min(RIB_STOPS[3][0], min));
  for (let i = 1; i < RIB_STOPS.length; i++) {
    const [m0, f0] = RIB_STOPS[i - 1], [m1, f1] = RIB_STOPS[i];
    if (m <= m1) return (f0 + ((m - m0) / (m1 - m0)) * (f1 - f0)) * w;
  }
  return w;
}
function ribbonDirty() { RIB.dirty = true; }
const shortMacro = (n) => n.replace(/\s*\((MoM|YoY|QoQ|Annualized|SA|NSA)[^)]*\)/gi, "").replace(/^(US|U\.S\.)\s+/i, "").replace(/Initial Jobless Claims/i, "Jobless claims").replace(/Nonfarm Payrolls/i, "Payrolls").slice(0, 18);

function renderRibbon() {
  const cv = $("#ribbon-cv");
  if (!cv || !SC.command?.on || !cv.clientWidth) return;
  RIB.dirty = false; RIB.lastDraw = Date.now();
  const { ctx, w, h } = sizeCanvas(cv);
  const now = simNow(), today = etOf(now);
  const top = 20, labelY = h - 4, axisY = h - 17;
  const nTr = S.picks.filter((p) => p.trig_ts).length;
  const base = Math.round(Math.max(top + 28, Math.min(top + (axisY - top) * 0.42, axisY - 16 - Math.max(0, nTr - 1) * 10)));
  const hits = [], taken = [];
  const X = (m) => Math.round(ribX(m, w)) + 0.5;
  const free = (a, b) => taken.every(([x0, x1]) => b < x0 - 8 || a > x1 + 8);
  const live = today.min >= RIB.t0 && today.min <= RIB.t1;
  const nowX = live ? ribX(today.min + (now % 60000) / 60000, w) : today.min > RIB.t1 ? w : 0;
  const hm = (m) => { const hh = Math.floor(m / 60), mm = m % 60; return `${hh > 12 ? hh - 12 : hh}:${String(mm).padStart(2, "0")}`; };

  if (live) {
    ctx.font = "600 10px 'JetBrains Mono', monospace";
    const pw = ctx.measureText(hm(today.min)).width + 12, pbx = Math.min(w - pw - 1, Math.max(1, nowX - pw / 2));
    taken.push([pbx, pbx + pw]);
  }
  // zones: the trigger window is tinted, the part of the day that has happened is lit
  ctx.fillStyle = "rgba(94,231,255,0.035)"; ctx.fillRect(X(575), top - 6, X(RIB.cut) - X(575), axisY - top + 6);
  if (nowX > 0) { ctx.fillStyle = "rgba(94,231,255,0.03)"; ctx.fillRect(0, top - 6, nowX, base - top + 6); }
  // grid: one faint line per hour
  const hours = [[480, "8"], [570, "9:30"], [600, "10"], [630, "10:30"], [660, "11"], [690, "11:30"], [720, "12"], [780, "1"], [840, "2"], [900, "3"], [960, "4"]];
  ctx.fillStyle = "rgba(150,225,255,0.05)";
  for (const [m] of hours) ctx.fillRect(X(m) - 0.5, top - 4, 1, axisY - top + 4);

  // news flow: 5-minute buckets
  const B = new Map();
  for (const it of S.feed) {
    const e = etCache(it, "_et");
    if (e.day !== today.day || e.min < RIB.t0 || e.min >= RIB.t1) continue;
    const k = Math.floor(e.min / 5) * 5;
    const b = B.get(k) || { n: 0, hot: 0, top: null, min: k };
    b.n++;
    const hot = it.level === "alert" || it.kind === "halt" || it.kind === "signal";
    if (hot) b.hot++;
    if (!b.top || (hot && !b.topHot)) { b.top = it; b.topHot = hot; }
    B.set(k, b);
  }
  const maxN = Math.max(3, ...[...B.values()].map((b) => b.n));
  const barG = ctx.createLinearGradient(0, top, 0, base);
  barG.addColorStop(0, "rgba(184,246,255,0.95)"); barG.addColorStop(1, "rgba(94,231,255,0.35)");
  for (const b of B.values()) {
    const x0 = ribX(b.min, w), x1 = ribX(b.min + 5, w);
    const bw = Math.max(2, x1 - x0 - 1.2);
    const bh = Math.max(3, Math.sqrt(b.n / maxN) * (base - top - 2));
    ctx.globalAlpha = b.min <= today.min ? (b.hot ? 1 : 0.75) : 0.3;
    ctx.fillStyle = barG; ctx.fillRect(x0, base - bh, bw, bh);
    if (b.hot) { ctx.fillStyle = "#f4fdff"; ctx.fillRect(x0, base - bh, bw, 2); }
    ctx.globalAlpha = 1;
    hits.push({ x: x0 + bw / 2, y: base - bh / 2, r: Math.max(5, bw), kind: "news", b });
  }

  // the opening range and the trigger deadline
  ctx.fillStyle = "rgba(255,181,71,0.16)"; ctx.fillRect(X(570), top - 6, Math.max(3, X(575) - X(570)), axisY - top + 6);
  ctx.font = "8.5px Michroma, Geist, sans-serif"; ctx.textBaseline = "alphabetic"; ctx.textAlign = "left";
  ctx.fillStyle = "rgba(255,181,71,0.9)"; ctx.fillText("OR", X(575) + 4, 10);
  taken.push([X(570), X(575) + 4 + ctx.measureText("OR").width]);
  hits.push({ x: X(572), y: (top + base) / 2, r: 7, kind: "or" });
  const cx = X(RIB.cut);
  ctx.strokeStyle = "rgba(255,181,71,0.4)"; ctx.setLineDash([3, 4]); ctx.lineWidth = 1;
  ctx.beginPath(); ctx.moveTo(cx, top - 4); ctx.lineTo(cx, axisY); ctx.stroke(); ctx.setLineDash([]);
  const cl = "TRIGGERS CLOSE", cw = ctx.measureText(cl).width;
  if (cx + 5 + cw < w && free(cx, cx + 5 + cw)) { ctx.fillStyle = "rgba(255,181,71,0.7)"; ctx.fillText(cl, cx + 5, 10); taken.push([cx, cx + 5 + cw]); }
  hits.push({ x: cx, y: (top + base) / 2, r: 6, kind: "cut" });

  // baseline: lit up to now, dotted after
  ctx.strokeStyle = "rgba(94,231,255,0.95)"; ctx.lineWidth = 1.5;
  ctx.beginPath(); ctx.moveTo(0, base + 0.5); ctx.lineTo(nowX, base + 0.5); ctx.stroke();
  ctx.strokeStyle = "rgba(94,231,255,0.28)"; ctx.lineWidth = 1; ctx.setLineDash([2, 4]);
  ctx.beginPath(); ctx.moveTo(nowX, base + 0.5); ctx.lineTo(w, base + 0.5); ctx.stroke(); ctx.setLineDash([]);

  // the time axis along the bottom
  ctx.fillStyle = "rgba(150,225,255,0.18)"; ctx.fillRect(0, axisY, w, 1);
  ctx.font = "500 11px Geist, sans-serif";
  for (const [m, label] of hours) {
    const x = X(m);
    ctx.fillStyle = "rgba(130,215,245,0.45)"; ctx.fillRect(x - 0.5, axisY, 1, 4);
    ctx.fillStyle = m === 570 ? "rgba(255,181,71,0.9)" : "rgba(169,200,214,0.85)";
    ctx.textAlign = m === 480 ? "left" : m === 960 ? "right" : "center";
    ctx.fillText(label, m === 480 ? 1 : m === 960 ? w - 1 : x, labelY);
  }

  // economic data: one amber diamond per release time
  const cal = S.calendar || { macro: [] };
  const G = new Map();
  for (const e of cal.macro || []) {
    const t = e.ts ? etOf(Date.parse(e.ts)) : null;
    if (!t || t.day !== today.day || t.min < RIB.t0 || t.min > RIB.t1) continue;
    if (!G.has(t.min)) G.set(t.min, []);
    G.get(t.min).push(e);
  }
  ctx.font = "600 10.5px Geist, sans-serif"; ctx.textAlign = "center";
  for (const [m, evs] of [...G.entries()].sort((a, b) => a[0] - b[0])) {
    const x = X(m);
    ctx.strokeStyle = "rgba(255,181,71,0.35)"; ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(x, 14); ctx.lineTo(x, base - 4); ctx.stroke();
    ctx.save(); ctx.translate(x, base); ctx.rotate(Math.PI / 4);
    ctx.fillStyle = "#ffb547"; ctx.shadowColor = "rgba(255,181,71,0.9)"; ctx.shadowBlur = 8; ctx.fillRect(-4, -4, 8, 8);
    ctx.restore();
    const key = evs.find((e) => /CPI|Payroll|PCE|GDP|FOMC|Fed|Powell|PPI|Retail|ISM|Jobless/i.test(e.name)) || evs[0];
    const label = shortMacro(key.name) + (evs.length > 1 ? ` +${evs.length - 1}` : "");
    const tw = ctx.measureText(label).width;
    const lx = Math.min(w - tw / 2, Math.max(tw / 2, x));
    if (free(lx - tw / 2, lx + tw / 2)) { ctx.fillStyle = "rgba(255,214,150,0.95)"; ctx.fillText(label, lx, 10); taken.push([lx - tw / 2, lx + tw / 2]); }
    hits.push({ x, y: base, r: 8, kind: "macro", evs, m });
  }

  // every setup's life, one lane each: trigger to target, stop, or now
  const done = { win: 1, loss: 1, timeout: 1 };
  const trades = S.picks.filter((p) => p.trig_ts).map((p) => {
    const a = etOf(Date.parse(p.trig_ts));
    const end = done[p.status] && p.status_ts ? etOf(Date.parse(p.status_ts)).min : today.min;
    return { p, a: a.min, b: Math.max(a.min, end), day: a.day };
  }).filter((t) => t.day === today.day).sort((x, y) => x.a - y.a);
  const laneTop = base + 11, laneBot = axisY - 6;
  const nLanes = Math.max(1, Math.min(trades.length, Math.floor((laneBot - laneTop) / 7) + 1));
  const LANE = trades.length > 1 ? Math.min(14, (laneBot - laneTop) / Math.max(1, nLanes - 1)) : 0;
  const packed = trades.length > nLanes;
  const gx = X(570) - 8;
  const ends = [], later = [];
  ctx.textBaseline = "middle";
  trades.forEach((t, i) => {
    const x0 = X(t.a), x1 = Math.max(x0 + 3, X(t.b));
    let li = i;
    if (packed) {
      li = ends.findIndex((e) => e + 6 < x0);
      if (li < 0) li = ends.length < nLanes ? ends.length : ends.indexOf(Math.min(...ends));
    }
    ends[li] = Math.max(ends[li] || 0, x1 + 4);
    const y = Math.round(laneTop + li * LANE) + 0.5;
    const st = t.p.status, lit = t.p.ticker === S.focus || t.p.ticker === S.hoverRow || RIB.hover?.p === t.p;
    const rgb = st === "win" ? "78,240,168" : st === "loss" ? "255,107,107" : st === "timeout" ? "169,200,214" : "255,181,71";
    const thick = Math.max(2, Math.min(4, LANE * 0.32 || 3));
    // row header in the pre-market gutter, with a faint leader to where the trade starts
    if (!packed) {
      ctx.strokeStyle = `rgba(${rgb},${lit ? 0.5 : 0.16})`; ctx.lineWidth = 1; ctx.setLineDash([1, 3]);
      ctx.beginPath(); ctx.moveTo(gx + 4, y); ctx.lineTo(x0 - 4, y); ctx.stroke(); ctx.setLineDash([]);
      ctx.font = `${lit ? 700 : 600} ${LANE >= 10 ? 10 : 9}px Geist, sans-serif`; ctx.textAlign = "right";
      ctx.fillStyle = lit ? "#f4fdff" : `rgba(${rgb},0.92)`;
      ctx.fillText(t.p.ticker, gx, y + 0.5);
    }
    ctx.save();
    if (lit) { ctx.shadowColor = `rgba(${rgb},0.9)`; ctx.shadowBlur = 10; }
    ctx.strokeStyle = `rgba(${rgb},${lit ? 0.95 : 0.55})`; ctx.lineWidth = lit ? thick + 1 : thick; ctx.lineCap = "round";
    ctx.beginPath(); ctx.moveTo(x0, y); ctx.lineTo(x1, y); ctx.stroke();
    ctx.restore();
    ctx.fillStyle = lit ? "#ffd08a" : "#ffb547";
    ctx.beginPath(); ctx.arc(x0, y, lit ? 3.6 : 2.8, 0, Math.PI * 2); ctx.fill();
    if (done[st]) {
      ctx.fillStyle = `rgb(${rgb})`;
      ctx.beginPath(); ctx.arc(x1, y, lit ? 3.6 : 2.8, 0, Math.PI * 2); ctx.fill();
    } else {
      ctx.strokeStyle = "rgba(255,214,150,0.95)"; ctx.lineWidth = 1.2;
      ctx.beginPath(); ctx.arc(x1, y, 3.2, 0, Math.PI * 2); ctx.stroke();
    }
    if (packed && lit) later.push({ t, x1, y, rgb });
    hits.push({ x: (x0 + x1) / 2, y, r: Math.max(6, (x1 - x0) / 2), kind: "trade", p: t.p, a: t.a, b: t.b });
  });
  ctx.font = "700 10px Geist, sans-serif";
  for (const L of later) {
    const lw = ctx.measureText(L.t.p.ticker).width, lx = Math.min(w - lw - 6, L.x1 + 8);
    ctx.fillStyle = "rgba(3,10,15,0.92)"; ctx.beginPath(); ctx.roundRect(lx - 4, L.y - 7, lw + 8, 14, 4); ctx.fill();
    ctx.strokeStyle = `rgba(${L.rgb},0.7)`; ctx.lineWidth = 1; ctx.stroke();
    ctx.fillStyle = "#f4fdff"; ctx.textAlign = "left"; ctx.fillText(L.t.p.ticker, lx, L.y + 0.5);
  }
  ctx.textBaseline = "alphabetic";

  // the playhead, with the time on a pill
  if (live) {
    const px = Math.round(nowX) + 0.5;
    const g = ctx.createLinearGradient(0, 0, 0, axisY);
    g.addColorStop(0, "rgba(244,253,255,0.95)"); g.addColorStop(1, "rgba(244,253,255,0.15)");
    ctx.save(); ctx.shadowColor = "rgba(94,231,255,0.9)"; ctx.shadowBlur = 8;
    ctx.fillStyle = g; ctx.fillRect(px - 0.75, 14, 1.5, axisY - 14);
    ctx.fillStyle = "#f4fdff"; ctx.beginPath(); ctx.arc(px, base + 0.5, 3.4, 0, Math.PI * 2); ctx.fill();
    ctx.restore();
    ctx.font = "600 10px 'JetBrains Mono', monospace"; ctx.textAlign = "center";
    const tl = hm(today.min), tw = ctx.measureText(tl).width + 12;
    const bx = Math.min(w - tw - 1, Math.max(1, px - tw / 2));
    ctx.fillStyle = "#e9fbff"; ctx.beginPath(); ctx.roundRect(bx, 0, tw, 15, 7.5); ctx.fill();
    ctx.fillStyle = "#02141b"; ctx.fillText(tl, bx + tw / 2, 11);
  }
  RIB.hits = hits;

  // the header: what part of the day it is, and counts that double as the legend
  const ph = $("#ribbon-phase");
  const phase = today.min < 570 ? ["Pre-market", "dim"] : today.min < 575 ? ["Opening range", "warm live"] : today.min < RIB.cut ? ["Trigger window", "live"] : today.min < 960 ? ["Managing trades", "warm"] : ["Market closed", "dim"];
  const phHtml = `<i></i>${phase[0]}`;
  if (ph.innerHTML !== phHtml) { ph.innerHTML = phHtml; ph.className = "ribbon-phase " + phase[1]; }
  const evN = [...G.values()].reduce((n, a) => n + a.length, 0);
  const news = [...B.values()].reduce((n, b) => n + b.n, 0);
  const wins = trades.filter((t) => t.p.status === "win").length, losses = trades.filter((t) => t.p.status === "loss").length;
  const stat = (cls, n, word, title) => `<span class="rs ${cls}${n ? "" : " zero"}" title="${title}"><i></i><b>${n}</b>${word}</span>`;
  const sHtml = stat("rs-news", news, "news", "Headlines on the wire today") + (evN ? stat("rs-data", evN, "data", "Economic data releases today") : "")
    + stat("rs-trig", trades.length, "triggered", "Setups that broke out of their opening range") + stat("rs-win", wins, "target", "Setups that reached their target") + stat("rs-loss", losses, "stopped", "Setups that hit their stop");
  const se = $("#ribbon-stats");
  if (se.innerHTML !== sHtml) se.innerHTML = sHtml;
}

function ribbonTip(hit) {
  const tip = $("#rib-tip");
  if (!hit) { tip.hidden = true; $("#ribbon-cv").style.cursor = ""; return; }
  const hm = (m) => { const h = Math.floor(m / 60), mm = m % 60; return `${h > 12 ? h - 12 : h}:${String(mm).padStart(2, "0")}`; };
  let html = "";
  if (hit.kind === "news") {
    const it = hit.b.top;
    html = `<b>${hit.b.n} headline${hit.b.n > 1 ? "s" : ""}</b> <span class="num">${hm(hit.b.min)}–${hm(hit.b.min + 5)}</span><br>${esc((it?.headline || "").slice(0, 140))}<div class="go">Click to open the wire</div>`;
  } else if (hit.kind === "macro") {
    html = `<span class="num">${hm(hit.m)}</span><b>Economic data</b><br>` + hit.evs.slice(0, 5).map((e) => `${esc(e.name)}${e.actual ? `: <b>${esc(e.actual)}</b>${e.consensus ? ` vs ${esc(e.consensus)}` : ""}` : e.consensus ? ` (exp ${esc(e.consensus)})` : ""}`).join("<br>");
  } else if (hit.kind === "trade") {
    const p = hit.p;
    const how = p.status === "win" ? "hit target" : p.status === "loss" ? "stopped out" : p.status === "timeout" ? "timed out" : `live, ${rr(p.r_now)}`;
    html = `<b>${esc(p.ticker)}</b> ${p.dir > 0 ? "calls" : "puts"} · triggered ${hm(hit.a)}, ${how}${hit.b > hit.a && p.status !== "triggered" ? ` at ${hm(hit.b)}` : ""}<div class="go">Click to focus ${esc(p.ticker)}</div>`;
  } else if (hit.kind === "or") {
    html = `<b>Opening range</b> · 9:30–9:35<br>The setups break out of this first 5-minute candle.`;
  } else if (hit.kind === "cut") {
    const R = RULES();
    html = `<b>Triggers close</b> · ${R.trigger}<br>A breakout after ${R.trigger_words} doesn't count. Trades already open keep running to target or stop, ${R.exit_words}.`;
  }
  tip.innerHTML = html;
  tip.hidden = false;
  const cv = $("#ribbon-cv");
  cv.style.cursor = hit.kind === "news" || hit.kind === "trade" ? "pointer" : "crosshair";
  const r = cv.getBoundingClientRect(), sx = r.width / cv.clientWidth, sy = r.height / cv.clientHeight;
  const tw = tip.offsetWidth, th = tip.offsetHeight;
  const x = Math.min(innerWidth - tw - 8, Math.max(8, r.left + hit.x * sx - tw / 2));
  const y = Math.max(8, r.top + hit.y * sy - th - 14);
  tip.style.left = Math.round(x) + "px";
  tip.style.top = Math.round(y) + "px";
}

function ribbonHit(ev) {
  const r = ev.currentTarget.getBoundingClientRect();
  const x = (ev.clientX - r.left) * (ev.currentTarget.clientWidth / r.width), y = (ev.clientY - r.top) * (ev.currentTarget.clientHeight / r.height);
  let best = null, bd = 1e9;
  for (const h of RIB.hits) {
    const d = Math.hypot((x - h.x) / Math.max(1, h.r / 6), y - h.y);
    if (d < bd) { bd = d; best = h; }
  }
  return bd < 16 ? best : null;
}

/* the wires: each setup row on the deck runs a line into its tower in the city */
function deckAnchors() {
  const s = SC.command;
  if (flat || !s?.on) return null;
  const o = Math.max(0, Math.min(1, 1 - Math.abs(s.x.v) * 1.45 - (s.z.v < 0 ? -s.z.v * 2.3 : s.z.v * 1.55)));
  if (o < 0.02) return null;
  const scan = World.world === "scan", list = scan ? $("#picks-list") : CITY.listEl();
  if (!list || !list.offsetWidth) return null;
  const lr = list.getBoundingClientRect(), hotT = scan ? S.focus : CITY.cur();
  const out = [];
  for (const row of list.children) {
    const t = row.dataset?.t || row.dataset?.ct;
    if (!t) continue;
    const node = row.lastElementChild;
    if (!node || !(node.classList.contains("pick-node") || node.classList.contains("cnode"))) continue;
    const r = node.getBoundingClientRect();
    const y = r.top + r.height / 2;
    if (y < lr.top + 6 || y > lr.bottom - 6) continue;
    out.push({ t, x: r.left + r.width / 2, y, o, hot: t === hotT, hover: t === S.hoverRow });
  }
  return out;
}

/* ================================================================ route-specific pages */

function renderRoute() {
  renderCrumbs();
  if (route.page === "sector") renderSector();
  if (route.page === "ticker") renderTicker();
  if (route.page === "history") { renderHistory(); loadHistory(); }
  if (route.page === "premarket") EXT.renderPremarket();
}

function crumbTrail(parts) {
  return `<div class="trail">${parts.map((p, i) => (i ? "<i>›</i>" : "") + (p.go ? `<button ${p.go}>${esc(p.label)}</button>` : `<b>${esc(p.label)}</b>`)).join("")}</div>`;
}

function renderCrumbs() {
  if (route.page === "sector") {
    const list = S.radar.filter((c) => c.sector === route.sector);
    const n = list.length, k = list.filter((c) => pickOf(c.ticker)).length;
    $("#sector-crumbs").innerHTML = `<div class="crumb-row"><button class="back-btn" data-back>${icon("i-back")}Deck</button>${crumbTrail([{ label: "Deck", go: 'data-go="command"' }, { label: route.sector }])}</div>
      <div class="crumb-big">${esc(route.sector)}</div>
      <div class="crumb-sub">${n ? `${n} candidate${n === 1 ? "" : "s"}${k ? ` · ${k} in today's setups` : ""}` : S.scan?.status === "done" ? "Nothing here passed today's filters" : "Fills in after the 9:36 scan"}</div>`;
  }
  if (route.page === "ticker") {
    const parts = [{ label: "Deck", go: 'data-go="command"' }];
    if (route.from === "sector" && route.sector) parts.push({ label: route.sector, go: `data-sector="${esc(route.sector)}"` });
    else if (route.from === "wire") parts.push({ label: "Wire", go: 'data-go="wire"' });
    else if (route.from === "jarvis") parts.push({ label: "Jarvis", go: 'data-go="jarvis"' });
    parts.push({ label: route.ticker });
    const backTo = parts.length > 2 ? parts[parts.length - 2].label : "Deck";
    $("#tk-crumbs").innerHTML = `<div class="crumb-row"><button class="back-btn" data-back>${icon("i-back")}${esc(title(backTo) === "Deck" ? "Deck" : backTo)}</button>${crumbTrail(parts)}</div>`;
  }
  World.measure();
}

function renderSector() {
  const sec = route.sector;
  if (!sec) return;
  const list = S.radar.filter((c) => c.sector === sec).sort((a, b) => a.rank - b.rank);
  const certs = list.map((c) => c.certainty).filter((v) => v != null);
  const calls = list.filter((c) => c.dir > 0).length;
  const k = list.filter((c) => pickOf(c.ticker)).length;
  $("#sector-head").innerHTML = `<div class="sector-name">${esc(sec)}</div>
    <div class="sector-blurb">${list.length ? `Every stock in this sector that passed the 9:36 filters, best first. Click one to go inside it.` : S.scan?.status === "done" ? `Nothing in ${esc(title(sec))} passed today's filters.` : `This fills in after the 9:36 scan.`}</div>
    <div class="sector-stats">
      <div><div class="lvl-k">Candidates</div><div class="lvl-v">${list.length}</div></div>
      <div><div class="lvl-k">In setups</div><div class="lvl-v hot">${k}</div></div>
      <div><div class="lvl-k">Avg certainty</div><div class="lvl-v">${certs.length ? pct(certs.reduce((a, b) => a + b, 0) / certs.length, 0) : "—"}</div></div>
      <div><div class="lvl-k">Calls</div><div class="lvl-v">${calls}</div></div>
      <div><div class="lvl-k">Puts</div><div class="lvl-v">${list.length - calls}</div></div>
      <div><div class="lvl-k">Top rank</div><div class="lvl-v">${list.length ? "#" + list[0].rank : "—"}</div></div>
    </div>`;
  $("#sector-list").innerHTML = list.length ? list.map((c) => pickRow(c, { attr: `data-dive="${c.ticker}"` })).join("") : "";
}

/* ================================================================ focus: deck card + the ticker page */

let detailTimer = null;

function setFocus(t, tell = true) {
  if (!t) return;
  if (t !== S.focus) { S.focus = t; S.detail = null; ribbonDirty(); }
  if (tell) post("/api/focus", { ticker: t });
  World.look(t);
  renderPicks(); renderFocus(); renderSuggestions(); renderCtx();
  loadDetail(t);
}

async function loadDetail(t) {
  try {
    const d = await fetch(`/api/detail?t=${encodeURIComponent(t)}`).then((r) => r.json());
    if (S.focus === t) { S.detail = d; renderFocus(); }
  } catch (e) { /* server busy; next refresh will retry */ }
}

function gaugeHtml(p, base) {
  const C = 2 * Math.PI * 31;
  const baseA = base != null ? base * 360 : null;
  const rad = (a) => a * Math.PI / 180;
  return `<div class="gauge" title="Certainty: chance it hits target before stop, once triggered">
      <svg viewBox="0 0 74 74" aria-hidden="true">
        <circle class="g-track" cx="37" cy="37" r="31" fill="none" stroke-width="3"/>
        <circle class="g-fill" cx="37" cy="37" r="31" fill="none" stroke-width="3" stroke-linecap="round" stroke-dasharray="${C.toFixed(1)}" stroke-dashoffset="${(C * (1 - Math.min(1, p.certainty))).toFixed(1)}"/>
        ${baseA != null ? `<line class="g-base" x1="${(37 + 26 * Math.cos(rad(baseA))).toFixed(1)}" y1="${(37 + 26 * Math.sin(rad(baseA))).toFixed(1)}" x2="${(37 + 36 * Math.cos(rad(baseA))).toFixed(1)}" y2="${(37 + 36 * Math.sin(rad(baseA))).toFixed(1)}" stroke-width="2" stroke-linecap="round"/>` : ""}
      </svg>
      <div class="gauge-val"><span class="num">${Math.round(p.certainty * 100)}%</span><small>CERTAINTY</small></div>
    </div>`;
}

function runnerHtml(p) {
  if (!p || p.status !== "win" || !S.settings?.scale_out || !p.target2) return "";
  const rn = p.runner || {};
  const msg = { running: `Half sold at ${px(p.target)}. Runner: stop ${px(p.entry)} (breakeven), out at ${px(p.target2)} (2R).`,
    target2: `Runner hit ${px(p.target2)} (2R). Trade done.`, breakeven: `Runner stopped at breakeven ${px(p.entry)}. Trade done.`,
    flat: `Runner closed at the flat time.` }[rn.state || "running"];
  return `<div class="runner ${rn.state || "running"}">${icon(rn.state === "breakeven" ? "i-warn" : "i-check")}<span>${esc(msg)}</span></div>`;
}

function focusHeadHtml(t, d, p) {
  const up = p ? p.dir > 0 : null;
  const base = S.scan?.header?.base_rate;
  const cand = S.radar.find((c) => c.ticker === t);
  const sinfo = (S.strat_info || {})[p?.strategy];
  const tags = p ? (p.dir === 0 ? `<span class="side either">EITHER SIDE</span>` : `<span class="side ${up ? "calls" : "puts"}">${icon(up ? "i-up" : "i-down")}${p.side}</span>`) + chip(p.status) + (sinfo ? `<span class="strat-tag">${esc(sinfo.name)}</span>` : "")
    : cand ? `<span class="side ${cand.dir > 0 ? "calls" : "puts"}">${icon(cand.dir > 0 ? "i-up" : "i-down")}${cand.dir > 0 ? "CALLS" : "PUTS"}</span><span class="chip waiting">Candidate #${cand.rank}</span>`
    : `<span class="chip waiting">Not a pick</span>`;
  let h = `<div class="focus-head"><div class="fh-row"><div>
      <div class="fh-ticker">${esc(t)}</div>
      <div class="fh-name">${esc(d?.name || "")}</div>
      <div class="fh-tags">${tags}</div></div>`;
  if (p && p.certainty != null) {
    h += gaugeHtml(p, base) + `</div>${p.watch ? `<div class="meter-note"><span>On your watchlist (rank #${p.rank} today)</span></div>` : ""}<div class="meter-note"><span>Chance it hits target before stop, once triggered</span>${base != null ? `<span class="base">base ${pct(base, 0)}</span>` : ""}</div>`;
  } else h += `</div>`;
  return h + `</div>`;
}

function levelsHtml(p) {
  if (!p) return "";
  const live = p.last != null ? px(p.last) : "—";
  if (p.entry == null) {
    if (p.or_high == null) return `<div class="levels"><div style="grid-column:1/-1"><div class="lvl-k">Range</div><div class="lvl-v" style="font-size:13px">${esc((p.reasons || [])[0] || "Forming")}</div></div></div>`;
    return `<div class="levels">
    <div><div class="lvl-k">Calls above</div><div class="lvl-v hot">${px(p.or_high)}</div></div>
    <div><div class="lvl-k">Puts below</div><div class="lvl-v hot">${px(p.or_low)}</div></div>
    <div><div class="lvl-k">Stop (middle)</div><div class="lvl-v">${px((p.or_high + p.or_low) / 2)}</div></div>
    <div><div class="lvl-k">Last</div><div class="lvl-v">${live}</div></div></div>`;
  }
  return `<div class="levels">
    <div><div class="lvl-k">Trigger</div><div class="lvl-v hot">${px(p.entry)}</div></div>
    <div><div class="lvl-k">Stop</div><div class="lvl-v">${px(p.stop)}</div></div>
    <div><div class="lvl-k">Target</div><div class="lvl-v gold">${px(p.target)}</div></div>
    <div><div class="lvl-k">Last</div><div class="lvl-v">${live}${p.status === "triggered" ? ` <small>${rr(p.r_now)}</small>` : ""}</div></div></div>`;
}

function renderFocus() { renderDeckFocus(); renderTicker(); }

function renderDeckFocus() {
  const el = $("#deck-focus");
  const t = S.focus;
  if (!t) {
    el.innerHTML = `<div class="empty"><strong>Nothing focused.</strong> Pick a setup on the left or click a tower in the city.</div>`;
    return;
  }
  const d = S.detail && S.detail.ticker === t ? S.detail : null;
  const p = trackedOf(t);
  el.innerHTML = focusHeadHtml(t, d, p) +
    `<div class="df-chart"><canvas class="chart" id="deck-chart"></canvas></div>
     <div class="df-foot">${levelsHtml(p)}${runnerHtml(p)}<button class="dive-btn" data-dive="${esc(t)}">${icon("i-dive")}Go inside ${esc(t)}</button></div>`;
  drawChart($("#deck-chart"), d?.bars || [], p, d?.options, !d);
}

function renderTicker() {
  if (route.page !== "ticker") return;
  const t = route.ticker;
  const d = S.detail && S.detail.ticker === t ? S.detail : null;
  const p = trackedOf(t);
  const o = d?.options;
  const main = $("#tk-main"), opts = $("#tk-opts");
  const s1 = main.scrollTop, s2 = opts.scrollTop;

  let h = focusHeadHtml(t, d, p);
  if (p) h += `<div class="fsec">${levelsHtml(p).replace('class="levels"', 'class="levels" style="margin-top:0"')}${runnerHtml(p)}</div>`;
  if (p) {
    const hn = p.rvol != null ? `rvol ${p.rvol.toFixed(1)}× · gap ${p.gap_atr >= 0 ? "+" : "−"}${Math.abs(p.gap_atr).toFixed(1)} ATR` : p.gap_pct != null ? `gap ${spct(p.gap_pct, 1)}` : "";
    h += `<div class="fsec"><div class="fsec-head"><h3>Why</h3><span class="head-note">${hn}</span></div><ul class="why">
      ${p.reasons.map((r) => `<li class="good">${icon("i-plus")}<span>${esc(r)}</span></li>`).join("")}
      ${p.warnings.map((r) => `<li class="bad">${icon("i-warn")}<span>${esc(r)}</span></li>`).join("")}
    </ul></div>`;
    if (p.strategy) h += EXT.strategyCard(p.strategy, p);
    h += EXT.playbookHtml(p);
    if (p.entry == null) {
      if (p.or_high != null) h += contractHtml({ ...p, ...sideOf(p, 1) }, p.contracts?.up, "If it breaks up: calls") + contractHtml({ ...p, ...sideOf(p, -1) }, p.contracts?.dn, "If it breaks down: puts");
    } else h += contractHtml(p, p.contract);
  } else {
    const cand = S.radar.find((c) => c.ticker === t);
    h += `<div class="fsec"><div class="empty" style="padding:0">${cand ? `${esc(t)} passed the scan filters (rank #${cand.rank}) but didn't make today's top setups, so there are no trigger levels.` : `${esc(t)} isn't one of today's scan candidates. You can still read its option chain, gamma and news here.`}</div></div>`;
  }
  h += `<div class="fsec"><div class="fsec-head"><h3>Ask Jarvis</h3></div><div class="ask-about">
    ${[`Why is ${t} moving today?`, `What's the gamma setup on ${t}?`, p ? `What would make the ${t} setup fail?` : `Is ${t} worth watching for a breakout?`].map((q) => `<button type="button" data-q="${esc(q)}">${esc(q)}</button>`).join("")}
  </div></div>`;
  main.innerHTML = h;
  main.scrollTop = s1;

  let g = `<div class="fsec"><div class="fsec-head"><h3>Options · gamma</h3><span class="head-note">${o ? `exp ${esc(o.expiry)} · ${o.dte} DTE · ${o.quotes_live ? "Yahoo, may lag 15 min" : "closed: last trades"}` : ""}</span></div>`;
  if (o) {
    const regime = o.net_gex > 0 ? "dealers damp moves" : "dealers amplify moves";
    g += `<div class="kv">
      <div><div class="kv-k">Expected move</div><div class="kv-v">±${px(o.expected_move)}<small>${pct(o.expected_move_pct)}</small></div></div>
      <div><div class="kv-k">ATM IV</div><div class="kv-v">${pct(o.atm_iv, 0)}</div></div>
      <div><div class="kv-k">Net gamma (est.)</div><div class="kv-v">${big$(o.net_gex)}<small>per 1%</small></div></div>
      <div><div class="kv-k">Regime</div><div class="kv-v"><small style="margin:0">${regime}</small></div></div>
      <div><div class="kv-k">Gamma flip</div><div class="kv-v">${px(o.gamma_flip)}</div></div>
      <div><div class="kv-k">Max pain</div><div class="kv-v">${px(o.max_pain)}</div></div>
      <div><div class="kv-k">Call wall</div><div class="kv-v">${px(o.call_wall)}</div></div>
      <div><div class="kv-k">Put wall</div><div class="kv-v">${px(o.put_wall)}</div></div>
      <div><div class="kv-k">Put/call OI</div><div class="kv-v">${o.pcr_oi?.toFixed(2) ?? "—"}</div></div>
      <div><div class="kv-k">Put/call volume</div><div class="kv-v">${o.pcr_vol?.toFixed(2) ?? "—"}</div></div>
      <div><div class="kv-k">Skew</div><div class="kv-v">${o.skew == null ? "—" : (o.skew >= 0 ? "+" : "−") + Math.abs(o.skew * 100).toFixed(1)}<small>vol pts</small></div></div>
      <div><div class="kv-k">Spot (chain)</div><div class="kv-v">${px(o.spot)}</div></div>
    </div>
    ${o.quotes_live ? "" : `<div class="c-warn">${icon("i-warn")}<span>Market's closed, so these use last-trade prices that can be hours old. IV and expected move can be way off until the open; walls and max pain (open interest) are fine.</span></div>`}
    <div class="fsec-head" style="margin:12px 0 4px"><h3>Gamma by strike</h3><span class="head-note">puts ← · → calls</span></div>
    <canvas class="gex" id="gex"></canvas>`;
    if (o.unusual?.length) {
      g += `<div class="unusual"><div class="kv-k" style="margin-bottom:4px">Unusual volume (volume ≥ 3× open interest)</div>${o.unusual.map((u) => `<div class="unusual-row"><span>${esc(u.label)}</span><span>${u.volume.toLocaleString()} vs ${u.oi.toLocaleString()} OI</span></div>`).join("")}</div>`;
    }
    g += `<div class="c-note">Gamma levels are estimates from public open interest, assuming dealers are long calls and short puts. Treat them as rough zones, not exact lines.</div>`;
  } else if (d?.options_error) {
    g += `<div class="empty" style="padding:4px 0">No option data: ${esc(d.options_error)}</div>`;
  } else {
    g += `<div class="line-skel"></div><div class="line-skel" style="width:70%"></div><div class="line-skel" style="width:85%"></div><div class="head-note">Loading the option chain...</div>`;
  }
  g += `</div>`;
  if (!p && o?.suggested) {
    g += `<div class="fsec"><div class="fsec-head"><h3>Near-the-money contracts</h3></div>`;
    for (const k of ["C", "P"]) { const c = o.suggested[k]; if (c) g += `<div class="c-meta" style="margin-bottom:6px">${esc(c.label)} · ${money(c.price)} · Δ ${c.delta.toFixed(2)} · IV ${pct(c.iv, 0)}${c.stale ? " · last trade" : ""}</div>`; }
    g += `</div>`;
  }
  const news = d?.news || [];
  g += `<div class="fsec"><div class="fsec-head"><h3>On the wire</h3></div>${news.length ? `<ul class="f-news">${news.slice(-6).reverse().map((n) => `<li><span class="num">${etTime(n.ts)}</span>${esc(n.headline)}</li>`).join("")}</ul>` : `<div class="head-note">No headlines mention ${esc(t)} yet.</div>`}</div>`;
  opts.innerHTML = g;
  opts.scrollTop = s2;

  $("#tk-chart-note").textContent = d?.bars?.length ? "today, 1-minute · shaded box is the opening range" : "";
  drawChart($("#tk-chart"), d?.bars || [], p, o, !d);
  const gx = $("#gex");
  if (gx && o) drawGex(gx, o);
}

function money(v) { return v == null ? "—" : "$" + px(v); }

function contractHtml(p, c, head = "Suggested contract") {
  const st = S.settings || {};
  let h = `<div class="fsec"><div class="fsec-head"><h3>${esc(head)}</h3><span class="head-note">delta 0.45–0.60, ask ≤ $${(st.opt_max_ask ?? 3).toFixed(2)}</span></div>`;
  if (!c) return h + `<div class="line-skel"></div><div class="line-skel" style="width:60%"></div><div class="head-note">Waiting for the option chain...</div></div>`;
  const copyText = `${p.ticker} ${c.label}`;
  h += `<div class="contract"><div class="c-top"><span class="c-label">${esc(p.ticker)} ${esc(c.label)}</span><span class="c-price">${money(c.price)}</span></div>
    <div class="c-meta">${c.stale ? "last trade" : `bid ${px(c.bid)} · ask ${px(c.ask)} · spread ${pct(c.spread_pct, 0)}`} · Δ ${c.delta.toFixed(2)} · IV ${pct(c.iv, 0)} · OI ${c.oi.toLocaleString()}</div>`;
  const g = c.gate;
  if (g) {
    const lab = { spread: (v) => `Spread ${v == null ? "—" : pct(v, 1)}`, oi: (v, x) => `OI ${(v || 0).toLocaleString()} · vol ${(x.vol || 0) >= 1000 ? Math.round(x.vol / 1000) + "k" : (x.vol || 0)}`, ask: (v) => `Ask ${v ? "$" + v.toFixed(2) : "—"}`, delta: (v) => `Δ ${v == null ? "—" : Math.abs(v).toFixed(2)}` };
    h += `<div class="gate ${g.ok === true ? "pass" : g.ok === false ? "fail" : "info"}"><div class="gate-row">${g.checks.map((x) => `<span class="gk ${x.ok ? (x.ideal ? "ideal" : "ok") : "bad"}" title="${esc(x.ok ? "Passes" : x.why)}">${icon(x.ok ? "i-check" : "i-x")}${lab[x.k] ? lab[x.k](x.v, x) : esc(x.k)}</span>`).join("")}</div>
      ${g.ok === false ? `<div class="gate-msg">${p.status === "armed" ? "Skip" : "Fails the check at today's quotes"}: ${esc(g.why)}</div>` : g.ok === true ? `<div class="gate-msg ok">Liquid enough to trade</div>` : g.note ? `<div class="gate-msg">${esc(g.note)}</div>` : ""}</div>`;
  }
  if (c.limit) h += `<div class="limit">Limit <b class="num">~${money(c.limit)}</b> (the mid). Don't chase above it.</div>`;
  const ask = c.ask || c.price, bud = S.budget;
  if (bud?.on && ask > 0) {
    const cost = ask * 100, n = Math.floor(bud.per_trade / cost);
    h += n >= 1 ? `<div class="bud-fit">Your budget: <b class="num">${n} contract${n > 1 ? "s" : ""}</b> at ${money(ask)} = $${Math.round(n * cost)} of $${Math.round(bud.per_trade)} a trade</div>`
      : `<div class="bud-fit over">One contract costs $${Math.round(cost)}, over your $${Math.round(bud.per_trade)} a trade</div>`;
  }
  if (c.at_entry != null && (p.status === "armed" || p.status === "forming")) {
    const half = c.bid != null && c.ask ? Math.max(0, (c.ask - c.bid) / 2) : 0;
    h += `<div class="order-ready"><span class="kv-k">Order ready</span><span>At the ${px(p.entry)} breakout this contract should be about <b class="num">${money(c.at_entry)}</b>. Have a buy limit near <b class="num">${money(c.at_entry + half)}</b> typed in before it breaks: most of the edge is in the first minute.</span></div>`;
  }
  if (p.opt && p.opt.entry) {
    const pn = p.opt.pnl;
    h += `<div class="c-live"><span class="kv-k">${p.opt.done ? "Contract result (est.)" : "Contract now (est.)"}</span><span class="num">${money(p.opt.entry)} → ${money(p.opt.now)} <b class="${pn >= 0 ? "gain" : "lossv"}">${spct(pn, 0)}</b></span></div>`;
  }
  if (c.stale) h += `<div class="c-warn">${icon("i-warn")}<span>Market's closed, so this is the last trade, not a live quote.</span></div>`;
  if (c.problem) h += `<div class="c-warn">${icon("i-warn")}<span>${esc(c.problem)}. Showing the closest match instead.</span></div>`;
  if (c.at_target != null) {
    h += `<div class="c-pl">
      <div><div class="kv-k">If it hits target ${px(p.target)}</div><div class="num gain">≈ ${money(c.at_target)} <small>${spct(c.target_pct, 0)}</small></div></div>
      <div><div class="kv-k">If it hits the stop ${px(p.stop)}</div><div class="num lossv">≈ ${money(c.at_stop)} <small>${spct(c.stop_pct, 0)}</small></div></div></div>
      <div class="c-note">From ≈ ${money(c.at_entry)} at the trigger. Black-Scholes estimate with IV unchanged, about 30 minutes after entry. Upside breakouts often see IV drop, so calls can gain less. Check the real quote in Webull.</div>`;
  } else if (c.note) h += `<div class="c-note">${esc(c.note)}</div>`;
  h += `<div style="margin-top:9px"><button class="copy-btn" data-copy="${esc(copyText)}">${icon("i-copy")}Copy contract</button></div></div></div>`;
  return h;
}

function sizeCanvas(cv) {
  const dpr = Math.min(window.devicePixelRatio || 1, 2);
  const w = cv.clientWidth, h = cv.clientHeight;
  cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr);
  const ctx = cv.getContext("2d");
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { ctx, w, h };
}

function drawChart(cv, bars, p, o, loading) {
  if (!cv) return;
  const { ctx, w, h } = sizeCanvas(cv);
  if (w < 10 || h < 10) return;
  ctx.font = "500 10px 'JetBrains Mono'";
  if (!bars.length) {
    ctx.fillStyle = "#6f92a3"; ctx.textAlign = "center";
    ctx.fillText(loading ? "Loading bars..." : "No regular-session bars yet", w / 2, h / 2);
    return;
  }
  const L = 4, Rr = 64, T = 8, B = 18;
  const day0 = new Date(bars[0][0] * 1000);
  const open = bars[0][0] - ((NY_HM.format(day0).split(":").reduce((a, b, i) => a + (i ? +b : +b * 60), 0) - 570) * 60);
  const tx = (ts) => L + ((ts - open) / (390 * 60)) * (w - L - Rr);
  let lo = Infinity, hi = -Infinity;
  for (const b of bars) { lo = Math.min(lo, b[3]); hi = Math.max(hi, b[2]); }
  const lv = [];
  if (p && p.entry != null) {
    lv.push({ v: p.target, label: "TGT", color: "#ffb547", dash: [] }, { v: p.entry, label: "TRIG", color: "#5ee7ff", dash: [] }, { v: p.stop, label: "STOP", color: "#ff6b6b", dash: [4, 3] });
    lo = Math.min(lo, p.stop, p.target); hi = Math.max(hi, p.stop, p.target);
  } else if (p && p.or_high != null) {
    lv.push({ v: p.or_high, label: "CALLS", color: "#5ee7ff", dash: [] }, { v: p.or_low, label: "PUTS", color: "#5ee7ff", dash: [] });
    lo = Math.min(lo, p.or_low); hi = Math.max(hi, p.or_high);
  }
  if (o && (!S.mode || S.mode === "live" || Math.abs(o.spot / bars[bars.length - 1][4] - 1) < 0.03)) {
    const span = (hi - lo) || hi * 0.01;
    for (const [v, label] of [[o.call_wall, "CALL W"], [o.put_wall, "PUT W"], [o.gamma_flip, "FLIP"]]) {
      if (v != null && v > lo - span * 0.6 && v < hi + span * 0.6) { lv.push({ v, label, color: "#6f92a3", dash: [1.5, 3] }); lo = Math.min(lo, v); hi = Math.max(hi, v); }
    }
  }
  const pad = (hi - lo) * 0.07 || hi * 0.002;
  lo -= pad; hi += pad;
  const ty = (v) => T + (1 - (v - lo) / (hi - lo)) * (h - T - B);
  ctx.textAlign = "center"; ctx.fillStyle = "#6f92a3";
  for (let hr = 10; hr <= 15; hr++) {
    const x = tx(open + (hr * 60 - 570) * 60);
    ctx.strokeStyle = "rgba(150,225,255,0.06)"; ctx.beginPath(); ctx.moveTo(x, T); ctx.lineTo(x, h - B); ctx.stroke();
    ctx.fillText(hr > 12 ? hr - 12 + "p" : hr + (hr === 12 ? "p" : "a"), x, h - 5);
  }
  if (p && p.or_high != null) {
    const [eh, em] = (p.or_end || "9:35").split(":").map(Number), orMin = eh * 60 + em - 570;
    ctx.fillStyle = "rgba(94,231,255,0.09)";
    ctx.fillRect(tx(open), ty(p.or_high), tx(open + orMin * 60) - tx(open), ty(p.or_low) - ty(p.or_high));
  }
  const vmax = Math.max(...bars.map((b) => b[5])) || 1;
  ctx.fillStyle = "rgba(94,231,255,0.16)";
  const bw = Math.max(1, (w - L - Rr) / 390 - 0.3);
  for (const b of bars) { const vh = (b[5] / vmax) * (h - T - B) * 0.18; ctx.fillRect(tx(b[0]), h - B - vh, bw, vh); }
  for (const l of lv) {
    ctx.strokeStyle = l.color; ctx.setLineDash(l.dash); ctx.lineWidth = 1;
    ctx.beginPath(); ctx.moveTo(L, ty(l.v)); ctx.lineTo(w - Rr + 2, ty(l.v)); ctx.stroke();
  }
  ctx.setLineDash([]);
  if (p?.trig_ts) {
    const x = tx(Date.parse(p.trig_ts) / 1000);
    ctx.strokeStyle = "rgba(255,181,71,0.55)"; ctx.setLineDash([2, 3]); ctx.beginPath(); ctx.moveTo(x, T); ctx.lineTo(x, h - B); ctx.stroke(); ctx.setLineDash([]);
  }
  const grad = ctx.createLinearGradient(0, T, 0, h - B);
  grad.addColorStop(0, "rgba(94,231,255,0.28)"); grad.addColorStop(1, "rgba(94,231,255,0)");
  ctx.beginPath();
  bars.forEach((b, i) => { const x = tx(b[0]), y = ty(b[4]); i ? ctx.lineTo(x, y) : ctx.moveTo(x, y); });
  const lastX = tx(bars[bars.length - 1][0]);
  ctx.save(); ctx.shadowColor = "rgba(94,231,255,0.9)"; ctx.shadowBlur = 8;
  ctx.strokeStyle = "#eafaff"; ctx.lineWidth = 1.4; ctx.stroke(); ctx.restore();
  ctx.lineTo(lastX, h - B); ctx.lineTo(tx(bars[0][0]), h - B); ctx.closePath(); ctx.fillStyle = grad; ctx.fill();
  const last = bars[bars.length - 1][4];
  ctx.fillStyle = "#f4fdff"; ctx.beginPath(); ctx.arc(lastX, ty(last), 2.6, 0, 2 * Math.PI); ctx.fill();
  const tags = [...lv.map((l) => ({ y: ty(l.v), text: `${l.label} ${px(l.v)}`, color: l.color, fill: null })), { y: ty(last), text: px(last), color: "#02141b", fill: "#eafaff" }];
  tags.sort((a, b) => a.y - b.y);
  for (let i = 1; i < tags.length; i++) if (tags[i].y - tags[i - 1].y < 12) tags[i].y = tags[i - 1].y + 12;
  ctx.textAlign = "left"; ctx.textBaseline = "middle"; ctx.font = "500 9.5px 'JetBrains Mono'";
  for (const tg of tags) {
    const x = w - Rr + 5;
    if (tg.fill) { ctx.fillStyle = tg.fill; ctx.fillRect(x - 2, tg.y - 6, ctx.measureText(tg.text).width + 4, 12); }
    ctx.fillStyle = tg.color; ctx.fillText(tg.text, x, tg.y);
  }
  ctx.textBaseline = "alphabetic";
}

function drawGex(cv, o) {
  const { ctx, w, h } = sizeCanvas(cv);
  const rows = [...(o.gex_strikes || [])].sort((a, b) => Math.abs(a.strike - o.spot) - Math.abs(b.strike - o.spot)).slice(0, 14).sort((a, b) => b.strike - a.strike);
  if (!rows.length) return;
  const max = Math.max(...rows.map((r) => Math.max(Math.abs(r.call), Math.abs(r.put)))) || 1;
  const cx = w / 2, lab = 26, rh = h / rows.length;
  ctx.font = "500 9.5px 'JetBrains Mono'"; ctx.textAlign = "center"; ctx.textBaseline = "middle";
  rows.forEach((r, i) => {
    const y = i * rh, mid = y + rh / 2, bh = Math.max(2, rh - 3);
    const cw = (Math.abs(r.call) / max) * (cx - lab - 4), pw = (Math.abs(r.put) / max) * (cx - lab - 4);
    ctx.fillStyle = "rgba(78,240,168,0.75)"; ctx.fillRect(cx + lab, mid - bh / 2, cw, bh);
    ctx.fillStyle = "rgba(255,107,107,0.85)"; ctx.fillRect(cx - lab - pw, mid - bh / 2, pw, bh);
    const wall = r.strike === o.call_wall || r.strike === o.put_wall;
    ctx.fillStyle = wall ? "#ffb547" : "#a9c8d6";
    ctx.fillText(r.strike % 1 ? r.strike.toFixed(1) : String(r.strike), cx, mid);
  });
  for (let i = 0; i < rows.length - 1; i++) {
    if (rows[i].strike >= o.spot && rows[i + 1].strike < o.spot) {
      const y = (i + 1) * rh;
      ctx.strokeStyle = "#f4fdff"; ctx.setLineDash([3, 3]); ctx.beginPath(); ctx.moveTo(4, y); ctx.lineTo(w - 4, y); ctx.stroke(); ctx.setLineDash([]);
      const lbl = `spot ${px(o.spot)}`; ctx.textAlign = "right";
      const tw = ctx.measureText(lbl).width;
      ctx.fillStyle = "#04101a"; ctx.fillRect(w - 6 - tw - 4, y - 6, tw + 6, 12);
      ctx.fillStyle = "#f4fdff"; ctx.fillText(lbl, w - 5, y);
    }
  }
  ctx.textBaseline = "alphabetic";
}

/* ================================================================ wire */

const FEED_MAX = 400;

function feedMatch(it) {
  const f = S.filter;
  if (f === "all") return true;
  if (f === "signal") return it.kind === "signal";
  if (f === "news") return it.kind === "news";
  if (f === "halt") return it.kind === "halt";
  if (f === "macro") return it.kind === "macro" || (it.kind === "news" && it.level === "alert" && !it.tickers.length);
  if (f === "mine") { const set = new Set(S.picks.map((p) => p.ticker)); if (S.focus) set.add(S.focus); return it.tickers.some((t) => set.has(t)); }
  return true;
}

function tagsHtml(it, n = 4) {
  const picks = new Set(S.picks.map((p) => p.ticker));
  return it.tickers.slice(0, n).map((t) => `<button class="tag ${picks.has(t) ? "pick" : ""}" data-dive="${esc(t)}" title="Go inside ${esc(t)}">${esc(t)}</button>`).join("");
}

function feedRow(it, fresh) {
  const text = it.url ? `<a href="${esc(it.url)}" target="_blank" rel="noopener noreferrer">${esc(it.headline)}</a>` : esc(it.headline);
  return `<li class="fi ${it.kind} ${it.level}${fresh ? " fresh" : ""}"><span class="fi-time">${etTime(it.ts)}</span><span class="fi-src">${esc(it.src)}</span><span class="fi-text">${text}</span><span class="fi-tags">${tagsHtml(it)}</span></li>`;
}

function renderFeed() {
  const items = S.feed.filter(feedMatch).slice(-250).reverse();
  $("#feed-list").innerHTML = items.length ? items.map((it) => feedRow(it, false)).join("") : `<li class="empty">${S.feed.length ? "Nothing in this filter yet." : "Connecting to the news sources..."}</li>`;
}

function renderMiniFeed() {
  const hot = S.feed.filter((it) => it.kind === "signal" || it.kind === "halt" || it.level === "alert" || it.level === "watch");
  const items = (hot.length >= 4 ? hot : S.feed).slice(-8).reverse();
  $("#deck-wire").innerHTML = items.length ? items.map((it) => `<li class="mf ${it.kind} ${it.level}"><span class="num">${etTime(it.ts)}</span><span class="mf-text">${esc(it.headline)}${tagsHtml(it, 2)}</span></li>`).join("")
    : `<li class="empty">Connecting to the news sources...</li>`;
}

function addFeedItem(it) {
  if (S.feed.some((x) => x.id === it.id)) return;
  S.feed.push(it);
  if (S.feed.length > FEED_MAX) S.feed.splice(0, S.feed.length - FEED_MAX);
  renderMiniFeed();
  renderCtx();
  ribbonDirty();
  if (!feedMatch(it)) return;
  const list = $("#feed-list");
  const emptyRow = list.querySelector(".empty");
  if (emptyRow) emptyRow.remove();
  const newest = S.feed.filter(feedMatch);
  // Items normally arrive newest-first; an older backfilled item just re-renders.
  if (newest.length > 1 && newest[newest.length - 2].ts > it.ts) { renderFeed(); return; }
  list.insertAdjacentHTML("afterbegin", feedRow(it, true));
  while (list.children.length > 250) list.lastElementChild.remove();
}

function renderSources() {
  const s = S.sources || {};
  const news = s.news || {};
  const cls = (st) => st === "ok" ? "" : st.startsWith("off") ? "off" : "bad";
  const dots = Object.entries(news).map(([name, st]) => `<span class="src-dot ${cls(st)}" title="${esc(name)}: ${esc(st)}"></span>`).join("");
  const opt = s.options ? `Options ${s.options.loaded}/${s.options.total}` : "";
  $("#sources").innerHTML = `<span class="head-note">${esc([opt, s.history ? "history: " + s.history : ""].filter(Boolean).join(" · "))}</span>${dots}`;
  const rows = Object.entries(news).map(([name, st]) => `<div class="src-row"><span class="src-dot ${cls(st)}"></span><span title="${esc(name)}: ${esc(st)}">${esc(name)}${st === "ok" ? "" : ` · ${esc(st)}`}</span></div>`);
  if (s.options) rows.push(`<div class="src-row"><span class="src-dot"></span><span>Option chains ${s.options.loaded} of ${s.options.total}</span></div>`);
  if (s.history) rows.push(`<div class="src-row"><span class="src-dot"></span><span>History: ${esc(s.history)}</span></div>`);
  $("#source-list").innerHTML = rows.join("") || `<div class="src-row"><span class="src-dot bad"></span><span>Waiting for sources...</span></div>`;
}

/* ================================================================ Jarvis */

const J = { busy: false, speak: false, text: {} };

function renderJarvisHead() {
  const j = S.jarvis || {};
  $("#jarvis-model").textContent = j.ready ? `Claude ${j.model || ""} · live context + web` : j.status || "";
}

function renderCtx() {
  const c = { broke: 0, win: 0, loss: 0 };
  for (const p of S.picks) { if (p.trig_ts || ["triggered", "win", "loss", "timeout"].includes(p.status)) c.broke++; if (p.status === "win") c.win++; if (p.status === "loss") c.loss++; }
  const last = S.feed[S.feed.length - 1];
  const now = simNow();
  const next = (S.calendar?.macro || []).filter((e) => Date.parse(e.ts) > now).sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts))[0];
  const cell = (k, v, s) => `<div class="ctx"><div class="lvl-k">${k}</div><div class="ctx-v">${v}</div><div class="ctx-s">${s}</div></div>`;
  $("#ctx-grid").innerHTML =
    cell("Setups", S.picks.length, S.picks.length ? `${c.broke} broke out · ${c.win} at target · ${c.loss} stopped` : "scan at 9:36 ET") +
    cell("Focus", esc(S.focus || "—"), S.detail?.options ? "chain + gamma loaded" : S.focus ? "loading chain" : "pick one on the deck") +
    cell("Wire", S.feed.length, last ? `latest ${etTime(last.ts)} ET` : "connecting") +
    cell("Calendar", (S.calendar?.macro || []).length, next ? `next: ${esc(next.name)} ${etTime(next.ts)}` : "nothing else today");
}

function renderSuggestions() {
  const convo = $("#convo");
  if (convo.querySelector(".ex")) return;
  const top = S.picks[0]?.ticker;
  const f = S.focus || top || "NVDA";
  const qs = [
    top ? `Why is ${top} ranked #1, and what would make it fail?` : "What should I watch before the open today?",
    "Why did SPY just move?",
    `What's the gamma setup on ${f}?`,
    "Anything on the wire about my picks?",
    "What happens to my setups if CPI comes in hot?",
  ];
  convo.innerHTML = `<div class="intro">Jarvis sees everything in this system: setups, levels, option chains, gamma, the wire and the calendar. It can search the web for the rest. It explains; you decide and place trades.</div>
    <div class="suggest">${qs.map((q) => `<button type="button" data-q="${esc(q)}">${esc(q)}</button>`).join("")}</div>`;
}

function md(src) {
  const lines = esc(src).split(/\n/);
  let out = "", list = false;
  const inline = (s) => s.replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>").replace(/`([^`]+)`/g, "<code>$1</code>");
  for (const raw of lines) {
    const l = raw.trim();
    const m = l.match(/^([-*•]|\d+\.)\s+(.*)/);
    if (m) { if (!list) { out += "<ul>"; list = true; } out += `<li>${inline(m[2])}</li>`; continue; }
    if (list) { out += "</ul>"; list = false; }
    if (l) out += `<p>${inline(l.replace(/^#+\s*/, ""))}</p>`;
  }
  if (list) out += "</ul>";
  return out;
}

function setMood(state, text = "") {
  for (const o of $$(".orb")) o.dataset.state = state;
  World.mood(state);
  const el = $("#jarvis-state");
  el.innerHTML = state === "think" ? `<div class="big">Thinking</div>${text ? `<div class="small">${esc(text)}</div>` : ""}` : "";
}

function ask(q) {
  q = q.trim();
  if (!q || J.busy) return;
  if (route.page !== "jarvis") go({ page: "jarvis" });
  const convo = $("#convo");
  if (!convo.querySelector(".ex")) convo.innerHTML = "";
  const id = Math.random().toString(36).slice(2, 10);
  J.busy = true; J.text[id] = "";
  setMood("think");
  for (const b of $$(".send")) b.disabled = true;
  convo.insertAdjacentHTML("beforeend", `<div class="ex" id="ex-${id}"><div class="q">${esc(q)}</div>
    <div class="a-status"><span class="dots"><i></i><i></i><i></i></span><span class="st">Thinking...</span></div><div class="a"></div></div>`);
  convo.scrollTop = convo.scrollHeight;
  post("/api/ask", { q, id }).then((r) => { if (r.error) onJarvis({ id, kind: "error", text: r.error }); });
}

let mdQueued = false;
function onJarvis(m) {
  if (typeof VOICE !== "undefined" && VOICE.ids.has(m.id)) { VOICE.onJarvis(m); return; }
  if (m.kind === "action") { if (typeof VOICE !== "undefined") VOICE.act(m.action); return; }
  const ex = document.getElementById("ex-" + m.id);
  if (!ex) return;
  const a = ex.querySelector(".a"), st = ex.querySelector(".a-status");
  const convo = $("#convo");
  const stick = convo.scrollHeight - convo.scrollTop - convo.clientHeight < 40;
  if (m.kind === "status" && st) { st.querySelector(".st").textContent = m.text; setMood("think", m.text); }
  if (m.kind === "delta") {
    if (J.text[m.id] === "") setMood("talk");
    J.text[m.id] += m.text;
    if (!mdQueued) { mdQueued = true; requestAnimationFrame(() => { mdQueued = false; a.innerHTML = md(J.text[m.id]); if (stick) convo.scrollTop = convo.scrollHeight; }); }
  }
  if (m.kind === "done" || m.kind === "error") {
    st?.remove();
    setMood("idle");
    J.busy = false;
    for (const b of $$(".send")) b.disabled = false;
    if (m.kind === "error") { a.classList.add("err"); a.textContent = m.text; }
    else {
      a.innerHTML = md(m.text);
      ex.insertAdjacentHTML("beforeend", `<div class="a-meta">${m.seconds}s</div>`);
      if (J.speak) {
        const first = (m.text.replace(/\s+/g, " ").match(/[^.!?]+[.!?]+/g) || [m.text]).slice(0, 2).join(" ");
        post("/api/speak", { text: first });
      }
    }
  }
  if (stick) convo.scrollTop = convo.scrollHeight;
}

/* ================================================================ wiring */

function measureFlat() {
  const was = flat;
  flat = innerWidth <= 1080;
  if (was !== flat) for (const s of Object.values(SC)) { s.dirty = true; if (s.on) applyScene(s); }
}

function init() {
  sceneInit();
  CITY.init();
  measureFlat();
  route = parseHash();
  if (route.page === "ticker") S.focus = route.ticker;
  history.replaceState(route, "", hashOf(route));

  const rig = $("#rig");
  let lastRig = "";
  World.init({
    getState: () => ({ ...EXT.cityState(), focus: route.page === "command" && World.world !== "scan" ? CITY.cur() || S.focus : S.focus, sectors: S.sectors, universe: S.universe, detail: S.detail, tt: !!S.tt, gappers: (S.premarket?.gappers || []).map((g) => g.ticker),
      strats: S.strats || [], fskip: S.strat_state?.skipped || [], feed: S.feed, earn_cal: S.earn_cal || [], day: S.day,
      runners: S.runners || [], runner_info: S.runner_info || {}, fda_cal: S.fda_cal || [], earn_moves: S.earn_moves || {} }),
    onWorld: (id, phase) => { renderWorlds(phase === "leaving" ? id : null); CITY.onWorld(id, phase); },
    areaFor, blocked: blockedFor,
    anchors: deckAnchors,
    onNeuron: (t) => dive(t),
    onRegion: (sec) => go({ page: "sector", sector: sec }),
    onBack: () => back(),
    onRoam: (sec) => roamTo(sec),
    tipHtml: (d) => {
      if (d.world && d.world !== "scan" && !S.tt) {
        const p = trackedOf(d.ticker);
        const note = d.note ? d.note.split(" · ").map((x, i) => i === 0 ? `<span class="tip-lead">${esc(x)}</span>` : esc(x)).join("<br>") : "";
        return `<b>${esc(d.ticker)}</b>${p && p.dir ? ` · ${p.dir > 0 ? "calls" : "puts"}` : ""}${note ? `<br>${note}` : ""}${p && (d.kind === "pick" || (p.strategy && d.note && /setup/.test(d.note))) ? `<br>${STATUS[p.status] || ""}` : ""}${EXT.holo(d.ticker)}<div class="tip-go">Click to go inside</div>`;
      }
      if (d.kind === "low" || d.kind === "index") {
        return `<b>${esc(d.ticker)}</b> · ${esc(d.sector === "INDEX" ? "index ETF" : d.sector.toLowerCase())}<br>${d.kind === "index" ? "No breakout setup today" : "Didn't pass today's filters"}${EXT.holo(d.ticker)}<div class="tip-go">Click to go inside</div>`;
      }
      if (S.tt) {
        const tp = S.tt.picks.find((x) => x.ticker === d.ticker);
        return `<b>${esc(d.ticker)}</b> · ${d.dir > 0 ? "calls" : "puts"} · #${d.rank} on ${esc(longDate(S.tt.d))}${tp ? `<br>${STATUS[tp.status]}${tp.status === "no_trigger" ? "" : ` · ${rr(tp.r_now)}`}` : ""}<div class="tip-go">Click to go inside</div>`;
      }
      const p = trackedOf(d.ticker);
      const w = (S.watch || []).find((x) => x.ticker === d.ticker);
      return `<b>${esc(d.ticker)}</b> · ${d.dir > 0 ? "calls" : "puts"}${w ? " · on your watchlist" : ` · #${d.rank}`}<br>Certainty ${d.certainty == null ? "—" : pct(d.certainty, 0)} (taller = higher)${d.rvol != null ? ` · volume ${d.rvol.toFixed(1)}×` : ""}${p ? `<br>${STATUS[p.status]}` : ""}${EXT.holo(d.ticker)}<div class="tip-go">Click to go inside</div>`;
    },
    onFrame: (t, dt, P) => {
      stepScenes(dt);
      const tr = flat || reduced ? "" : `rotateX(${(-P.y * 1.1).toFixed(3)}deg) rotateY(${(P.x * 1.6).toFixed(3)}deg)`;
      if (tr !== lastRig) { rig.style.transform = tr; lastRig = tr; }
    },
  });

  // the first page flies in out of the dark
  const first = SC[route.page];
  first.x.snap(0); first.z.snap(reduced ? 0.4 : 1.1); first.z.set(0);
  showScene(first);
  applyScene(first);
  document.body.dataset.page = route.page;
  updateNav();
  renderRoute();
  World.view(route);

  addEventListener("resize", () => { measureFlat(); for (const s of Object.values(SC)) s.dirty = true; World.view(route); renderFocus(); ribbonDirty(); });
  const plist = $("#picks-list");
  plist.addEventListener("pointerover", (ev) => { const r = ev.target.closest(".pick"); const t = r ? r.dataset.t : null; if (t !== S.hoverRow) { S.hoverRow = t; ribbonDirty(); } });
  plist.addEventListener("pointerleave", () => { S.hoverRow = null; ribbonDirty(); });
  const rcv = $("#ribbon-cv");
  rcv.addEventListener("pointermove", (ev) => { const h = ribbonHit(ev); if (h !== RIB.hover) { RIB.hover = h; ribbonTip(h); ribbonDirty(); } });
  rcv.addEventListener("pointerleave", () => { RIB.hover = null; ribbonTip(null); ribbonDirty(); });
  rcv.addEventListener("click", (ev) => {
    const h = ribbonHit(ev);
    if (!h) return;
    if (h.kind === "trade") setFocus(h.p.ticker);
    else if (h.kind === "news") go({ page: "wire" });
  });
  addEventListener("popstate", (e) => go(e.state || parseHash(), { push: false }));
  setInterval(tick, 250);
  setInterval(renderToday, 30000);
  setInterval(() => { if (S.focus) loadDetail(S.focus); }, 4000);
  requestAnimationFrame(() => requestAnimationFrame(() => document.body.classList.remove("boot")));

  document.addEventListener("click", (ev) => {
    const wd = ev.target.closest(".wd[data-world]");
    if (wd) { if (wd.dataset.world !== World.world && !World.flying) { World.fly(wd.dataset.world); renderWorlds(wd.dataset.world); } return; }
    const el = ev.target.closest("[data-dive],[data-go],[data-sector],[data-back],[data-t],[data-q],[data-copy],[data-hday],[data-hstep],[data-hask]");
    if (!el) return;
    if (el.dataset.hday) { H.sel = el.dataset.hday; if (EXT.hist === "mine") EXT.histTab("day"); else renderHistDay(); return; }
    if (el.dataset.hstep) { stepHistory(+el.dataset.hstep); return; }
    if (el.hasAttribute("data-hask")) { askAboutDay(); return; }
    if (el.dataset.dive) { dive(el.dataset.dive); return; }
    if (el.dataset.go) { go({ page: el.dataset.go }); return; }
    if (el.dataset.sector) { go({ page: "sector", sector: el.dataset.sector }); return; }
    if (el.hasAttribute("data-back")) { back(); return; }
    if (el.dataset.t) { if (el.dataset.t === S.focus && el.classList.contains("pick")) dive(el.dataset.t); else setFocus(el.dataset.t); return; }
    if (el.dataset.q) { ask(el.dataset.q); return; }
    if (el.dataset.copy) {
      navigator.clipboard?.writeText(el.dataset.copy).then(() => {
        const old = el.innerHTML; el.innerHTML = `${icon("i-copy")}Copied`; setTimeout(() => (el.innerHTML = old), 1400);
      });
    }
  });
  $("#feed-tabs").addEventListener("click", (ev) => {
    const b = ev.target.closest("button[data-f]");
    if (!b) return;
    S.filter = b.dataset.f;
    for (const x of $("#feed-tabs").children) x.setAttribute("aria-selected", x === b);
    renderFeed();
  });
  $("#voice-btn").addEventListener("click", () => post("/api/voice", { on: !S.voice?.on }));
  $("#speak-btn").addEventListener("click", (ev) => {
    J.speak = !J.speak;
    const b = ev.currentTarget;
    b.setAttribute("aria-pressed", J.speak); b.innerHTML = icon(J.speak ? "i-speaker" : "i-mute");
  });
  $("#clear-btn").addEventListener("click", () => { post("/api/jarvis/reset"); $("#convo").innerHTML = ""; renderSuggestions(); });
  const input = $("#ask-input");
  const grow = () => { input.style.height = "auto"; input.style.height = Math.min(120, input.scrollHeight) + "px"; };
  input.addEventListener("input", grow);
  input.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter" && !ev.shiftKey) { ev.preventDefault(); $("#ask-form").requestSubmit(); }
    if (ev.key === "Escape") input.blur();
  });
  $("#ask-form").addEventListener("submit", (ev) => {
    ev.preventDefault();
    if (J.busy) return;
    const q = input.value; input.value = ""; grow(); ask(q);
  });
  const deckInput = $("#deck-input");
  deckInput.addEventListener("keydown", (ev) => { if (ev.key === "Escape") deckInput.blur(); });
  $("#deck-ask").addEventListener("submit", (ev) => {
    ev.preventDefault();
    if (J.busy || !deckInput.value.trim()) return;
    const q = deckInput.value; deckInput.value = ""; deckInput.blur(); ask(q);
  });
  document.addEventListener("keydown", (ev) => {
    const typing = /INPUT|TEXTAREA/.test(document.activeElement?.tagName);
    if (typing || ev.metaKey || ev.ctrlKey || ev.altKey) return;
    if (ev.key === "/") {
      ev.preventDefault();
      if (route.page === "command") deckInput.focus();
      else { if (route.page !== "jarvis") go({ page: "jarvis" }); input.focus(); }
    } else if (ev.key === "Escape") back();
    else if (ev.key === "v" || ev.key === "V") post("/api/voice", { on: !S.voice?.on });
    else if (ev.key === "0") go({ page: "premarket" });
    else if (ev.key === "1") go({ page: "jarvis" });
    else if (ev.key === "2") go({ page: "command" });
    else if (ev.key === "3") go({ page: "wire" });
    else if (ev.key === "4") go({ page: "history" });
    else if ((ev.key === "ArrowLeft" || ev.key === "ArrowRight") && route.page === "history") { ev.preventDefault(); stepHistory(ev.key === "ArrowLeft" ? 1 : -1); }
    else if (ev.key === "Enter" && route.page === "command" && S.focus) dive(S.focus);
    else if ((ev.key === "ArrowDown" || ev.key === "ArrowUp") && S.picks.length && (route.page === "command" || route.page === "ticker")) {
      ev.preventDefault();
      const i = S.picks.findIndex((p) => p.ticker === S.focus);
      const n = ev.key === "ArrowDown" ? Math.min(S.picks.length - 1, i + 1) : Math.max(0, i - 1);
      const t = S.picks[n < 0 ? 0 : n].ticker;
      if (route.page === "ticker") dive(t); else setFocus(t);
    }
  });
  EXT.init();
  connect();
}

document.fonts?.ready.then(() => World.relayout());
init();
