/* JARVIS voice: "Hey Jarvis, zoom in on JP Morgan".
   The browser's speech recognition listens continuously (Chrome; the Claude browser pane blocks the microphone).
   Nothing is sent to the server until the wake word is heard. Commands move the dashboard right away; questions go
   to Claude in voice mode and come back as one to three spoken sentences. After Jarvis answers, a follow-up within
   a few seconds needs no wake word. Jarvis's own voice is ignored while it is speaking. */
const VOICE = (() => {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  const WAKE = /\b(?:(?:hey|hi|ok|okay|yo)[\s,]+)?(?:jarvis|jervis)\b[\s,.!?]*/i;
  const V = { on: false, state: "off", ids: new Set(), rec: null, awakeUntil: 0, followUntil: 0, speaking: false, text: {}, heard: "" };
  let poll = null, capT = null;

  function cap(you, jarvis, mode) {
    const el = document.getElementById("vcap");
    if (!el) return;
    if (you !== null) el.querySelector(".vc-you").textContent = you;
    if (jarvis !== null) el.querySelector(".vc-jarvis").textContent = jarvis;
    el.dataset.mode = mode || el.dataset.mode;
    el.hidden = false;
    requestAnimationFrame(() => el.classList.add("show"));
    clearTimeout(capT);
    if (mode === "done") capT = setTimeout(() => el.classList.remove("show"), 9000);
  }
  function setState(s) {
    V.state = s;
    const b = document.getElementById("mic-btn");
    if (b) { b.dataset.state = s; b.setAttribute("aria-pressed", String(V.on)); b.title = V.on ? `Voice commands on: say "Hey Jarvis" (${s}) · M` : "Voice commands off · M"; }
    if (typeof setMood === "function" && s !== "off") setMood(s === "thinking" ? "think" : s === "speaking" ? "talk" : "idle");
  }
  function chime(up = true) {
    try {
      const ac = V.ac || (V.ac = new AudioContext()), o = ac.createOscillator(), g = ac.createGain();
      o.frequency.value = up ? 880 : 520; o.type = "sine"; g.gain.value = 0.0001;
      o.connect(g).connect(ac.destination); const t = ac.currentTime;
      g.gain.exponentialRampToValueAtTime(0.06, t + 0.02); g.gain.exponentialRampToValueAtTime(0.0001, t + 0.18);
      o.start(t); o.stop(t + 0.2);
    } catch (e) { /* no audio */ }
  }

  // poll the server while Jarvis is talking so the mic ignores its voice, then open a follow-up window
  function watchSpeech() {
    clearInterval(poll);
    const t0 = Date.now();
    poll = setInterval(async () => {
      let st = {};
      try { st = await fetch("/api/voice/state").then((r) => r.json()); } catch (e) { return; }
      V.speaking = !!st.speaking;
      if (st.speaking) setState("speaking");
      else if (st.thinking) setState("thinking");
      else if (Date.now() - t0 > 900) {
        clearInterval(poll); V.speaking = false;
        V.followUntil = Date.now() + 7000;
        setState("listening");
      }
    }, 250);
  }

  function act(a) {
    if (!a) return;
    if (a.type === "hush") return;
    if (a.type === "page") { go({ page: a.page }); return; }
    const toDeck = () => { if (route.page !== "command") go({ page: "command" }); };
    if (a.type === "world") { toDeck(); if (World.world !== a.world && !World.flying) { World.fly(a.world); renderWorlds(a.world); } return; }
    if (a.type === "fda") {
      toDeck();
      if (World.world !== "fda") { World.fly("fda"); renderWorlds("fda"); setTimeout(() => setFocus(a.ticker), 2600); }
      else setFocus(a.ticker);
      return;
    }
    if (a.type === "ticker") {
      if (a.mode === "dive") dive(a.ticker);
      else { toDeck(); setFocus(a.ticker); }
    }
  }

  async function send(text) {
    text = text.trim();
    if (!text) return;
    V.awakeUntil = 0; V.followUntil = 0;
    setState("thinking");
    cap(text, "…", "thinking");
    let r;
    try {
      r = await fetch("/api/voice/cmd", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text, focus: S.focus || "" }) }).then((x) => x.json());
    } catch (e) { cap(null, "I can't reach the server.", "done"); setState("listening"); return; }
    act(r.action);
    if (r.ask) { V.ids.add(r.ask); V.text[r.ask] = ""; cap(r.heard || text, "…", "thinking"); }
    else cap(r.heard || text, r.say || "Done.", "done");
    watchSpeech();
  }

  // streamed answer text from the server's Jarvis events (hud.js forwards voice ids here)
  function onJarvis(m) {
    if (m.kind === "delta") { V.text[m.id] = (V.text[m.id] || "") + m.text; cap(null, V.text[m.id].replace(/\s+/g, " ").trim(), "talking"); }
    if (m.kind === "status") cap(null, m.text, "thinking");
    if (m.kind === "done") { cap(null, m.text.replace(/\s+/g, " ").trim(), "done"); V.ids.delete(m.id); }
    if (m.kind === "error") { cap(null, m.text, "done"); V.ids.delete(m.id); }
  }

  function onResult(ev) {
    let interim = "", final = "";
    for (let i = ev.resultIndex; i < ev.results.length; i++) {
      const t = ev.results[i][0].transcript;
      if (ev.results[i].isFinal) final += t; else interim += t;
    }
    const said = (final || interim).trim();
    if (!said) return;
    if (V.speaking) {  // only "stop" gets through while Jarvis talks
      if (/\b(stop|quiet|enough|shut up)\b/i.test(said)) { fetch("/api/voice/hush", { method: "POST" }); V.speaking = false; setState("listening"); }
      return;
    }
    const now = Date.now();
    const m = said.match(WAKE);
    if (m && now > V.awakeUntil) { V.awakeUntil = now + 8000; chime(); setState("hearing"); }
    const awake = now < V.awakeUntil || now < V.followUntil;
    if (!awake) return;
    const cmd = m ? said.slice(m.index + m[0].length) : said;
    if (cmd) cap(cmd, "", "hearing");
    if (final) {
      if (cmd.trim().length > 1) send(cmd);
      else if (m) cap("", "Yes?", "hearing");  // just "Hey Jarvis": wait for the command
    }
  }

  function start() {
    if (!SR) { cap("", "Voice needs Chrome or Safari. Open http://localhost:8777 there.", "done"); return false; }
    const r = new SR();
    r.lang = "en-US"; r.continuous = true; r.interimResults = true; r.maxAlternatives = 1;
    r.onresult = onResult;
    r.onerror = (e) => {
      if (e.error === "not-allowed" || e.error === "service-not-allowed") {
        V.on = false; setState("off");
        cap("", "The microphone is blocked here. Open JARVIS in Chrome at localhost:8777 and allow the mic.", "done");
      }
    };
    r.onend = () => { if (V.on) setTimeout(() => { try { r.start(); } catch (e) { /* already running */ } }, 250); };
    try { r.start(); } catch (e) { return false; }
    V.rec = r;
    return true;
  }
  function toggle(force) {
    const want = force === undefined ? !V.on : !!force;
    if (want === V.on) return;
    V.on = want;
    try { localStorage.setItem("jarvis-mic", want ? "1" : "0"); } catch (e) { /* private mode */ }
    if (want) { if (start()) { setState("listening"); chime(); cap("", "Listening. Say “Hey Jarvis”.", "done"); } }
    else { try { V.rec?.abort(); } catch (e) { /* stopped */ } V.rec = null; setState("off"); chime(false); }
  }
  function init() {
    document.body.insertAdjacentHTML("beforeend", `<div class="vcap" id="vcap" hidden aria-live="polite"><div class="vc-you"></div><div class="vc-jarvis"></div></div>`);
    document.getElementById("mic-btn")?.addEventListener("click", () => toggle());
    document.addEventListener("keydown", (ev) => {
      if ((ev.key === "m" || ev.key === "M") && !ev.metaKey && !ev.ctrlKey && !/INPUT|TEXTAREA/.test(document.activeElement?.tagName || "")) toggle();
    });
    setState("off");
    try { if (localStorage.getItem("jarvis-mic") === "1") toggle(true); } catch (e) { /* private mode */ }
  }
  return { init, onJarvis, toggle, send, ids: V.ids, state: () => V.state };
})();
VOICE.init();
