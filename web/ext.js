"use strict";
/* JARVIS extras: breakout weather, data health, pre-market, recap, journal, watchlist, settings,
   command palette, chimes, hologram charts, time travel and the replay scrubber.
   Loaded before hud.js; everything here runs only when hud.js calls in, so hud.js globals
   (S, $, esc, pct, ...) are in place by then. */

const EXT = (() => {
  const X = { holo: new Map(), audio: null, hist: "day", days: null, kbar: { items: [], sel: 0 } };
  const strengthLabel = { fact: "Fact", moderate: "Moderate evidence", weak: "Weak evidence", strong: "Strong evidence" };

  /* ---------------------------------------------------------------- stream wiring */
  function wire(on) {
    on("regime", (r) => { S.regime = r; renderWeather(); });
    on("premarket", (p) => { S.premarket = p; renderPremarket(); });
    on("recap", (r) => { S.recap = r; renderJarvisDay(); if (X.hist === "mine") loadDays(true); });
    on("health", (h) => { S.health = h; renderHealth(); });
    on("settings", (s) => { S.settings = s; if (!$("#settings").hidden) renderSettings(); });
    on("watch", (w) => { S.watch = w; renderPicks(); World.sync(); });
  }
  function renderAll() { renderWeather(); renderHealth(); renderPremarket(); renderJarvisDay(); }

  /* ---------------------------------------------------------------- chimes */
  function audio() {
    if (!X.audio) { try { X.audio = new (window.AudioContext || window.webkitAudioContext)(); } catch (e) { return null; } }
    if (X.audio.state === "suspended") X.audio.resume();
    return X.audio;
  }
  addEventListener("pointerdown", () => audio(), { once: true });
  addEventListener("keydown", () => audio(), { once: true });
  function chime(status) {
    if (!S.settings?.chimes || !X.audio) return;
    const ac = X.audio, t0 = ac.currentTime + 0.02;
    const notes = { triggered: [[659, 0], [880, 0.09]], win: [[523, 0], [659, 0.08], [784, 0.16]], loss: [[392, 0], [294, 0.12]] }[status];
    if (!notes) return;
    for (const [f, dt] of notes) {
      const o = ac.createOscillator(), g = ac.createGain();
      o.type = status === "loss" ? "triangle" : "sine";
      o.frequency.value = f;
      g.gain.setValueAtTime(0, t0 + dt);
      g.gain.linearRampToValueAtTime(0.05, t0 + dt + 0.015);
      g.gain.exponentialRampToValueAtTime(0.0008, t0 + dt + 0.5);
      o.connect(g).connect(ac.destination);
      o.start(t0 + dt); o.stop(t0 + dt + 0.55);
    }
  }
  function fx(t, status) { World.event(t, status); chime(status); }

  /* ---------------------------------------------------------------- breakout weather */
  function renderWeather() {
    const r = S.regime;
    document.body.dataset.sky = r?.sky || "calm";
    document.body.dataset.edge = r?.edge ? "red" : "";
    World.weather?.(r?.sky || "calm");
    const el = $("#weather-chip");
    if (el) {
      el.hidden = !r;
      if (r) {
        el.className = "wx " + (r.sky === "storm" ? "storm" : "calm");
        el.innerHTML = `<span class="wx-dot" aria-hidden="true"></span><span class="wx-t">${esc(r.chip)}</span>`;
        el.title = [r.chip_sub, r.verdict].filter(Boolean).join(" · ");
      }
    }
    renderJarvisDay();
  }

  function regimeHtml() {
    const r = S.regime;
    if (!r) return `<div class="head-note">Reading the market...</div>`;
    const base = r.base;
    const rows = (r.factors || []).map((f) => {
      const d = f.delta, cls = d == null ? "" : d >= 0.01 ? "pos" : d <= -0.01 ? "neg" : "";
      return `<div class="rg-row"><span class="rg-k">${esc(f.factor)}</span><span class="rg-v num">${esc(f.value)}</span>
        <span class="rg-b">${esc(f.bucket.split(" (")[0])}</span><span class="rg-h num ${cls}" title="${f.n.toLocaleString()} trades">${pct(f.hit, 0)}</span></div>`;
    }).join("");
    const labels = (r.day_labels || []).map(labelHtml).join("");
    return `<div class="rg">
      <div class="rg-top ${r.sky}"><span class="wx-dot" aria-hidden="true"></span><div><div class="rg-chip">${esc(r.chip)}</div><div class="rg-sub">${esc(r.chip_sub || "")}</div></div></div>
      <div class="rg-verdict">${esc(r.verdict)}${base != null ? `<small>usual ${pct(base, 0)}</small>` : ""}</div>
      ${rows ? `<div class="rg-rows"><div class="rg-row rg-head"><span>Factor</span><span>Now</span><span>Bucket</span><span>Hit</span></div>${rows}</div>` : ""}
      <div class="c-note">${esc(r.note)}</div>
      ${labels ? `<div class="pb-list">${labels}</div>` : ""}
    </div>`;
  }

  function labelHtml(l) {
    return `<div class="pb ${esc(l.strength)}"><div class="pb-top"><span class="pb-name">${esc(l.name)}</span><span class="pb-str">${esc(strengthLabel[l.strength] || l.strength)}</span></div><div class="pb-why">${esc(l.why)}</div></div>`;
  }
  /* ---------------------------------------------------------------- strategies (research/VARIANTS.md) */
  function strategyRows(v) {
    return `<table class="st-table"><thead><tr><th>Tested</th><th>Hit</th><th>Avg</th><th>Trades</th></tr></thead><tbody>${v.tested.map(([a, h, r, n]) => `<tr><td>${esc(a)}</td><td class="num">${Math.round(h * 100)}%</td><td class="num ${r >= 0 ? "pos" : "neg"}">${rr(r)}</td><td class="num dim">${n}</td></tr>`).join("")}</tbody></table>`;
  }
  function strategyCard(key, p) {
    const v = (S.strat_info || {})[key];
    if (!v) return "";
    const url = p?.info?.filing_url;
    return `<div class="fsec st-card"><div class="fsec-head"><h3>Strategy: ${esc(v.name)}</h3><span class="head-note">1:1, stop at the range midpoint</span></div>
      <div class="st-rule">${esc(v.rule)}</div>${strategyRows(v)}<div class="c-note">${esc(v.note)}</div>
      ${url ? `<a class="text-btn" href="${esc(url)}" target="_blank" rel="noopener">Open the SEC filing</a>` : ""}</div>`;
  }
  // How often a daily top N hit target, for N = 1 to 6 (research/top3.py, last 12 months, bought after the alert)
  function topTable() {
    const O = S.top_odds || {}, k = Object.keys(O).find((x) => /alert/.test(x));
    if (!k) return "";
    return `<div class="st-card"><div class="st-top"><span class="strat-tag">TOP</span><b>Daily top N, all strategies together</b></div>
      <div class="st-rule">Every day: earnings gaps first, then IWM and SPY 30-minute, FDA day 1, then the scanner's picks. One per ticker. Last 12 months, bought after the alert.</div>
      <table class="st-table"><thead><tr><th>Setups a day</th><th>1+ hit</th><th>2+ hit</th><th>Day green</th><th>Avg day</th></tr></thead><tbody>${O[k].map((x) => `<tr><td>Top ${x.n}</td><td class="num">${Math.round(x.p_ge1 * 100)}%</td><td class="num">${Math.round(x.p_ge2 * 100)}%</td><td class="num">${Math.round(x.p_net_pos * 100)}%</td><td class="num ${x.net_r_day >= 0 ? "pos" : "neg"}">${rr(x.net_r_day)}</td></tr>`).join("")}</tbody></table>
      <div class="c-note">"At least one hits" climbs with more setups, but the share of green days stays near half: a 95% chance of one target takes about 6 trades a day.</div></div>`;
  }
  function strategiesHtml() {
    const I = S.strat_info || {}, st = S.strat_state || {};
    const skipped = (st.skipped || []).slice(0, 8);
    return `<div class="fsec"><div class="fsec-head"><h3>Strategies</h3><span class="head-note">${esc(st.note || "Built after the 9:36 scan")}</span></div>
      ${Object.entries(I).map(([k, v]) => `<div class="st-card"><div class="st-top"><span class="strat-tag">${esc(v.short)}</span><b>${esc(v.name)}</b></div><div class="st-rule">${esc(v.rule)}</div>${strategyRows(v)}<div class="c-note">${esc(v.note)}</div></div>`).join("")}
      ${skipped.length ? `<div class="kv-k" style="margin-top:10px">Biotech filings not traded today</div><ul class="st-skip">${skipped.map((k) => `<li><b>${esc(k.ticker)}</b> ${esc(k.kind)}: ${esc(k.why)}</li>`).join("")}</ul>` : ""}
      ${topTable()}
      <div class="c-note">Hit rate and average R per trade at 1:1, from research/VARIANTS.md. Alert fills = bought at the close of the minute that crossed the level. Left out because they didn't hold up: news setups, FDA day 2, buying options before FDA news, QQQ and SPY 5-minute ranges.</div></div>`;
  }

  /* catalysts: news runners, the FDA calendar and what the earnings research found */
  const CAT_TYPE = { buyout: "buyout", fda_approval: "FDA approval", trial_positive: "positive trial", trial_negative: "failed trial", fda_designation: "FDA designation",
    crypto_treasury: "crypto treasury", big_tech: "big-tech name", government: "government", contract: "contract", partnership: "partnership", ai: "AI",
    offering: "offering", reverse_split: "reverse split", compliance: "listing", earnings: "earnings", buyback: "buyback", dividend_special: "special dividend" };
  const pc = (x) => (x == null ? "—" : `${Math.round(100 * x)}%`);
  function catalystsHtml() {
    const ri = S.runner_info || {}, rs = (S.runners || []).slice(0, 6), cal = (S.fda_cal || []).slice(0, 6);
    const ht = ri.hot_test || {};
    const runners = rs.length ? rs.map((r) => `<div class="cat-row" data-t="${esc(r.ticker)}"><span class="tk">${esc(r.ticker)}</span><span class="cat-p ${ri.hot != null && (r.p || 0) >= ri.hot ? "hot" : ""}">${pc(r.p)}</span>
        <span class="cat-d">${esc(r.types.slice(0, 2).map((k) => CAT_TYPE[k] || k).join(", ") || "filing")}${r.gap == null ? "" : ` · ${r.gap >= 0 ? "+" : ""}${Math.round(100 * r.gap)}%`} · ${r.options ? "options" : r.options === false ? "no options" : "options ?"}</span></div>`).join("")
      : `<div class="head-note">${S.mode === "replay" ? "Live only: runs when JARVIS is started without a replay." : "No catalyst filings since yesterday's close yet."}</div>`;
    const fda = cal.length ? cal.map((e) => `<div class="cat-row" data-t="${esc(e.ticker)}"><span class="tk">${esc(e.ticker)}</span><span class="cat-p">${pc(e.p)}</span>
        <span class="cat-d">${e.kind === "pdufa" ? "FDA decision" : "readout"} ${esc(e.prec === "date" ? e.when.slice(5) : e.prec + " " + e.when.slice(0, 4))} · ${esc(e.bucket || "")}${e.p_double != null ? ` · doubled ${pc(e.p_double)}` : ""}</span></div>`).join("")
      : `<div class="head-note">The FDA calendar is built nightly from SEC filings.</div>`;
    return `<div class="fsec"><div class="fsec-head"><h3>News runners</h3><span class="head-note">chance of 50%+ from the open</span></div>${runners}
        ${ri.ready ? `<div class="c-note">Top tier (score ${pc(ri.hot)}+) in the last months of testing: ${pc(ht.hit)} ran 50%+ from the open, ${pc(ht.up20)} reached +20%, median open-to-close ${ht.oc_med == null ? "—" : (ht.oc_med >= 0 ? "+" : "") + Math.round(100 * ht.oc_med) + "%"}. About 1 in 20 has listed options, and no share-trading rule held up, so treat this as a watchlist, not a setup.</div>` : ""}</div>
      <div class="fsec"><div class="fsec-head"><h3>FDA calendar</h3><span class="head-note">odds of a good outcome</span></div>${fda}
        <div class="c-note">Odds are the measured approval or positive-readout rate for that kind of event and company size, from 2024-2026 SEC filings, not a read on the drug. Options before FDA news overprice the move.</div></div>
      <div class="fsec"><div class="fsec-head"><h3>Earnings</h3><span class="head-note">no edge beyond day 1</span></div>
        <div class="c-note">Tested on 4,540 reactions since 2020: day-2 continuation, multi-day drift and options that looked cheap vs the stock's usual move all failed in the last 12 months. Buying calls or puts into the report lost 18–23% on a typical trade. The tested setup is the day-1 earnings-gap breakout above.</div></div>`;
  }

  function playbookHtml(p) {
    const L = p?.playbook || [];
    return `<div class="fsec"><div class="fsec-head"><h3>Playbook</h3><span class="head-note">ORB is the main strategy</span></div>
      <div class="pb-list">${L.length ? L.map(labelHtml).join("") : `<div class="head-note">Plain opening range breakout: no news, earnings, gamma or expiry angle detected.</div>`}</div></div>`;
  }

  /* ---------------------------------------------------------------- Jarvis page: today's read + recap */
  function renderJarvisDay() {
    const el = $("#jarvis-day");
    if (!el) return;
    const rc = S.recap;
    let h = `<div class="fsec"><div class="fsec-head"><h3>Good ORB day?</h3></div>${regimeHtml()}</div>`;
    if (rc) h += recapHtml(rc);
    h += strategiesHtml();
    h += catalystsHtml();
    h += hftHtml();
    el.innerHTML = h;
    if (!HFT) pollHft();
  }

  /* Kalshi paper bot (hft/): fetched on its own, every 15 seconds while the Jarvis page is open */
  let HFT = null;
  async function pollHft() {
    try { HFT = await (await fetch("/api/hft")).json(); } catch { HFT = null; }
    const el = document.getElementById("hft-card");
    if (el) el.outerHTML = hftHtml();
  }
  setInterval(() => { if (document.body.dataset.page === "jarvis") pollHft(); }, 15000);
  function hftHtml() {
    const p = HFT && HFT.paper, r = HFT && HFT.research;
    const usd = (x) => (x == null ? "—" : (x < 0 ? "-" : "+") + "$" + Math.abs(x).toFixed(2));
    const short = (k) => k.replace("KX", "").replace("15M", "");
    let body = "";
    if (p) {
      const rz = p.realized || {}, live = p.live || {};
      const by = Object.entries(rz.by || {}).map(([k, v]) => {
        const [strat, ser] = k.split(" ");
        return `<div class="cat-row"><span class="tk">${esc(short(ser || k))}</span><span class="cat-p ${v.pnl >= 0 ? "hot" : ""}">${usd(v.pnl)}</span><span class="cat-d">${esc(strat)} · ${v.n} markets settled · ${v.wins || 0} green</span></div>`;
      }).join("");
      const lv = Object.entries(live).map(([k, v]) => `<div class="cat-row"><span class="tk">${esc(short(k))}</span><span class="cat-p">${Math.round(100 * v.fair)}¢</span><span class="cat-d">fair value vs Kalshi ${Math.round(100 * v.bid)}/${Math.round(100 * v.ask)}¢ · ${v.left}s left</span></div>`).join("");
      body = lv + (by || `<div class="head-note">No settled paper trades yet.</div>`) +
        `<div class="c-note">Paper money only, on Kalshi's 15-minute BTC and ETH up/down markets. Total ${usd(rz.pnl)} over ${rz.n_settled || 0} settled positions${p.halted ? " · halted at the daily loss limit" : ""}${p.age_s > 120 ? " · bot stopped " + Math.round(p.age_s / 60) + " min ago" : ""}.</div>`;
    } else {
      body = `<div class="head-note">The paper bot isn't running. Start it with python hft/bot/run.py</div>`;
    }
    const verdict = r && r.verdict ? `<div class="c-note">${esc(r.verdict)}</div>` : "";
    return `<div class="fsec" id="hft-card"><div class="fsec-head"><h3>Kalshi bot</h3><span class="head-note">paper trading</span></div>${body}${verdict}</div>`;
  }
  function recapHtml(rc, compact = false) {
    const rows = rc.picks.map((x) => `<div class="rc-row"><span class="tk">${esc(x.ticker)}</span><span class="sd ${x.side === "CALLS" ? "up" : "down"}">${x.side === "CALLS" ? "Calls" : "Puts"}</span><span class="chip ${x.status}">${STATUS[x.status] || x.status}${x.runner && x.runner !== "running" ? " · " + ({ target2: "2R", breakeven: "BE", flat: "flat" }[x.runner] || "") : ""}</span><span class="rr ${x.r > 0 ? "pos" : x.r < 0 ? "neg" : ""}">${x.r == null ? "—" : rr(x.r)}</span></div>`).join("");
    return `<div class="fsec recap"><div class="fsec-head"><h3>${compact ? longDate(rc.date) : "Day recap"}</h3><span class="head-note">${rc.mode === "replay" ? "replay, not saved" : "saved to History"}</span></div>
      <div class="hd-score"><div class="s-win${rc.hit ? "" : " zero"}"><b>${rc.hit}</b><span>Target</span></div><div class="s-loss${rc.stop ? "" : " zero"}"><b>${rc.stop}</b><span>Stopped</span></div><div class="${rc.flat ? "" : "zero"}"><b>${rc.flat}</b><span>Flat</span></div><div class="${rc.none ? "" : "zero"}"><b>${rc.none}</b><span>No break</span></div><div class="${rc.total_r > 0 ? "pos" : rc.total_r < 0 ? "neg" : "zero"}"><b>${signR(rc.total_r)}</b><span>Net</span></div></div>
      ${rc.jarvis ? `<div class="rc-jarvis">${md(rc.jarvis)}</div>` : rc.mode === "live" ? `<div class="head-note">Jarvis is writing the recap...</div>` : ""}
      ${rc.notes?.length ? `<ul class="hd-lessons">${rc.notes.map((n) => `<li>${esc(n)}</li>`).join("")}</ul>` : ""}
      ${compact ? "" : `<div class="rc-rows">${rows}</div>`}</div>`;
  }

  /* ---------------------------------------------------------------- health strip */
  function renderHealth() {
    const el = $("#health");
    if (!el) return;
    const h = S.health || {};
    if (h.mode === "replay") { el.innerHTML = `<span class="hs" title="Replay: prices come from the replay day">Replay data</span>`; return; }
    if (h.mode !== "live") { el.innerHTML = ""; return; }
    const open = h.market === "open";
    const age = (s) => s == null ? "—" : s < 90 ? s + "s" : Math.round(s / 60) + "m";
    const dot = (label, s, warn, tip) => `<span class="hs ${s == null ? "" : warn ? "bad" : "ok"}" title="${esc(tip)}"><i></i>${label} ${age(s)}</span>`;
    const news = h.news_n ? `<span class="hs ${h.news_bad?.length ? "bad" : "ok"}" title="${esc(h.news_bad?.length ? "Not responding: " + h.news_bad.join(", ") : "All news sources responding")}"><i></i>News ${h.news_ok}/${h.news_n}</span>` : "";
    el.innerHTML = dot("Bars", open ? h.bars : null, open && h.bars > 60, "1-minute bars for today's picks (refresh every 15s)")
      + dot("Chain", h.chain, h.chain > 600, "Oldest option chain among the picks (refresh every 2 min)") + news;
  }

  /* ---------------------------------------------------------------- pre-market page */
  function renderPremarket() {
    if (!$("#pm-gappers")) return;
    const pm = S.premarket;
    if (!pm) {
      $("#pm-gappers").innerHTML = `<div class="line-skel"></div><div class="line-skel" style="width:70%"></div><div class="head-note" style="padding:0 16px">Pulling pre-market prices for ${(S.universe ? Object.values(S.universe).flat().length : 200)} stocks...</div>`;
      return;
    }
    $("#pm-note").textContent = `${pm.gappers.length} moving 2%+ · ${etTime(pm.at)} ET`;
    $("#pm-sub").textContent = pm.note || "Gaps vs yesterday's close, before 9:30";
    $("#pm-gappers").innerHTML = pm.gappers.length ? pm.gappers.map((g) => `<button class="pm-row" data-dive="${esc(g.ticker)}">
        <span class="tk">${esc(g.ticker)}<small>${esc(g.name || "")}</small></span>
        <span class="num ${g.gap >= 0 ? "pos" : "neg"}">${spct(g.gap, 1)}</span>
        <span class="num pm-px">${px(g.price)}<small>${g.at === "open" ? "open" : "pre"} · ${g.pre_vol ? (g.pre_vol >= 1e6 ? (g.pre_vol / 1e6).toFixed(1) + "M" : Math.round(g.pre_vol / 1e3) + "K") : "—"} vol</small></span>
        ${g.headline ? `<span class="pm-h">${esc(g.headline)}</span>` : ""}</button>`).join("")
      : `<div class="empty">Nothing in the universe is moving 2% or more yet.</div>`;
    const KEY = /CPI|Payroll|PCE|GDP|Fed|FOMC|Unemployment|Jobless|PPI|Retail Sales|ISM|Powell/i;
    const macro = (pm.macro || []).filter((e) => KEY.test(e.name));
    $("#pm-cal").innerHTML = `<div class="pm-cols"><div><div class="hd-h">Economic data</div>${macro.length ? macro.map((e) => `<div class="today-row"><span class="num">${etTime(e.ts)}</span><span>${esc(e.name)}${e.consensus ? ` <em>exp ${esc(e.consensus)}</em>` : ""}${e.actual ? ` <b>${esc(e.actual)}</b>` : ""}</span></div>`).join("") : `<div class="head-note">No major US data today.</div>`}</div>
      <div><div class="hd-h">Earnings before the open</div>${pm.earnings.length ? pm.earnings.map((e) => `<div class="today-row"><span class="num">pre</span><span><button class="link-btn" data-dive="${esc(e.ticker)}">${esc(e.ticker)}</button> ${esc(e.name || "")}${e.eps_forecast ? `, EPS est ${esc(e.eps_forecast)}` : ""}</span></div>`).join("") : `<div class="head-note">No tracked stocks report before the open.</div>`}</div></div>`;
    $("#pm-news").innerHTML = pm.headlines.length ? pm.headlines.map((n) => feedRow(n, false)).join("") : `<li class="empty">No overnight headlines on the gappers yet.</li>`;
  }

  /* ---------------------------------------------------------------- hologram chart in the tower tooltip */
  function holo(t) {
    const c = X.holo.get(t);
    if (c?.bars && Date.now() - c.at < 60000) return holoSvg(t);
    // fetch only once the pointer rests on a tower, so sweeping across the city doesn't flood the server
    clearTimeout(X.holoT);
    X.holoT = setTimeout(() => {
      const sel = `#radar-tip .holo[data-holo="${CSS.escape(t)}"]`;
      if (!document.querySelector(sel) || $("#radar-tip").hidden || X.holo.get(t)?.loading) return;
      X.holo.set(t, { ...(X.holo.get(t) || {}), loading: true });
      fetch(`/api/detail?t=${encodeURIComponent(t)}`).then((r) => r.json()).then((d) => {
        X.holo.set(t, { bars: d.bars || [], at: Date.now(), loading: false });
        const box = document.querySelector(sel);
        if (box) box.outerHTML = holoSvg(t);
      }).catch(() => X.holo.set(t, { bars: [], at: Date.now(), loading: false }));
    }, 320);
    return c?.bars ? holoSvg(t) : `<div class="holo loading" data-holo="${esc(t)}"><i></i></div>`;
  }
  function holoSvg(t) {
    const bars = X.holo.get(t)?.bars || [];
    if (bars.length < 3) return `<div class="holo" data-holo="${esc(t)}"><span>No bars yet</span></div>`;
    const p = trackedOf(t);
    const W = 196, H = 64;
    let lo = Math.min(...bars.map((b) => b[3])), hi = Math.max(...bars.map((b) => b[2]));
    if (p) { lo = Math.min(lo, p.stop, p.target); hi = Math.max(hi, p.stop, p.target); }
    const pad = (hi - lo) * 0.08 || 1;
    lo -= pad; hi += pad;
    const x = (i) => (i / (bars.length - 1)) * W, y = (v) => H - ((v - lo) / (hi - lo)) * H;
    const line = bars.map((b, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(b[4]).toFixed(1)}`).join("");
    const area = line + `L${W},${H}L0,${H}Z`;
    const up = bars[bars.length - 1][4] >= bars[0][1];
    const lvl = (v, cls) => `<line class="${cls}" x1="0" x2="${W}" y1="${y(v).toFixed(1)}" y2="${y(v).toFixed(1)}"/>`;
    return `<div class="holo" data-holo="${esc(t)}"><svg viewBox="0 0 ${W} ${H}" preserveAspectRatio="none" aria-hidden="true">
      <defs><linearGradient id="hg-${esc(t)}" x1="0" x2="0" y1="0" y2="1"><stop offset="0" stop-color="${up ? "#4ef0a8" : "#ff6b6b"}" stop-opacity=".28"/><stop offset="1" stop-color="#5ee7ff" stop-opacity="0"/></linearGradient></defs>
      ${p ? lvl(p.target, "h-tg") + lvl(p.entry, "h-en") + lvl(p.stop, "h-st") : ""}
      <path d="${area}" fill="url(#hg-${esc(t)})"/><path class="h-line ${up ? "up" : "down"}" d="${line}"/></svg>
      <span class="holo-k">1-min · ${px(bars[bars.length - 1][4])}</span></div>`;
  }

  /* ---------------------------------------------------------------- time travel (History) */
  function tt(day) {
    if (!day) {
      if (S.tt) { S.tt = null; World.sync(); }
      const n = $("#tt-note"); if (n) n.hidden = true;
      return;
    }
    if (S.tt?.d === day.d) return;
    const secOf = {};
    for (const [s, list] of Object.entries(S.universe || {})) for (const t of list) secOf[t] = s;
    const ST = { w: "win", l: "loss", t: "timeout", n: "no_trigger" };
    const radar = day.picks.map(([t, dir, , , rvol], k) => ({ ticker: t, dir, rank: k + 1, score: 10 - k, sector: secOf[t] || "OTHER", certainty: null, rvol }));
    const picks = day.picks.map(([t, dir, code, r], k) => ({ ticker: t, dir, rank: k + 1, status: ST[code] || "no_trigger", r_now: r, side: dir > 0 ? "CALLS" : "PUTS", certainty: null }));
    S.tt = { d: day.d, radar, picks };
    World.sync();
    for (const p of picks) if (p.status === "win" || p.status === "loss") World.event(p.ticker, p.status);
    const n = $("#tt-note");
    if (n) { n.hidden = false; n.innerHTML = `${icon("i-dive")}The city now shows ${esc(longDate(day.d))}: ${day.hit} of ${day.picks.length} hit target`; }
  }
  function cityState() {
    if (S.tt) return { radar: S.tt.radar, picks: S.tt.picks };
    const have = new Set(S.radar.map((c) => c.ticker));
    const extra = (S.watch || []).filter((w) => !have.has(w.ticker)).map((w, i) => ({ ticker: w.ticker, dir: w.dir || 1, rank: S.radar.length + i + 1, score: 0, sector: w.sector, certainty: w.certainty ?? null, rvol: w.rvol ?? null, watch: true }));
    return { radar: extra.length ? S.radar.concat(extra) : S.radar, picks: S.picks };
  }

  /* ---------------------------------------------------------------- replay scrubber */
  function minOfX(f) {
    for (let i = 1; i < RIB_STOPS.length; i++) {
      const [m0, f0] = RIB_STOPS[i - 1], [m1, f1] = RIB_STOPS[i];
      if (f <= f1) return m0 + ((f - f0) / (f1 - f0)) * (m1 - m0);
    }
    return RIB_STOPS[RIB_STOPS.length - 1][0];
  }
  function scrubber() {
    const cv = $("#ribbon-cv");
    let drag = false, lastSent = 0, pending = null;
    const at = (ev) => {
      const r = cv.getBoundingClientRect();
      const m = Math.round(minOfX(Math.max(0, Math.min(1, (ev.clientX - r.left) / r.width))));
      const c = Math.max(565, Math.min(961, m));
      return `${Math.floor(c / 60)}:${String(c % 60).padStart(2, "0")}`;
    };
    const send = (t) => {
      pending = t;
      if (Date.now() - lastSent < 180) return;
      lastSent = Date.now(); pending = null;
      post("/api/seek", { t });
    };
    cv.addEventListener("pointerdown", (ev) => {
      if (S.mode !== "replay" || ribbonHit(ev)) return;
      drag = true; cv.setPointerCapture(ev.pointerId); document.body.classList.add("scrubbing");
      send(at(ev));
    });
    cv.addEventListener("pointermove", (ev) => { if (drag) send(at(ev)); });
    const end = (ev) => {
      if (!drag) return;
      drag = false; document.body.classList.remove("scrubbing");
      post("/api/seek", { t: pending || at(ev) }); pending = null;
    };
    cv.addEventListener("pointerup", end);
    cv.addEventListener("pointercancel", end);
  }

  /* ---------------------------------------------------------------- settings */
  function openSettings() {
    const el = $("#settings");
    renderSettings();
    el.hidden = false;
    requestAnimationFrame(() => el.classList.add("open"));
    setTimeout(() => $("#settings .set-panel")?.focus(), 30);
  }
  function closeSettings() {
    const el = $("#settings");
    el.classList.remove("open");
    setTimeout(() => { if (!el.classList.contains("open")) el.hidden = true; }, 200);
  }
  function renderSettings() {
    const s = S.settings || {};
    const num = (k, label, v, step, note, mult = 1) => `<label class="set-f"><span>${label}</span><input type="number" step="${step}" data-k="${k}" data-mult="${mult}" value="${v == null ? "" : +(v * mult).toFixed(2)}">${note ? `<small>${note}</small>` : ""}</label>`;
    const tog = (k, label, on, note) => `<label class="set-t"><input type="checkbox" data-k="${k}" ${on ? "checked" : ""}><span class="sw" aria-hidden="true"></span><span>${label}${note ? `<small>${note}</small>` : ""}</span></label>`;
    $("#settings .set-body").innerHTML = `
      <div class="set-sec"><h3>Scanner</h3>
        ${num("top_n", "Setups shown", s.top_n, 1, "Applies at the next scan")}
        <label class="set-f"><span>Target</span><select data-k="target_mult">
          ${[[0.5, "1:1, 1R (tested: ~50% hit)"], [0.75, "1.5R"], [1, "2R (tested: ~30% hit)"]].map(([v, l]) => `<option value="${v}" ${Math.abs((s.target_mult ?? 0.5) - v) < 1e-6 ? "selected" : ""}>${l}</option>`).join("")}
        </select><small>The backtests and certainty are built on 1:1. Applies at the next scan.</small></label>
        ${tog("scale_out", "Sell half at target, run the rest", s.scale_out, "Stop to breakeven, runner to 2R. Backtested: +0.064R vs +0.054R per trade.")}
        <button class="text-btn" type="button" id="rescan-btn">Rescan now</button>
      </div>
      <div class="set-sec"><h3>Budget</h3>
        ${tog("budget_on", "Budget mode", s.budget_on, "Only the day's top setups (one per trade) get voice and phone alerts; the rest are logged quietly.")}
        ${num("daily_budget", "Dollars a day", s.daily_budget, 50, "Premium you'll spend a day")}
        ${num("max_trades", "Trades a day", s.max_trades, 1, "Also how many setups the Top list shows. Each trade gets dollars a day ÷ trades")}
      </div>
      <div class="set-sec"><h3>Strategies</h3>
        ${tog("strat_earnings", "Earnings gap", s.strat_earnings, "Earnings day, gap of 1+ ATR, 3× opening volume")}
        ${tog("strat_index", "SPY and IWM 30-minute", s.strat_index, "30-minute range, first side to break")}
        ${tog("strat_fda", "FDA / trial day 1", s.strat_fda, "Biotech 8-K plus a 4%+ gap, trade with the gap")}
        <p class="set-note">Applies at the next scan. Use Rescan now to apply today.</p>
      </div>
      <div class="set-sec"><h3>Options check</h3>
        ${num("opt_max_spread", "Max spread %", s.opt_max_spread, 1, "(ask − bid) ÷ mid", 100)}
        ${num("opt_min_oi", "Min OI or volume", s.opt_min_oi, 50, "Passes if open interest or today's volume reaches this")}
        ${num("opt_max_ask", "Max ask $", s.opt_max_ask, 0.25, "Per share; ×100 per contract")}
        <p class="set-note">Live 9:35 to 4:00 ET only. A pick whose contract fails is skipped and the next setup moves up.</p>
      </div>
      <div class="set-sec"><h3>Alerts</h3>
        <label class="set-t"><input type="checkbox" data-voice ${S.voice?.on ? "checked" : ""}><span class="sw" aria-hidden="true"></span><span>Voice</span></label>
        ${tog("chimes", "Chimes for trigger, target and stop", s.chimes, "")}
        ${tog("ntfy_on", "Phone alerts (ntfy)", s.ntfy_on, "Free, no account: install the ntfy app and subscribe to the topic below.")}
        <label class="set-f"><span>ntfy topic</span><input type="text" data-k="ntfy_topic" value="${esc(s.ntfy_topic || "")}" spellcheck="false"><small>Anyone with this name can read the alerts, so keep it private.</small></label>
        <button class="text-btn" type="button" id="ntfy-test">Send a test alert</button><span class="set-msg" id="ntfy-msg"></span>
      </div>
      <div class="set-sec"><h3>Watchlist</h3>
        <label class="set-f"><span>Your tickers</span><textarea data-k="watchlist" rows="2" spellcheck="false" placeholder="NVDA, TSLA, AMD">${esc((s.watchlist || []).join(", "))}</textarea><small>They get towers in the city and alerts even outside the top ${s.top_n || 10}.</small></label>
      </div>`;
  }
  async function saveSettings() {
    const patch = {};
    for (const el of $$("#settings [data-k]")) {
      const k = el.dataset.k;
      if (el.type === "checkbox") patch[k] = el.checked;
      else if (el.type === "number") patch[k] = el.value === "" ? undefined : +el.value / (+el.dataset.mult || 1);
      else if (el.tagName === "SELECT") patch[k] = +el.value;
      else patch[k] = el.value;
    }
    const v = $("#settings [data-voice]");
    if (v && v.checked !== !!S.voice?.on) post("/api/voice", { on: v.checked });
    const s = await post("/api/settings", patch);
    if (s && s.top_n) S.settings = s;
    closeSettings();
  }

  /* ---------------------------------------------------------------- command palette (no animation: it's keyboard-first) */
  function kbarItems(q) {
    const Q = q.trim().toUpperCase(), out = [];
    const pages = [["premarket", "Pre-market"], ["jarvis", "Jarvis"], ["command", "Deck"], ["wire", "Wire"], ["history", "History"]];
    for (const [pg, l] of pages) if (!Q || l.toUpperCase().includes(Q)) out.push({ kind: "page", label: l, sub: "Go to page", run: () => go({ page: pg }) });
    if (!Q || "SETTINGS".includes(Q)) out.push({ kind: "page", label: "Settings", sub: "Scanner, alerts, watchlist", run: openSettings });
    const seen = new Set();
    const tick = (t, sub) => { if (seen.has(t)) return; seen.add(t); out.push({ kind: "ticker", label: t, sub, run: () => dive(t) }); };
    if (Q) {
      for (const p of S.picks) if (p.ticker.startsWith(Q)) tick(p.ticker, `#${p.rank} ${p.side.toLowerCase()} · ${STATUS[p.status] || p.status}`);
      for (const [sec, list] of Object.entries(S.universe || {})) for (const t of list) if (t.startsWith(Q)) tick(t, title(sec));
      if (/^[A-Z.]{1,6}$/.test(Q)) tick(Q, "Open ticker");
      out.push({ kind: "ask", label: `Ask Jarvis: ${q.trim()}`, sub: "Enter to send", run: () => { go({ page: "jarvis" }); ask(q.trim()); } });
    } else for (const p of S.picks.slice(0, 6)) tick(p.ticker, `#${p.rank} ${p.side.toLowerCase()} · ${STATUS[p.status] || p.status}`);
    return out.slice(0, 12);
  }
  function renderKbar() {
    const items = X.kbar.items = kbarItems($("#kbar-input").value);
    X.kbar.sel = Math.min(X.kbar.sel, Math.max(0, items.length - 1));
    $("#kbar-list").innerHTML = items.map((it, i) => `<li role="option" id="kb-${i}" aria-selected="${i === X.kbar.sel}" data-kb="${i}"><span class="kb-kind ${it.kind}">${it.kind === "ticker" ? "$" : it.kind === "ask" ? "?" : "→"}</span><span class="kb-l">${esc(it.label)}</span><span class="kb-s">${esc(it.sub)}</span></li>`).join("");
    $("#kbar-input").setAttribute("aria-activedescendant", items.length ? `kb-${X.kbar.sel}` : "");
  }
  function openKbar() { const k = $("#kbar"); k.hidden = false; $("#kbar-input").value = ""; X.kbar.sel = 0; renderKbar(); $("#kbar-input").focus(); }
  function closeKbar() { $("#kbar").hidden = true; }
  function runKbar(i) { const it = X.kbar.items[i]; closeKbar(); it?.run(); }

  /* ---------------------------------------------------------------- History: your trades + live days */
  async function loadDays(force = false) {
    if (X.days && !force) { renderMine(); return; }
    try { X.days = await fetch("/api/days").then((r) => r.json()); } catch (e) { X.days = { days: [], journal: [] }; }
    renderMine();
  }
  function histTab(tab) {
    X.hist = tab;
    for (const b of $$("#hist-tabs button")) b.setAttribute("aria-selected", b.dataset.ht === tab);
    if (tab === "mine") loadDays(); else renderHistDay();
  }
  function renderMine() {
    if (X.hist !== "mine") return;
    const J = X.days?.journal || [], D = X.days?.days || [];
    const closed = J.filter((t) => t.exit != null && t.entry);
    const pnl = (t) => (t.exit - t.entry) * 100 * (t.qty || 1);
    const wins = closed.filter((t) => t.exit > t.entry).length;
    const tot = closed.reduce((a, t) => a + pnl(t), 0);
    const avg = closed.length ? closed.reduce((a, t) => a + (t.exit / t.entry - 1), 0) / closed.length : null;
    const bt = H.data?.total?.win;
    const today = new Intl.DateTimeFormat("en-CA", { timeZone: "America/New_York" }).format(new Date());
    const money$ = (v) => (v >= 0 ? "+" : "−") + "$" + Math.abs(v).toLocaleString("en-US", { maximumFractionDigits: 0 });
    $("#hist-day").innerHTML = `<div class="hd">
      <div class="hd-top"><span class="hd-date">Your trades</span></div>
      <div class="hd-score">
        <div class="${closed.length ? "" : "zero"}"><b>${closed.length}</b><span>Closed</span></div>
        <div class="s-win${wins ? "" : " zero"}"><b>${closed.length ? Math.round(wins / closed.length * 100) + "%" : "—"}</b><span>Won</span></div>
        <div class="${tot > 0 ? "pos" : tot < 0 ? "neg" : "zero"}"><b>${closed.length ? money$(tot) : "—"}</b><span>P&amp;L</span></div>
        <div class="${avg == null ? "zero" : avg >= 0 ? "pos" : "neg"}"><b>${avg == null ? "—" : spct(avg, 0)}</b><span>Avg</span></div>
        <div class="zero"><b>${bt != null ? pct(bt, 0) : "—"}</b><span>Backtest</span></div></div>
      <form class="jr-form" id="jr-form" autocomplete="off">
        <div class="hd-h">Log a Webull trade</div>
        <div class="jr-grid">
          <label><span>Date</span><input name="date" type="date" value="${today}" required></label>
          <label><span>Ticker</span><input name="ticker" placeholder="NVDA" required maxlength="8"></label>
          <label><span>Side</span><select name="side"><option>CALLS</option><option>PUTS</option></select></label>
          <label><span>Qty</span><input name="qty" type="number" min="1" value="1"></label>
          <label class="w2"><span>Contract</span><input name="contract" placeholder="Dec 12 $180 Call"></label>
          <label><span>Entry $</span><input name="entry" type="number" step="0.01" min="0" required></label>
          <label><span>Exit $</span><input name="exit" type="number" step="0.01" min="0" placeholder="open"></label>
          <label class="w2"><span>Notes</span><input name="notes" placeholder="Why you took it, what you'd do differently"></label>
          <label class="jr-chk"><input name="scanner" type="checkbox" checked><span>From the scanner's list</span></label>
        </div>
        <button class="dive-btn" type="submit">Save trade</button><span class="set-msg" id="jr-msg"></span>
      </form>
      <div><div class="hd-h">Logged<em>premium per share; P&amp;L is ×100 per contract</em></div>
        <div class="jr-rows">${J.length ? J.slice().reverse().map((t) => `<div class="jr-row"><span class="num">${esc(t.date.slice(5))}</span><span class="tk">${esc(t.ticker)}<small>${esc(t.contract || t.side.toLowerCase())}${t.qty > 1 ? " ×" + t.qty : ""}</small></span>
          <span class="num">${px(t.entry)} → ${t.exit == null ? "open" : px(t.exit)}</span>
          <span class="rr ${t.exit == null ? "" : t.exit >= t.entry ? "pos" : "neg"}">${t.exit == null ? "—" : money$(pnl(t))}</span>
          <button class="icon-btn small" data-jdel="${esc(t.id)}" aria-label="Delete this trade" title="Delete">${icon("i-clear")}</button></div>`).join("") : `<div class="head-note">No trades logged yet. Each one you add shows up here next to the backtest.</div>`}</div></div>
      <div><div class="hd-h">Live days<em>saved at 4:00 by JARVIS</em></div>${D.length ? D.map((d) => recapHtml(d, true)).join("") : `<div class="head-note">The first real day is saved at 4:00 PM ET the next time JARVIS runs live through the close.</div>`}</div>
    </div>`;
  }
  async function submitJournal(form) {
    const f = Object.fromEntries(new FormData(form));
    f.scanner = form.scanner.checked;
    if (f.exit === "") delete f.exit;
    const r = await fetch("/api/journal", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(f) }).then((x) => x.json()).catch(() => ({ error: "Server not reachable" }));
    if (r.error) { $("#jr-msg").textContent = r.error; return; }
    loadDays(true);
  }

  /* ---------------------------------------------------------------- init (called from hud.js init) */
  function init() {
    scrubber();
    $("#jarvis-day")?.addEventListener("click", (ev) => { const r = ev.target.closest(".cat-row[data-t]"); if (r) dive(r.dataset.t); });
    $("#settings-btn")?.addEventListener("click", openSettings);
    $("#settings").addEventListener("click", (ev) => {
      if (ev.target === ev.currentTarget || ev.target.closest("[data-set-close]")) closeSettings();
      if (ev.target.closest("#rescan-btn")) { post("/api/rescan"); ev.target.textContent = "Rescanning..."; }
      if (ev.target.closest("#ntfy-test")) {
        saveSettingsQuiet().then(() => post("/api/notify-test")).then((r) => { $("#ntfy-msg").textContent = r.ok ? "Sent. Check your phone." : r.error || "Couldn't send"; });
      }
    });
    $("#settings form").addEventListener("submit", (ev) => { ev.preventDefault(); saveSettings(); });
    $("#kbar").addEventListener("pointerdown", (ev) => { if (ev.target === ev.currentTarget) closeKbar(); });
    $("#kbar-list").addEventListener("click", (ev) => { const li = ev.target.closest("[data-kb]"); if (li) runKbar(+li.dataset.kb); });
    $("#kbar-input").addEventListener("input", () => { X.kbar.sel = 0; renderKbar(); });
    $("#kbar-input").addEventListener("keydown", (ev) => {
      const n = X.kbar.items.length;
      if (ev.key === "ArrowDown") { ev.preventDefault(); X.kbar.sel = (X.kbar.sel + 1) % Math.max(1, n); renderKbar(); }
      else if (ev.key === "ArrowUp") { ev.preventDefault(); X.kbar.sel = (X.kbar.sel - 1 + n) % Math.max(1, n); renderKbar(); }
      else if (ev.key === "Enter") { ev.preventDefault(); runKbar(X.kbar.sel); }
      else if (ev.key === "Escape") { ev.preventDefault(); ev.stopPropagation(); closeKbar(); }
    });
    $("#kbar-btn")?.addEventListener("click", openKbar);
    addEventListener("keydown", (ev) => {
      if ((ev.metaKey || ev.ctrlKey) && ev.key.toLowerCase() === "k") { ev.preventDefault(); $("#kbar").hidden ? openKbar() : closeKbar(); }
      else if (ev.key === "Escape" && !$("#settings").hidden) { ev.stopPropagation(); closeSettings(); }
    }, true);
    $("#hist-tabs")?.addEventListener("click", (ev) => { const b = ev.target.closest("[data-ht]"); if (b) histTab(b.dataset.ht); });
    $("#hist-day").addEventListener("submit", (ev) => { if (ev.target.id === "jr-form") { ev.preventDefault(); submitJournal(ev.target); } });
    $("#hist-day").addEventListener("click", (ev) => {
      const d = ev.target.closest("[data-jdel]");
      if (d) post("/api/journal/delete", { id: d.dataset.jdel }).then(() => loadDays(true));
    });
  }
  async function saveSettingsQuiet() {
    const on = $("#settings [data-k=ntfy_on]")?.checked, topic = $("#settings [data-k=ntfy_topic]")?.value;
    const s = await post("/api/settings", { ntfy_on: on, ntfy_topic: topic });
    if (s && s.top_n) S.settings = s;
  }

  return { wire, renderAll, fx, chime, holo, tt, cityState, playbookHtml, init, histTab, get hist() { return X.hist; },
    renderPremarket, renderJarvisDay, openSettings, openKbar, strategyCard };
})();
