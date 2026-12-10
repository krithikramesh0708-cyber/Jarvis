"use strict";
/* JARVIS hologram: the room behind the glass, mouse parallax, and the 3D scanner core.
   Everything is drawn on two canvases with a hand-rolled perspective projection; no libraries. */

(() => {
  const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const TAU = Math.PI * 2;
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const lerp = (a, b, t) => a + (b - a) * t;
  const easeOut = (t) => 1 - Math.pow(1 - t, 3);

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

  /* ------------------------------------------------------------ parallax: a spring that follows the pointer */
  const P = { tx: 0, ty: 0, x: 0, y: 0, vx: 0, vy: 0 };
  addEventListener("pointermove", (e) => {
    P.tx = (e.clientX / innerWidth) * 2 - 1;
    P.ty = (e.clientY / innerHeight) * 2 - 1;
  }, { passive: true });
  document.documentElement.addEventListener("pointerleave", () => { P.tx = 0; P.ty = 0; });

  function stepParallax(dt) {
    if (reduced) return;
    const ax = (P.tx - P.x) * 34 - P.vx * 10.5;
    const ay = (P.ty - P.y) * 34 - P.vy * 10.5;
    P.vx += ax * dt; P.vy += ay * dt;
    P.x += P.vx * dt; P.y += P.vy * dt;
  }

  let gridEl, topEl, lastGrid = "";
  function applyParallax() {
    if (!gridEl) return;
    const wide = innerWidth > 1080 && !reduced;
    const g = wide ? `rotateX(${(-P.y * 1.3).toFixed(3)}deg) rotateY(${(P.x * 1.9).toFixed(3)}deg)` : "";
    if (g !== lastGrid) { gridEl.style.transform = g; lastGrid = g; }
    topEl.style.translate = wide ? `${(-P.x * 5).toFixed(2)}px ${(-P.y * 3).toFixed(2)}px` : "";
  }

  /* ------------------------------------------------------------ the room: a red bloom behind the core, drifting dust */
  const SP = { cv: null, ctx: null, w: 0, h: 0, dpr: 1, neb: null, pad: 90, dust: [] };

  function layoutSpace() {
    const { cv } = SP;
    SP.dpr = Math.min(devicePixelRatio || 1, 1.5);
    SP.w = innerWidth; SP.h = innerHeight;
    cv.width = Math.round(SP.w * SP.dpr); cv.height = Math.round(SP.h * SP.dpr);
    const pad = SP.pad, nw = SP.w + pad * 2, nh = SP.h + pad * 2;
    const n = document.createElement("canvas");
    n.width = Math.round(nw / 2); n.height = Math.round(nh / 2);
    const g = n.getContext("2d");
    g.scale(0.5, 0.5);
    const core = document.getElementById("core").getBoundingClientRect();
    const cx = core.left + core.width / 2 + pad, cy = core.top + core.height * 0.46 + pad;
    let gr = g.createRadialGradient(cx, cy, 0, cx, cy, Math.max(nw, nh) * 0.62);
    gr.addColorStop(0, "rgba(130,16,11,0.62)");
    gr.addColorStop(0.28, "rgba(70,9,7,0.42)");
    gr.addColorStop(0.62, "rgba(22,3,3,0.3)");
    gr.addColorStop(1, "rgba(0,0,0,0)");
    g.fillStyle = gr; g.fillRect(0, 0, nw, nh);
    gr = g.createRadialGradient(pad + 120, pad - 40, 0, pad + 120, pad - 40, 700);
    gr.addColorStop(0, "rgba(255,70,48,0.07)"); gr.addColorStop(1, "rgba(255,70,48,0)");
    g.fillStyle = gr; g.fillRect(0, 0, nw, nh);
    gr = g.createLinearGradient(0, pad + SP.h * 0.65, 0, nh);
    gr.addColorStop(0, "rgba(3,1,2,0)"); gr.addColorStop(1, "rgba(3,1,2,0.85)");
    g.fillStyle = gr; g.fillRect(0, 0, nw, nh);
    SP.neb = n;
    if (!SP.dust.length) {
      for (let i = 0; i < 120; i++) SP.dust.push({ x: Math.random(), y: Math.random(), z: 0.2 + Math.random() * 0.8, ph: Math.random() * TAU });
    }
  }

  function drawSpace(t, dt) {
    const { ctx, w, h, dpr, pad } = SP;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.globalCompositeOperation = "source-over";
    ctx.globalAlpha = 1;
    ctx.fillStyle = "#030102";
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(SP.neb, -pad - P.x * 16, -pad - P.y * 11, w + pad * 2, h + pad * 2);
    ctx.globalCompositeOperation = "lighter";
    for (const d of SP.dust) {
      if (!reduced) {
        d.y -= dt * 0.0065 * d.z;
        d.x += Math.sin(t * 0.0003 + d.ph) * dt * 0.0012;
        if (d.y < -0.02) { d.y = 1.02; d.x = Math.random(); }
      }
      const x = d.x * w - P.x * 52 * d.z, y = d.y * h - P.y * 34 * d.z;
      const s = 1.2 + 3.6 * d.z * d.z;
      ctx.globalAlpha = (0.08 + 0.34 * d.z) * (0.65 + 0.35 * Math.sin(t * 0.0011 + d.ph));
      ctx.drawImage(SPR.red, x - s, y - s, s * 2, s * 2);
    }
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = "source-over";
  }

  /* ------------------------------------------------------------ the scanner core */
  const N = 1300;
  const G = {
    cv: null, ctx: null, w: 0, h: 0, dpr: 1, cx: 0, cy: 0, R: 100, F: 500, ox: 0, oy: 0, coreW: 0, coreH: 0,
    base: new Float32Array(N * 3), start: new Float32Array(N * 3), delay: new Float32Array(N), born: 0,
    yaw: 0.5, yawVel: 0.075, pitchUser: 0, drag: null, lastInteract: -1e9, yawTarget: null, holdUntil: 0,
    nodes: [], byTicker: new Map(), hover: null, shocks: [], tags: new Map(),
    tagsEl: null, tipEl: null, coreEl: null, opts: null, blocked: [],
    cyaw: 1, syaw: 0, cpit: 1, spit: 0,
  };
  const T = { x: 0, y: 0, z: 0, sx: 0, sy: 0, s: 1 };

  for (let i = 0; i < N; i++) {
    const y = 1 - ((i + 0.5) * 2) / N;
    const r = Math.sqrt(1 - y * y);
    const th = i * 2.399963229728653;
    G.base[i * 3] = Math.cos(th) * r;
    G.base[i * 3 + 1] = y;
    G.base[i * 3 + 2] = Math.sin(th) * r;
    const u = Math.random() * 2 - 1, a = Math.random() * TAU, rr = Math.sqrt(1 - u * u), d = 2.2 + Math.random() * 2;
    G.start[i * 3] = Math.cos(a) * rr * d;
    G.start[i * 3 + 1] = u * d;
    G.start[i * 3 + 2] = Math.sin(a) * rr * d;
    G.delay[i] = Math.random() * 650;
  }

  function setCam(yaw, pitch) {
    G.cyaw = Math.cos(yaw); G.syaw = Math.sin(yaw);
    G.cpit = Math.cos(pitch); G.spit = Math.sin(pitch);
  }
  function proj(x, y, z) {
    const x1 = x * G.cyaw + z * G.syaw, z1 = -x * G.syaw + z * G.cyaw;
    const y2 = y * G.cpit - z1 * G.spit, z2 = y * G.spit + z1 * G.cpit;
    const s = G.F / (G.F - z2);
    T.x = x1; T.y = y2; T.z = z2; T.s = s;
    T.sx = G.cx + x1 * s; T.sy = G.cy + y2 * s;
    return T;
  }

  function layoutCore() {
    const { cv } = G;
    const r = cv.getBoundingClientRect(), c = G.coreEl.getBoundingClientRect();
    G.dpr = Math.min(devicePixelRatio || 1, 2);
    G.w = cv.clientWidth; G.h = cv.clientHeight;
    cv.width = Math.round(G.w * G.dpr); cv.height = Math.round(G.h * G.dpr);
    G.ox = c.left - r.left; G.oy = c.top - r.top;
    G.coreW = c.width; G.coreH = c.height;
    G.cx = G.w / 2;
    G.cy = G.h * 0.45;
    G.R = Math.max(54, Math.min(G.w * 0.19, G.h * 0.205));
    G.F = G.R * 5.2;
  }

  /* nodes: one per candidate, parked over its sector's longitude, higher score floats higher */
  const LATS = [0.34, 0.86, -0.12, 0.6, 0.1, 1.04, -0.36, 0.46, 0.76, -0.02, 0.22, -0.24, 0.94, 0.52];
  function hash(s) { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return (h >>> 0) / 4294967295; }

  function sync() {
    const st = G.opts.getState();
    const sectors = st.sectors?.length ? st.sectors : ["INDEX"];
    const span = TAU / sectors.length;
    const n = st.radar.length;
    const by = {};
    for (const c of st.radar) (by[c.sector] ||= []).push(c);
    const now = performance.now();
    const next = [];
    const map = new Map();
    sectors.forEach((sec, i) => {
      const list = (by[sec] || []).sort((a, b) => a.rank - b.rank);
      list.forEach((c, k) => {
        const old = G.byTicker.get(c.ticker);
        const lon = i * span + span / 2 + (((k % 3) - 1) * 0.3 + (hash(c.ticker) - 0.5) * 0.18) * span;
        const lat = LATS[(c.rank - 1) % LATS.length] + (hash(c.ticker + "y") - 0.5) * 0.14;
        const rn = n > 1 ? (c.rank - 1) / (n - 1) : 0;
        const alt = 1.1 + 0.4 * Math.pow(1 - rn, 1.35);
        const node = {
          ...c, lon, lat, alt,
          ux: Math.cos(lat) * Math.sin(lon), uy: -Math.sin(lat), uz: Math.cos(lat) * Math.cos(lon),
          born: old ? old.born : now + k * 40 + i * 25,
          sx: 0, sy: 0, z: 0, s: 1, ax: 0, ay: 0,
        };
        next.push(node); map.set(c.ticker, node);
      });
    });
    G.nodes = next; G.byTicker = map;
  }

  function nodeStyle(n, pick, st) {
    if (!pick) return { spr: n.dir > 0 ? SPR.hot : SPR.red, size: 7, a: 0.55, line: "255,90,70", la: 0.22 };
    if (st === "win") return { spr: SPR.gold, size: 15, a: 1, line: "255,190,100", la: 0.7 };
    if (st === "loss") return { spr: SPR.dim, size: 10, a: 0.8, line: "180,120,110", la: 0.25 };
    if (st === "no_trigger") return { spr: SPR.dim, size: 9, a: 0.55, line: "160,80,70", la: 0.2 };
    if (st === "triggered") return { spr: SPR.hot, size: 16, a: 1, line: "255,150,130", la: 0.8 };
    return { spr: SPR.hot, size: 13, a: 0.95, line: "255,110,90", la: 0.55 };
  }

  function drawCore(t, dt) {
    const { ctx, w, h, dpr, R } = G;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.globalCompositeOperation = "source-over";
    ctx.globalAlpha = 1;
    ctx.clearRect(0, 0, w, h);

    // camera: idle spin, drag inertia, or a spring toward the focused contact
    if (!reduced && !G.drag) {
      if (G.yawTarget != null) {
        const d = G.yawTarget - G.yaw;
        G.yawVel += (d * 26 - G.yawVel * 9.5) * dt;
        G.yaw += G.yawVel * dt;
        if (Math.abs(d) < 0.002 && Math.abs(G.yawVel) < 0.01) { G.yawTarget = null; G.yawVel = 0; }
      } else {
        const idle = t - G.lastInteract > 2600 && t > G.holdUntil;
        G.yawVel += ((idle ? 0.075 : 0) - G.yawVel) * (1 - Math.exp(-dt * 1.7));
        G.yaw += G.yawVel * dt;
      }
    }
    const camYaw = P.x * 0.26, camPitch = -0.36 + G.pitchUser + P.y * 0.09;
    const objYaw = G.yaw + camYaw;
    const life = reduced ? 1e9 : t - G.born;

    ctx.globalCompositeOperation = "lighter";

    /* floor: a holo-table grid and the projector pad, fixed to the room */
    const fy = R * 1.66;
    setCam(camYaw + 0.785, camPitch);
    const ext = R * 3.1, step = R * 0.388;
    ctx.lineWidth = 1;
    const seg = (x0, z0, x1, z1) => {
      let px0 = 0, py0 = 0;
      for (let k = 0; k <= 9; k++) {
        const x = lerp(x0, x1, k / 9), z = lerp(z0, z1, k / 9);
        proj(x, fy, z);
        if (k) {
          const d = Math.hypot(x, z) / ext;
          const a = 0.2 * Math.pow(Math.max(0, 1 - d), 1.6);
          if (a > 0.004) {
            ctx.strokeStyle = `rgba(255,70,52,${a.toFixed(3)})`;
            ctx.beginPath(); ctx.moveTo(px0, py0); ctx.lineTo(T.sx, T.sy); ctx.stroke();
          }
        }
        px0 = T.sx; py0 = T.sy;
      }
    };
    for (let i = -8; i <= 8; i++) { seg(-ext, i * step, ext, i * step); seg(i * step, -ext, i * step, ext); }

    setCam(objYaw * -0.35 + camYaw, camPitch);
    const pc = proj(0, fy, 0); const pcx = pc.sx, pcy = pc.sy;
    const rxp = proj(R * 1.2, fy, 0).sx - pcx;
    const ryp = Math.abs(proj(0, fy, R * 1.2).sy - pcy) || 1;
    const rx = Math.max(Math.abs(rxp), R * 0.9);
    ctx.save();
    ctx.translate(pcx, pcy); ctx.scale(1, ryp / rx);
    let gr = ctx.createRadialGradient(0, 0, 0, 0, 0, rx * 1.15);
    gr.addColorStop(0, "rgba(255,90,70,0.34)"); gr.addColorStop(0.5, "rgba(255,50,35,0.12)"); gr.addColorStop(1, "rgba(255,40,30,0)");
    ctx.fillStyle = gr; ctx.beginPath(); ctx.arc(0, 0, rx * 1.15, 0, TAU); ctx.fill();
    ctx.restore();
    for (const [rad, a] of [[1.2, 0.55], [0.94, 0.32], [0.66, 0.42], [0.36, 0.3]]) {
      ctx.strokeStyle = `rgba(255,96,78,${a})`;
      ctx.lineWidth = rad === 1.2 ? 1.3 : 1;
      ctx.beginPath();
      for (let k = 0; k <= 72; k++) {
        const an = (k / 72) * TAU;
        proj(Math.cos(an) * R * rad, fy, Math.sin(an) * R * rad);
        k ? ctx.lineTo(T.sx, T.sy) : ctx.moveTo(T.sx, T.sy);
      }
      ctx.stroke();
    }
    ctx.strokeStyle = "rgba(255,120,100,0.5)";
    for (let k = 0; k < 48; k++) {
      const an = (k / 48) * TAU, l = k % 4 === 0 ? 1.34 : 1.26;
      proj(Math.cos(an) * R * 1.2, fy, Math.sin(an) * R * 1.2); const x0 = T.sx, y0 = T.sy;
      proj(Math.cos(an) * R * l, fy, Math.sin(an) * R * l);
      ctx.beginPath(); ctx.moveTo(x0, y0); ctx.lineTo(T.sx, T.sy); ctx.stroke();
    }

    /* the projector beam: a narrow cone from the pad to the globe's south pole */
    const sp = G.cy + R * 0.96;
    gr = ctx.createLinearGradient(0, pcy, 0, sp);
    gr.addColorStop(0, "rgba(255,80,60,0.12)"); gr.addColorStop(1, "rgba(255,80,60,0.015)");
    ctx.fillStyle = gr;
    ctx.beginPath();
    ctx.moveTo(pcx - rx * 0.62, pcy); ctx.lineTo(pcx + rx * 0.62, pcy);
    ctx.lineTo(G.cx + R * 0.22, sp); ctx.lineTo(G.cx - R * 0.22, sp);
    ctx.closePath(); ctx.fill();

    /* the volumetric glow inside the globe */
    gr = ctx.createRadialGradient(G.cx, G.cy, 0, G.cx, G.cy, R * 2.1);
    gr.addColorStop(0, "rgba(255,70,50,0.26)"); gr.addColorStop(0.35, "rgba(255,40,30,0.1)"); gr.addColorStop(1, "rgba(255,30,20,0)");
    ctx.fillStyle = gr; ctx.fillRect(G.cx - R * 2.2, G.cy - R * 2.2, R * 4.4, R * 4.4);

    /* rim light: the silhouette, brighter on the upper left */
    const rimR = (R * G.F) / Math.sqrt(G.F * G.F - R * R);
    ctx.lineWidth = 1.2;
    ctx.strokeStyle = "rgba(255,90,70,0.2)";
    ctx.beginPath(); ctx.arc(G.cx, G.cy, rimR, 0, TAU); ctx.stroke();
    ctx.lineWidth = 2;
    ctx.strokeStyle = "rgba(255,190,170,0.28)";
    ctx.beginPath(); ctx.arc(G.cx, G.cy, rimR, Math.PI * 1.05, Math.PI * 1.55); ctx.stroke();
    gr = ctx.createRadialGradient(G.cx - R * 0.42, G.cy - R * 0.5, 0, G.cx - R * 0.42, G.cy - R * 0.5, R * 0.9);
    gr.addColorStop(0, "rgba(255,150,130,0.1)"); gr.addColorStop(1, "rgba(255,120,100,0)");
    ctx.fillStyle = gr; ctx.beginPath(); ctx.arc(G.cx, G.cy, rimR, 0, TAU); ctx.fill();

    /* the sector ring, spinning with the globe */
    setCam(objYaw, camPitch);
    const st = G.opts.getState();
    const sectors = st.sectors?.length ? st.sectors : [];
    const span = TAU / Math.max(sectors.length, 1);
    const ringR = R * 1.3;
    ctx.lineWidth = 1;
    for (let k = 0; k < 120; k++) {
      const a0 = (k / 120) * TAU, a1 = ((k + 1) / 120) * TAU;
      proj(Math.sin(a0) * ringR, 0, Math.cos(a0) * ringR); const x0 = T.sx, y0 = T.sy, z0 = T.z;
      proj(Math.sin(a1) * ringR, 0, Math.cos(a1) * ringR);
      const f = ((z0 + T.z) / 2 / ringR + 1) / 2;
      ctx.strokeStyle = `rgba(255,96,78,${(0.05 + 0.4 * f * f).toFixed(3)})`;
      ctx.beginPath(); ctx.moveTo(x0, y0); ctx.lineTo(T.sx, T.sy); ctx.stroke();
    }
    const hasPick = new Set(st.picks.map((p) => p.sector));
    ctx.font = "9px Michroma, Geist, sans-serif";
    ctx.textAlign = "center"; ctx.textBaseline = "middle";
    sectors.forEach((sec, i) => {
      const b = i * span;
      proj(Math.sin(b) * ringR, 0, Math.cos(b) * ringR); const x0 = T.sx, y0 = T.sy;
      proj(Math.sin(b) * ringR * 1.08, 0, Math.cos(b) * ringR * 1.08);
      const fb = (T.z / ringR + 1) / 2;
      ctx.strokeStyle = `rgba(255,120,100,${(0.1 + 0.55 * fb * fb).toFixed(3)})`;
      ctx.beginPath(); ctx.moveTo(x0, y0); ctx.lineTo(T.sx, T.sy); ctx.stroke();
      const m = b + span / 2;
      proj(Math.sin(m) * ringR * 1.17, 0, Math.cos(m) * ringR * 1.17);
      const f = (T.z / (ringR * 1.17) + 1) / 2;
      if (f < 0.42) return;
      const a = ((f - 0.42) / 0.58) * (hasPick.has(sec) ? 0.95 : 0.6);
      ctx.fillStyle = hasPick.has(sec) ? `rgba(255,236,230,${a.toFixed(3)})` : `rgba(227,173,164,${a.toFixed(3)})`;
      ctx.fillText(sec, T.sx, T.sy);
    });

    /* a tilted orbit with three satellites */
    const orbitYaw = (reduced ? 0.4 : t * 0.00016) + camYaw;
    setCam(orbitYaw, camPitch);
    const tilt = 0.42, oR = R * 1.52, ct = Math.cos(tilt), stl = Math.sin(tilt);
    const op = (an) => { const x = Math.cos(an) * oR, z0 = Math.sin(an) * oR; return proj(x, -z0 * stl, z0 * ct); };
    for (let k = 0; k < 90; k++) {
      if (k % 3 === 2) continue;
      op((k / 90) * TAU); const x0 = T.sx, y0 = T.sy, z0 = T.z;
      op(((k + 1) / 90) * TAU);
      const f = ((z0 + T.z) / 2 / oR + 1) / 2;
      ctx.strokeStyle = `rgba(255,184,77,${(0.03 + 0.22 * f * f).toFixed(3)})`;
      ctx.beginPath(); ctx.moveTo(x0, y0); ctx.lineTo(T.sx, T.sy); ctx.stroke();
    }
    for (let k = 0; k < 3; k++) {
      op((reduced ? 0 : t * 0.0005) * (1 + k * 0.2) + (k * TAU) / 3);
      const f = (T.z / oR + 1) / 2, s = 6 + 5 * f;
      ctx.globalAlpha = 0.35 + 0.65 * f;
      ctx.drawImage(SPR.gold, T.sx - s, T.sy - s, s * 2, s * 2);
    }
    ctx.globalAlpha = 1;

    /* the globe: a fibonacci shell of light, assembling on first load, a scan band sweeping it */
    setCam(objYaw, camPitch);
    const scan = reduced ? 0.25 : Math.sin(t * 0.00055) * 1.04;
    const B = G.base, S0 = G.start;
    for (let i = 0; i < N; i++) {
      let x = B[i * 3], y = B[i * 3 + 1], z = B[i * 3 + 2];
      const uy = y;
      const k = (life - G.delay[i]) / 1500;
      if (k < 1) {
        const e = easeOut(clamp(k, 0, 1));
        x = lerp(S0[i * 3], x, e); y = lerp(S0[i * 3 + 1], y, e); z = lerp(S0[i * 3 + 2], z, e);
      }
      proj(x * R, y * R, z * R);
      const nz = T.z / R;
      const f = (clamp(nz, -1, 1) + 1) / 2;
      const rim = 1 - Math.abs(nz);
      const band = Math.exp(-((uy - scan) * (uy - scan)) / 0.0035);
      let a = 0.05 + 0.62 * f * f + (nz > 0 ? 0.22 * rim : 0.05 * rim) + 0.55 * band * (0.35 + f);
      if (k < 1) a *= clamp(k * 1.5 + 0.3, 0, 1);
      const sz = (1.5 + 1.5 * f + band * 1.4) * T.s;
      ctx.globalAlpha = Math.min(1, a);
      ctx.drawImage(band > 0.35 ? SPR.hot : SPR.red, T.sx - sz, T.sy - sz, sz * 2, sz * 2);
    }
    ctx.globalAlpha = 1;

    /* contacts, filaments, focus reticle */
    const picks = new Map(st.picks.map((p) => [p.ticker, p]));
    const now = performance.now();
    for (const n of G.nodes) {
      const grow = reduced ? 1 : easeOut(clamp((now - n.born) / 700, 0, 1));
      const alt = lerp(1.0, n.alt, grow);
      proj(n.ux * R, n.uy * R, n.uz * R); const bx = T.sx, by = T.sy;
      proj(n.ux * R * alt, n.uy * R * alt, n.uz * R * alt);
      n.sx = T.sx; n.sy = T.sy; n.s = T.s; n.z = clamp(T.z / (R * alt), -1, 1);
      const f = (n.z + 1) / 2;
      const p = picks.get(n.ticker);
      const stl2 = nodeStyle(n, p, p?.status);
      const vis = 0.18 + 0.82 * f;
      ctx.strokeStyle = `rgba(${stl2.line},${(stl2.la * vis * grow).toFixed(3)})`;
      ctx.lineWidth = p ? 1.25 : 0.8;
      ctx.beginPath(); ctx.moveTo(bx, by); ctx.lineTo(n.sx, n.sy); ctx.stroke();
      const sz = stl2.size * (0.75 + 0.35 * f) * T.s;
      ctx.globalAlpha = stl2.a * vis * grow;
      ctx.drawImage(stl2.spr, n.sx - sz, n.sy - sz, sz * 2, sz * 2);
      if (p) { ctx.globalAlpha = 0.5 * vis * grow; ctx.drawImage(SPR.red, bx - 4, by - 4, 8, 8); }
      ctx.globalAlpha = 1;
      if (p?.status === "triggered" && !reduced) {
        const ph = (now % 1600) / 1600;
        ctx.strokeStyle = `rgba(255,140,120,${(0.6 * (1 - ph) * vis).toFixed(3)})`;
        ctx.lineWidth = 1.2;
        ctx.beginPath(); ctx.arc(n.sx, n.sy, 6 + ph * 18, 0, TAU); ctx.stroke();
      }
      // where the tag hangs: pushed outward from the core's centre
      const dx = n.sx - G.cx, dy = n.sy - G.cy, len = Math.hypot(dx, dy) || 1;
      n.ax = n.sx + (dx / len) * 15; n.ay = n.sy + (dy / len) * 9;
      if ((p || n.ticker === st.focus || n === G.hover) && n.tx != null) {
        ctx.strokeStyle = `rgba(255,170,150,${(0.5 * vis).toFixed(3)})`;
        ctx.lineWidth = 1;
        ctx.beginPath(); ctx.moveTo(n.sx, n.sy); ctx.lineTo(n.ax, n.ay); ctx.lineTo(n.tx, n.ty); ctx.stroke();
      }
    }

    const fn = G.byTicker.get(st.focus);
    if (fn) {
      const f = (fn.z + 1) / 2;
      // stem down to the floor, so the contact reads as floating in space
      proj(fn.ux * R * fn.alt, fy, fn.uz * R * fn.alt);
      ctx.setLineDash([2, 4]);
      ctx.strokeStyle = `rgba(255,236,230,${(0.18 + 0.3 * f).toFixed(3)})`;
      ctx.beginPath(); ctx.moveTo(fn.sx, fn.sy); ctx.lineTo(T.sx, T.sy); ctx.stroke();
      ctx.setLineDash([]);
      ctx.globalAlpha = 0.6; ctx.drawImage(SPR.hot, T.sx - 6, T.sy - 6, 12, 12); ctx.globalAlpha = 1;
      const rot = reduced ? 0 : now * 0.0012;
      ctx.strokeStyle = `rgba(255,247,243,${(0.55 + 0.45 * f).toFixed(3)})`;
      ctx.lineWidth = 1.4;
      for (let k = 0; k < 4; k++) {
        const a0 = rot + (k * TAU) / 4;
        ctx.beginPath(); ctx.arc(fn.sx, fn.sy, 15, a0, a0 + 0.8); ctx.stroke();
      }
    }

    /* event shockwaves: trigger, target, stop */
    G.shocks = G.shocks.filter((s) => now - s.born < 1500);
    for (const s of G.shocks) {
      const n = G.byTicker.get(s.ticker);
      if (!n) continue;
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

  /* glass name tags for the picks, the focus and whatever the pointer is over */
  function placeTags(st, picks) {
    const want = new Set(picks.keys());
    if (st.focus) want.add(st.focus);
    if (G.hover) want.add(G.hover.ticker);
    const items = [];
    for (const t of want) {
      const n = G.byTicker.get(t);
      if (!n) continue;
      let el = G.tags.get(t);
      if (!el) {
        el = document.createElement("button");
        el.type = "button";
        el.dataset.t = t;
        el.setAttribute("aria-label", `Focus ${t}`);
        G.tagsEl.appendChild(el);
        G.tags.set(t, el);
      }
      const p = picks.get(t);
      const isFocus = t === st.focus;
      const cert = n.certainty == null ? "—" : Math.round(n.certainty * 100) + "%";
      const key = `${t}|${n.dir}|${cert}|${p?.status}|${isFocus}|${!!p}`;
      if (el._key !== key) {
        el._key = key;
        el.className = `ntag ${p ? p.status : "ghost"}${isFocus ? " is-focus" : ""}`;
        const up = n.dir > 0;
        el.innerHTML = `<span class="dir ${up ? "calls" : "puts"}"><svg aria-hidden="true"><use href="#${up ? "i-up" : "i-down"}"/></svg></span><b>${t}</b><span class="c">${cert}</span>`;
        el._w = el.offsetWidth;
      }
      const prio = (isFocus ? 10 : 0) + (n === G.hover ? 5 : 0) + (n.z + 1);
      items.push({ t, n, el, p, isFocus, prio });
    }
    items.sort((a, b) => b.prio - a.prio);
    const placed = G.blocked.map((b) => ({ ...b }));
    const hitsAny = (x, y, w) => placed.some((b) => x < b.x + b.w + 4 && x + w + 4 > b.x && y < b.y + (b.h || 26) && y + 26 > b.y);
    for (const it of items) {
      const { n, el, isFocus, p } = it;
      const f = (n.z + 1) / 2;
      const dxc = n.sx - G.cx, dyc = n.sy - G.cy;
      const occluded = n.z < 0 && Math.hypot(dxc, dyc) < G.R * n.s * 0.98;
      let op = occluded ? 0.16 : 0.3 + 0.7 * f;
      if (isFocus) op = Math.max(op, 0.95);
      const right = n.ax >= n.sx - 0.5;
      const bx = clamp((right ? n.ax + 3 : n.ax - 3 - el._w) - G.ox, -6, G.coreW - el._w + 6);
      const by = n.ay - 12 - G.oy;
      let x = bx, y = clamp(by, 28, G.coreH - 30), ok = !hitsAny(x, y, el._w);
      for (const dy of [26, -26, 52, -52]) {
        if (ok) break;
        const yy = clamp(by + dy, 28, G.coreH - 30);
        if (!hitsAny(bx, yy, el._w)) { y = yy; ok = true; }
      }
      if (!ok) op = Math.min(op, 0.22);
      placed.push({ x, y, w: el._w });
      n.tx = x + G.ox + (right ? 0 : el._w); n.ty = y + 12 + G.oy;
      el.style.transform = `translate3d(${Math.round(x)}px, ${Math.round(y)}px, 0)`;
      el.style.opacity = op.toFixed(2);
      el.style.zIndex = String(Math.round(f * 50) + (isFocus ? 100 : 0) + (p ? 50 : 0));
    }
    for (const [t, el] of G.tags) if (!want.has(t) || !G.byTicker.has(t)) { el.remove(); G.tags.delete(t); }
  }

  /* ------------------------------------------------------------ pointer on the core: hover, drag to spin, click to focus */
  function local(ev) {
    const r = G.cv.getBoundingClientRect();
    return { x: ((ev.clientX - r.left) / r.width) * G.w, y: ((ev.clientY - r.top) / r.height) * G.h };
  }
  function hit(x, y) {
    let best = null, bd = Infinity;
    for (const n of G.nodes) {
      const d = Math.hypot(n.sx - x, n.sy - y) - (n.z + 1) * 3;
      if (d < bd) { bd = d; best = n; }
    }
    return bd < 14 ? best : null;
  }
  function showTip(n, x, y) {
    const tip = G.tipEl;
    if (!n) { tip.hidden = true; return; }
    tip.innerHTML = G.opts.tipHtml(n);
    tip.hidden = false;
    const lx = clamp(x - G.ox + 16, 4, G.coreW - 190), ly = clamp(y - G.oy - 14, 4, G.coreH - 70);
    tip.style.left = lx + "px"; tip.style.top = ly + "px";
  }

  function bindPointer() {
    const cv = G.cv;
    cv.addEventListener("pointerdown", (ev) => {
      const { x, y } = local(ev);
      G.drag = { x0: x, y0: y, x, y, moved: 0, t: performance.now() };
      G.yawTarget = null;
      cv.setPointerCapture(ev.pointerId);
    });
    cv.addEventListener("pointermove", (ev) => {
      const { x, y } = local(ev);
      if (G.drag) {
        const dx = x - G.drag.x, dy = y - G.drag.y, now = performance.now();
        const dtm = Math.max(1, now - G.drag.t) / 1000;
        G.drag.moved += Math.abs(dx) + Math.abs(dy);
        if (G.drag.moved > 4) {
          cv.classList.add("dragging");
          G.yaw += dx * 0.0065;
          G.yawVel = (dx * 0.0065) / dtm;
          G.pitchUser = clamp(G.pitchUser + dy * 0.003, -0.32, 0.22);
          G.tipEl.hidden = true;
        }
        G.drag.x = x; G.drag.y = y; G.drag.t = now;
        G.lastInteract = now;
        return;
      }
      const n = hit(x, y);
      G.hover = n;
      cv.style.cursor = n ? "pointer" : "";
      showTip(n, x, y);
    });
    const end = (ev) => {
      if (!G.drag) return;
      const wasClick = G.drag.moved <= 4;
      cv.classList.remove("dragging");
      G.drag = null;
      G.lastInteract = performance.now();
      G.yawVel = clamp(G.yawVel, -3, 3);
      if (wasClick) {
        const { x, y } = local(ev);
        const n = hit(x, y);
        if (n) G.opts.onFocus(n.ticker);
      }
    };
    cv.addEventListener("pointerup", end);
    cv.addEventListener("pointercancel", end);
    cv.addEventListener("pointerleave", () => { if (!G.drag) { G.hover = null; G.tipEl.hidden = true; } });
  }

  function measureOverlays() {
    const c = G.coreEl.getBoundingClientRect();
    G.blocked = [];
    for (const sel of [".core-tl", ".core-tr", ".core-bl", ".core-br"]) {
      const el = G.coreEl.querySelector(sel);
      if (!el || !el.textContent.trim()) continue;
      const r = el.getBoundingClientRect();
      G.blocked.push({ x: r.left - c.left, y: r.top - c.top, w: r.width, h: r.height });
    }
  }

  /* ------------------------------------------------------------ public */
  function focusTo(ticker) {
    const n = G.byTicker.get(ticker);
    if (!n || reduced) return;
    let target = -n.lon;
    target += Math.round((G.yaw - target) / TAU) * TAU;
    G.yawTarget = target;
    G.holdUntil = performance.now() + 9000;
  }

  const RGB = { triggered: "255,150,130", win: "255,196,110", loss: "200,140,130" };
  function event(ticker, status) {
    if (!RGB[status]) return;
    G.shocks.push({ ticker, rgb: RGB[status], born: performance.now() });
  }

  let last = 0;
  function frame(t) {
    const dt = Math.min(0.05, last ? (t - last) / 1000 : 0.016);
    last = t;
    stepParallax(dt);
    applyParallax();
    drawSpace(t, dt);
    drawCore(t, dt);
    requestAnimationFrame(frame);
  }

  function init(opts) {
    G.opts = opts;
    G.cv = document.getElementById("radar"); G.ctx = G.cv.getContext("2d");
    G.tagsEl = document.getElementById("tags");
    G.tipEl = document.getElementById("radar-tip");
    G.coreEl = document.getElementById("core");
    SP.cv = document.getElementById("space"); SP.ctx = SP.cv.getContext("2d");
    gridEl = document.getElementById("grid"); topEl = document.getElementById("top");
    const relayout = () => { layoutCore(); layoutSpace(); measureOverlays(); for (const el of G.tags.values()) el._key = null; };
    new ResizeObserver(relayout).observe(G.coreEl);
    addEventListener("resize", relayout);
    relayout();
    bindPointer();
    G.born = performance.now() + 250;
    requestAnimationFrame(frame);
  }

  window.Holo = { init, sync, focusTo, event, measureOverlays, relayout: () => { layoutCore(); layoutSpace(); measureOverlays(); } };
})();
