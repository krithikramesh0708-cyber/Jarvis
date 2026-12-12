/* JARVIS voice: "Hey Jarvis, zoom in on JP Morgan".
   The browser's speech recognition listens continuously (Chrome; the Claude browser pane blocks the microphone).
   Nothing is sent to the server until the wake word is heard. Commands move the dashboard right away; questions go
   to Claude in voice mode and come back as one to three spoken sentences.
   Conversation: "Hey Jarvis" opens it, and it stays open while you keep talking (closes after CONVO_MS of quiet, or
   on "thanks" / "that's all"), so follow-ups need no wake word. Talking over Jarvis cuts it off: speech that doesn't
   match what Jarvis is saying counts as you (its own voice through the speakers is recognised and ignored). */
const VOICE = (() => {
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  const WAKE = /\b(?:(?:hey|hi|ok|okay|yo)[\s,]+)?(?:jarvis|jervis)\b[\s,.!?]*/i;
  const CONVO_MS = 25000, ECHO_GRACE = 2500;
  const END = /^(?:ok(?:ay)?[\s,]+)?(?:thanks|thank you|that's all|that is all|that's it|never ?mind|goodbye|bye|we're done|i'm done|stop listening)(?: jarvis)?[\s.!]*$/i;
  const STOP = /^(?:(?:hey )?jarvis[\s,]*)?(?:stop|stop talking|quiet|be quiet|shut up|enough|hold on|wait)[\s.!]*$/i;
  const V = { on: false, state: "off", ids: new Set(), rec: null, convoUntil: 0, convoOpen: false, speaking: false, thinking: false,
              spoken: "", spokeEnd: 0, barged: false, endAfter: false, text: {}, heard: "" };
  let poll = null, capT = null;

  // which words Jarvis is saying, to tell its own voice (coming back through the mic) from the user's
  const words = (x) => (String(x || "").toLowerCase().match(/[a-z0-9']+/g) || []).map((w) => w.replace(/'/g, ""));
  function echoShare(said) {
    const sp = new Set(words(V.spoken)), w = words(said);
    if (!w.length || !sp.size) return 0;
    return w.filter((x) => sp.has(x)).length / w.length;
  }
  function dropEcho(said) {  // after a barge-in, the first words of the result can still be Jarvis's
    const sp = new Set(words(V.spoken)), parts = said.trim().split(/\s+/);
    while (parts.length > 1 && words(parts[0]).every((x) => sp.has(x))) parts.shift();
    return parts.join(" ");
  }
  function openConvo() {
    V.convoUntil = Date.now() + CONVO_MS;
    if (!V.convoOpen) { V.convoOpen = true; chime(); }
  }
  function closeConvo(quiet) {
    if (!V.convoOpen) return;
    V.convoOpen = false; V.convoUntil = 0;
    if (!quiet) chime(false);
    if (V.on && !V.speaking && !V.thinking) setState("listening");
  }
  function bargeIn() {
    fetch("/api/voice/hush", { method: "POST" }).catch(() => {});
    clearInterval(poll);
    V.speaking = false; V.thinking = false; V.barged = true; V.spokeEnd = Date.now();
    V.ids.clear();  // the cut-off answer's remaining text no longer reaches the caption
    openConvo();
    setState("hearing");
  }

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
    if (b) { b.dataset.state = s; b.setAttribute("aria-pressed", String(V.on)); b.title = !V.on ? "Voice commands off · M" : s === "convo" ? "Conversation open: just keep talking, or say thanks to end · M" : `Voice commands on: say "Hey Jarvis" (${s}) · M`; }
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

  // poll the server while Jarvis thinks and talks; when it's done the conversation stays open for CONVO_MS
  function watchSpeech() {
    clearInterval(poll);
    const t0 = Date.now();
    poll = setInterval(async () => {
      let st = {};
      try { st = await fetch("/api/voice/state").then((r) => r.json()); } catch (e) { return; }
      if (V.speaking && !st.speaking) V.spokeEnd = Date.now();
      V.speaking = !!st.speaking; V.thinking = !!st.thinking;
      if (st.speaking) setState("speaking");
      else if (st.thinking) setState("thinking");
      else if (Date.now() - t0 > 900) {
        clearInterval(poll); V.speaking = false; V.thinking = false;
        if (V.endAfter) { V.endAfter = false; closeConvo(); }
        else { openConvo(); setState("convo"); }
      }
    }, 250);
  }

  // fly to a city; a command that arrives mid-flight waits for the landing (the newest one wins)
  let flyTarget = null, flyT = null;
  function flyTo(w, then) {
    flyTarget = w; clearTimeout(flyT);
    const t0 = Date.now();
    const step = () => {
      if (flyTarget !== w) return;
      if (World.flying) { if (Date.now() - t0 < 8000) flyT = setTimeout(step, 200); return; }
      flyTarget = null;
      if (World.world !== w) { World.fly(w); renderWorlds(w); if (then) setTimeout(then, 2600); }
      else if (then) then();
    };
    step();
  }

  function act(a) {
    if (!a) return;
    if (a.type === "hush") return;
    if (typeof setMood === "function") setMood("talk");
    if (a.type === "page") { go({ page: a.page }); return; }
    const toDeck = () => { if (route.page !== "command") go({ page: "command" }); };
    if (a.type === "world") { toDeck(); flyTo(a.world); return; }
    if (a.type === "fda") { toDeck(); flyTo("fda", () => setFocus(a.ticker)); return; }
    if (a.type === "ticker") {
      if (a.mode === "dive") dive(a.ticker);
      else { toDeck(); setFocus(a.ticker); }
    }
  }

  async function send(text) {
    text = text.trim();
    if (!text) return;
    V.thinking = true; V.spoken = "";
    setState("thinking");
    cap(text, "…", "thinking");
    let r;
    try {
      r = await fetch("/api/voice/cmd", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text, focus: S.focus || "" }) }).then((x) => x.json());
    } catch (e) { cap(null, "I can't reach the server.", "done"); setState("listening"); return; }
    act(r.action);
    if (r.ask) { V.ids.add(r.ask); V.text[r.ask] = ""; cap(r.heard || text, "…", "thinking"); }
    else { V.spoken = r.say || ""; cap(r.heard || text, r.say || "Done.", "done"); }
    if (END.test(text)) V.endAfter = true;
    watchSpeech();
  }

  // streamed answer text from the server's Jarvis events (hud.js forwards voice ids here)
  function onJarvis(m) {
    if (m.kind === "action") { act(m.action); return; }
    if (m.kind === "delta") { V.text[m.id] = (V.text[m.id] || "") + m.text; V.spoken = V.text[m.id]; cap(null, V.text[m.id].replace(/\s+/g, " ").trim(), "talking"); }
    if (m.kind === "status") cap(null, m.text, "thinking");
    if (m.kind === "done") { V.spoken = m.text || V.spoken; cap(null, (m.text || "Done.").replace(/\s+/g, " ").trim(), "done"); V.ids.delete(m.id); }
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
    const now = Date.now();
    const m = said.match(WAKE);
    if (V.speaking || V.thinking) {
      // Jarvis is talking (or about to): its own voice comes back through the mic and matches what it's saying.
      // The wake word, "stop", or three words that don't match it are the user talking over it.
      // judge the newest words: an interim result can start with Jarvis's words and end with the user's
      const sp = new Set(words(V.spoken)), tail = words(said).slice(-3);
      const mine = tail.length === 3 && tail.filter((x) => sp.has(x)).length <= 1;
      if (!(m || STOP.test(said) || mine || (V.thinking && !V.speaking && final && words(said).length >= 2))) return;
      bargeIn();
      if (STOP.test(said)) { cap(said, "", "hearing"); return; }
    } else if (!V.barged && now - V.spokeEnd < ECHO_GRACE && echoShare(said) >= 0.6) {
      return;  // the tail of Jarvis's last sentence, recognised late
    }
    if (m && !V.convoOpen) setState("hearing");
    if (m) openConvo();
    if (!V.convoOpen || now > V.convoUntil) { if (V.convoOpen) closeConvo(true); return; }
    V.convoUntil = now + CONVO_MS;  // still talking: keep the conversation open
    let cmd = m ? said.slice(m.index + m[0].length) : said;
    if (V.barged) cmd = dropEcho(cmd);
    if (cmd) cap(cmd, "", "hearing");
    if (state() !== "hearing" && cmd.trim()) setState("hearing");
    if (final) {
      V.barged = false;
      if (STOP.test(cmd)) return;
      if (cmd.trim().length > 1) send(cmd);
      else if (m) cap("", "Yes?", "hearing");  // just "Hey Jarvis": wait for the command
    }
  }
  function state() { return V.state; }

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
    if (want) { if (start()) { setState("listening"); chime(); cap("", "Listening. Say “Hey Jarvis”. After that, just keep talking.", "done"); } }
    else { try { V.rec?.abort(); } catch (e) { /* stopped */ } V.rec = null; V.convoOpen = false; V.convoUntil = 0; setState("off"); chime(false); }
  }
  function init() {
    document.body.insertAdjacentHTML("beforeend", `<div class="vcap" id="vcap" hidden aria-live="polite"><div class="vc-you"></div><div class="vc-jarvis"></div></div>`);
    document.getElementById("mic-btn")?.addEventListener("click", () => toggle());
    document.addEventListener("keydown", (ev) => {
      if ((ev.key === "m" || ev.key === "M") && !ev.metaKey && !ev.ctrlKey && !/INPUT|TEXTAREA/.test(document.activeElement?.tagName || "")) toggle();
    });
    setState("off");
    try { if (localStorage.getItem("jarvis-mic") === "1") toggle(true); } catch (e) { /* private mode */ }
    // close the conversation after CONVO_MS of quiet (a soft low chime says the wake word is needed again)
    setInterval(() => { if (V.convoOpen && Date.now() > V.convoUntil && !V.speaking && !V.thinking) closeConvo(); }, 500);
  }
  return { init, onJarvis, toggle, send, act, ids: V.ids, state: () => V.state,
           _test: { V, onResult, echoShare, dropEcho, bargeIn } };
})();
VOICE.init();
