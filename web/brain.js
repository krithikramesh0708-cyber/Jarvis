"use strict";
/* JARVIS brain: one full-screen canvas holding the room and a 3D neural brain.
   Each region of the brain is a market sector and each lit neuron a candidate. Signals run along the synapses.
   A spring-driven camera rig flies between views: the command deck, a sector, a single ticker. No libraries. */

(() => {
  const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const TAU = Math.PI * 2;
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const lerp = (a, b, t) => a + (b - a) * t;
  const easeOut = (t) => 1 - Math.pow(1 - t, 3);
  const D0 = 4.4; // camera distance at which the brain's radius equals the view's pixel radius

  /* ------------------------------------------------------------ glow sprites */
  function sprite(stops, size = 48) {
    const c = document.createElement("canvas");
    c.width = c.height = size;
    const g = c.getContext("2d");
    const gr = g.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
    for (const [o, col] of stops) gr.addColorStop(o, col);
    g.fillStyle = gr;
    g.fillRect(0, 0, size, size);
    return c;
  }
  const SPR = {
    red: sprite([[0, "rgba(255,150,130,1)"], [0.16, "rgba(255,74,56,0.95)"], [0.42, "rgba(255,44,32,0.28)"], [1, "rgba(255,30,20,0)"]]),
    hot: sprite([[0, "rgba(255,252,248,1)"], [0.18, "rgba(255,186,166,0.95)"], [0.46, "rgba(255,70,52,0.32)"], [1, "rgba(255,40,30,0)"]]),
    gold: sprite([[0, "rgba(255,250,236,1)"], [0.18, "rgba(255,204,120,0.95)"], [0.46, "rgba(255,160,60,0.3)"], [1, "rgba(255,150,50,0)"]]),
    dim: sprite([[0, "rgba(214,140,130,0.85)"], [0.3, "rgba(150,70,60,0.3)"], [1, "rgba(120,40,30,0)"]]),
  };

  /* ------------------------------------------------------------ springs */
  class Spring {
    constructor(v, k = 22, c = 9.5) { this.v = v; this.t = v; this.vel = 0; this.k = k; this.c = c; }
    step(dt) { const a = (this.t - this.v) * this.k - this.vel * this.c; this.vel += a * dt; this.v += this.vel * dt; }
    set(t) { this.t = t; }
    snap(t) { this.v = this.t = t; this.vel = 0; }
    get busy() { return Math.abs(this.t - this.v) > 0.002 || Math.abs(this.vel) > 0.002; }
  }

  /* ------------------------------------------------------------ pointer parallax */
  const P = { tx: 0, ty: 0, x: 0, y: 0, vx: 0, vy: 0, mx: -1, my: -1 };
  addEventListener("pointermove", (e) => {
    P.tx = (e.clientX / innerWidth) * 2 - 1;
    P.ty = (e.clientY / innerHeight) * 2 - 1;
    P.mx = e.clientX; P.my = e.clientY;
  }, { passive: true });
  document.documentElement.addEventListener("pointerleave", () => { P.tx = 0; P.ty = 0; });
  function stepParallax(dt) {
    if (reduced) return;
    const ax = (P.tx - P.x) * 34 - P.vx * 10.5, ay = (P.ty - P.y) * 34 - P.vy * 10.5;
    P.vx += ax * dt; P.vy += ay * dt;
    P.x += P.vx * dt; P.y += P.vy * dt;
  }

  /* ------------------------------------------------------------ the brain's geometry, built once */
  function rng(seed) { let s = seed >>> 0; return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; }; }
  const rand = rng(20261210);
  const NS = 3600, NI = 240, NA = NS + NI;
  const PX = new Float32Array(NA), PY = new Float32Array(NA), PZ = new Float32Array(NA);
  const ST = new Float32Array(NA * 3), DL = new Float32Array(NA);
  const GY = new Float32Array(NS), RG = new Uint8Array(NS), MED = new Uint8Array(NS);
  const NX = new Float32Array(NS), NY = new Float32Array(NS), NZ = new Float32Array(NS);
  const smooth = (a, b, v) => { const t = Math.min(1, Math.max(0, (v - a) / (b - a))); return t * t * (3 - 2 * t); };
  const SX = new Float32Array(NA), SY = new Float32Array(NA), SZ = new Float32Array(NA), SS = new Float32Array(NA);
  const OK = new Uint8Array(NA);
  // meandering stripes (gyri run roughly top to bottom across the lateral surface), warped so they wander like the real thing
  const fold = (x, y, z) => Math.sin(27 * z + 4.1 * Math.sin(10 * y + 2.6 * Math.sin(8 * x + 0.4)) + 3.2 * Math.sin(11 * x + 4 * y + 1.7) + 1.5 * Math.sin(15 * y - 5 * z) + 0.8 * Math.sin(19 * x - 7 * z));

  // one hemisphere of the cerebrum: flat along the fissure, flatter underneath, a temporal lobe that hangs lower, folded
  function cerebrumAt(h, ux, uy, uz) {
    let x = ux * 0.6, y = uy * 0.66, z = uz * 0.97;
    const medial = ux * h < 0;
    if (medial) x *= 0.45;
    if (y > 0.22) y = 0.22 + (y - 0.22) * 0.5;
    x *= 1 - 0.1 * smooth(0.35, 0.65, uz);
    y += 0.07 * smooth(0.2, 0.5, ux * h) * smooth(-0.45, -0.2, uz) * (1 - smooth(0.4, 0.65, uz)) * smooth(-0.15, 0.15, uy);
    const g = fold(x + h * 0.3, y, z), s = 1 + 0.045 * g;
    const ax = medial ? 0.27 : 0.6, nx = ux / ax, ny = uy / 0.66, nz = uz / 0.97, l = Math.hypot(nx, ny, nz) || 1;
    return { x: x * s + h * 0.3, y: y * s - 0.04, z: z * s, g, nx: nx / l, ny: ny / l, nz: nz / l, med: medial && ux * h < -0.45 };
  }
  // the cerebellum: a striated lobe tucked under the back
  function cerebellumAt(ux, uy, uz) {
    const x = ux * 0.5, y = uy * 0.2, z = uz * 0.3;
    const g = Math.sin(48 * y + 2.4 * Math.sin(5 * x)), s = 1 + 0.05 * g;
    const nx = x / 0.25, ny = y / 0.04, nz = z / 0.09, l = Math.hypot(nx, ny, nz) || 1;
    return { x: x * s, y: y * s + 0.4, z: z * s - 0.62, g, nx: nx / l, ny: ny / l, nz: nz / l, med: false };
  }

  const nCb = Math.round(NS * 0.11), nCr = NS - nCb, half = nCr >> 1;
  {
    let i = 0;
    // cerebrum: two hemispheres, flat along the fissure, flatter underneath, folded into gyri
    for (let k = 0; k < nCr; k++) {
      const h = k % 2 ? 1 : -1, j = k >> 1;
      const yy = 1 - ((j + 0.5) * 2) / half, rr = Math.sqrt(Math.max(0, 1 - yy * yy)), th = j * 2.399963229728653 + (h > 0 ? 1.1 : 0);
      const ux = Math.cos(th) * rr, uy = yy, uz = Math.sin(th) * rr;
      const q = cerebrumAt(h, ux, uy, uz), z = q.z;
      PX[i] = q.x; PY[i] = q.y; PZ[i] = q.z;
      GY[i] = smooth(0.6, 0.93, q.g * 0.5 + 0.5);
      NX[i] = q.nx; NY[i] = q.ny; NZ[i] = q.nz; MED[i] = q.med ? 1 : 0;
      const band = z > 0.3 ? 0 : z > -0.32 ? 1 : 2;
      RG[i] = (h > 0 ? 6 : 0) + band * 2 + (uy < -0.3 ? 0 : 1);
      i++;
    }
    // cerebellum: a striated lobe tucked under the back
    for (let k = 0; k < nCb; k++) {
      const yy = 1 - ((k + 0.5) * 2) / nCb, rr = Math.sqrt(Math.max(0, 1 - yy * yy)), th = k * 2.399963229728653;
      const q = cerebellumAt(Math.cos(th) * rr, yy, Math.sin(th) * rr), x = q.x;
      PX[i] = q.x; PY[i] = q.y; PZ[i] = q.z;
      GY[i] = smooth(0.3, 0.8, q.g * 0.5 + 0.5);
      NX[i] = q.nx; NY[i] = q.ny; NZ[i] = q.nz;
      RG[i] = (x > 0 ? 6 : 0) + 5;
      i++;
    }
    // interior neurons for the network
    for (let k = 0; k < NI; k++) {
      const s0 = Math.floor(rand() * nCr), sc = 0.28 + rand() * 0.58;
      const cx = PX[s0] > 0 ? 0.3 : -0.3;
      PX[NS + k] = cx + (PX[s0] - cx) * sc; PY[NS + k] = PY[s0] * sc; PZ[NS + k] = PZ[s0] * sc;
    }
    for (let k = 0; k < NA; k++) {
      const u = rand() * 2 - 1, a = rand() * TAU, r = Math.sqrt(1 - u * u), d = 2.4 + rand() * 2.2;
      ST[k * 3] = Math.cos(a) * r * d; ST[k * 3 + 1] = u * d; ST[k * 3 + 2] = Math.sin(a) * r * d;
      DL[k] = rand() * 700;
    }
  }

  // regions: 12 patches, three bands front-to-back, top and side, per hemisphere
  const NR = 12;
  const REG = Array.from({ length: NR }, () => ({ x: 0, y: 0, z: 0, n: 0, pts: [] }));
  for (let i = 0; i < NS; i++) { const r = REG[RG[i]]; r.x += PX[i]; r.y += PY[i]; r.z += PZ[i]; r.n++; r.pts.push(i); }
  for (const r of REG) {
    r.x /= r.n || 1; r.y /= r.n || 1; r.z /= r.n || 1;
    const l = Math.hypot(r.x, r.y, r.z) || 1;
    r.ux = r.x / l; r.uy = r.y / l; r.uz = r.z / l;
  }
  const ORDER = [0, 6, 2, 8, 4, 10, 1, 7, 3, 9, 5, 11]; // first sectors get the top of the brain

  // the network: every sixth surface point plus the interior, each wired to its nearest neighbours
  const NET = [];
  for (let i = 0; i < NS; i += 7) NET.push(i);
  for (let k = 0; k < NI; k++) NET.push(NS + k);
  const EA = [], EB = [], ADJ = new Map();
  {
    const seen = new Set();
    for (const a of NET) {
      const near = [];
      for (const b of NET) {
        if (a === b) continue;
        const d = (PX[a] - PX[b]) ** 2 + (PY[a] - PY[b]) ** 2 + (PZ[a] - PZ[b]) ** 2;
        if (d > 0.2) continue;
        near.push([d, b]);
      }
      near.sort((p, q) => p[0] - q[0]);
      for (const [, b] of near.slice(0, 3)) {
        const key = a < b ? a * 10000 + b : b * 10000 + a;
        if (seen.has(key)) continue;
        seen.add(key);
        const e = EA.length;
        EA.push(a); EB.push(b);
        if (!ADJ.has(a)) ADJ.set(a, []);
        if (!ADJ.has(b)) ADJ.set(b, []);
        ADJ.get(a).push(e); ADJ.get(b).push(e);
      }
    }
  }
  const NE = EA.length;

  // the folds: iso-lines of the fold field traced across a lat-long grid of each lobe (marching squares), so they curve smoothly
  const CPts = [];
  function contour(NU, NV, at, level) {
    const V = [];
    for (let iv = 0; iv <= NV; iv++) {
      const th = (iv / NV) * Math.PI, st = Math.sin(th), ct = Math.cos(th);
      for (let iu = 0; iu < NU; iu++) { const ph = (iu / NU) * TAU; V.push(at(st * Math.cos(ph), ct, st * Math.sin(ph))); }
    }
    const get = (iu, iv) => V[iv * NU + (iu % NU)];
    const cut = (A, B) => {
      const t = (level - A.g) / (B.g - A.g);
      return [A.x + (B.x - A.x) * t, A.y + (B.y - A.y) * t, A.z + (B.z - A.z) * t, A.nx + (B.nx - A.nx) * t, A.ny + (B.ny - A.ny) * t, A.nz + (B.nz - A.nz) * t];
    };
    for (let iv = 0; iv < NV; iv++) for (let iu = 0; iu < NU; iu++) {
      const a = get(iu, iv), b = get(iu + 1, iv), c = get(iu + 1, iv + 1), d = get(iu, iv + 1);
      if (a.med || b.med || c.med || d.med) continue;
      const pts = [];
      for (const [P, Q] of [[a, b], [b, c], [c, d], [d, a]]) if ((P.g > level) !== (Q.g > level)) pts.push(cut(P, Q));
      if (pts.length === 2 || pts.length === 4) for (const pt of pts) CPts.push(...pt);
    }
  }
  contour(210, 104, (ux, uy, uz) => cerebrumAt(1, ux, uy, uz), 0.66);
  contour(210, 104, (ux, uy, uz) => cerebrumAt(-1, ux, uy, uz), 0.66);
  contour(90, 40, cerebellumAt, 0.55);
  const CP = new Float32Array(CPts), NCP = CP.length / 6;
  const NZ2 = new Float32Array(NS);

  /* ------------------------------------------------------------ state */
  const G = {
    cv: null, ctx: null, w: 0, h: 0, dpr: 1, born: 0, opts: null,
    route: { page: "command" }, area: { x: 0, y: 0, w: 0, h: 0 }, blocked: [],
    nodes: [], byTicker: new Map(), regionOf: new Map(), hover: null, hoverRegion: -1,
    shocks: [], pulses: [], tags: new Map(), tagsEl: null, tipEl: null,
    drag: null, lastInteract: -1e9, auto: 0.07, mood: "idle", glow: new Spring(1, 8, 5), spawn: 0, wheelLock: 0,
    dust: [],
  };
  const CAM = {
    yaw: new Spring(0.7), pitch: new Spring(-0.3), dist: new Spring(D0 * 1.6, 16, 8),
    tx: new Spring(0), ty: new Spring(0), tz: new Spring(0),
    cx: new Spring(0), cy: new Spring(0), rp: new Spring(120), dim: new Spring(1, 7, 5),
  };
  const C = { cyw: 1, syw: 0, cp: 1, sp: 0, d: D0, F: 500, cx: 0, cy: 0, tx: 0, ty: 0, tz: 0 };
  const T = { sx: 0, sy: 0, z: 0, s: 1 };
  function setCam(yaw, pitch) { C.cyw = Math.cos(yaw); C.syw = Math.sin(yaw); C.cp = Math.cos(pitch); C.sp = Math.sin(pitch); }
  function proj(x, y, z) {
    x -= C.tx; y -= C.ty; z -= C.tz;
    const x1 = x * C.cyw + z * C.syw, z1 = -x * C.syw + z * C.cyw;
    const y2 = y * C.cp - z1 * C.sp, z2 = y * C.sp + z1 * C.cp;
    const den = C.d - z2;
    if (den < 0.08) return false;
    const s = C.F / den;
    T.sx = C.cx + x1 * s; T.sy = C.cy + y2 * s; T.z = z2; T.s = s;
    return true;
  }
  const nearestAngle = (target, current) => target + Math.round((current - target) / TAU) * TAU;

  /* ------------------------------------------------------------ candidates become neurons */
  function hash(s) { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return (h >>> 0) / 4294967295; }
  function regionForSector(sec) {
    const sectors = G.opts.getState().sectors || [];
    const i = sectors.indexOf(sec);
    return i < 0 ? -1 : ORDER[i % NR];
  }

  function sync() {
    const st = G.opts.getState();
    const n = st.radar.length;
    const now = performance.now();
    const next = [], map = new Map(), used = new Map();
    for (const c of [...st.radar].sort((a, b) => a.rank - b.rank)) {
      const r = regionForSector(c.sector);
      if (r < 0) continue;
      const pts = REG[r].pts;
      if (!used.has(r)) used.set(r, []);
      const taken = used.get(r);
      let best = pts[Math.floor(hash(c.ticker) * pts.length)];
      for (let tries = 0; tries < 24; tries++) {
        const cand = pts[Math.floor(hash(c.ticker + tries) * pts.length)];
        if (taken.every((q) => (PX[q] - PX[cand]) ** 2 + (PY[q] - PY[cand]) ** 2 + (PZ[q] - PZ[cand]) ** 2 > 0.03)) { best = cand; break; }
      }
      taken.push(best);
      const rn = n > 1 ? (c.rank - 1) / (n - 1) : 0;
      const lift = 1.05 + 0.2 * Math.pow(1 - rn, 1.4);
      const old = G.byTicker.get(c.ticker);
      let netNode = NET[0], nd = Infinity;
      for (const q of NET) { const d = (PX[q] - PX[best]) ** 2 + (PY[q] - PY[best]) ** 2 + (PZ[q] - PZ[best]) ** 2; if (d < nd) { nd = d; netNode = q; } }
      const node = {
        ...c, region: r, base: best, net: netNode,
        x: PX[best] * lift, y: PY[best] * lift, z: PZ[best] * lift,
        born: old ? old.born : now + c.rank * 30,
        sx: 0, sy: 0, s: 1, f: 0, ok: false, ax: 0, ay: 0, tx: null, ty: null,
      };
      next.push(node); map.set(c.ticker, node);
    }
    G.nodes = next; G.byTicker = map;
    G.regionOf = new Map();
    (st.sectors || []).forEach((s) => G.regionOf.set(regionForSector(s), s));
    if (G.route.page !== "command") view(G.route);
  }

  /* ------------------------------------------------------------ views: where the camera sits for each page */
  function view(route) {
    G.route = route;
    const a = G.opts.areaFor(route);
    G.area = a;
    G.blocked = G.opts.blocked ? G.opts.blocked(route) : [];
    const cx = a.x + a.w / 2, cy = a.y + a.h / 2;
    const facing = (x, y, z) => {
      CAM.yaw.set(nearestAngle(-Math.atan2(x, z), CAM.yaw.v));
      CAM.pitch.set(clamp(-0.18 + y * 0.55, -0.85, 0.15));
    };
    switch (route.page) {
      case "wire":
        CAM.cx.set(cx); CAM.cy.set(cy); CAM.rp.set(Math.min(a.w * 0.34, a.h * 0.36));
        CAM.dist.set(D0); CAM.tx.set(0); CAM.ty.set(0); CAM.tz.set(0); CAM.pitch.set(-0.3); CAM.dim.set(0.62); G.auto = 0.05;
        break;
      case "jarvis":
        CAM.cx.set(cx); CAM.cy.set(cy); CAM.rp.set(Math.min(a.w * 0.36, a.h * 0.34));
        CAM.dist.set(D0); CAM.tx.set(0); CAM.ty.set(0); CAM.tz.set(0); CAM.pitch.set(-0.26); CAM.dim.set(1.05); G.auto = 0.045;
        break;
      case "sector": {
        const r = regionForSector(route.sector);
        const R = REG[r >= 0 ? r : 0];
        facing(R.ux, R.uy, R.uz);
        CAM.tx.set(R.x * 0.6); CAM.ty.set(R.y * 0.6); CAM.tz.set(R.z * 0.6);
        CAM.cx.set(cx); CAM.cy.set(cy); CAM.rp.set(Math.min(a.w * 0.3, a.h * 0.32));
        CAM.dist.set(2.35); CAM.dim.set(1); G.auto = 0;
        break;
      }
      case "ticker": {
        const n = G.byTicker.get(route.ticker);
        CAM.cx.set(cx); CAM.cy.set(cy); CAM.rp.set(Math.min(a.w, a.h) * 0.3); CAM.dim.set(0.5); G.auto = 0;
        if (n) {
          const l = Math.hypot(n.x, n.y, n.z) || 1;
          facing(n.x / l, n.y / l, n.z / l);
          CAM.tx.set(n.x * 0.96); CAM.ty.set(n.y * 0.96); CAM.tz.set(n.z * 0.96);
          CAM.dist.set(0.9);
        } else {
          CAM.tx.set(0); CAM.ty.set(0); CAM.tz.set(0); CAM.dist.set(1.6);
        }
        break;
      }
      default:
        CAM.cx.set(cx); CAM.cy.set(cy); CAM.rp.set(Math.max(60, Math.min(a.w * 0.36, a.h * 0.42)));
        CAM.dist.set(D0); CAM.tx.set(0); CAM.ty.set(0); CAM.tz.set(0); CAM.pitch.set(-0.3); CAM.dim.set(1); G.auto = 0.07;
    }
  }

  /* ------------------------------------------------------------ signals along the synapses */
  function spawnPulse(edge, fromA = rand() < 0.5) {
    if (G.pulses.length > 220) return;
    G.pulses.push({ e: edge, fwd: fromA, t: 0, spd: 1.3 + rand() * 1.4, life: 2 + Math.floor(rand() * 4) });
  }
  function stepPulses(dt) {
    const rate = G.mood === "think" ? 90 : G.mood === "talk" ? 50 : 12;
    G.spawn += rate * dt;
    while (G.spawn >= 1) { G.spawn -= 1; spawnPulse(Math.floor(rand() * NE)); }
    const keep = [];
    for (const p of G.pulses) {
      p.t += p.spd * dt;
      if (p.t < 1) { keep.push(p); continue; }
      if (--p.life <= 0) continue;
      const end = p.fwd ? EB[p.e] : EA[p.e];
      const adj = ADJ.get(end);
      if (!adj || !adj.length) continue;
      const e = adj[Math.floor(rand() * adj.length)];
      p.e = e; p.fwd = EA[e] === end; p.t = 0;
      keep.push(p);
    }
    G.pulses = keep;
  }

  /* ------------------------------------------------------------ drawing */
  function nodeStyle(n, pick, st) {
    if (!pick) return { spr: n.dir > 0 ? SPR.hot : SPR.red, size: 0.034, a: 0.6, line: "255,90,70", la: 0.25 };
    if (st === "win") return { spr: SPR.gold, size: 0.07, a: 1, line: "255,190,100", la: 0.75 };
    if (st === "loss") return { spr: SPR.dim, size: 0.048, a: 0.8, line: "180,120,110", la: 0.25 };
    if (st === "no_trigger") return { spr: SPR.dim, size: 0.042, a: 0.55, line: "160,80,70", la: 0.2 };
    if (st === "triggered") return { spr: SPR.hot, size: 0.075, a: 1, line: "255,150,130", la: 0.85 };
    return { spr: SPR.hot, size: 0.062, a: 0.95, line: "255,110,90", la: 0.6 };
  }

  function drawRoom(ctx, t, dt) {
    const { w, h } = G;
    ctx.globalCompositeOperation = "source-over";
    ctx.globalAlpha = 1;
    ctx.fillStyle = "#030102";
    ctx.fillRect(0, 0, w, h);
    const bx = CAM.cx.v - P.x * 16, by = CAM.cy.v - P.y * 11;
    const rr = Math.max(w, h) * 0.75;
    const dim = clamp(CAM.dim.v, 0.3, 1.2) * G.glow.v;
    let gr = ctx.createRadialGradient(bx, by, 0, bx, by, rr);
    gr.addColorStop(0, `rgba(130,16,11,${(0.6 * dim).toFixed(3)})`);
    gr.addColorStop(0.25, `rgba(70,9,7,${(0.4 * dim).toFixed(3)})`);
    gr.addColorStop(0.6, "rgba(22,3,3,0.3)");
    gr.addColorStop(1, "rgba(3,1,2,0)");
    ctx.fillStyle = gr; ctx.fillRect(0, 0, w, h);
    gr = ctx.createLinearGradient(0, h * 0.62, 0, h);
    gr.addColorStop(0, "rgba(3,1,2,0)"); gr.addColorStop(1, "rgba(3,1,2,0.8)");
    ctx.fillStyle = gr; ctx.fillRect(0, h * 0.62, w, h * 0.38);
    ctx.globalCompositeOperation = "lighter";
    for (const d of G.dust) {
      if (!reduced) {
        d.y -= dt * 0.0065 * d.z;
        d.x += Math.sin(t * 0.0003 + d.ph) * dt * 0.0012;
        if (d.y < -0.02) { d.y = 1.02; d.x = Math.random(); }
      }
      const x = d.x * w - P.x * 52 * d.z, y = d.y * h - P.y * 34 * d.z;
      const s = 1.2 + 3.6 * d.z * d.z;
      ctx.globalAlpha = (0.04 + 0.17 * d.z) * (0.65 + 0.35 * Math.sin(t * 0.0011 + d.ph));
      ctx.drawImage(SPR.red, x - s, y - s, s * 2, s * 2);
    }
    ctx.globalAlpha = 1;
  }

  const buckets = [new Path2D(), new Path2D(), new Path2D(), new Path2D()];

  function draw(t, dt) {
    const { ctx, w, h, dpr } = G;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);

    // camera
    if (!reduced && !G.drag && G.auto && t - G.lastInteract > 2600) CAM.yaw.set(CAM.yaw.t + G.auto * dt);
    for (const k in CAM) CAM[k].step(dt);
    G.glow.set(G.mood === "think" ? 1.45 : G.mood === "talk" ? 1.25 : 1);
    G.glow.step(dt);
    if (reduced) for (const k in CAM) CAM[k].snap(CAM[k].t);
    const page = G.route.page;
    const par = page === "ticker" ? 0.08 : 0.22;
    setCam(CAM.yaw.v + P.x * par, CAM.pitch.v + P.y * 0.08);
    C.d = CAM.dist.v; C.F = CAM.rp.v * D0; C.cx = CAM.cx.v; C.cy = CAM.cy.v;
    C.tx = CAM.tx.v; C.ty = CAM.ty.v; C.tz = CAM.tz.v;
    const dim = CAM.dim.v, glow = G.glow.v;
    const life = reduced ? 1e9 : t - G.born;

    drawRoom(ctx, t, dt);
    ctx.globalCompositeOperation = "lighter";

    // inner glow
    if (proj(0, 0, 0)) {
      const R = (C.F / C.d) * 1.9;
      const gr = ctx.createRadialGradient(T.sx, T.sy, 0, T.sx, T.sy, R);
      gr.addColorStop(0, `rgba(255,70,50,${(0.22 * dim * glow).toFixed(3)})`);
      gr.addColorStop(0.4, `rgba(255,40,30,${(0.08 * dim * glow).toFixed(3)})`);
      gr.addColorStop(1, "rgba(255,30,20,0)");
      ctx.fillStyle = gr; ctx.fillRect(T.sx - R, T.sy - R, R * 2, R * 2);
    }

    // project everything once
    const scan = reduced ? 0.2 : Math.sin(t * 0.0005) * 1.05;
    for (let i = 0; i < NA; i++) {
      let x = PX[i], y = PY[i], z = PZ[i];
      const k = (life - DL[i]) / 1600;
      if (k < 1) { const e = easeOut(clamp(k, 0, 1)); x = lerp(ST[i * 3], x, e); y = lerp(ST[i * 3 + 1], y, e); z = lerp(ST[i * 3 + 2], z, e); }
      if (proj(x, y, z)) { OK[i] = 1; SX[i] = T.sx; SY[i] = T.sy; SZ[i] = T.z; SS[i] = T.s; } else OK[i] = 0;
    }

    // orbit with three gold satellites (only when the camera is out far enough)
    if (C.d > 2.6) {
      const oa = clamp((C.d - 2.6) / 1.2, 0, 1);
      const yawO = (reduced ? 0.4 : t * 0.00016);
      const tilt = 0.42, oR = 1.42, ct = Math.cos(tilt), stl = Math.sin(tilt);
      const op = (an) => {
        const xx = Math.cos(an + yawO) * oR, zz = Math.sin(an + yawO) * oR;
        return proj(xx, -zz * stl, zz * ct);
      };
      ctx.lineWidth = 1;
      for (let k = 0; k < 90; k++) {
        if (k % 3 === 2) continue;
        if (!op((k / 90) * TAU)) continue;
        const x0 = T.sx, y0 = T.sy, z0 = T.z;
        if (!op(((k + 1) / 90) * TAU)) continue;
        const f = ((z0 + T.z) / 2 / oR + 1) / 2;
        ctx.strokeStyle = `rgba(255,184,77,${((0.03 + 0.2 * f * f) * oa * dim).toFixed(3)})`;
        ctx.beginPath(); ctx.moveTo(x0, y0); ctx.lineTo(T.sx, T.sy); ctx.stroke();
      }
      for (let k = 0; k < 3; k++) {
        if (!op((reduced ? 0 : t * 0.0005) * (1 + k * 0.2) + (k * TAU) / 3)) continue;
        const f = (T.z / oR + 1) / 2, s = 5 + 5 * f;
        ctx.globalAlpha = (0.35 + 0.65 * f) * oa;
        ctx.drawImage(SPR.gold, T.sx - s, T.sy - s, s * 2, s * 2);
      }
      ctx.globalAlpha = 1;
    }

    // synapses, bucketed by depth so there are only four strokes
    for (let b = 0; b < 4; b++) buckets[b] = new Path2D();
    for (let e = 0; e < NE; e++) {
      const a = EA[e], b = EB[e];
      if (!OK[a] || !OK[b]) continue;
      const f = clamp(((SZ[a] + SZ[b]) / 2 + 1.1) / 2.2, 0, 0.999);
      const p = buckets[(f * 4) | 0];
      p.moveTo(SX[a], SY[a]); p.lineTo(SX[b], SY[b]);
    }
    ctx.lineWidth = 0.8;
    const BA = [0.015, 0.028, 0.045, 0.07];
    for (let b = 0; b < 4; b++) {
      ctx.strokeStyle = `rgba(255,90,70,${(BA[b] * dim * glow).toFixed(3)})`;
      ctx.stroke(buckets[b]);
    }

    // the folds: facing ridges glow, ridges turned away fade, the silhouette catches light
    for (let i = 0; i < NS; i++) NZ2[i] = NY[i] * C.sp + (-NX[i] * C.syw + NZ[i] * C.cyw) * C.cp;
    for (let b = 0; b < 4; b++) buckets[b] = new Path2D();
    for (let k = 0; k + 1 < NCP; k += 2) {
      const o = k * 6;
      if (!proj(CP[o], CP[o + 1], CP[o + 2])) continue;
      const x0 = T.sx, y0 = T.sy;
      if (!proj(CP[o + 6], CP[o + 7], CP[o + 8])) continue;
      const nx = CP[o + 3] + CP[o + 9], ny = CP[o + 4] + CP[o + 10], nz = CP[o + 5] + CP[o + 11];
      const f = (ny * C.sp + (-nx * C.syw + nz * C.cyw) * C.cp) * 0.5;
      const q = f < -0.25 ? 0 : f < 0.12 ? 1 : f < 0.5 ? 2 : 3;
      const p = buckets[q];
      p.moveTo(x0, y0); p.lineTo(T.sx, T.sy);
    }
    const GLA = [0.04, 0.2, 0.32, 0.5], gk = clamp((life - 1300) / 1200, 0, 1) * dim * Math.min(1, dim) * glow * (0.4 + 0.6 * clamp((C.d - 0.9) / 1.4, 0, 1));
    const gw = clamp(C.F / C.d / 240, 0.7, 3);
    for (let b = 0; b < 4; b++) {
      ctx.strokeStyle = `rgba(255,70,52,${(GLA[b] * 0.32 * gk).toFixed(3)})`;
      ctx.lineWidth = 3.2 * gw;
      ctx.stroke(buckets[b]);
      ctx.strokeStyle = `rgba(255,${b === 3 ? 150 : 110},${b === 3 ? 125 : 90},${(GLA[b] * gk).toFixed(3)})`;
      ctx.lineWidth = 0.9 * gw;
      ctx.stroke(buckets[b]);
    }

    // the cortex: bright gyri, dark sulci, a fresnel rim that draws the silhouette, a scan band sweeping front to back
    const hr = G.hoverRegion;
    for (let i = 0; i < NS; i++) {
      if (!OK[i]) continue;
      const nz2 = NZ2[i];
      const zf = clamp((SZ[i] + 1.1) / 2.2, 0, 1);
      const ridge = GY[i];
      const rim = Math.pow(1 - Math.min(1, Math.abs(nz2)), 3);
      const band = Math.exp(-((PZ[i] - scan) * (PZ[i] - scan)) / 0.004);
      let a = nz2 > 0 ? (0.1 + 0.62 * ridge) * (0.55 + 0.45 * zf) : (0.025 + 0.1 * ridge);
      a += rim * (0.5 + 0.4 * zf) + 0.55 * band * (0.25 + zf);
      if (MED[i]) a *= 0.35;
      let spr = band > 0.4 || (rim > 0.55 && nz2 > -0.2) ? SPR.hot : SPR.red;
      if (RG[i] === hr) { a += 0.3 * zf; spr = SPR.hot; }
      const k = (life - DL[i]) / 1600;
      if (k < 1) a *= clamp(k * 1.5 + 0.3, 0, 1);
      let sz = 0.0092 * SS[i] * (0.65 + 0.6 * ridge + 0.3 * rim);
      if (sz > 5) a *= 5 / sz;           // dots that come close blur out like bokeh
      sz = Math.min(sz, 26);
      a *= dim;
      if (a < 0.012 || sz < 0.35) continue;
      ctx.globalAlpha = Math.min(1, a);
      ctx.drawImage(spr, SX[i] - sz, SY[i] - sz, sz * 2, sz * 2);
    }
    for (let i = NS; i < NA; i++) {
      if (!OK[i]) continue;
      const zf = clamp((SZ[i] + 1.1) / 2.2, 0, 1);
      let sz = Math.min(0.009 * SS[i], 18);
      ctx.globalAlpha = Math.min(1, (0.04 + 0.14 * zf) * dim * (sz > 4 ? 4 / sz : 1));
      ctx.drawImage(SPR.red, SX[i] - sz, SY[i] - sz, sz * 2, sz * 2);
    }

    // signals
    if (!reduced) stepPulses(dt);
    for (const p of G.pulses) {
      const a = p.fwd ? EA[p.e] : EB[p.e], b = p.fwd ? EB[p.e] : EA[p.e];
      if (!OK[a] || !OK[b]) continue;
      const x = lerp(SX[a], SX[b], p.t), y = lerp(SY[a], SY[b], p.t), z = lerp(SZ[a], SZ[b], p.t);
      const zf = clamp((z + 1.1) / 2.2, 0, 1);
      const s = Math.min(0.02 * lerp(SS[a], SS[b], p.t), 14);
      ctx.globalAlpha = Math.min(1, (0.35 + 0.65 * zf) * dim * glow);
      ctx.drawImage(SPR.hot, x - s, y - s, s * 2, s * 2);
      const tx = lerp(SX[a], SX[b], Math.max(0, p.t - 0.18)), ty = lerp(SY[a], SY[b], Math.max(0, p.t - 0.18));
      ctx.globalAlpha *= 0.4;
      ctx.drawImage(SPR.red, tx - s, ty - s, s * 2, s * 2);
    }
    ctx.globalAlpha = 1;

    // wires: each setup row on the deck runs a line into its neuron (positions from the last frame)
    if (page === "command" && G.opts.anchors) drawWires(G.opts.anchors(), performance.now());

    // neurons: candidates lifted off the cortex on a stem
    const st = G.opts.getState();
    const picks = new Map(st.picks.map((p) => [p.ticker, p]));
    const now = performance.now();
    const sectorReg = page === "sector" ? regionForSector(G.route.sector) : -1;
    for (const n of G.nodes) {
      const grow = reduced ? 1 : easeOut(clamp((now - n.born) / 700, 0, 1));
      const b = n.base;
      if (!OK[b]) { n.ok = false; continue; }
      const bx = SX[b], by = SY[b];
      const x = lerp(PX[b], n.x, grow), y = lerp(PY[b], n.y, grow), z = lerp(PZ[b], n.z, grow);
      if (!proj(x, y, z)) { n.ok = false; continue; }
      n.ok = true; n.sx = T.sx; n.sy = T.sy; n.s = T.s; n.f = clamp((T.z + 1.1) / 2.2, 0, 1);
      const p = picks.get(n.ticker);
      const sty = nodeStyle(n, p, p?.status);
      const inSector = sectorReg < 0 || n.region === sectorReg;
      const vis = (0.2 + 0.8 * n.f) * (inSector ? 1 : 0.3);
      ctx.strokeStyle = `rgba(${sty.line},${(sty.la * vis * grow).toFixed(3)})`;
      ctx.lineWidth = p ? 1.25 : 0.8;
      ctx.beginPath(); ctx.moveTo(bx, by); ctx.lineTo(n.sx, n.sy); ctx.stroke();
      let sz = sty.size * T.s * (0.8 + 0.3 * n.f);
      let a = sty.a * vis * grow;
      if (sz > 30) { a *= 30 / sz; sz = Math.min(sz, 80); }
      ctx.globalAlpha = a;
      ctx.drawImage(sty.spr, n.sx - sz, n.sy - sz, sz * 2, sz * 2);
      ctx.globalAlpha = 1;
      if (p?.status === "triggered" && !reduced) {
        const ph = (now % 1600) / 1600;
        ctx.strokeStyle = `rgba(255,140,120,${(0.6 * (1 - ph) * vis).toFixed(3)})`;
        ctx.lineWidth = 1.2;
        ctx.beginPath(); ctx.arc(n.sx, n.sy, sz * 0.4 + ph * 18, 0, TAU); ctx.stroke();
      }
      const dx = n.sx - C.cx, dy = n.sy - C.cy, len = Math.hypot(dx, dy) || 1;
      n.ax = n.sx + (dx / len) * 15; n.ay = n.sy + (dy / len) * 9;
      if (n.tx != null && G.tags.has(n.ticker)) {
        ctx.strokeStyle = `rgba(255,170,150,${(0.5 * vis).toFixed(3)})`;
        ctx.lineWidth = 1;
        ctx.beginPath(); ctx.moveTo(n.sx, n.sy); ctx.lineTo(n.ax, n.ay); ctx.lineTo(n.tx, n.ty); ctx.stroke();
      }
    }

    // region labels on the command deck
    if (page === "command" || page === "jarvis") {
      ctx.font = "9px Michroma, Geist, sans-serif";
      ctx.textAlign = "center"; ctx.textBaseline = "middle";
      for (const [r, sec] of G.regionOf) {
        if (r < 0) continue;
        const R = REG[r];
        if (!proj(R.ux * 1.26, R.uy * 1.26, R.uz * 1.26)) continue;
        const f = clamp((T.z + 1.26) / 2.52, 0, 1);
        if (f < 0.5) continue;
        if (G.blocked.some((b) => T.sx > b.x - 30 && T.sx < b.x + b.w + 30 && T.sy > b.y - 8 && T.sy < b.y + (b.h || 26) + 8)) continue;
        const hot = r === hr;
        const a = ((f - 0.5) / 0.5) * (hot ? 1 : 0.62) * dim;
        ctx.fillStyle = hot ? `rgba(255,247,243,${a.toFixed(3)})` : `rgba(227,173,164,${a.toFixed(3)})`;
        ctx.fillText(sec, T.sx, T.sy);
        if (hot && page === "command") {
          ctx.font = "600 9.5px Geist, sans-serif";
          ctx.fillStyle = `rgba(255,184,77,${a.toFixed(3)})`;
          ctx.fillText("Click or scroll to enter", T.sx, T.sy + 14);
          ctx.font = "9px Michroma, Geist, sans-serif";
        }
      }
    }

    // focus reticle
    const fn = page === "command" ? G.byTicker.get(st.focus) : null;
    if (fn && fn.ok) {
      const rot = reduced ? 0 : now * 0.0012;
      ctx.strokeStyle = `rgba(255,247,243,${(0.55 + 0.45 * fn.f).toFixed(3)})`;
      ctx.lineWidth = 1.4;
      for (let k = 0; k < 4; k++) {
        const a0 = rot + (k * TAU) / 4;
        ctx.beginPath(); ctx.arc(fn.sx, fn.sy, 15, a0, a0 + 0.8); ctx.stroke();
      }
    }

    // shockwaves on trigger / target / stop
    G.shocks = G.shocks.filter((s) => now - s.born < 1500);
    for (const s of G.shocks) {
      const n = G.byTicker.get(s.ticker);
      if (!n || !n.ok) continue;
      for (const lag of [0, 220]) {
        const k = clamp((now - s.born - lag) / 1200, 0, 1);
        if (k <= 0 || k >= 1) continue;
        ctx.strokeStyle = `rgba(${s.rgb},${(0.85 * (1 - k)).toFixed(3)})`;
        ctx.lineWidth = 1.6;
        ctx.beginPath(); ctx.arc(n.sx, n.sy, 6 + easeOut(k) * 46, 0, TAU); ctx.stroke();
      }
    }

    ctx.globalCompositeOperation = "source-over";
    placeTags(st, picks);
  }

  function drawWires(list, now) {
    if (!list) return;
    const ctx = G.ctx;
    for (const a of list) {
      const n = G.byTicker.get(a.t);
      if (!n || !n.ok) continue;
      const hot = a.hot || a.hover;
      const x0 = a.x, y0 = a.y, x1 = n.sx, y1 = n.sy;
      const k = Math.max(36, Math.abs(x1 - x0) * 0.55);
      const c1x = x0 + k, c1y = y0, c2x = x1 - k * 0.5, c2y = y1;
      ctx.beginPath(); ctx.moveTo(x0, y0); ctx.bezierCurveTo(c1x, c1y, c2x, c2y, x1, y1);
      if (hot) {
        ctx.strokeStyle = `rgba(255,90,70,${(0.22 * a.o).toFixed(3)})`; ctx.lineWidth = 4; ctx.stroke();
        ctx.strokeStyle = `rgba(255,190,170,${(0.85 * a.o).toFixed(3)})`; ctx.lineWidth = 1.2; ctx.stroke();
      } else {
        ctx.strokeStyle = `rgba(255,80,60,${((0.26 + 0.24 * n.f) * a.o).toFixed(3)})`; ctx.lineWidth = 1; ctx.stroke();
      }
      if (reduced) continue;
      // a signal runs along every wire; the focused one runs faster and brighter
      const per = hot ? 1300 : 3200 + (hash(a.t) * 1800);
      const t = ((now + hash(a.t + "w") * per) % per) / per, u = 1 - t;
      const px = u * u * u * x0 + 3 * u * u * t * c1x + 3 * u * t * t * c2x + t * t * t * x1;
      const py = u * u * u * y0 + 3 * u * u * t * c1y + 3 * u * t * t * c2y + t * t * t * y1;
      const s = hot ? 7 : 4;
      ctx.globalAlpha = (hot ? 1 : 0.55) * a.o * Math.sin(Math.PI * t);
      ctx.drawImage(SPR.hot, px - s, py - s, s * 2, s * 2);
      ctx.globalAlpha = 1;
    }
  }

  /* ------------------------------------------------------------ glass name tags */
  function wantedTags(st, picks) {
    const page = G.route.page;
    const want = new Set();
    if (page === "command") { if (st.focus) want.add(st.focus); }   // the setup rows are wired to their neurons, so only the focus needs a label
    else if (page === "sector") { const r = regionForSector(G.route.sector); for (const n of G.nodes) if (n.region === r) want.add(n.ticker); }
    else if (page === "jarvis") { st.picks.slice(0, 6).forEach((p) => want.add(p.ticker)); }
    else if (page === "ticker" && G.route.ticker) want.add(G.route.ticker);
    if (G.hover && page !== "ticker" && page !== "wire") want.add(G.hover.ticker);
    return want;
  }

  function placeTags(st, picks) {
    const want = wantedTags(st, picks);
    const items = [];
    for (const t of want) {
      const n = G.byTicker.get(t);
      if (!n || !n.ok) continue;
      let el = G.tags.get(t);
      if (!el) {
        el = document.createElement("button");
        el.type = "button";
        el.dataset.dive = t;
        el.setAttribute("aria-label", `Open ${t}`);
        G.tagsEl.appendChild(el);
        G.tags.set(t, el);
      }
      const p = picks.get(t);
      const isFocus = t === st.focus && G.route.page === "command";
      const cert = n.certainty == null ? "—" : Math.round(n.certainty * 100) + "%";
      const key = `${t}|${n.dir}|${cert}|${p?.status}|${isFocus}|${!!p}`;
      if (el._key !== key) {
        el._key = key;
        el.className = `ntag ${p ? p.status : "ghost"}${isFocus ? " is-focus" : ""}`;
        const up = n.dir > 0;
        el.innerHTML = `<span class="dir ${up ? "calls" : "puts"}"><svg aria-hidden="true"><use href="#${up ? "i-up" : "i-down"}"/></svg></span><b>${t}</b><span class="c">${cert}</span>`;
        el._w = el.offsetWidth || 70;
      }
      items.push({ t, n, el, p, isFocus, prio: (isFocus ? 10 : 0) + (n === G.hover ? 5 : 0) + (p ? 2 : 0) + n.f });
    }
    items.sort((a, b) => b.prio - a.prio);
    const A = G.area;
    const placed = G.blocked.map((b) => ({ ...b }));
    const hitsAny = (x, y, w) => placed.some((b) => x < b.x + b.w + 4 && x + w + 4 > b.x && y < b.y + (b.h || 26) && y + 26 > b.y);
    const shown = new Set();
    for (const it of items) {
      const { n, el, isFocus, p } = it;
      const right = n.ax >= n.sx - 0.5;
      const bx = clamp(right ? n.ax + 3 : n.ax - 3 - el._w, A.x - 4, A.x + A.w - el._w + 4);
      const by = n.ay - 12;
      const ymin = A.y + 2, ymax = A.y + A.h - 26;
      let x = bx, y = clamp(by, ymin, ymax), ok = !hitsAny(x, y, el._w);
      for (const dy of [26, -26, 52, -52]) {
        if (ok) break;
        const yy = clamp(by + dy, ymin, ymax);
        if (!hitsAny(bx, yy, el._w)) { y = yy; ok = true; }
      }
      let op = 0.3 + 0.7 * n.f;
      if (isFocus) op = Math.max(op, 0.95);
      if (!ok) op = Math.min(op, 0.2);
      placed.push({ x, y, w: el._w });
      n.tx = right ? x : x + el._w; n.ty = y + 12;
      el.style.transform = `translate3d(${Math.round(x)}px, ${Math.round(y)}px, 0)`;
      el.style.opacity = op.toFixed(2);
      el.style.zIndex = String(Math.round(n.f * 50) + (isFocus ? 100 : 0) + (p ? 50 : 0));
      shown.add(it.t);
    }
    for (const [t, el] of G.tags) if (!shown.has(t)) { el.remove(); G.tags.delete(t); const n = G.byTicker.get(t); if (n) n.tx = null; }
  }

  /* ------------------------------------------------------------ pointer: hover, drag to spin, click to dive, wheel to zoom */
  function hitNeuron(x, y) {
    let best = null, bd = Infinity;
    for (const n of G.nodes) {
      if (!n.ok) continue;
      const d = Math.hypot(n.sx - x, n.sy - y) - n.f * 4;
      if (d < bd) { bd = d; best = n; }
    }
    return bd < 14 ? best : null;
  }
  function hitRegion(x, y) {
    let best = -1, bd = 18 * 18;
    for (let i = 0; i < NS; i += 2) {
      if (!OK[i] || SZ[i] < -0.15) continue;
      const d = (SX[i] - x) ** 2 + (SY[i] - y) ** 2;
      if (d < bd) { bd = d; best = RG[i]; }
    }
    return best;
  }
  function showTip(n, x, y) {
    const tip = G.tipEl;
    if (!n) { tip.hidden = true; return; }
    tip.innerHTML = G.opts.tipHtml(n);
    tip.hidden = false;
    tip.style.left = clamp(x + 16, 8, G.w - 200) + "px";
    tip.style.top = clamp(y - 14, 8, G.h - 80) + "px";
  }

  function bindPointer() {
    const cv = G.cv;
    cv.addEventListener("pointerdown", (ev) => {
      G.drag = { x: ev.clientX, y: ev.clientY, moved: 0, t: performance.now() };
      cv.setPointerCapture(ev.pointerId);
    });
    cv.addEventListener("pointermove", (ev) => {
      const x = ev.clientX, y = ev.clientY, page = G.route.page;
      if (G.drag) {
        const dx = x - G.drag.x, dy = y - G.drag.y;
        G.drag.moved += Math.abs(dx) + Math.abs(dy);
        if (G.drag.moved > 4 && page !== "ticker") {
          cv.classList.add("dragging");
          CAM.yaw.set(CAM.yaw.t + dx * 0.0065);
          CAM.pitch.set(clamp(CAM.pitch.t + dy * 0.003, -0.9, 0.25));
          G.tipEl.hidden = true;
        }
        G.drag.x = x; G.drag.y = y;
        G.lastInteract = performance.now();
        return;
      }
      const n = page === "wire" ? null : hitNeuron(x, y);
      G.hover = n;
      G.hoverRegion = !n && page === "command" ? hitRegion(x, y) : -1;
      cv.style.cursor = n || G.hoverRegion >= 0 ? "pointer" : "";
      showTip(n, x, y);
    });
    const end = (ev) => {
      if (!G.drag) return;
      const click = G.drag.moved <= 4;
      cv.classList.remove("dragging");
      G.drag = null;
      G.lastInteract = performance.now();
      if (!click) return;
      const n = G.route.page === "wire" ? null : hitNeuron(ev.clientX, ev.clientY);
      if (n) { G.opts.onNeuron(n.ticker); return; }
      if (G.route.page === "command") {
        const r = hitRegion(ev.clientX, ev.clientY);
        if (r >= 0 && G.regionOf.has(r)) G.opts.onRegion(G.regionOf.get(r));
      }
    };
    cv.addEventListener("pointerup", end);
    cv.addEventListener("pointercancel", end);
    cv.addEventListener("pointerleave", () => { if (!G.drag) { G.hover = null; G.hoverRegion = -1; G.tipEl.hidden = true; } });
    cv.addEventListener("wheel", (ev) => {
      const page = G.route.page;
      if (page === "wire" || page === "jarvis") return;
      ev.preventDefault();
      const now = performance.now();
      G.lastInteract = now;
      if (now < G.wheelLock) return;
      const k = Math.exp(ev.deltaY * 0.0012);
      if (page === "command") {
        CAM.dist.set(clamp(CAM.dist.t * k, 2.4, 6.6));
        if (ev.deltaY < 0 && CAM.dist.t <= 2.5) {
          let r = hitRegion(ev.clientX, ev.clientY);
          if (r < 0 || !G.regionOf.has(r)) r = frontRegion();
          if (r >= 0 && G.regionOf.has(r)) { G.wheelLock = now + 1100; G.opts.onRegion(G.regionOf.get(r)); }
        }
      } else if (page === "sector") {
        CAM.dist.set(clamp(CAM.dist.t * k, 1.5, 3.9));
        if (ev.deltaY > 0 && CAM.dist.t >= 3.85) { G.wheelLock = now + 1100; G.opts.onBack(); }
      } else if (page === "ticker" && ev.deltaY > 30) {
        G.wheelLock = now + 1100; G.opts.onBack();
      }
    }, { passive: false });
  }
  function frontRegion() {
    let best = -1, bz = -Infinity;
    for (const [r] of G.regionOf) {
      if (r < 0) continue;
      const R = REG[r];
      if (!proj(R.ux, R.uy, R.uz)) continue;
      if (T.z > bz) { bz = T.z; best = r; }
    }
    return best;
  }

  /* ------------------------------------------------------------ public */
  const RGB = { triggered: "255,150,130", win: "255,196,110", loss: "200,140,130" };
  function event(ticker, status) {
    if (!RGB[status]) return;
    G.shocks.push({ ticker, rgb: RGB[status], born: performance.now() });
    const n = G.byTicker.get(ticker);
    if (n && !reduced) for (const e of (ADJ.get(n.net) || []).slice(0, 6)) for (let k = 0; k < 3; k++) spawnPulse(e, EA[e] === n.net);
  }
  function mood(m) { G.mood = m; }
  function measure() { G.area = G.opts.areaFor(G.route); G.blocked = G.opts.blocked ? G.opts.blocked(G.route) : []; }
  function look(ticker) {
    if (G.route.page !== "command") return;
    const n = G.byTicker.get(ticker);
    if (!n) return;
    CAM.yaw.set(nearestAngle(-Math.atan2(n.x, n.z), CAM.yaw.v));
    CAM.pitch.set(clamp(-0.22 + n.y * 0.4, -0.7, 0.1));
    G.lastInteract = performance.now() + 6000;
  }

  function layout() {
    G.dpr = Math.min(devicePixelRatio || 1, 2);
    G.w = innerWidth; G.h = innerHeight;
    G.cv.width = Math.round(G.w * G.dpr); G.cv.height = Math.round(G.h * G.dpr);
    for (const el of G.tags.values()) el._key = null;
    view(G.route);
  }

  let last = 0;
  function frame(t) {
    const dt = Math.min(0.05, last ? (t - last) / 1000 : 0.016);
    last = t;
    stepParallax(dt);
    draw(t, dt);
    G.opts.onFrame?.(t, dt, P);
    requestAnimationFrame(frame);
  }

  function init(opts) {
    G.opts = opts;
    G.cv = document.getElementById("brain"); G.ctx = G.cv.getContext("2d");
    G.tagsEl = document.getElementById("tags");
    G.tipEl = document.getElementById("radar-tip");
    for (let i = 0; i < 120; i++) G.dust.push({ x: Math.random(), y: Math.random(), z: 0.2 + Math.random() * 0.8, ph: Math.random() * TAU });
    addEventListener("resize", layout);
    layout();
    // start centred on the first view, then let the camera settle in from further out
    CAM.cx.snap(CAM.cx.t); CAM.cy.snap(CAM.cy.t); CAM.rp.snap(CAM.rp.t);
    bindPointer();
    G.born = performance.now() + 200;
    requestAnimationFrame(frame);
  }

  window.Brain = {
    init, sync, view, event, mood, measure, look, P,
    relayout: layout,
    get busy() { return CAM.dist.busy || CAM.cx.busy || CAM.tx.busy; },
  };
})();
