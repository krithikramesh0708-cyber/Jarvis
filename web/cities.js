/* JARVIS cities: every strategy city brings its own panels.
   The scanner keeps the Deck (setups, session ribbon, focus, wire). Earnings and Index are option trades: contracts,
   limit prices, what fits the budget. FDA and News are stock catalysts ranked by how big the move can get, listed
   whether or not the stock has options. Flying to a city swaps the panels; the 3D city sits between them. */

const CITY = (() => {
  const sel = { earnings: null, index: "SPY", fda: null, news: null };
  const ui = { fdaSort: "upside" };
  const det = new Map();
  const DAY = 864e5;
  const KIND = { pdufa: "FDA decision", topline: "Trial readout" };
  const TYPE = { buyout: "Buyout", fda_approval: "FDA approval", trial_positive: "Positive trial", trial_negative: "Failed trial / CRL",
    fda_designation: "FDA designation", crypto_treasury: "Crypto treasury", big_tech: "Big-tech name", government: "Government", contract: "Contract",
    partnership: "Partnership", ai: "AI", offering: "Offering", reverse_split: "Reverse split", compliance: "Listing compliance", earnings: "Earnings",
    buyback: "Buyback", dividend_special: "Special dividend" };
  const IDX_NAME = { SPY: "S&P 500", IWM: "Russell 2000", QQQ: "Nasdaq 100" };
  const WEEK = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
  let queued = false;

  const world = () => (window.World && World.world) || "scan";
  const dnum = (s) => { const [y, m, d] = String(s).slice(0, 10).split("-").map(Number); return Math.round(Date.UTC(y, m - 1, d) / DAY); };
  const todayNum = () => dnum(S.day || new Date().toISOString());
  const dObj = (n) => new Date(n * DAY);
  const dLabel = (s) => { const d = dObj(dnum(s)); return `${WEEK[d.getUTCDay()]} ${MON[d.getUTCMonth()]} ${d.getUTCDate()}`; };
  const inDays = (n) => n === 0 ? "today" : n === 1 ? "tomorrow" : n === -1 ? "yesterday" : n > 0 ? `in ${n} days` : `${-n} days ago`;
  const cap$ = (v) => v == null ? "—" : v >= 1e9 ? `$${(v / 1e9).toFixed(1)}B` : `$${Math.round(v / 1e6)}M`;
  const vol$ = (v) => v == null ? "—" : v >= 1e9 ? `$${(v / 1e9).toFixed(1)}B` : v >= 1e6 ? `$${(v / 1e6).toFixed(1)}M` : `$${Math.round(v / 1e3)}K`;
  const clean = (n) => String(n || "").replace(/\s*\(.*$/, "").replace(/\s+/g, " ").trim();
  const perTrade = () => S.budget?.per_trade || 800 / 3;
  const sharesLine = (price) => {
    if (!price) return "";
    const n = Math.floor(perTrade() / price);
    return n >= 1 ? `$${Math.round(perTrade())} a trade buys <b class="num">${n.toLocaleString()} share${n > 1 ? "s" : ""}</b> at ${money(price)}` : `One share costs more than your $${Math.round(perTrade())} a trade`;
  };
  const ago = (iso) => { if (!iso) return ""; const m = Math.round((simNow() - Date.parse(iso)) / 6e4); return m < 60 ? `${Math.max(0, m)}m ago` : m < 1440 ? `${Math.round(m / 60)}h ago` : `${Math.round(m / 1440)}d ago`; };
  const sideHtml = (p) => p.dir === 0 || p.dir == null ? `<span class="side either">EITHER</span>` : `<span class="side ${p.dir > 0 ? "calls" : "puts"}">${icon(p.dir > 0 ? "i-up" : "i-down")}${p.dir > 0 ? "CALLS" : "PUTS"}</span>`;
  const node = `<span class="cnode" aria-hidden="true"></span>`;
  const row = (w, key, t, inner, cls = "") => `<button type="button" class="crow${cls ? " " + cls : ""}" role="listitem" data-cw="${w}" data-ck="${esc(key)}" data-ct="${esc(t)}" aria-current="${sel[w] === key}">${inner}${node}</button>`;
  const keyT = (k) => String(k || "").split("|")[0];

  /* bars and option analytics for whatever a city has selected, cached for half a minute */
  function detail(t, age = 30000) {
    if (!t) return null;
    const x = det.get(t);
    if (x && (x.busy || Date.now() - x.at < age)) return x.d;
    det.set(t, { d: x?.d || null, at: x?.at || 0, busy: true });
    fetch(`/api/detail?t=${encodeURIComponent(t)}`).then((r) => r.json())
      .then((d) => { det.set(t, { d, at: Date.now(), busy: false }); paint(); })
      .catch(() => det.set(t, { d: x?.d || null, at: Date.now(), busy: false }));
    return x?.d || null;
  }
  function paint() { if (queued) return; queued = true; requestAnimationFrame(() => { queued = false; render(); }); }

  function keepScroll(el, html) {
    if (!el) return;
    const s = el.scrollTop;
    el.innerHTML = html;
    el.scrollTop = s;
  }
  function wacc() { return getComputedStyle(document.body).getPropertyValue("--wacc").trim() || "#5ee7ff"; }

  /* ============================================================ EARNINGS: the morning-after gap, traded with options */
  function earnSetups() {
    return [...(S.strats || []).filter((p) => p.strategy === "earnings"), ...(S.picks || []).filter((p) => p.strategy === "earnings")];
  }
  function earnRows() {
    const cal = S.earn_cal || [];
    return {
      setups: earnSetups(),
      reported: cal.filter((r) => r.group !== "upcoming").sort((a, b) => b.days - a.days || a.ticker.localeCompare(b.ticker)),
      upcoming: cal.filter((r) => r.group === "upcoming").sort((a, b) => a.days - b.days || a.ticker.localeCompare(b.ticker)),
    };
  }
  const reportWhen = (r) => r.date ? `${dLabel(r.date)} ${r.late ? "after the close" : "before the open"}` : "since the last close";

  function renderEarnings() {
    const { setups, reported, upcoming } = earnRows(), moves = S.earn_moves || {};
    const keys = [...setups.map((p) => p.ticker + "|s"), ...reported.map((r) => r.ticker + "|r"), ...upcoming.map((r) => r.ticker + "|u")];
    if (!keys.includes(sel.earnings)) sel.earnings = keys[0] || null;
    const info = (S.strat_info || {}).earnings;

    let h = `<div class="clist-h"><span>Gap setups today</span><em>${setups.length}</em></div>`;
    h += setups.length ? setups.map((p) => {
      const c = p.contract;
      const sub = c ? `${esc(c.label)} · limit ~${money(c.limit || c.mid || c.price)}` : `trigger ${px(p.entry)} · waiting for the chain`;
      return row("earnings", p.ticker + "|s", p.ticker, `<span class="cr-top"><b class="cr-t">${p.ticker}</b>${sideHtml(p)}<span class="cr-right">${chip(p.status)}</span></span><span class="cr-sub">${sub}${p.r_now != null && p.status === "triggered" ? ` · ${rr(p.r_now)}` : ""}</span>`);
    }).join("") : `<div class="clist-empty">None today. A setup needs a report since yesterday's close, a gap of at least 1 ATR and 3× normal opening volume.</div>`;

    h += `<div class="clist-h"><span>Already reported</span><em>${reported.length}</em></div>`;
    h += reported.map((r) => {
      const m = moves[r.ticker];
      const react = r.react != null ? `<span class="cr-big ${r.react >= 0 ? "pos" : "neg"}">${spct(r.react, 1)}</span>` : `<span class="cr-big dim">—</span>`;
      const sub = [r.gap != null ? `gap ${spct(r.gap, 1)}` : null, m ? `usual ±${(m * 100).toFixed(1)}%` : null, r.group === "today" ? "trades today" : inDays(r.days)].filter(Boolean).join(" · ");
      return row("earnings", r.ticker + "|r", r.ticker, `<span class="cr-top"><b class="cr-t">${r.ticker}</b><span class="cr-when">${esc(reportWhen(r))}</span><span class="cr-right">${react}</span></span><span class="cr-sub">${sub}</span>`);
    }).join("") || `<div class="clist-empty">No reports from the stocks we track this past week.</div>`;
    keepScroll($("#ce-list"), h);
    $("#ce-note").textContent = info ? `tested ${pct(info.tested?.[1]?.[1], 0)} hit` : "";

    // bottom: the next two weeks of reports, one column a trading day
    const t0 = todayNum(), cols = [];
    for (let n = t0, i = 0; cols.length < 10 && i < 20; n++, i++) { const wd = dObj(n).getUTCDay(); if (wd !== 0 && wd !== 6) cols.push(n); }
    const byDay = new Map();
    for (const r of [...reported.filter((x) => x.group === "today"), ...upcoming]) {
      let n = r.date ? dnum(r.date) : t0;
      if (r.group === "today") n = t0;
      if (!byDay.has(n)) byDay.set(n, []);
      byDay.get(n).push(r);
    }
    $("#ce-cal").innerHTML = cols.map((n) => {
      const list = byDay.get(n) || [], d = dObj(n);
      return `<div class="ec-day${n === t0 ? " is-today" : ""}"><div class="ec-date"><b>${WEEK[d.getUTCDay()]}</b>${MON[d.getUTCMonth()]} ${d.getUTCDate()}</div>${list.map((r) => {
        const k = r.ticker + (r.group === "upcoming" ? "|u" : "|r"), m = moves[r.ticker];
        return `<button type="button" class="ec-chip" data-cw="earnings" data-ck="${k}" data-ct="${r.ticker}" aria-current="${sel.earnings === k}" title="${esc(r.ticker)} reports ${esc(reportWhen(r))}"><b>${r.ticker}</b><span>${m ? "±" + (m * 100).toFixed(0) + "%" : ""}${r.late ? " pm" : " am"}</span></button>`;
      }).join("") || `<span class="ec-none"></span>`}</div>`;
    }).join("");

    // right: the selected report
    const el = $("#ce-focus"), k = sel.earnings;
    if (!k) { el.innerHTML = `<div class="empty">No earnings to show yet. The list fills after the 9:36 scan.</div>`; return; }
    const t = keyT(k), kind = k.split("|")[1], d = detail(t), o = d?.options;
    const r = (S.earn_cal || []).find((x) => x.ticker === t), m = moves[t];
    let f = `<div class="cf-head"><div><div class="cf-t">${esc(t)}</div><div class="cf-name">${esc(d?.name || r?.name || "")}</div></div>`;
    if (kind === "s") {
      const p = setups.find((x) => x.ticker === t);
      f += `<div class="cf-tags">${sideHtml(p)}${chip(p.status)}</div></div>`;
      f += `<div class="fsec">${levelsHtml(p).replace('class="levels"', 'class="levels" style="margin-top:0"')}${r ? `<div class="cf-line">Reported ${esc(reportWhen(r))}${r.gap != null ? `, gapped ${spct(r.gap, 1)}` : ""}${m ? `. Usual earnings move ±${(m * 100).toFixed(1)}%` : ""}.</div>` : ""}</div>`;
      f += `<div class="fsec"><canvas class="chart cf-chart" id="ce-chart"></canvas></div>`;
      f += contractHtml(p, p.contract, "Contract");
    } else {
      f += `<div class="cf-tags"><span class="chip waiting">${kind === "u" ? "Upcoming" : "No setup"}</span></div></div>`;
      const stats = kind === "u"
        ? [["Reports", r ? reportWhen(r) : "—"], ["Usual move", m ? "±" + (m * 100).toFixed(1) + "%" : "—"], ["Options now", o?.atm_iv != null ? `IV ${pct(o.atm_iv, 0)}` : r?.iv != null ? `IV ${pct(r.iv, 0)}` : "—"], ["Price", r?.px != null ? money(r.px) : "—"]]
        : [["Gap at open", r?.gap != null ? spct(r.gap, 1) : "—"], ["First day close", r?.react != null ? spct(r.react, 1) : "—"], ["Since the report", r?.since != null ? spct(r.since, 1) : "—"], ["Usual move", m ? "±" + (m * 100).toFixed(1) + "%" : "—"]];
      f += `<div class="fsec"><div class="cf-grid">${stats.map(([a, b]) => `<div><div class="kv-k">${a}</div><div class="cf-v">${esc(b)}</div></div>`).join("")}</div>`;
      if (kind === "r") f += `<div class="cf-line">Reported ${esc(reportWhen(r))}. ${r.group === "today" ? "It needed a 1 ATR gap and 3× opening volume to become a setup this morning." : "The tested trade only runs the first session after a report."}</div>`;
      else f += `<div class="cf-line warn">Buying calls or puts before a report lost about 20% on a typical trade in testing, even when past moves beat what the options priced. The tested trade is the gap breakout the morning after.</div>`;
      f += `</div>`;
      if (o) f += optionsSnap(o, t);
      f += `<div class="fsec"><div class="fsec-head"><h3>Today</h3><span class="head-note">1-minute bars</span></div><canvas class="chart cf-chart" id="ce-chart"></canvas></div>`;
    }
    f += `<div class="fsec"><button class="dive-btn" data-dive="${esc(t)}">${icon("i-dive")}Go inside ${esc(t)}</button></div>`;
    keepScroll(el, f);
    drawChart($("#ce-chart"), d?.bars || [], kind === "s" ? setups.find((x) => x.ticker === t) : null, o, !d);
  }

  function optionsSnap(o, t) {
    // a same-day expiry's straddle and IV go haywire in the last hour; don't show them then
    const late0 = o.dte === 0 && +NY_HM.format(new Date(simNow())).slice(0, 2) >= 15;
    const items = [
      ["Expected move", o.expected_move_pct != null && !late0 ? `±${(o.expected_move_pct * 100).toFixed(1)}% by ${dLabel(o.expiry)}` : "—"],
      ["ATM IV", o.atm_iv != null && !late0 ? pct(o.atm_iv, 0) : "—"],
      ["Call wall", o.call_wall != null ? money(o.call_wall) : "—"],
      ["Put wall", o.put_wall != null ? money(o.put_wall) : "—"],
      ["Gamma flip", o.gamma_flip != null ? money(o.gamma_flip) : o.flip != null ? money(o.flip) : "—"],
      ["Put/call OI", o.pcr_oi != null ? o.pcr_oi.toFixed(2) : "—"],
    ];
    return `<div class="fsec"><div class="fsec-head"><h3>${esc(t)} options</h3><span class="head-note">${esc(o.source || "")}</span></div><div class="cf-grid">${items.map(([a, b]) => `<div><div class="kv-k">${a}</div><div class="cf-v">${esc(b)}</div></div>`).join("")}</div></div>`;
  }

  /* ============================================================ INDEX: SPY and IWM 30-minute ranges, traded with options */
  function idxSetups() {
    const by = new Map((S.strats || []).filter((p) => p.strategy === "index30").map((p) => [p.ticker, p]));
    return ["SPY", "IWM"].map((t) => ({ t, p: by.get(t) || null }));
  }
  function renderIndex() {
    const legs = idxSetups(), info = (S.strat_info || {}).index30;
    if (!["SPY", "IWM"].includes(sel.index)) sel.index = "SPY";
    for (const { t } of legs) detail(t);
    const tested = Object.fromEntries((info?.tested || []).filter((x) => /last 12/.test(x[0])).map((x) => [x[0].split(",")[0], x]));
    const el = $("#ci-cards");
    const cards = legs.map(({ t, p }) => {
      const d = det.get(t)?.d, k = t, cur = sel.index === k;
      const tr = tested[t];
      let body;
      if (!p) body = `<div class="ic-msg">The range is 9:30 to 10:00. The setup appears at 10:00 with its levels and contract.</div>`;
      else if (p.or_high == null) body = `<div class="ic-msg">${esc((p.reasons || [])[0] || "Range forming until 10:00")}</div>`;
      else {
        const rng = `${px(p.or_low)} – ${px(p.or_high)}`, w = p.or_high && p.or_low ? (p.or_high - p.or_low) / p.or_low : null;
        const c = p.contract;
        body = `<div class="ic-row"><div><div class="kv-k">30-min range</div><div class="cf-v">${rng}${w ? ` <small>${pct(w, 2)}</small>` : ""}</div></div>
          <div><div class="kv-k">${p.status === "armed" || p.status === "forming" ? "Last" : "Now"}</div><div class="cf-v">${px(p.last)}${p.status === "triggered" || p.status === "win" || p.status === "loss" ? ` <small>${rr(p.r_now)}</small>` : ""}</div></div></div>
          <div class="ic-c">${c ? `<b>${esc(c.label)}</b><span>${c.limit ? `limit ~${money(c.limit)}` : money(c.price)}${c.gate?.ok === false ? ` · ${esc(c.gate.why)}` : c.gate?.ok ? " · liquid" : ""}</span>` : `<span>Waiting for the option chain</span>`}</div>`;
      }
      return `<button type="button" class="slab cslab icard" data-cw="index" data-ck="${k}" data-ct="${t}" aria-current="${cur}">
        <div class="ic-head"><div><div class="cf-t">${t}</div><div class="cf-name">${IDX_NAME[t]}</div></div><div class="cf-tags">${p && p.dir != null && p.dir !== 0 ? sideHtml(p) : ""}${p ? chip(p.status) : `<span class="chip waiting">Before 10:00</span>`}</div></div>
        <div class="ic-chart"><canvas id="ci-cv-${t}"></canvas></div>${body}
        <div class="ic-foot">${tr ? `Tested last 12 months: <b class="num">${pct(tr[1], 0)}</b> hit, ${tr[2] >= 0 ? "+" : "−"}${Math.abs(tr[2]).toFixed(2)}R a trade, ${tr[3]} trades` : ""}</div>${node}</button>`;
    }).join("");
    el.innerHTML = cards;
    for (const { t, p } of legs) drawRange($(`#ci-cv-${t}`), det.get(t)?.d?.bars || [], p, !det.get(t)?.d);

    // right: market weather + the selected leg's options
    const t = sel.index, p = legs.find((x) => x.t === t)?.p, d = det.get(t)?.d, rg = S.regime;
    let f = `<div class="fsec"><div class="fsec-head"><h3>Market today</h3><span class="head-note">vs all ORB trades, 3 years</span></div>`;
    if (rg) {
      f += `<div class="cw-chip">${esc(rg.chip || "")}</div><div class="cf-line">${esc(rg.chip_sub || "")}</div>`;
      f += (rg.factors || []).map((x) => `<div class="cw-f"><span>${esc(x.factor)}</span><b class="num">${esc(x.value)}</b><em class="${x.delta >= 0 ? "pos" : "neg"}">${pct(x.hit, 0)} hit</em></div><div class="cw-sub">${esc(x.bucket)} · ${x.n} trades · ${x.delta >= 0 ? "+" : "−"}${Math.abs(x.delta * 100).toFixed(1)} pts vs all days</div>`).join("");
    } else f += `<div class="cf-line">Loads with the first scan.</div>`;
    f += `</div>`;
    if (d?.options) f += optionsSnap(d.options, t);
    if (p && p.or_high != null) f += contractHtml(p, p.contract, `${t} contract`);
    f += `<div class="fsec"><button class="dive-btn" data-dive="${esc(t)}">${icon("i-dive")}Go inside ${esc(t)}</button></div>`;
    keepScroll($("#ci-right"), f);
  }

  // today's 1-minute closes with the 9:30–10:00 range band and, once it breaks, the trade's levels
  function drawRange(cv, bars, p, loading) {
    if (!cv) return;
    const { ctx, w, h } = sizeCanvas(cv);
    if (w < 10 || h < 10) return;
    ctx.font = "500 10px 'JetBrains Mono'";
    if (!bars.length) { ctx.fillStyle = "#6f92a3"; ctx.textAlign = "center"; ctx.fillText(loading ? "Loading bars..." : "No bars yet today", w / 2, h / 2); return; }
    const acc = wacc();
    const t0 = bars[0][0], t1 = Math.max(t0 + 6.5 * 3600, bars[bars.length - 1][0]);
    let lo = Infinity, hi = -Infinity;
    for (const b of bars) { lo = Math.min(lo, b[3]); hi = Math.max(hi, b[2]); }
    const lv = p ? [p.or_high, p.or_low, p.stop, p.target].filter((v) => v != null) : [];
    for (const v of lv) { lo = Math.min(lo, v); hi = Math.max(hi, v); }
    const pad = (hi - lo) * 0.08 || 1; lo -= pad; hi += pad;
    const L = 2, R = 52, T = 6, B = 14;
    const X = (t) => L + (t - t0) / (t1 - t0) * (w - L - R), Y = (v) => T + (hi - v) / (hi - lo) * (h - T - B);
    if (p && p.or_high != null) {
      const xe = X(t0 + 1800);
      ctx.fillStyle = "rgba(157,180,255,0.10)"; ctx.fillRect(L, Y(p.or_high), xe - L, Y(p.or_low) - Y(p.or_high));
      ctx.setLineDash([3, 4]); ctx.lineWidth = 1;
      for (const [v, c, lab] of [[p.or_high, "rgba(78,240,168,0.7)", "calls"], [p.or_low, "rgba(255,107,107,0.7)", "puts"]]) {
        ctx.strokeStyle = c; ctx.beginPath(); ctx.moveTo(L, Y(v)); ctx.lineTo(w - R, Y(v)); ctx.stroke();
        ctx.fillStyle = c; ctx.textAlign = "left"; ctx.fillText(px(v), w - R + 4, Y(v) + 3);
      }
      ctx.setLineDash([]);
      if (p.trig_ts && p.target != null) {
        ctx.strokeStyle = "rgba(255,181,71,0.75)"; ctx.beginPath(); ctx.moveTo(X(Date.parse(p.trig_ts) / 1000), Y(p.target)); ctx.lineTo(w - R, Y(p.target)); ctx.stroke();
      }
    }
    ctx.beginPath();
    bars.forEach((b, i) => { const x = X(b[0]), y = Y(b[4]); i ? ctx.lineTo(x, y) : ctx.moveTo(x, y); });
    ctx.strokeStyle = acc; ctx.lineWidth = 1.4; ctx.stroke();
    const lx = X(bars[bars.length - 1][0]), ly = Y(bars[bars.length - 1][4]);
    ctx.lineTo(lx, h - B); ctx.lineTo(X(bars[0][0]), h - B); ctx.closePath();
    const g = ctx.createLinearGradient(0, T, 0, h - B); g.addColorStop(0, "rgba(157,180,255,0.16)"); g.addColorStop(1, "rgba(157,180,255,0)");
    ctx.fillStyle = g; ctx.fill();
    ctx.fillStyle = acc; ctx.beginPath(); ctx.arc(lx, ly, 2.6, 0, Math.PI * 2); ctx.fill();
    ctx.fillStyle = "#6f92a3"; ctx.textAlign = "left";
    for (const [hh, lab] of [[0, "9:30"], [2 * 3600, "11:30"], [4.5 * 3600, "2:00"], [6.5 * 3600 - 1, "4:00"]]) { const x = X(t0 + hh); ctx.fillText(lab, Math.min(x, w - R - 24), h - 2); }
  }

  /* ============================================================ FDA: upcoming decisions and readouts, ranked by upside */
  function fdaEvents() {
    const t0 = todayNum();
    return (S.fda_cal || []).map((e) => ({ ...e, key: `${e.ticker}|${e.kind}|${e.when}`, days: dnum(e.when) - t0, dbl: (e.p || 0) * (e.p_double || 0) }))
      .filter((e) => e.days >= (e.prec === "date" ? -1 : 0));
  }
  const sizeTxt = (b) => b === "unknown" ? "size unknown" : b;
  const whenTxt = (e) => e.prec === "date" ? dLabel(e.when) : `${e.prec} ${e.when.slice(0, 4)} (by ${dLabel(e.when).slice(4)})`;
  function renderFda() {
    const ev = fdaEvents(), setups = (S.strats || []).filter((p) => p.strategy === "fda");
    const sorted = ev.slice().sort(ui.fdaSort === "soon" ? (a, b) => a.days - b.days || b.dbl - a.dbl : (a, b) => b.dbl - a.dbl || (b.up_med || 0) - (a.up_med || 0) || a.days - b.days);
    const keys = [...setups.map((p) => p.ticker + "|today"), ...sorted.map((e) => e.key)];
    if (!keys.includes(sel.fda)) sel.fda = keys[0] || null;

    let h = "";
    if (setups.length) {
      h += `<div class="clist-h"><span>Trading today: day-1 breakouts</span><em>${setups.length}</em></div>`;
      h += setups.map((p) => row("fda", p.ticker + "|today", p.ticker, `<span class="cr-top"><b class="cr-t">${p.ticker}</b><span class="cr-when">${p.dir > 0 ? "buy above" : "short below"} ${px(p.entry)}</span><span class="cr-right">${chip(p.status)}</span></span><span class="cr-sub">stop ${px(p.stop)} · target ${px(p.target)}${p.r_now != null && p.status !== "armed" ? ` · ${rr(p.r_now)}` : ""}</span>`)).join("");
    }
    h += `<div class="clist-h"><span>Upcoming catalysts</span><em>${ev.length}</em></div>`;
    h += sorted.map((e) => row("fda", e.key, e.ticker, `<span class="cr-top"><b class="cr-t">${e.ticker}</b><span class="kind ${e.kind}">${KIND[e.kind] || e.kind}</span><span class="cr-right"><span class="cr-big ${e.dbl >= 0.05 ? "hot" : ""}" title="Chance it doubles: odds of a good result × how often a good result doubled at the day's high">${e.dbl >= 0.005 ? pct(e.dbl, 0) : "<1%"}</span><small class="cr-unit">2×</small></span></span><span class="cr-sub">${esc(e.prec === "date" ? dLabel(e.when) + " · " + inDays(e.days) : e.prec + " guidance")} · ${esc(sizeTxt(e.bucket))} · good ${pct(e.p, 0)} · ${e.n_hist} past</span>`)).join("");
    keepScroll($("#cf-list"), h);
    for (const b of $$("#cf-sort button")) b.setAttribute("aria-pressed", b.dataset.fsort === ui.fdaSort);

    renderRunway(ev);

    const el = $("#cf-focus"), k = sel.fda;
    if (!k) { el.innerHTML = `<div class="empty">No upcoming FDA decisions or trial readouts on file.</div>`; return; }
    const t = keyT(k), d = detail(t);
    if (k.endsWith("|today")) {
      const p = setups.find((x) => x.ticker === t);
      let f = `<div class="cf-head"><div><div class="cf-t">${esc(t)}</div><div class="cf-name">${esc(d?.name || "")}</div></div><div class="cf-tags">${chip(p.status)}</div></div>`;
      f += `<div class="fsec"><div class="cf-line">A biotech filing since the last close and a 4%+ gap. This trades the stock's first 5-minute range in the gap's direction.</div>${levelsHtml(p)}<div class="cf-line">${sharesLine(p.entry)}</div></div>`;
      f += `<div class="fsec"><canvas class="chart cf-chart" id="cf-chart"></canvas></div>`;
      f += `<div class="fsec"><button class="dive-btn" data-dive="${esc(t)}">${icon("i-dive")}Go inside ${esc(t)}</button></div>`;
      keepScroll(el, f);
      drawChart($("#cf-chart"), d?.bars || [], p, null, !d);
      return;
    }
    const e = ev.find((x) => x.key === k);
    if (!e) return;
    const flags = Object.entries(e.flags || {}).filter(([, v]) => v).map(([f]) => ({ priority: "Priority review", resub: "Resubmission", supplemental: "Supplemental", adcom: "Advisory committee", accel: "Accelerated", phase3: "Phase 3", phase2: "Phase 2" }[f] || f));
    let f = `<div class="cf-head"><div><div class="cf-t">${esc(t)}</div><div class="cf-name">${esc(clean(e.name) || d?.name || "")}</div></div><div class="cf-tags"><span class="kind ${e.kind}">${KIND[e.kind]}</span></div></div>`;
    f += `<div class="fsec"><div class="cf-when"><b>${esc(whenTxt(e))}</b><span>${e.prec === "date" ? inDays(e.days) : "company guidance, not a set date"}</span></div>
      <div class="odds"><div class="odds-bar"><i style="width:${(100 * (e.p || 0)).toFixed(1)}%"></i></div><div class="odds-k"><span>Good result ${pct(e.p, 0)}</span><span>Bad ${pct(1 - (e.p || 0), 0)}</span></div></div>
      <div class="cf-grid big">
        <div><div class="kv-k">Chance it doubles</div><div class="cf-v hot">${pct(e.dbl, 1)}</div></div>
        <div><div class="kv-k">Good result, close</div><div class="cf-v pos">${spct(e.up_med, 0)}</div></div>
        <div><div class="kv-k">Good result hit 2× / 3×</div><div class="cf-v">${pct(e.p_double, 0)} / ${pct(e.p_triple, 0)}</div></div>
        <div><div class="kv-k">Bad result, close</div><div class="cf-v neg">${spct(e.down_med, 0)}</div></div>
      </div>
      <div class="cf-line">From ${e.n_hist} past ${e.kind === "pdufa" ? "FDA decisions" : "readouts"} at ${e.bucket === "unknown" ? "companies whose size we couldn't look up" : esc(e.bucket) + " companies"}${e.n_hist < 30 ? ", a small sample" : ""}. Medians are the day's close; 2× and 3× are the day's high.</div></div>`;
    f += `<div class="fsec"><div class="cf-grid">
      <div><div class="kv-k">Price</div><div class="cf-v">${money(e.px)}</div></div>
      <div><div class="kv-k">Market cap</div><div class="cf-v">${cap$(e.cap)}</div></div>
      <div><div class="kv-k">Traded a day</div><div class="cf-v">${vol$(e.dvol)}</div></div>
      <div><div class="kv-k">Options</div><div class="cf-v">${e.options ? "listed" : e.options === false ? "none" : "—"}</div></div></div>
      ${flags.length ? `<div class="cf-flags">${flags.map((x) => `<span>${esc(x)}</span>`).join("")}</div>` : ""}
      <div class="cf-line">${sharesLine(e.px)}</div></div>`;
    if (e.snip) f += `<div class="fsec"><div class="fsec-head"><h3>What the filing said</h3><span class="head-note">${e.said ? esc(dLabel(e.said)) : ""}</span></div><p class="cf-quote">…${esc(e.snip.trim())}…</p></div>`;
    f += `<div class="fsec"><div class="fsec-head"><h3>Today</h3><span class="head-note">1-minute bars</span></div><canvas class="chart cf-chart" id="cf-chart"></canvas></div>`;
    f += `<div class="fsec"><button class="dive-btn" data-dive="${esc(t)}">${icon("i-dive")}Go inside ${esc(t)}</button></div>`;
    keepScroll(el, f);
    drawChart($("#cf-chart"), d?.bars || [], null, null, !d);
  }

  // bottom runway: 16 weeks of exact-date catalysts on top, quarter guidance as bands underneath
  function renderRunway(ev) {
    const el = $("#cf-runway");
    if (!el) return;
    const W = el.clientWidth || 900, span = 112, t0 = todayNum();
    const X = (n) => Math.max(0, Math.min(1, n / span)) * 100;
    let h = "";
    for (let n = 0; n <= span; n++) {
      const d = dObj(t0 + n);
      if (d.getUTCDate() === 1 || n === 0) h += `<span class="rw-month" style="left:${X(n)}%">${MON[d.getUTCMonth()]}${n === 0 ? " " + d.getUTCDate() : ""}</span>`;
    }
    const exact = ev.filter((e) => e.prec === "date" && e.days <= span).sort((a, b) => a.days - b.days);
    const rows = [-1e9, -1e9, -1e9], step = 54 / W * 100;
    for (const e of exact) {
      const x = X(e.days);
      let r = rows.findIndex((end) => x > end + step);
      if (r < 0) r = rows.indexOf(Math.min(...rows));
      rows[r] = x;
      const s = 7 + Math.round(12 * Math.min(1, e.dbl / 0.08));
      h += `<button type="button" class="rw-ev ${e.kind}" style="left:${x}%;--row:${r};--s:${s}px" data-cw="fda" data-ck="${esc(e.key)}" data-ct="${esc(e.ticker)}" aria-current="${sel.fda === e.key}" title="${esc(e.ticker)} · ${KIND[e.kind]} · ${esc(dLabel(e.when))} · ${pct(e.dbl, 1)} chance it doubles"><i></i><b>${esc(e.ticker)}</b></button>`;
    }
    const groups = new Map();
    for (const e of ev.filter((x) => x.prec !== "date")) { const g = `${e.prec} ${e.when.slice(0, 4)}`; if (!groups.has(g)) groups.set(g, []); groups.get(g).push(e); }
    const later = [];
    for (const [g, list] of groups) {
      const end = list[0].days, q = Number(g[1]), y = Number(g.slice(3));
      const start = dnum(`${y}-${String((q - 1) * 3 + 1).padStart(2, "0")}-01`) - t0;
      if (start > span) { later.push(`${g} · ${list.length}`); continue; }
      const top = list.slice().sort((a, b) => b.dbl - a.dbl).slice(0, 3);
      h += `<div class="rw-band" style="left:${X(Math.max(0, start))}%;width:${X(Math.min(span, end)) - X(Math.max(0, start))}%"><span>${esc(g)} guidance · ${list.length}</span>${top.map((e) => `<button type="button" data-cw="fda" data-ck="${esc(e.key)}" data-ct="${esc(e.ticker)}" aria-current="${sel.fda === e.key}" title="${esc(e.ticker)} · ${pct(e.dbl, 1)} chance it doubles">${esc(e.ticker)}</button>`).join("")}</div>`;
    }
    if (later.length) h += `<span class="rw-later">Later: ${esc(later.join(", "))} →</span>`;
    el.innerHTML = h;
  }

  /* ============================================================ NEWS: filings and wires that could run 50%+, stocks */
  function renderNews() {
    const rs = S.runners || [], ri = S.runner_info || {}, hot = ri.hot, base = ri.base;
    const keys = rs.map((r) => r.ticker + "|" + r.id);
    if (!keys.includes(sel.news)) sel.news = keys[0] || null;
    let h = rs.length ? rs.map((r, i) => {
      const top = hot != null && (r.p || 0) >= hot;
      const types = (r.types || []).slice(0, 2).map((x) => `<span class="ntype">${esc(TYPE[x] || x)}</span>`).join("");
      const mv = r.from_open != null ? `<span class="${r.from_open >= 0 ? "pos" : "neg"}">${spct(r.from_open, 0)} from open</span>` : r.gap != null ? `gap ${spct(r.gap, 0)}` : "";
      return row("news", r.ticker + "|" + r.id, r.ticker, `<span class="cr-top"><span class="cr-rank">${i + 1}</span><b class="cr-t">${esc(r.ticker)}</b>${types}<span class="cr-right"><span class="cr-big ${top ? "hot" : ""}">${pct(r.p, 1)}</span></span></span><span class="cr-head">${esc(r.title)}</span><span class="cr-sub">${money(r.px)} · ${mv} · ${ago(r.at)}${r.options ? "" : " · no options"}</span>`, top ? "is-hot" : "");
    }).join("") : `<div class="clist-empty">No catalyst filings since the last close yet. The scanner reads SEC filings and press wires all day.</div>`;
    keepScroll($("#cn-list"), h);
    $("#cn-note").textContent = hot != null ? `top tier ≥ ${pct(hot, 1)}` : "";

    // bottom: what kinds of news are out today, and how often each ran 50%+ from the open in testing
    const count = new Map();
    for (const r of rs) for (const x of r.types || []) count.set(x, (count.get(x) || 0) + 1);
    const types = [...count.entries()].sort((a, b) => b[1] - a[1]);
    $("#cn-types").innerHTML = types.length ? types.map(([x, n]) => {
      const s = (ri.types || {})[x] || {};
      return `<div class="nt"><b>${esc(TYPE[x] || x)}</b><span class="nt-n num">${n}</span><span class="nt-k">ran 50%+ from open</span><span class="nt-v num">${s.run_open_te != null ? pct(s.run_open_te, 1) : "—"}</span><span class="nt-k">${s.n_te ? `of ${s.n_te.toLocaleString()} tested` : ""}</span></div>`;
    }).join("") : `<div class="clist-empty">Types show up as filings come in.</div>`;

    const el = $("#cn-focus"), k = sel.news;
    if (!k) { el.innerHTML = `<div class="empty">Nothing on the tape yet.</div>`; return; }
    const r = rs.find((x) => x.ticker + "|" + x.id === k), t = r.ticker, d = detail(t);
    const mult = base ? (r.p || 0) / base : null, top = hot != null && (r.p || 0) >= hot;
    let f = `<div class="cf-head"><div><div class="cf-t">${esc(t)}</div><div class="cf-name">${esc(d?.name || r.src || "")}</div></div><div class="cf-tags">${top ? `<span class="chip hot">Top tier</span>` : ""}${(r.types || []).slice(0, 2).map((x) => `<span class="ntype">${esc(TYPE[x] || x)}</span>`).join("")}</div></div>`;
    f += `<div class="fsec"><a class="cn-title" href="${esc(r.url || "#")}" target="_blank" rel="noopener noreferrer">${esc(r.title)}</a><div class="cf-line">${esc(r.src)} · ${etTime(r.at)} ET · ${ago(r.at)}${r.form ? ` · ${esc(r.form)}${r.items ? " items " + esc(r.items) : ""}` : ""}</div></div>`;
    f += `<div class="fsec"><div class="cn-odds"><b class="num">${pct(r.p, 1)}</b><span>chance of a 50%+ run from the open${mult ? `, ${mult.toFixed(1)}× a normal small-cap day (${pct(base, 1)})` : ""}</span></div>
      <div class="cf-grid">
        <div><div class="kv-k">Price</div><div class="cf-v">${money(r.px)}</div></div>
        <div><div class="kv-k">Prev close</div><div class="cf-v">${money(r.c0)}</div></div>
        <div><div class="kv-k">Gap at open</div><div class="cf-v ${r.gap >= 0 ? "pos" : "neg"}">${spct(r.gap, 1)}</div></div>
        <div><div class="kv-k">From open</div><div class="cf-v ${(r.from_open || 0) >= 0 ? "pos" : "neg"}">${spct(r.from_open, 1)}</div></div>
        <div><div class="kv-k">Traded today</div><div class="cf-v">${vol$(r.dvol)}</div></div>
        <div><div class="kv-k">Options</div><div class="cf-v">${r.options ? "listed" : r.options === false ? "none" : "—"}</div></div>
      </div><div class="cf-line">${sharesLine(r.px)}</div></div>`;
    const ts = (r.types || []).map((x) => [x, (ri.types || {})[x]]).filter(([, s]) => s);
    if (ts.length) f += `<div class="fsec"><div class="fsec-head"><h3>This kind of news</h3><span class="head-note">last 12 months</span></div>${ts.map(([x, s]) => `<div class="cw-f"><span>${esc(TYPE[x] || x)}</span><b class="num">${pct(s.run_open_te, 1)}</b><em>ran 50%+ · ${s.n_te} filings</em></div>`).join("")}</div>`;
    if (ri.top1) f += `<div class="fsec"><div class="cf-line warn">Over the last ${ri.top1.n} trading days the #1 name here ran 50%+ from the open ${pct(ri.top1.hit, 0)} of the time and its median day high was ${spct(ri.top1.hi_med, 0)}, but its median close was ${spct(ri.top1.oc_med, 1)} from the open. Most of these fade: it's a watchlist, not a trade.</div></div>`;
    f += `<div class="fsec"><div class="fsec-head"><h3>Today</h3><span class="head-note">1-minute bars</span></div><canvas class="chart cf-chart" id="cn-chart"></canvas></div>`;
    f += `<div class="fsec"><button class="dive-btn" data-dive="${esc(t)}">${icon("i-dive")}Go inside ${esc(t)}</button></div>`;
    keepScroll(el, f);
    drawChart($("#cn-chart"), d?.bars || [], null, null, !d);
  }

  /* ============================================================ the stats that float over each city */
  function hud() {
    const w = world(), a = $("#core-stat"), b = $("#track");
    const stat = (k, v, unit, sub) => `<div class="stat-k">${k}</div><div class="stat-v"><b>${v}</b><span>${unit}</span></div>${sub ? `<div class="stat-s">${sub}</div>` : ""}`;
    const tested = (key) => { const i = (S.strat_info || {})[key]; const x = (i?.tested || []).find((r) => /last 12/i.test(r[0])) || i?.tested?.[1]; return x ? `${pct(x[1], 0)}<small>hit</small>` : "—"; };
    if (w === "earnings") {
      const { setups, reported, upcoming } = earnRows();
      a.innerHTML = stat("Earnings gaps", setups.length, "today", `${reported.filter((r) => r.group === "today").length} reported since the last close · ${upcoming.length} coming up`);
      b.innerHTML = stat("Tested", tested("earnings"), "", "last 12 months, bought after the alert");
    } else if (w === "index") {
      const legs = idxSetups().filter((x) => x.p), done = legs.filter((x) => ["win", "loss", "timeout"].includes(x.p.status));
      a.innerHTML = stat("30-min ranges", legs.length, "set", legs.length ? legs.map((x) => `${x.t} ${STATUS[x.p.status] || x.p.status}`).join(" · ") : "SPY and IWM set at 10:00 ET");
      b.innerHTML = stat("Tested", tested("index30"), "", done.length ? `today: ${done.filter((x) => x.p.status === "win").length} of ${done.length} at target` : "last 12 months, bought after the alert");
    } else if (w === "fda") {
      const ev = fdaEvents(), next = ev.filter((e) => e.prec === "date").sort((x, y) => x.days - y.days)[0];
      const month = ev.filter((e) => e.days <= 30).length;
      a.innerHTML = next ? stat("Next date", esc(next.ticker), inDays(next.days), `${KIND[next.kind]} · ${pct(next.p, 0)} good-outcome odds`) : stat("Catalysts", ev.length, "on file", "");
      b.innerHTML = stat("Next 30 days", month, "events", `${ev.filter((e) => e.dbl >= 0.05).length} with a 5%+ chance of doubling`);
    } else if (w === "news") {
      const rs = S.runners || [], ri = S.runner_info || {}, n = ri.hot != null ? rs.filter((r) => (r.p || 0) >= ri.hot).length : 0;
      a.innerHTML = stat("Runners", rs.length, "filings", `${n} in the top tier`);
      b.innerHTML = stat("#1 name", ri.top1 ? pct(ri.top1.hit, 0) : "—", "ran 50%+", ri.top1 ? `last ${ri.top1.n} days, from the open` : "");
    }
  }

  function placeholder() {
    const w = world(), inp = $("#deck-input");
    if (!inp) return;
    const first = (xs) => xs.find(Boolean);
    const P = {
      scan: "Ask Jarvis anything. Why did NVDA just drop?",
      earnings: `Ask about earnings. Why did ${first([earnRows().reported[0]?.ticker, "COST"])} move after its report?`,
      index: "Ask about SPY and IWM. Where are the gamma walls today?",
      fda: `Ask about a catalyst. What is ${first([fdaEvents().sort((a, b) => a.days - b.days)[0]?.ticker, "ANAB"])}'s drug for?`,
      news: `Ask about a runner. Why is ${first([(S.runners || [])[0]?.ticker, "this stock"])} moving?`,
    };
    inp.placeholder = P[w] || P.scan;
  }

  function render() {
    const w = world();
    try {
      if (w === "earnings") renderEarnings();
      else if (w === "index") renderIndex();
      else if (w === "fda") renderFda();
      else if (w === "news") renderNews();
      if (w !== "scan") hud();
      placeholder();
    } catch (e) { console.error("city panels:", e); }
  }

  function select(w, k, t) {
    sel[w] = k;
    if (t) { World.look(t); detail(t, 0); }
    render();
  }

  function onWorld(id, phase) {
    if (phase === "leaving") { document.body.classList.add("w-leaving"); return; }
    document.body.classList.remove("w-leaving");
    document.body.dataset.world = id;
    render();
    if (typeof renderRadarOverlay === "function") renderRadarOverlay();
    requestAnimationFrame(() => World.view(route));
  }

  const LIST = { earnings: "#ce-list", fda: "#cf-list", news: "#cn-list", index: "#ci-cards" };
  function listEl() { const s = LIST[world()]; return s ? $(s) : null; }
  function cur() { const w = world(); return w === "scan" ? null : keyT(sel[w]); }

  function init() {
    document.body.dataset.world = world();
    document.addEventListener("click", (ev) => {
      const s = ev.target.closest("[data-fsort]");
      if (s) { ui.fdaSort = s.dataset.fsort; $("#cf-list").scrollTop = 0; render(); return; }
      const r = ev.target.closest("[data-ck]");
      if (!r || ev.target.closest("a,[data-copy],[data-dive]")) return;
      const w = r.dataset.cw, k = r.dataset.ck;
      if (sel[w] === k && r.classList.contains("crow")) dive(r.dataset.ct);
      else select(w, k, r.dataset.ct);
    });
    document.addEventListener("pointerover", (ev) => {
      const r = ev.target.closest("[data-ck]");
      const t = r ? r.dataset.ct : null;
      if (t !== S.hoverRow && (r || ev.target.closest(".clist"))) S.hoverRow = t;
    });
    setInterval(() => { if (world() !== "scan" && document.visibilityState === "visible") render(); }, 20000);
    addEventListener("resize", () => { if (world() === "fda") renderRunway(fdaEvents()); });
  }

  return { init, render, onWorld, hud, listEl, cur, select };
})();
