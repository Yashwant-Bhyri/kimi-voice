/* ============================================================
 * JobFair Translator — real-time EN<->ZH interpretation
 * Protocol: DashScope LiveTranslate Realtime WebSocket
 * (verified live against qwen3.5-livetranslate-flash-realtime)
 * ============================================================ */
"use strict";

/* ---------- helpers ---------- */
const $ = (id) => document.getElementById(id);
const el = (tag, cls, text) => {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
};
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function b64encodeBytes(bytes) {
  let bin = "";
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}
function b64decodeToBytes(b64) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}
function floatToPcm16(f32) {
  const out = new Uint8Array(f32.length * 2);
  const dv = new DataView(out.buffer);
  for (let i = 0; i < f32.length; i++) {
    const s = Math.max(-1, Math.min(1, f32[i]));
    dv.setInt16(i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return out;
}

/* AudioWorklet that taps the model's remote track: forwards Float32 frames to
 * the main thread so the translation voice can be shipped to the OTHER phone
 * (never played locally). Zero-gain output connection keeps the graph pulling. */
const TAP_WORKLET_SRC = `
class JftTap extends AudioWorkletProcessor {
  process(inputs) {
    const inp = inputs[0];
    if (inp && inp[0] && inp[0].length) this.port.postMessage(inp[0].slice(0));
    return true;
  }
}
registerProcessor("jft-tap", JftTap);
`;

/* ---------- effective config (localStorage overrides) ---------- */
const LS_KEY = "jft_config";
function getConfig() {
  let overrides = {};
  try { overrides = JSON.parse(localStorage.getItem(LS_KEY) || "{}"); } catch (e) {}
  const local = (typeof CONFIG_LOCAL !== "undefined") ? CONFIG_LOCAL : {};
  const eff = Object.assign({}, CONFIG, local);
  // Empty-string saved values mean "use the built-in default", not "clear it".
  for (const k in overrides) {
    const v = overrides[k];
    if (v !== "" && v !== null && v !== undefined) eff[k] = overrides[k];
  }
  return eff;
}
function saveOverrides(patch) {
  let overrides = {};
  try { overrides = JSON.parse(localStorage.getItem(LS_KEY) || "{}"); } catch (e) {}
  Object.assign(overrides, patch);
  localStorage.setItem(LS_KEY, JSON.stringify(overrides));
}

/* Chat-completions helper: prefer the same-origin relay (serve.mjs / Cloudflare
 * worker) so the API key stays server-side and never reaches the browser.
 * Falls back to a direct gateway call (Authorization: Bearer cfg.API_KEY) when
 * no relay answers — e.g. plain GitHub Pages, where the key must be pasted in
 * the lobby's API settings (stored only in that browser's localStorage). */
async function chatFetch(cfg, payload) {
  const noKeyErr = new Error((typeof state !== "undefined" && state.side === "guest")
    ? "请先点击 ⚙ 设置，粘贴 API Key（仅保存在本机浏览器）"
    : "No API key — open ⚙ API settings and paste your DashScope key (stored only in this browser).");
  const direct = async () => {
    if (!cfg.API_KEY) throw noKeyErr;
    return fetch(`https://${cfg.WORKSPACE_ID}.${cfg.REGION_HOST}/compatible-mode/v1/chat/completions`, {
      method: "POST",
      headers: { "Authorization": "Bearer " + cfg.API_KEY, "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
  };
  // Relay base: explicit SIGNALING_URL (Cloudflare worker) wins; otherwise try
  // same-origin (serve.mjs local dev). Worker URL is used bare — it accepts
  // POSTs at any path for SDP, and /api/chat/completions for chat.
  const relayUrl = (cfg.SIGNALING_URL ? cfg.SIGNALING_URL.replace(/\/+$/, "") : "") + "/api/chat/completions";
  try {
    const resp = await fetch(relayUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
    // GitHub Pages answers POSTs to unknown paths with 405 (serve.mjs with
    // 404, some hosts 501) — all mean "no relay here".
    if (resp.status === 404 || resp.status === 405 || resp.status === 501) return direct();
    return resp;
  } catch (e) {
    if (e instanceof TypeError) return direct(); // no relay / network error
    throw e;
  }
}

/* ============================================================
 * PCM16 mono resampler (linear interpolation) — mic 44.1/48k -> 16k
 * ============================================================ */
class Resampler {
  constructor(fromRate, toRate) {
    this.ratio = fromRate / toRate;
    this.leftover = new Float32Array(0);
  }
  push(input) {
    const total = this.leftover.length + input.length;
    const buf = new Float32Array(total);
    buf.set(this.leftover, 0);
    buf.set(input, this.leftover.length);
    const outCount = Math.floor(total / this.ratio - 1e-6);
    if (outCount <= 0) { this.leftover = buf; return null; }
    const out = new Int16Array(outCount);
    for (let i = 0; i < outCount; i++) {
      const pos = i * this.ratio;
      const i0 = Math.floor(pos), frac = pos - i0;
      const s0 = buf[i0], s1 = buf[Math.min(i0 + 1, total - 1)];
      const v = s0 + (s1 - s0) * frac;
      out[i] = Math.max(-32768, Math.min(32767, Math.round(v * 32767)));
    }
    this.leftover = buf.slice(outCount === 0 ? 0 : Math.floor(outCount * this.ratio));
    // keep leftover bounded
    if (this.leftover.length > this.ratio * 2) this.leftover = this.leftover.slice(-Math.ceil(this.ratio));
    return out;
  }
}

/* ============================================================
 * AudioWorklet capture node: resamples to 16k PCM16, posts chunks
 * ============================================================ */
const CAPTURER_SRC = `
class JFTCapturer extends AudioWorkletProcessor {
  constructor() {
    super();
    this.ratio = sampleRate / 16000;
    this.buf = new Float32Array(0);
  }
  process(inputs) {
    const inp = inputs[0] && inputs[0][0];
    if (!inp) return true;
    const total = this.buf.length + inp.length;
    const merged = new Float32Array(total);
    merged.set(this.buf, 0);
    merged.set(inp, this.buf.length);
    const outCount = Math.floor((total - 1) / this.ratio);
    if (outCount > 0) {
      const out = new Int16Array(outCount);
      for (let i = 0; i < outCount; i++) {
        const pos = i * this.ratio;
        const i0 = Math.floor(pos), frac = pos - i0;
        const s0 = merged[i0], s1 = merged[Math.min(i0 + 1, total - 1)];
        const v = s0 + (s1 - s0) * frac;
        out[i] = Math.max(-32768, Math.min(32767, Math.round(v * 32767)));
      }
      const consumed = Math.floor(outCount * this.ratio);
      this.buf = merged.slice(consumed);
      this.port.postMessage(out.buffer, [out.buffer]);
    } else {
      this.buf = merged;
    }
    return true;
  }
}
registerProcessor("jft-capturer", JFTCapturer);
`;

/* ============================================================
 * Phone-to-phone bridge client (Alibaba Function Compute relay).
 * Both sides poll /wait on the room code; translated turns are pushed
 * via /send so the OTHER phone plays the translation voice.
 * ============================================================ */
class BridgeClient {
  constructor(cfg, room, me, onMessage) {
    this.url = (cfg.BRIDGE_URL || "").replace(/\/+$/, "");
    this.room = room;
    this.me = me;
    this.onMessage = onMessage;
    this.after = -1;
    this.dead = false;
  }
  start() { if (!this.url) return false; this.poll(); return true; }
  stop() { this.dead = true; }
  send(kind, obj) {
    if (!this.url || this.dead) return;
    fetch(this.url + "/send", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(Object.assign({ room: this.room, from: this.me, kind }, obj))
    }).catch(() => {}); // fire and forget — local playback never depends on the bridge
  }
  async poll() {
    while (!this.dead) {
      try {
        const r = await fetch(`${this.url}/wait?room=${encodeURIComponent(this.room)}&after=${this.after}`);
        if (!r.ok) throw new Error("http " + r.status);
        const d = await r.json();
        for (const m of d.msgs || []) {
          this.after = Math.max(this.after, m.n);
          if (m.from !== this.me) this.onMessage(m);
        }
      } catch (e) {
        await new Promise((res) => setTimeout(res, 2000)); // bridge down — backoff gently
      }
    }
  }
}

/* ---------- interruption ("barge-in") ----------
 * Grabbing the talk button takes the floor on BOTH phones instantly:
 * local playback of the other side's translation is cut here, and a
 * "barge" message tells the other phone to stop playing YOUR translation. */
function bargeFloor() {
  if (state.player) state.player.discard();
  // Ignore bridge audio that was already in flight when we grabbed the floor.
  state.audioSuppressedUntil = Date.now() + 1500;
  // Sentinel text instead of a dedicated kind: the deployed bridge accepts
  // text/audio/bye only; "__barge__" is intercepted below and never rendered.
  if (state.bridge) state.bridge.send("text", { text: "__barge__", srcText: "" });
}

function onBridgeMessage(m) {
  if (m.kind === "barge" || (m.kind === "text" && m.text === "__barge__")) {
    if (state.player) state.player.discard();
    state.audioSuppressedUntil = Date.now() + 1500;
    return;
  }
  if (m.kind === "audio" && m.audioB64) {
    if (Date.now() < state.audioSuppressedUntil) return; // interrupted — stay silent
    state.player.unlock();
    state.player.play(b64decodeToBytes(m.audioB64));
    return;
  }
  if (m.kind === "text" && (m.text || m.srcText)) {
    // Stock phrase from the other phone: speak it here (TTS queues in order),
    // and still land it in the transcript.
    if (m.text && m.text.indexOf("__say__") === 0) {
      const spoken = m.text.slice(7);
      speakText(spoken, m.from === "host" ? "zh" : "en");
      const seg = { srcText: "", stash: "", transText: "", transStash: "",
        finalSrc: m.srcText || "", finalTrans: spoken, live: false,
        _who: m.from === "host" ? { src: "EN", trans: "中文" } : { src: "中文", trans: "EN" } };
      renderSegment(seg, "src");
      renderSegment(seg, "trans");
      recordTranscript(seg, "src");
      recordTranscript(seg, "trans");
      return;
    }
    // remote turns keep THEIR direction labels: host EN→中文, guest 中文→EN
    const seg = { srcText: "", stash: "", transText: "", transStash: "",
      finalSrc: m.srcText || "", finalTrans: m.text || "", live: false,
      _who: m.from === "host" ? { src: "EN", trans: "中文" } : { src: "中文", trans: "EN" } };
    renderSegment(seg, "src");
    renderSegment(seg, "trans");
    recordTranscript(seg, "src");
    recordTranscript(seg, "trans");
  }
}

function startBridge() {
  if (state.bridge) { state.bridge.stop(); state.bridge = null; }
  if (!state.cfg.BRIDGE_URL || !state.room) return;
  state.player.unlock(); // gesture context (join/start click) — audio must be unlocked for remote playback
  state.bridge = new BridgeClient(state.cfg, state.room, state.side, onBridgeMessage);
  state.bridge.start();
}

/* ============================================================
 * PCM16 24kHz playback queue
 * ============================================================ */
class PCMPlayer {
  constructor() {
    this.ctx = null;
    this.gain = null;
    this.nextTime = 0;
    this.supported = true;
    this.live = new Set(); // scheduled sources — barge-in stops these
  }
  unlock() {
    if (this.ctx) { if (this.ctx.state === "suspended") this.ctx.resume(); return; }
    try {
      this.ctx = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: 24000 });
    } catch (e) {
      try { this.ctx = new (window.AudioContext || window.webkitAudioContext)(); }
      catch (e2) { this.supported = false; return; }
    }
    this.gain = this.ctx.createGain();
    this.gain.connect(this.ctx.destination);
    this.nextTime = this.ctx.currentTime + 0.1;
  }
  play(bytes /* Uint8Array of little-endian PCM16, 24kHz */) {
    if (!this.ctx) return;
    const n = bytes.length >> 1;
    if (n === 0) return;
    const int16 = new Int16Array(bytes.buffer, bytes.byteOffset, n);
    const rate = this.ctx.sampleRate;
    const buf = this.ctx.createBuffer(1, n, rate);
    const ch = buf.getChannelData(0);
    if (rate === 24000) {
      for (let i = 0; i < n; i++) ch[i] = int16[i] / 32768;
    } else {
      const k = rate / 24000;
      const outN = Math.floor(n * k);
      for (let i = 0; i < outN; i++) {
        const pos = i / k, i0 = Math.floor(pos), frac = pos - i0;
        const s0 = int16[i0] / 32768, s1 = (int16[Math.min(i0 + 1, n - 1)]) / 32768;
        ch[i] = s0 + (s1 - s0) * frac;
      }
    }
    const src = this.ctx.createBufferSource();
    src.buffer = buf;
    src.connect(this.gain);
    src.onended = () => this.live.delete(src);
    this.live.add(src);
    // Starvation policy: only hard-resync when the queue ran dry by a LOT
    // (>0.35 s). Small jitters keep their scheduled slot so audio never
    // clips or speeds up between chunks.
    const lateBy = this.ctx.currentTime - this.nextTime;
    if (lateBy > 0.35) this.nextTime = this.ctx.currentTime + 0.12;
    else if (this.nextTime < this.ctx.currentTime + 0.08) this.nextTime = this.ctx.currentTime + 0.08; // small jitter buffer at chunk starts
    src.start(this.nextTime);
    this.nextTime += buf.duration;
  }
  /* Barge-in: cut everything playing or queued on this phone within one
   * audio-clock tick — used when the OTHER side grabs the floor. */
  discard() {
    if (!this.ctx) return;
    for (const s of this.live) { try { s.stop(); } catch (e) {} }
    this.live.clear();
    this.nextTime = this.ctx.currentTime + 0.1;
  }
  reset() { if (this.ctx) this.nextTime = this.ctx.currentTime + 0.1; }
}

/* Model-specific session.update payload. The 3.5 and 3.8 livetranslate
 * realtime models accept DIFFERENT field sets (the gateway validates and
 * rejects unknown params), so build the right shape per model:
 *  - 3.5: modalities / voice / input_audio_transcription / turn_detection
 *  - 3.8: input_modalities / output_modalities / audio.{input,output};
 *         ASR is always-on and free, input_audio_transcription not accepted.
 * Docs: https://help.aliyun.com/zh/model-studio/live-translator-client-events
 * NOTE: neither model accepts a free-text system prompt ("instructions");
 * inject context via translation.corpus (HOTWORDS) instead. */
function buildLiveSessionUpdate(cfg, targetLang) {
  const phrases = Object.keys(cfg.HOTWORDS || {});
  const voice = cfg.ENABLE_VOICE_CLONE ? "default" : (cfg.VOICE || "Tina");
  // No turn_detection override: the model vendor's own defaults (3.8 =
  // speaker_detection, 3.5 = server_vad) have been the most reliable in
  // practice. Measured bridge RTT is only ~0.24s; latency tuning belongs
  // to the model, not us.
  if ((cfg.LIVE_MODEL || "").indexOf("3.8") !== -1) {
    const session = {
      input_modalities: ["audio"],
      output_modalities: ["text", "audio"],
      audio: { input: {}, output: { voice } },
      translation: { language: targetLang }
    };
    if (cfg.ENABLE_VOICE_CLONE) {
      session.enable_voice_clone = true;
      session.voice_clone_options = { frequency: cfg.VOICE_CLONE_FREQUENCY };
    }
    if (phrases.length) session.translation.corpus = { phrases: cfg.HOTWORDS };
    return session;
  }
  const session = {
    modalities: ["text", "audio"],
    translation: { language: targetLang },
    input_audio_transcription: { model: cfg.ASR_MODEL },
    voice
  };
  if (cfg.ENABLE_VOICE_CLONE) {
    session.enable_voice_clone = true;
    session.voice_clone_options = { frequency: cfg.VOICE_CLONE_FREQUENCY };
  }
  if (phrases.length) session.translation.corpus = { phrases: cfg.HOTWORDS };
  return session;
}

/* ============================================================
 * WebRTC streaming session (the "on the fly" mode)
 * Browser-native WebRTC to Qwen-LiveTranslate-Realtime:
 *  - audio in/out via media tracks (Opus; browser echo cancellation)
 *  - model events over DataChannel (same JSON protocol as WS)
 *  - auth at SDP exchange via a tiny same-origin / worker relay
 * Hold-to-talk = attach/detach the mic track (replaceTrack).
 * ============================================================ */
class WebRTCSession {
  constructor(opts) {
    // {cfg, sourceLang, targetLang, onStatus, onError, onSource, onTranslation,
    //  onFinalSource, onFinalTranslation, onAudio(unused), onReady}
    this.opts = opts;
    this.cfg = opts.cfg;
    this.state = "idle"; // idle | connecting | waiting-model | ready
    this.destroyed = false;
    this.pc = null; this.sender = null;
    this.eventChannel = null; this.channels = new Set();
    this.sessionCreated = false; this.channelOpen = false; this.updateSent = false;
    this.localStream = null; this.trackAttached = false;
    this.audioEl = null;
    this.tapCtx = null; this.tapMod = null; this.tapSrc = null; this.tapNode = null;
    this.segments = []; this.srcByItem = new Map();
    this.reconnectAttempts = 0;
  }

  signalingUrl() {
    // Priority: explicit SIGNALING_URL → the phone-to-phone bridge relay
    // (works from GitHub Pages; CORS-safe) → same-origin (local dev server).
    const bridge = (this.cfg.BRIDGE_URL || "").replace(/\/+$/, "");
    const base = this.cfg.SIGNALING_URL ||
      (bridge ? bridge + "/realtime/sdp" : "/api/realtime/sdp");
    const sep = base.includes("?") ? "&" : "?";
    return `${base}${sep}model=${encodeURIComponent(this.cfg.LIVE_MODEL)}`;
  }

  async connect() {
    if (this.destroyed || this.state === "connecting" || this.state === "ready") return;
    this.state = "connecting";
    this.opts.onStatus("connecting");
    const pc = new RTCPeerConnection({ iceServers: [] });
    this.pc = pc;
    const tr = pc.addTransceiver("audio", { direction: "sendrecv" });
    this.sender = tr.sender;
    pc.ondatachannel = ({ channel }) => this.bindChannel(channel);
    this.bindChannel(pc.createDataChannel("oai-events"));
    pc.ontrack = ({ track }) => {
      if (track.kind !== "audio") return;
      // The translation voice belongs on the OTHER phone: tap the model's
      // remote track, convert to PCM16 and ship it over the phone-to-phone
      // bridge. This phone only shows the transcript text.
      if (this.cfg.BRIDGE_URL && state.bridge) { this.attachTap(track); return; }
      // No bridge (standalone dev): fall back to local playback.
      const a = this.ensureAudioEl();
      if (a.src) { a.removeAttribute("src"); a.load(); } // clear the unlock beep
      a.srcObject = new MediaStream([track]);
      a.play().catch((e) => {
        this.opts.onError(this.opts.sourceLang === "zh"
          ? "音频播放被浏览器阻止，请再点一下屏幕后重试"
          : "Audio playback blocked — tap the screen once and try again (" + (e.message || e.name) + ")");
      });
    };
    pc.onconnectionstatechange = () => {
      const s = pc.connectionState;
      if (s === "connected") { this.maybeInitModel(); }
      else if (["failed", "disconnected", "closed"].includes(s)) {
        if (this.destroyed) return;
        this.state = "idle";
        this.opts.onStatus("disconnected");
        this.teardown();
        this.scheduleReconnect();
      }
    };
    try {
      await pc.setLocalDescription(await pc.createOffer());
      await this.waitIce();
      if (this.destroyed) return;
      const resp = await fetch(this.signalingUrl(), {
        method: "POST",
        headers: {
          "Content-Type": "application/sdp",
          // the bridge relay forwards this to DashScope (it prefers its own
          // server-side env key when one is configured)
          ...(this.cfg.API_KEY ? { Authorization: "Bearer " + this.cfg.API_KEY } : {})
        },
        body: pc.localDescription.sdp,
        signal: AbortSignal.timeout(20000) // never hang on "Connecting…"
      });
      if (!resp.ok) {
        const detail = (await resp.text()).slice(0, 200);
        throw new Error("信令交换失败 HTTP " + resp.status + " — " + detail + (this.cfg.SIGNALING_URL ? "" : "（请在设置中配置 SIGNALING_URL，或改用 turns 模式）"));
      }
      const answer = (await resp.text()).trim().replace(/\r?\n/g, "\r\n") + "\r\n";
      await pc.setRemoteDescription({ type: "answer", sdp: answer });
      this.state = "waiting-model";
      // Watchdog: if the peer connection never actually opens (relay accepted
      // the SDP but the gateway is unreachable/over quota), fail fast into
      // turns mode instead of sitting on "Connecting…" forever.
      setTimeout(() => {
        if (this.destroyed || this.state !== "waiting-model") return;
        this.state = "idle";
        this.destroyed = true;
        this.teardown();
        this.opts.onError("Realtime connection timed out");
        this.maybeFallback();
      }, 25000);
    } catch (e) {
      this.state = "idle";
      this.destroyed = true; // require fresh session on next press
      this.teardown();
      const msg = String(e.message || e);
      this.opts.onError(msg);
      // Auto-fallback: any live-mode failure on a plain static host (or an
      // unresponsive relay) — switch to robust turns mode once.
      this.maybeFallback();
      throw e; // let the caller know the connection is not usable
    }
  }

  maybeFallback() {
    if (this.cfg.SIGNALING_URL || this._fellBack) return;
    this._fellBack = true;
    saveOverrides({ MODE: "turns" });
    toast(this.opts.sourceLang === "zh"
      ? "实时连接不可用，已自动切换到免部署的 turns 模式…"
      : "Live connection unavailable — switching to robust turns mode…");
    setTimeout(() => location.reload(), 1600);
  }

  scheduleReconnect() {
    if (this.destroyed || this.reconnectAttempts >= 3) return;
    const delay = Math.min(8000, 1500 * Math.pow(2, this.reconnectAttempts++));
    this.opts.onStatus("reconnecting", delay);
    setTimeout(() => { if (!this.destroyed) this.connect().catch(() => {}); }, delay);
  }

  waitIce() {
    return new Promise((resolve, reject) => {
      if (this.pc.iceGatheringState === "complete") return resolve();
      const to = setTimeout(() => { this.pc.removeEventListener("icegatheringstatechange", h); reject(new Error("ICE 收集超时")); }, 15000);
      const h = () => { if (this.pc.iceGatheringState === "complete") { clearTimeout(to); this.pc.removeEventListener("icegatheringstatechange", h); resolve(); } };
      this.pc.addEventListener("icegatheringstatechange", h);
    });
  }

  ensureAudioEl() {
    if (!this.audioEl) {
      this.audioEl = document.createElement("audio");
      this.audioEl.autoplay = true;
      this.audioEl.setAttribute("playsinline", "");
      this.audioEl.style.display = "none";
      document.body.appendChild(this.audioEl);
    }
    return this.audioEl;
  }

  /* ---- remote-track tap: model audio -> PCM16 -> bridge -> other phone ---- */
  ensureTapModule() {
    if (!this.tapMod) {
      this.tapMod = (async () => {
        if (!this.tapCtx) {
          try { this.tapCtx = new (window.AudioContext || window.webkitAudioContext)({ sampleRate: 24000 }); }
          catch (e) { this.tapCtx = new (window.AudioContext || window.webkitAudioContext)(); }
        }
        if (this.tapCtx.state === "suspended") this.tapCtx.resume().catch(() => {});
        const blob = new Blob([TAP_WORKLET_SRC], { type: "application/javascript" });
        await this.tapCtx.audioWorklet.addModule(URL.createObjectURL(blob));
      })();
    }
    return this.tapMod;
  }
  async attachTap(track) {
    try {
      await this.ensureTapModule();
      if (this.destroyed) return;
      this.stopTap();
      const src = this.tapCtx.createMediaStreamSource(new MediaStream([track]));
      const node = new AudioWorkletNode(this.tapCtx, "jft-tap");
      const mute = this.tapCtx.createGain();
      mute.gain.value = 0; // never audible locally — transport only
      src.connect(node); node.connect(mute); mute.connect(this.tapCtx.destination);
      this.tapSrc = src; this.tapNode = node;
      let q = []; let timer = null;
      const flush = () => {
        if (timer) { clearTimeout(timer); timer = null; }
        if (!q.length) return;
        let total = 0; for (const c of q) total += c.length;
        const all = new Float32Array(total); let off = 0;
        for (const c of q) { all.set(c, off); off += c.length; }
        q = [];
        if (state.bridge) state.bridge.send("audio", { audioB64: b64encodeBytes(floatToPcm16(all)) });
      };
      this._tapFlush = flush;
      node.port.onmessage = (ev) => {
        q.push(ev.data);
        if (!timer) timer = setTimeout(flush, 120); // ~8 msgs/s while speaking
      };
    } catch (e) {
      // Tap unavailable — fall back to local playback so the call still works.
      try {
        const a = this.ensureAudioEl();
        a.srcObject = new MediaStream([track]);
        a.play().catch(() => {});
      } catch (e2) {}
    }
  }
  stopTap() {
    if (this._tapFlush) { try { this._tapFlush(); } catch (e) {} this._tapFlush = null; }
    if (this.tapNode) { try { this.tapNode.port.onmessage = null; this.tapNode.disconnect(); } catch (e) {} this.tapNode = null; }
    if (this.tapSrc) { try { this.tapSrc.disconnect(); } catch (e) {} this.tapSrc = null; }
  }

  /* Unlock media playback inside a trusted user gesture (iOS Safari blocks
   * any play() that isn't descended from one). Call from pointerdown. */
  unlockAudio() {
    try {
      const a = this.ensureAudioEl();
      if (a.dataset.unlocked) return;
      a.src = "data:audio/wav;base64,UklGRiQAAABXQVZFZm10IBAAAAABAAEAIlYAAESsAAACABAAZGF0YQAAAAA=";
      a.play().then(() => {
        a.pause();
        if (!a.srcObject) { a.removeAttribute("src"); a.load(); }
        a.dataset.unlocked = "1";
      }).catch(() => {});
    } catch (e) {}
  }

  bindChannel(channel) {
    this.channels.add(channel);
    channel.onopen = () => { this.channelOpen = true; this.maybeInitModel(); };
    channel.onmessage = ({ data }) => {
      let ev; try { ev = JSON.parse(data); } catch (e) { return; }
      if (ev && typeof ev === "object") this.onModelEvent(ev, channel);
    };
    channel.onclose = () => {
      this.channels.delete(channel);
      if (channel === this.eventChannel) this.eventChannel = null;
    };
    channel.onerror = () => {};
    if (channel.readyState === "open") channel.onopen();
  }

  sendModelEvent(ev) {
    const ch = this.eventChannel || [...this.channels].find((c) => c.readyState === "open");
    if (!ch) return false;
    ch.send(JSON.stringify(ev));
    return true;
  }

  maybeInitModel() {
    if (this.destroyed || this.updateSent || !this.sessionCreated || !this.channelOpen ||
        !this.pc || this.pc.connectionState !== "connected") return;
    this.updateSent = true;
    this.sendModelEvent({ type: "session.update", session: buildLiveSessionUpdate(this.cfg, this.opts.targetLang) });
  }

  onModelEvent(ev, channel) {
    const t = ev.type;
    if (t === "session.created") { this.sessionCreated = true; this.eventChannel = channel; this.maybeInitModel(); return; }
    if (t === "session.updated") {
      this.state = "ready"; this.reconnectAttempts = 0;
      this.opts.onStatus("ready");
      return;
    }
    if (t === "error") {
      if (this.state !== "ready") this.opts.onError("服务端错误: " + JSON.stringify(ev.error || ev).slice(0, 200));
      return;
    }
    if (t === "session.finished") { this.opts.onStatus("finished"); return; }
    // ---- transcript events (same shapes as the verified WS session) ----
    if (t === "input_audio_buffer.speech_started") {
      const seg = { srcItem: ev.item_id, srcText: "", stash: "", transText: "", transStash: "", finalSrc: "", finalTrans: "", live: true };
      this.segments.push(seg);
      this.srcByItem.set(ev.item_id, seg);
      return;
    }
    if (t === "conversation.item.input_audio_transcription.text") {
      const seg = this.srcByItem.get(ev.item_id);
      if (seg) { seg.srcText = ev.text || ""; seg.stash = ev.stash || ""; this.opts.onSource(seg); this.opts.onTranslation(seg); }
      return;
    }
    if (t === "conversation.item.input_audio_transcription.completed") {
      const seg = this.srcByItem.get(ev.item_id);
      if (seg) { seg.finalSrc = ev.transcript || seg.srcText; this.opts.onFinalSource(seg); this.opts.onSource(seg); }
      return;
    }
    if (t === "conversation.item.created") {
      const item = ev.item || {};
      if ((item.content || []).some((p) => p.type === "input_audio")) return;
      if (item.role === "assistant") {
        const seg = [...this.segments].reverse().find((s) => s.live && !s.transItem);
        if (seg) { seg.transItem = item.id; (this.transByItem = this.transByItem || new Map()).set(item.id, seg); }
      }
      return;
    }
    if (t === "response.audio_transcript.text" || t === "response.text.text") {
      const map = this.transByItem || new Map();
      let seg = map.get(ev.item_id);
      if (!seg) { seg = [...this.segments].reverse().find((s) => s.live); if (seg) { seg.transItem = ev.item_id; map.set(ev.item_id, seg); } this.transByItem = map; }
      if (seg) { seg.transText = ev.text || ""; seg.transStash = ev.stash || ""; this.opts.onTranslation(seg); this.opts.onSource(seg); }
      return;
    }
    if (t === "response.audio_transcript.done" || t === "response.text.done") {
      const seg = (this.transByItem || new Map()).get(ev.item_id);
      if (seg) { seg.finalTrans = ev.transcript || ev.text || seg.transText; seg.transStash = ""; this.opts.onFinalTranslation(seg); this.opts.onTranslation(seg); }
      return;
    }
    if (t === "response.done") { this.segments.forEach((s) => { s.live = false; }); return; }
  }

  /* ---- hold-to-talk: attach/detach mic track ---- */
  async ensureMic() {
    if (!this.localStream) {
      this.localStream = await navigator.mediaDevices.getUserMedia({
        audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true },
        video: false
      });
    }
    return this.localStream;
  }

  async startCapture() {
    if (this.trackAttached) return true;
    // connect() resolves at "waiting-model"; the model confirms async with
    // session.updated. Wait for it instead of failing the first press.
    const t0 = Date.now();
    while (this.state !== "ready" && !this.destroyed && Date.now() - t0 < 20000) {
      await new Promise((r) => setTimeout(r, 300));
    }
    if (!this.pc || this.pc.connectionState !== "connected" || this.state !== "ready" || !this.sender) {
      this.opts.onError(this.opts.sourceLang === "zh"
        ? "连接尚未就绪，请稍候再试。"
        : "Connection is not ready yet — please wait and try again.");
      return false;
    }
    try {
      const stream = await this.ensureMic();
      await this.sender.replaceTrack(stream.getAudioTracks()[0]);
      this.trackAttached = true;
      return true;
    } catch (e) {
      this.opts.onError("麦克风不可用: " + (e.message || e.name));
      return false;
    }
  }

  async stopCapture() {
    if (!this.trackAttached) return;
    this.trackAttached = false;
    try { await this.sender.replaceTrack(null); } catch (e) {}
  }

  finish() {
    this.destroyed = true;
    try { this.sendModelEvent({ type: "session.finish" }); } catch (e) {}
    setTimeout(() => this.teardown(), 1500);
  }

  teardown() {
    this.stopTap();
    if (this.tapCtx) { this.tapCtx.close().catch(() => {}); this.tapCtx = null; this.tapMod = null; }
    if (this.localStream) { this.localStream.getTracks().forEach((t2) => t2.stop()); this.localStream = null; }
    this.channels.forEach((c) => { try { c.close(); } catch (e) {} });
    this.channels.clear();
    if (this.audioEl) { this.audioEl.pause(); this.audioEl.remove(); this.audioEl = null; }
    if (this.pc) { try { this.pc.close(); } catch (e) {} this.pc = null; }
    this.trackAttached = false; this.channelOpen = false; this.sessionCreated = false; this.updateSent = false;
  }
}

/* ============================================================
 * Robust turn-based session (pure HTTPS, no WebSocket, no proxy)
 * Hold to talk -> release -> ONE fetch() does speech-to-speech
 * translation; a second parallel call transcribes the source.
 * Verified: 2.4s to first audio on qwen3.5-omni-flash.
 * ============================================================ */
function buildWav(pcmBytes, sampleRate) {
  const buf = new ArrayBuffer(44 + pcmBytes.length);
  const v = new DataView(buf);
  const ws = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  ws(0, "RIFF"); v.setUint32(4, 36 + pcmBytes.length, true); ws(8, "WAVE");
  ws(12, "fmt "); v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, sampleRate, true); v.setUint32(28, sampleRate * 2, true);
  v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  ws(36, "data"); v.setUint32(40, pcmBytes.length, true);
  new Uint8Array(buf, 44).set(pcmBytes);
  return new Uint8Array(buf);
}

class TurnSession {
  constructor(opts) {
    // {cfg, sourceLang, targetLang, onStatus, onError, onSeg, onFinalSource, onFinalTranslation, onAudio, onBusy}
    this.opts = opts;
    this.cfg = opts.cfg;
    this.audioCtx = null; this.workletNode = null; this.stream = null;
    this.sending = false;
    this.recorded = [];
    this.busy = false;
    this.seg = null;
    this.destroyed = false;
  }

  /* ---------- mic capture (same worklet pipeline as live mode) ---------- */
  async startCapture() {
    if (this.sending || this.busy) return !this.busy;
    try {
      if (!this.audioCtx) {
        this.stream = await navigator.mediaDevices.getUserMedia({
          audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true }
        });
        this.audioCtx = new (window.AudioContext || window.webkitAudioContext)();
        if (this.audioCtx.state === "suspended") await this.audioCtx.resume();
        await this.audioCtx.audioWorklet.addModule(
          URL.createObjectURL(new Blob([CAPTURER_SRC], { type: "application/javascript" }))
        );
        this.workletNode = new AudioWorkletNode(this.audioCtx, "jft-capturer");
        this.workletNode.port.onmessage = (e) => { if (this.sending) this.recorded.push(new Uint8Array(e.data)); };
        this.audioCtx.createMediaStreamSource(this.stream).connect(this.workletNode);
      }
      if (this.audioCtx.state === "suspended") await this.audioCtx.resume();
      this.recorded = [];
      this.sending = true;
      // new transcript segment for this turn
      this.seg = { srcText: "…", transText: "…", finalSrc: "", finalTrans: "", live: true };
      this.opts.onSeg(this.seg);
      return true;
    } catch (e) {
      this.opts.onError("麦克风不可用: " + (e.message || e.name));
      return false;
    }
  }

  stopCapture() { this.sending = false; }

  releaseDevices() {
    this.stopCapture();
    if (this.stream) { this.stream.getTracks().forEach((t) => t.stop()); this.stream = null; }
    if (this.audioCtx) { this.audioCtx.close().catch(() => {}); this.audioCtx = null; this.workletNode = null; }
  }

  finish() { this.destroyed = true; this.releaseDevices(); }

  /* ---------- turn submission ---------- */
  static transPrompt(srcLang, targetLang, nameZh) {
    if (srcLang === "auto") {
      return "You are a professional bidirectional interpreter at a job fair, translating between English and Chinese for two people sharing one phone. " +
        "Detect the language of the user's speech: if English, output ONLY the Simplified Chinese translation; if Chinese, output ONLY the English translation. " +
        "Spoken-style and concise — it will be read aloud immediately. Output nothing else.";
    }
    if (srcLang === "en") {
      return "You are a professional simultaneous interpreter at a job fair" + (nameZh ? ` helping a candidate named ${nameZh}` : "") +
        `. Translate the user's English speech into natural, spoken-style Simplified Chinese. Output ONLY the Chinese translation, nothing else. Keep it concise — it will be read aloud.`;
    }
    return "你是招聘会上的专业同声传译。请把用户的中文讲话翻译成自然、口语化的英语，只输出英文译文，不要输出任何其他内容。译文要简洁，将会被朗读出来。";
  }

  async submitTurn() {
    if (this.busy || this.destroyed) return;
    const seg = this.seg;
    if (!seg) return;
    let total = 0;
    this.recorded.forEach((c) => (total += c.length));
    if (total < 3200) { // < 0.1s of speech — treat as accidental tap
      seg.live = false; seg.srcText = ""; seg.transText = "";
      this.opts.onSeg(seg);
      this.seg = null;
      return;
    }
    const pcm = new Uint8Array(total);
    let off = 0;
    this.recorded.forEach((c) => { pcm.set(c, off); off += c.length; });
    this.recorded = [];
    const wav = buildWav(pcm, 16000);
    this.busy = true;
    this.opts.onBusy(true);
    seg.srcText = "…"; seg.transText = "…";
    this.opts.onSeg(seg);

    const pTrans = this.streamTranslation(wav, seg);
    const pAsr = this.streamTranscript(wav, seg);
    await Promise.allSettled([pTrans, pAsr]);
    seg.live = false;
    if (seg.transText === "…") seg.transText = "";
    this.opts.onFinalTranslation(seg);
    if (seg.finalSrc || seg.srcText !== "…") this.opts.onFinalSource(seg);
    this.opts.onSeg(seg);
    this.busy = false;
    this.opts.onBusy(false);
    this.seg = null;
  }

  apiUrl() { /* legacy — kept for reference; use chatFetch() */ return null; }
  authHeaders() { return null; }

  async *sse(resp) {
    const reader = resp.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      const lines = buf.split("\n");
      buf = lines.pop();
      for (const line of lines) {
        const t = line.trim();
        if (t.startsWith("data:")) yield t.slice(5).trim();
      }
    }
  }

  async streamTranslation(wav, seg) {
    const isHost = this.opts.sourceLang === "en";
    const b64 = b64encodeBytes(wav);
    const payload = {
      model: this.cfg.TURN_MODEL,
      messages: [
        { role: "system", content: TurnSession.transPrompt(this.opts.sourceLang, this.opts.targetLang, this.cfg.CANDIDATE_NAME_ZH) },
        { role: "user", content: [{ type: "input_audio", "input_audio": { data: "data:;base64," + b64, format: "wav" } }] }
      ],
      modalities: ["text", "audio"],
      audio: { voice: this.cfg.VOICE || "Tina", format: "wav" },
      stream: true,
      stream_options: { include_usage: true }
    };
    try {
      const resp = await chatFetch(this.cfg, payload);
      if (!resp.ok) throw new Error("HTTP " + resp.status);
      let text = "";
      for await (const data of this.sse(resp)) {
        if (data === "[DONE]") break;
        let ev; try { ev = JSON.parse(data); } catch (e) { continue; }
        const chs = ev.choices || [];
        if (!chs.length) continue;
        const ch = chs[0].delta || {};
        if (ch.content) { text += ch.content; seg.transText = text; this.opts.onSeg(seg); }
        const aud = ch.audio || {};
        if (aud.data) this.opts.onAudio(b64decodeToBytes(aud.data));
      }
      if (text) { seg.finalTrans = text; }
    } catch (e) {
      seg.finalTrans = seg.finalTrans || "";
      seg.transText = (seg.transText && seg.transText !== "…") ? seg.transText : (isHost ? "(translation failed — please try again)" : "（翻译失败，请重试）");
      this.opts.onSeg(seg);
    }
  }

  async streamTranscript(wav, seg) {
    const b64 = b64encodeBytes(wav);
    const asrPrompt = this.opts.sourceLang === "auto"
      ? "Transcribe the user's speech VERBATIM in whichever language it is spoken (English or Chinese). Output only the transcript, no commentary."
      : this.opts.sourceLang === "en"
        ? "Transcribe the user's English speech VERBATIM. Output only the transcript, no commentary."
        : "请逐字转写用户的中文讲话，只输出转写文本，不要任何评论。";
    const payload = {
      model: this.cfg.TURN_MODEL,
      messages: [
        { role: "system", content: asrPrompt },
        { role: "user", content: [{ type: "input_audio", "input_audio": { data: "data:;base64," + b64, format: "wav" } }] }
      ],
      modalities: ["text"],
      stream: true,
      enable_thinking: false
    };
    try {
      const resp = await chatFetch(this.cfg, payload);
      if (!resp.ok) throw new Error("HTTP " + resp.status);
      let text = "";
      for await (const data of this.sse(resp)) {
        if (data === "[DONE]") break;
        let ev; try { ev = JSON.parse(data); } catch (e) { continue; }
        const chs = ev.choices || [];
        if (!chs.length) continue;
        const ch = chs[0].delta || {};
        if (ch.reasoning_content) continue; // never show chain-of-thought
        if (ch.content) { text += ch.content; seg.srcText = text; this.opts.onSeg(seg); }
      }
      if (text) seg.finalSrc = text;
    } catch (e) {
      if (!seg.finalSrc && seg.srcText === "…") seg.srcText = "";
    }
  }
}


class TranslateSession {
  constructor(opts) {
    this.opts = opts; // {cfg, sourceLang, targetLang, onStatus, onSource, onTranslation, onAudio, onFinalSource, onFinalTranslation, onError}
    this.ws = null;
    this.state = "idle"; // idle | connecting | ready | closed
    this.audioCtx = null;
    this.workletNode = null;
    this.stream = null;
    this.sending = false;
    this.pendingChunks = [];
    this.sendTimer = null;
    this.reconnectAttempts = 0;
    this.destroyed = false;
    this.segments = []; // {srcItem, srcText, stash, transItem, transText, transStash, finalSrc, finalTrans}
    this.srcByItem = new Map();
  }

  wsUrl(cfg) {
    // PROXY MODE (recommended for static hosting): a tiny WebSocket proxy
    // (Cloudflare Worker — see worker.js / README) injects the Authorization
    // header server-side. The gateway's api_key query-param auth accepts the
    // handshake but silently drops ASR/translation results, so direct
    // browser connections do NOT work. PROXY_URL must be set for the app to
    // function; it can be ws:// or wss://.
    if (cfg.PROXY_URL) {
      const sep = cfg.PROXY_URL.includes("?") ? "&" : "?";
      return `${cfg.PROXY_URL}${sep}model=${encodeURIComponent(cfg.LIVE_MODEL)}`;
    }
    return `wss://${cfg.WORKSPACE_ID}.${cfg.REGION_HOST}/api-ws/v1/realtime?model=${encodeURIComponent(cfg.LIVE_MODEL)}&api_key=${encodeURIComponent(cfg.API_KEY)}`;
  }

  sessionUpdatePayload(cfg) {
    // NOTE: turn detection left at server defaults (server_vad, threshold 0.2,
    // 1000 ms silence) — this exact configuration was verified end-to-end.
    const session = {
      modalities: ["text", "audio"],
      translation: { language: this.opts.targetLang },
      input_audio_transcription: { model: cfg.ASR_MODEL }
    };
    if (cfg.ENABLE_VOICE_CLONE) {
      session.enable_voice_clone = true;
      session.voice_clone_options = { frequency: cfg.VOICE_CLONE_FREQUENCY };
      session.voice = "default";
    } else if (cfg.VOICE) {
      session.voice = cfg.VOICE;
    }
    const phrases = Object.keys(cfg.HOTWORDS || {});
    if (phrases.length) session.translation.corpus = { phrases: cfg.HOTWORDS };
    return { type: "session.update", session };
  }

  connect() {
    if (this.destroyed || this.state === "connecting") return;
    const cfg = this.opts.cfg;
    this.state = "connecting";
    this.opts.onStatus("connecting");
    let ws;
    try {
      ws = new WebSocket(this.wsUrl(cfg));
    } catch (e) {
      this.opts.onError("WebSocket 创建失败: " + e.message);
      this.state = "idle";
      return;
    }
    this.ws = ws;
    ws.onopen = () => {
      // send session config immediately; server confirms with session.updated
      try { ws.send(JSON.stringify(this.sessionUpdatePayload(cfg))); } catch (e) {}
    };
    ws.onmessage = (m) => this.onEvent(JSON.parse(m.data));
    ws.onerror = () => { /* followed by onclose */ };
    ws.onclose = (ev) => {
      if (this.destroyed) return;
      if (this.state === "ready") {
        this.state = "idle";
        this.opts.onStatus("disconnected");
        this.scheduleReconnect();
      } else {
        this.state = "idle";
        this.destroyed = true; // let the next press create a fresh session
        this.opts.onStatus("failed");
        this.opts.onError("连接失败或被拒绝（" + (ev.reason || ev.code) + "）。请检查 API Key、模型名和网络。");
      }
    };
  }

  scheduleReconnect() {
    if (this.destroyed) return;
    const delay = Math.min(15000, 1000 * Math.pow(2, this.reconnectAttempts++));
    this.opts.onStatus("reconnecting", delay);
    setTimeout(() => { if (!this.destroyed) this.connect(); }, delay);
  }

  onEvent(ev) {
    const t = ev.type;
    if (t === "session.created") return;
    if (t === "session.updated") {
      this.state = "ready";
      this.reconnectAttempts = 0;
      this.opts.onStatus("ready");
      return;
    }
    if (t === "error") {
      const msg = (ev.error && (ev.error.message || ev.error.code)) || JSON.stringify(ev);
      if (this.state !== "ready") { this.opts.onError("服务端错误: " + msg); }
      return;
    }
    if (t === "session.finished") { this.state = "idle"; this.opts.onStatus("finished"); return; }

    if (t === "input_audio_buffer.speech_started") {
      const seg = { srcItem: ev.item_id, srcText: "", stash: "", transText: "", transStash: "", finalSrc: "", finalTrans: "", live: true };
      this.segments.push(seg);
      this.srcByItem.set(ev.item_id, seg);
      return;
    }
    if (t === "conversation.item.input_audio_transcription.text") {
      const seg = this.srcByItem.get(ev.item_id);
      if (seg) { seg.srcText = ev.text || ""; seg.stash = ev.stash || ""; this.emitSeg(seg); }
      return;
    }
    if (t === "conversation.item.input_audio_transcription.completed") {
      const seg = this.srcByItem.get(ev.item_id);
      if (seg) { seg.finalSrc = ev.transcript || seg.srcText; this.opts.onFinalSource(seg); this.emitSeg(seg); }
      return;
    }
    if (t === "response.created") { return; }
    if (t === "conversation.item.created") {
      const item = ev.item || {};
      // skip source items (they carry input_audio content)
      if ((item.content || []).some((p) => p.type === "input_audio")) return;
      if (item.role === "assistant") {
        // new translation response: attach to the newest live/final segment without translation
        const seg = [...this.segments].reverse().find((s) => s.live && !s.transItem);
        if (seg) { seg.transItem = item.id; this.transByItem = this.transByItem || new Map(); this.transByItem.set(item.id, seg); }
      }
      return;
    }
    if (t === "response.audio_transcript.text" || t === "response.text.text") {
      const map = this.transByItem || new Map();
      let seg = map.get(ev.item_id);
      if (!seg) { seg = [...this.segments].reverse().find((s) => s.live); if (seg) { seg.transItem = ev.item_id; map.set(ev.item_id, seg); } this.transByItem = map; }
      if (seg) { seg.transText = ev.text || ""; seg.transStash = ev.stash || ""; this.emitSeg(seg); }
      return;
    }
    if (t === "response.audio_transcript.done" || t === "response.text.done") {
      const map = this.transByItem || new Map();
      const seg = map.get(ev.item_id);
      if (seg) { seg.finalTrans = ev.transcript || ev.text || seg.transText; seg.transStash = ""; this.opts.onFinalTranslation(seg); this.emitSeg(seg); }
      return;
    }
    if (t === "response.audio.delta") {
      this.opts.onAudio(b64decodeToBytes(ev.delta));
      return;
    }
    if (t === "response.done") {
      const segs = this.segments.filter((s) => s.live);
      segs.forEach((s) => { s.live = false; });
      return;
    }
  }

  emitSeg(seg) { this.opts.onSource(seg); this.opts.onTranslation(seg); }

  /* ---------- mic capture ---------- */
  async startCapture() {
    if (this.sending) return true;
    try {
      if (!this.audioCtx) {
        this.stream = await navigator.mediaDevices.getUserMedia({
          audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true, autoGainControl: true }
        });
        this.audioCtx = new (window.AudioContext || window.webkitAudioContext)();
        if (this.audioCtx.state === "suspended") await this.audioCtx.resume();
        await this.audioCtx.audioWorklet.addModule(
          URL.createObjectURL(new Blob([CAPTURER_SRC], { type: "application/javascript" }))
        );
        this.workletNode = new AudioWorkletNode(this.audioCtx, "jft-capturer");
        this.workletNode.port.onmessage = (e) => {
          if (this.sending) this.pendingChunks.push(new Uint8Array(e.data));
        };
        const srcNode = this.audioCtx.createMediaStreamSource(this.stream);
        srcNode.connect(this.workletNode);
        // worklet need not connect to destination (no monitoring)
      }
      if (this.audioCtx.state === "suspended") await this.audioCtx.resume();
      this.sending = true;
      this.pendingChunks = [];
      this.sendTimer = setInterval(() => this.flushAudio(), 100);
      return true;
    } catch (e) {
      this.opts.onError("麦克风不可用: " + (e.message || e.name));
      return false;
    }
  }

  flushAudio() {
    if (!this.sending || !this.ws || this.ws.readyState !== 1) return;
    if (!this.pendingChunks.length) return;
    let total = 0;
    this.pendingChunks.forEach((c) => (total += c.length));
    const merged = new Uint8Array(total);
    let off = 0;
    this.pendingChunks.forEach((c) => { merged.set(c, off); off += c.length; });
    this.pendingChunks = [];
    this.ws.send(JSON.stringify({ type: "input_audio_buffer.append", audio: b64encodeBytes(merged) }));
  }

  stopCapture() {
    this.sending = false;
    if (this.sendTimer) { clearInterval(this.sendTimer); this.sendTimer = null; }
    this.flushAudio();
  }

  releaseDevices() {
    this.stopCapture();
    if (this.stream) { this.stream.getTracks().forEach((t) => t.stop()); this.stream = null; }
    if (this.audioCtx) { this.audioCtx.close().catch(() => {}); this.audioCtx = null; this.workletNode = null; }
  }

  finish() {
    this.destroyed = true;
    this.releaseDevices();
    if (this.ws && this.ws.readyState === 1) {
      try { this.ws.send(JSON.stringify({ type: "session.finish" })); } catch (e) {}
      const ws = this.ws;
      setTimeout(() => { try { ws.close(); } catch (e) {} }, 3000);
    }
  }
}

/* ============================================================
 * UI / screens
 * ============================================================ */
const I18N = {
  host: {
    title: "JobFair Translator", subtitle: "Real-time English ⇄ Chinese voice interpretation",
    nameLabel: "Your name", start: "Start Session", settings: "API settings",
    roomReady: "Session ready!", showQr: "Have the recruiter scan this QR code (or open the link):",
    joinLink: "Join link", copy: "Copy", resume: "My Resume",
    holdToTalk: "HOLD TO TALK", release: "Release to send",
    youSaid: "You said", translation: "Chinese translation",
    endCall: "End call", phrases: "Quick phrases",
    summaryTitle: "Call summary", sendEmail: "Email this summary",
    emailPlaceholder: "Recruiter's email", newCall: "New session",
    connecting: "Connecting…", ready: "Connected — ready to talk", disconnected: "Disconnected — reconnecting…",
    micDenied: "Microphone access denied. Please allow mic and reload.",
    transcript: "Full transcript", contactTitle: "Contact collected",
    mailtoFallback: "Open in mail app", copied: "Copied to clipboard"
  },
  guest: {
    title: "实时翻译对话", subtitle: "中文 ⇄ 英语 同声传译",
    join: "加入对话", joined: "已加入对话",
    holdToTalk: "按住 说话", release: "松开结束",
    youSaid: "您说的（中文）", translation: "英文翻译",
    viewResume: "查看简历", endCall: "结束对话", phrases: "常用语",
    summaryTitle: "对话总结", yourInfo: "留下您的联系方式",
    name: "姓名", company: "公司", email: "邮箱", wechat: "微信",
    makeQr: "生成二维码", qrHint: "请应聘者扫描二维码获取联系方式",
    connecting: "连接中…", ready: "已连接，可以开始说话", disconnected: "连接已断开，正在重连…",
    micDenied: "无法访问麦克风，请允许权限后刷新页面。",
    sendToCandidate: "完成"
  }
};

let state = {
  side: "host",
  interpreter: false,
  room: null,
  cfg: getConfig(),
  t: I18N.host,
  session: null,
  bridge: null,
  player: new PCMPlayer(),
  segEls: new Map(),
  transcript: [], // {role:'me'|'them', source, translation}
  summaryText: "",
  guestContact: null,
  audioSuppressedUntil: 0 // barge-in: ignore in-flight bridge audio briefly
};

/* ---------- screen switching ---------- */
function showScreen(name) {
  document.querySelectorAll(".screen").forEach((s) => s.classList.toggle("active", s.id === "screen-" + name));
  window.scrollTo(0, 0);
}

/* ---------- lobby (host) ---------- */
function initLobby() {
  const t = state.t;
  $("lobby-title").textContent = t.title;
  $("lobby-sub").textContent = t.subtitle;
  $("label-name").textContent = t.nameLabel;
  $("btn-start").textContent = t.start;
  $("btn-settings").textContent = "⚙ " + t.settings;
  const saved = state.cfg;
  $("input-name").value = localStorage.getItem("jft_name") || saved.CANDIDATE_NAME || "";
  $("input-key").value = saved.API_KEY || "";
  if ($("input-bridge")) $("input-bridge").value = saved.BRIDGE_URL || "";
  $("input-model").value = saved.LIVE_MODEL || "";
  $("input-proxy").value = saved.PROXY_URL || "";
  if ($("input-signaling")) $("input-signaling").value = saved.SIGNALING_URL || "";
  if ($("select-mode")) $("select-mode").value = saved.MODE || "turns";
  $("btn-start").onclick = startHost;
  $("btn-interpreter").onclick = startInterpreter;
  $("btn-settings").onclick = () => $("settings-panel").classList.toggle("hidden");
  $("btn-save-settings").onclick = () => {
    saveOverrides({
      API_KEY: $("input-key").value.trim(),
      LIVE_MODEL: $("input-model").value.trim(),
      PROXY_URL: $("input-proxy").value.trim(),
      SIGNALING_URL: $("input-signaling") ? $("input-signaling").value.trim() : "",
      BRIDGE_URL: $("input-bridge") ? $("input-bridge").value.trim() : "",
      MODE: $("select-mode") ? $("select-mode").value : "turns"
    });
    state.cfg = getConfig();
    $("settings-panel").classList.add("hidden");
    toast(t.ready === undefined ? "Saved" : "Settings saved");
  };
  // deep link: ?room=XXXX&side=guest
  const q = new URLSearchParams(location.search);
  if (q.get("side") === "guest" && q.get("room")) {
    state.side = "guest";
    state.t = I18N.guest;
    state.room = q.get("room");
    initGuestLive();
    showScreen("guest-join");
  } else {
    showScreen("lobby");
  }
}

function startInterpreter() {
  state.cfg = getConfig();
  if (!state.cfg.API_KEY && !state.cfg.SIGNALING_URL) {
    toast("No API key — open ⚙ API settings and paste it first (stored only in this browser)");
    $("settings-panel").classList.remove("hidden");
    return;
  }
  // One phone on the table between candidate and recruiter — both speak into it.
  state.side = "host";
  state.interpreter = true;
  initHostLive();
  showScreen("live");
}

function startHost() {
  const name = $("input-name").value.trim() || "Candidate";
  state.cfg = getConfig();
  if (!state.cfg.API_KEY && !state.cfg.SIGNALING_URL) {
    toast("No API key — open ⚙ API settings and paste it first (stored only in this browser)");
    $("settings-panel").classList.remove("hidden");
    return;
  }
  localStorage.setItem("jft_name", name);
  state.name = name;
  saveOverrides({ API_KEY: $("input-key").value.trim(), LIVE_MODEL: $("input-model").value.trim() });
  state.cfg = getConfig();
  state.room = String(Math.floor(100000 + Math.random() * 900000));
  const joinUrl = `${location.origin}${location.pathname}?room=${state.room}&side=guest`;
  $("t-room-ready").textContent = state.t.roomReady;
  $("t-show-qr").textContent = state.t.showQr;
  $("room-code").textContent = state.room;
  $("join-url").value = joinUrl;
  const qrBox = $("qrcode"); qrBox.innerHTML = "";
  new QRCode(qrBox, { text: joinUrl, width: 220, height: 220, correctLevel: QRCode.CorrectLevel.M });
  $("btn-copy-link").onclick = () => { navigator.clipboard && navigator.clipboard.writeText(joinUrl); toast(state.t.copied); };
  $("btn-copy-code").onclick = () => { navigator.clipboard && navigator.clipboard.writeText(state.room); toast(state.t.copied); };
  showScreen("room");
}

function enterLiveFromRoom() { initHostLive(); showScreen("live"); }

/* ---------- live screen (host) ---------- */
function liveCommonLabels(t, isGuest) {
  $("t-you-said").textContent = t.youSaid;
  $("t-translation").textContent = t.translation;
  $("btn-end").textContent = t.endCall;
  $("btn-resume").textContent = isGuest ? t.viewResume : t.resume;
  $("btn-resume").onclick = () => window.open("resume.html", "_blank");
  $("btn-phrases").textContent = "💬 " + t.phrases;
}

function initHostLive() {
  const t = state.t;
  liveCommonLabels(t, false);
  $("live-title").textContent = state.interpreter
    ? `${t.title} — 🎙 Interpreter / 同声传译`
    : `${t.title} — ${state.name || ""}`;
  $("btn-resume").style.display = state.interpreter ? "none" : "";
  buildPhrases($("phrases-panel"), state.cfg.PHRASES, "zh");
  $("btn-phrases").onclick = () => $("phrases-panel").classList.toggle("hidden");
  $("btn-end").onclick = endCall;
  setupTalkButton($("talk-btn"), $("talk-hint"),
    state.interpreter ? "auto" : "en",
    state.interpreter ? "auto" : "zh");
  startBridge();
  status(state.interpreter ? t.ready : t.connecting);
}

function initGuestLive() {
  const t = state.t;
  document.documentElement.lang = "zh-CN";
  $("gj-title").textContent = t.title;
  $("gj-sub").textContent = `${t.subtitle} · Room ${state.room}`;
  $("btn-gj-join").textContent = t.join;
  // guest-side key entry (static hosts have no relay — each phone needs the key once)
  $("input-gj-key").value = state.cfg.API_KEY || "";
  if ($("input-gj-bridge")) $("input-gj-bridge").value = state.cfg.BRIDGE_URL || "";
  $("btn-gj-settings").onclick = () => $("gj-settings-panel").classList.toggle("hidden");
  $("btn-gj-save-key").onclick = () => {
    saveOverrides({
      API_KEY: $("input-gj-key").value.trim(),
      BRIDGE_URL: $("input-gj-bridge") ? $("input-gj-bridge").value.trim() : ""
    });
    state.cfg = getConfig();
    $("gj-settings-panel").classList.add("hidden");
    toast("已保存 / Saved");
  };
  $("btn-gj-join").onclick = () => {
    if (!state.cfg.API_KEY && !state.cfg.SIGNALING_URL) {
      toast("请先在 ⚙ 设置 中粘贴 API Key / Please paste the API key in ⚙ settings first");
      $("gj-settings-panel").classList.remove("hidden");
      return;
    }
    $("live-title").textContent = `${t.title} — ${state.cfg.CANDIDATE_NAME_ZH || state.cfg.CANDIDATE_NAME}`;
    liveCommonLabels(t, true);
    buildPhrases($("phrases-panel"), state.cfg.GUEST_PHRASES, "en");
    $("btn-phrases").onclick = () => $("phrases-panel").classList.toggle("hidden");
    $("btn-end").onclick = endCall;
    setupTalkButton($("talk-btn"), $("talk-hint"), "zh", "en");
    startBridge();
    status(t.connecting);
    showScreen("live");
  };
}

/* ---------- talk button + session ---------- */
function setupTalkButton(btn, hint, srcLang, dstLang) {
  const t = state.t;
  btn.textContent = t.holdToTalk;
  hint.textContent = "";

  /* ===== robust turn-based mode: pure HTTPS, no proxy needed ===== */
  const mode = state.cfg.MODE || "webrtc";
  if (mode === "turns") {
    // Bridge audio batcher: accumulates TTS PCM chunks and ships them merged,
    // so the other phone schedules one continuous buffer run (no chunk gaps).
    let bridgeAudioQ = [];
    let bridgeAudioTimer = null;
    const flushBridgeAudio = () => {
      if (bridgeAudioTimer) { clearTimeout(bridgeAudioTimer); bridgeAudioTimer = null; }
      if (!bridgeAudioQ.length) return;
      let total = 0;
      for (const c of bridgeAudioQ) total += c.length;
      const merged = new Uint8Array(total);
      let off = 0;
      for (const c of bridgeAudioQ) { merged.set(c, off); off += c.length; }
      bridgeAudioQ = [];
      if (state.bridge) state.bridge.send("audio", { audioB64: b64encodeBytes(merged) });
    };
    const session = new TurnSession({
      cfg: state.cfg, sourceLang: srcLang, targetLang: dstLang,
      onStatus: () => {},
      onError: (msg) => status(msg, true),
      onSeg: (seg) => { renderSegment(seg, "src"); renderSegment(seg, "trans"); },
      onFinalSource: (seg) => recordTranscript(seg, "src"),
      onFinalTranslation: (seg) => {
        recordTranscript(seg, "trans");
        if (state.bridge && seg.finalTrans) {
          state.bridge.send("text", { srcText: seg.finalSrc || "", text: seg.finalTrans });
        }
      },
      onAudio: (bytes) => {
        // No local playback: the translation voice belongs on the OTHER
        // phone — the transcript text stays here. (Local playback used to
        // make the speaker hear their own words interpreted.)
        // Remote playback used to break because each TTS chunk crossed the
        // network alone (17 roundtrips per sentence over cellular = jitter).
        // Merge chunks into one bridge message so the other phone receives
        // a single, fully-scheduled PCM run instead of 17 racing chunks.
        bridgeAudioQ.push(bytes);
        if (!bridgeAudioTimer) bridgeAudioTimer = setTimeout(flushBridgeAudio, 700);
        if (bridgeAudioQ.length >= 4) flushBridgeAudio();
      },
      onBusy: (b) => {
        btn.disabled = b;
        btn.classList.toggle("pressed", false);
        statusLive(b ? (srcLang === "zh" ? "翻译中…" : "Translating…") : "");
        if (!b) flushBridgeAudio(); // turn finished — ship the tail immediately
      }
    });
    state.session = session;
    status(t.ready + (srcLang === "zh" ? "（按住说话，松开翻译）" : " — hold to talk, release to translate"));

    const down = async (e) => {
      e.preventDefault();
      state.player.unlock();
      bargeFloor(); // take the floor: cut remote playback here AND on the other phone
      if (session.busy) return;
      const ok = await session.startCapture();
      if (ok) { btn.classList.add("pressed"); hint.textContent = t.release; statusLive("● " + (srcLang === "zh" ? "正在聆听…" : "Listening…")); }
    };
    const up = async () => {
      if (!session.sending) return;
      btn.classList.remove("pressed");
      hint.textContent = "";
      session.stopCapture();
      statusLive("");
      await session.submitTurn();
    };
    btn.addEventListener("pointerdown", down);
    btn.addEventListener("pointerup", up);
    btn.addEventListener("pointercancel", up);
    btn.addEventListener("pointerleave", (e) => { if (e.buttons) up(); });
    return;
  }

  /* ===== WebRTC streaming mode (default): full-duplex simultaneous interpretation ===== */
  if (mode === "webrtc") {
    const session = new WebRTCSession({
      cfg: state.cfg, sourceLang: srcLang, targetLang: dstLang,
      onStatus: (s) => {
        if (s === "ready") status(t.ready + (srcLang === "zh" ? " — 双方可直接对话" : " — both sides can talk freely"));
        else if (s === "connecting") status(t.connecting);
        else if (s === "disconnected" || s === "reconnecting") status(t.disconnected);
      },
      onError: (msg) => status(msg, true),
      onSource: (seg) => renderSegment(seg, "src"),
      onTranslation: (seg) => renderSegment(seg, "trans"),
      onFinalSource: (seg) => recordTranscript(seg, "src"),
      onFinalTranslation: (seg) => recordTranscript(seg, "trans"),
      onAudio: () => {}
    });
    state.session = session;

    // Full duplex: connect now and keep the mic attached for the WHOLE call —
    // the model's server-side VAD segments turns. The button is an interrupt:
    // it cuts the other side's translation playback on both phones.
    btn.textContent = srcLang === "zh" ? "点按打断译音" : "Tap to interrupt";
    session.unlockAudio(); // join click is a trusted gesture — unlock audio contexts
    session.connect().then(() => session.startCapture()).then((ok) => {
      if (!ok) status(srcLang === "zh" ? "麦克风不可用，请检查浏览器权限" : "Microphone unavailable — check browser permission", true);
    }).catch(() => {});
    const tap = (e) => {
      e.preventDefault();
      session.unlockAudio();
      session.destroyed = false;
      if (session.state === "idle") session.connect().then(() => session.startCapture()).catch(() => {});
      bargeFloor(); // cut remote playback here AND on the other phone
    };
    btn.addEventListener("pointerdown", tap);
    return;
  }

  /* ===== legacy WebSocket streaming mode (needs PROXY_URL) ===== */

  const ensureSession = () => {
    if (state.session && !state.session.destroyed) return Promise.resolve(state.session);
    return new Promise((resolve, reject) => {
      const cfg = state.cfg;
      const session = new TranslateSession({
        cfg, targetLang: dstLang,
        onStatus: (s) => {
          if (s === "ready") { status(t.ready); resolve(session); }
          else if (s === "connecting") status(t.connecting);
          else if (s === "disconnected" || s === "reconnecting") status(t.disconnected);
        },
        onError: (msg) => { status(msg, true); reject(new Error(msg)); },
        onSource: (seg) => renderSegment(seg, "src"),
        onTranslation: (seg) => renderSegment(seg, "trans"),
        onFinalSource: (seg) => recordTranscript(seg, "src"),
        onFinalTranslation: (seg) => recordTranscript(seg, "trans"),
        onAudio: (bytes) => state.player.play(bytes)
      });
      state.session = session;
      session.connect();
      setTimeout(() => { if (session.state !== "ready" && session.state !== "idle") status(t.connecting); }, 1500);
    });
  };

  const down = async (e) => {
    e.preventDefault();
    state.player.unlock(); // iOS: unlock audio on gesture
    bargeFloor(); // take the floor: cut remote playback here AND on the other phone
    btn.classList.add("pressed");
    const ok = await ensureSession().then((s) => s.startCapture()).catch(() => false);
    if (!ok) { btn.classList.remove("pressed"); }
    else { hint.textContent = t.release; statusLive("● " + (srcLang === "zh" ? "正在聆听…" : "Listening…")); }
  };
  const up = () => {
    btn.classList.remove("pressed");
    hint.textContent = "";
    if (state.session) state.session.stopCapture();
    statusLive("");
  };
  btn.addEventListener("pointerdown", down);
  btn.addEventListener("pointerup", up);
  btn.addEventListener("pointercancel", up);
  btn.addEventListener("pointerleave", (e) => { if (e.buttons) up(); });
}

/* ---------- transcript rendering ---------- */
function renderSegment(seg, kind) {
  let box = state.segEls.get(seg);
  if (!box) {
    box = el("div", "seg");
    box.srcEl = el("div", "seg-src");
    box.transEl = el("div", "seg-trans");
    box.appendChild(box.srcEl); box.appendChild(box.transEl);
    $("transcript").appendChild(box);
    state.segEls.set(seg, box);
    $("transcript").scrollTop = $("transcript").scrollHeight;
  }
  const isHost = state.side === "host";
  const who = seg._who || (state.interpreter
    ? { src: "🎤", trans: "⇄" }
    : isHost ? { src: "EN", trans: "中文" } : { src: "中文", trans: "EN" });
  const srcText = seg.finalSrc || (seg.srcText + (seg.stash ? "" : "")) || "…";
  const transText = seg.finalTrans || seg.transText || "…";
  box.srcEl.innerHTML = `<span class="who">${who.src}</span> ${esc(srcText)}${seg.stash ? "" : ""}`;
  box.transEl.innerHTML = `<span class="who">${who.trans}</span> ${esc(transText)}`;
}

function recordTranscript(seg, kind) {
  // keep a clean record once both sides known
  state.transcript.push({ seg, src: seg.finalSrc, trans: seg.finalTrans });
}

/* ---------- status & toast ---------- */
function status(msg, isErr) {
  const b = $("status-bar");
  b.textContent = msg;
  b.className = "status" + (isErr ? " err" : "");
}
function statusLive(msg) { $("live-indicator").textContent = msg; }
let toastTimer = null;
function toast(msg) {
  const b = $("toast"); b.textContent = msg; b.className = "toast show";
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => (b.className = "toast"), 2200);
}

/* ---------- phrases (offline fallback) ---------- */
function speakText(text, lang) {
  try {
    const u = new SpeechSynthesisUtterance(text);
    u.lang = lang === "zh" ? "zh-CN" : "en-US";
    const voices = speechSynthesis.getVoices();
    const v = voices.find((v) => v.lang && v.lang.toLowerCase().startsWith(lang === "zh" ? "zh" : "en"));
    if (v) u.voice = v;
    // No cancel(): stock phrases queue one after another (with your custom
    // speech in between) instead of cutting each other off.
    speechSynthesis.speak(u);
  } catch (e) { toast("TTS unavailable"); }
}
function buildPhrases(panel, phrases, speakLang) {
  panel.innerHTML = "";
  (phrases || []).forEach((p) => {
    const text = speakLang === "zh" ? p.zh : p.en;
    const sub = speakLang === "zh" ? p.en : p.zh;
    const b = el("button", "phrase-btn");
    b.innerHTML = `${p.label ? `<div class="phrase-label">${esc(p.label)}</div>` : ""}<div class="phrase-main">${esc(text)}</div><div class="phrase-sub">${esc(sub)}</div>`;
    b.onclick = () => {
      // The stock phrase must be HEARD on the other phone — SpeechSynthesis
      // only runs on this device, so route it through the bridge: the far
      // phone speaks it (queued, in order) and both transcripts record it.
      if (state.bridge && state.bridge.url) {
        state.bridge.send("text", { srcText: p.en || "", text: "__say__" + text });
        const seg = { srcText: "", stash: "", transText: "", transStash: "",
          finalSrc: p.en || "", finalTrans: text, live: false,
          _who: state.side === "host" ? { src: "EN", trans: "中文" } : { src: "中文", trans: "EN" } };
        renderSegment(seg, "src");
        renderSegment(seg, "trans");
        recordTranscript(seg, "src");
        recordTranscript(seg, "trans");
      } else {
        state.player.unlock();
        speakText(text, speakLang); // no bridge — local fallback only
      }
    };
    panel.appendChild(b);
  });
}

/* ---------- end call + summary ---------- */
async function endCall() {
  const t = state.t;
  if (state.session) { state.session.finish(); state.session = null; }
  if (state.bridge) { state.bridge.stop(); state.bridge = null; }
  $("btn-end").disabled = true;
  status(t.connecting);

  // build transcript text
  const lines = [];
  state.segEls.forEach((box, seg) => {
    const src = seg.finalSrc || seg.srcText, trans = seg.finalTrans || seg.transText;
    if (src) lines.push(`${state.side === "host" ? "Me (EN)" : "Recruiter (ZH)"}: ${src}`);
    if (trans) lines.push(`Translated: ${trans}`);
  });
  const transcriptText = lines.join("\n");

  // summary via chat completions
  let summary = "";
  try {
    summary = await fetchSummary(transcriptText);
  } catch (e) {
    summary = (state.side === "host" ? "Summary unavailable: " : "总结生成失败：") + e.message;
  }
  state.summaryText = summary;

  if (state.side === "host") showHostSummary(summary, transcriptText);
  else showGuestSummary(summary, transcriptText);
}

async function fetchSummary(transcriptText) {
  const cfg = state.cfg;
  const isHost = state.side === "host";
  const sys = isHost
    ? "You are an assistant helping a candidate review a job-fair conversation. Given the bilingual transcript (candidate spoke English, recruiter spoke Chinese), produce: (1) what the recruiter asked/said, (2) positions and topics discussed, (3) candidate's strong points that landed, (4) follow-up action items. Be concise, use bullet points, bilingual headings OK."
    : "请根据以下中英双语对话记录，为招聘方生成简短总结：讨论了哪些话题、应聘者的优势、后续安排。用要点列出。";
  // Candidate context: the live-translation model has no system-prompt
  // channel, so the self-introduction is injected here instead — it makes the
  // summary correctly attribute experience/projects mentioned in the chat.
  let sysFull = sys;
  if (cfg.CANDIDATE_NAME) sysFull += "\nCandidate name: " + cfg.CANDIDATE_NAME + ".";
  if (cfg.LIVE_PROMPT) sysFull += "\nCandidate self-introduction (ground truth — use it to recognize and correctly describe the candidate's background, skills and projects):\n" + cfg.LIVE_PROMPT;
  const resp = await chatFetch(cfg, {
    model: cfg.SUMMARY_MODEL,
    messages: [
      { role: "system", content: sysFull },
      { role: "user", content: "Transcript:\n" + transcriptText }
    ],
    max_tokens: 800
  });
  if (!resp.ok) throw new Error("HTTP " + resp.status);
  const data = await resp.json();
  return data.choices[0].message.content;
}

function showHostSummary(summary, transcriptText) {
  const t = state.t;
  $("t-summary-title").textContent = t.summaryTitle;
  $("summary-body").textContent = summary;
  $("t-email-label").textContent = t.emailPlaceholder;
  $("btn-email").textContent = "✉ " + t.sendEmail;
  $("t-transcript-title").textContent = t.transcript;
  $("transcript-full").textContent = transcriptText || "(empty)";
  $("btn-newcall").textContent = "+ " + t.newCall;
  $("btn-copy-summary").textContent = t.copied.includes("Copied") ? "Copy" : "复制";

  $("btn-copy-summary").onclick = () => { navigator.clipboard && navigator.clipboard.writeText(summary + "\n\n" + transcriptText); toast(t.copied); };

  $("btn-email").onclick = async () => {
    const email = $("input-email").value.trim();
    if (!email || !email.includes("@")) { toast("Enter a valid email"); return; }
    $("btn-email").disabled = true;
    const bodyText = `${summary}\n\n--- Full transcript ---\n${transcriptText}`;
    try {
      const r = await fetch(`https://formsubmit.co/ajax/${encodeURIComponent(email)}`, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify({
          name: state.name || "JobFair Candidate",
          email: "noreply@jobfair.app",
          subject: `Conversation summary — ${state.name || "Candidate"}`,
          message: bodyText
        })
      });
      if (!r.ok) throw new Error("HTTP " + r.status);
      toast("✓ Sent to " + email);
    } catch (e) {
      // fallback: mailto
      const mailto = `mailto:${encodeURIComponent(email)}?subject=${encodeURIComponent("Conversation summary — " + (state.name || "Candidate"))}&body=${encodeURIComponent(bodyText.slice(0, 1800))}`;
      window.location.href = mailto;
    } finally { $("btn-email").disabled = false; }
  };

  $("btn-newcall").onclick = () => { location.href = location.pathname; };
  showScreen("summary");
}

function showGuestSummary(summary, transcriptText) {
  const t = state.t;
  $("t-gs-title").textContent = t.summaryTitle;
  $("gs-summary").textContent = summary;
  $("t-contact-title").textContent = t.yourInfo;
  $("label-cname").textContent = t.name;
  $("label-ccompany").textContent = t.company;
  $("label-cemail").textContent = t.email;
  $("label-cwechat").textContent = t.wechat;
  $("btn-makeqr").textContent = t.makeQr;
  $("t-qr-hint").textContent = t.qrHint;
  $("btn-makeqr").onclick = () => {
    const info = {
      name: $("input-cname").value.trim(),
      company: $("input-ccompany").value.trim(),
      email: $("input-cemail").value.trim(),
      wechat: $("input-cwechat").value.trim()
    };
    const box = $("contact-qr"); box.innerHTML = "";
    new QRCode(box, { text: JSON.stringify(info), width: 200, height: 200, correctLevel: QRCode.CorrectLevel.M });
    $("contact-qr-wrap").classList.remove("hidden");
  };
  showScreen("guest-summary");
}

/* ---------- boot ---------- */
window.addEventListener("DOMContentLoaded", initLobby);
if ("speechSynthesis" in window) speechSynthesis.getVoices(); // warm the voice list
