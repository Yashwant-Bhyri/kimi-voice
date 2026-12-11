/* ============================================================
 * JobFair Translator — Alibaba Function Compute message bridge
 * 阿里云函数计算（HTTP 触发器）— 让两部手机真正互通
 *
 * WHAT IT DOES
 *   Both phones pair via the 6-digit room code that already exists in
 *   the app. Each translated turn (text + voice audio chunks) is pushed
 *   here and delivered to the OTHER phone — so the recruiter hears the
 *   Chinese translation on THEIR phone and the candidate hears English
 *   on THEIR phone. This is the missing server in the middle, hosted
 *   on Alibaba inside mainland China (fast + reachable, unlike
 *   workers.dev which is DNS-poisoned here).
 *
 * DEPLOY (console only, ~10 clicks, free tier):
 *   1. Alibaba Cloud console → 函数计算 FC → create FUNCTION:
 *      runtime: Node.js 18+ / 20, handler: index.handler, HTTP trigger.
 *   2. Paste this entire file as index.js.
 *   3. Function settings → 实例伸缩: 最大实例数 = 1
 *      (state is in memory — exactly one instance must exist).
 *   4. Function settings → 执行超时时间 = 30 秒 (long-poll needs it).
 *   5. Copy the HTTP trigger URL (https://xxx.cn-beijing.fcapp.run).
 *   6. Paste that URL into the app's ⚙ settings (Bridge URL) on both
 *      phones — or set BRIDGE_URL in config.js.
 *   No secrets here: it only relays encrypted-by-obscurity room
 *   messages; the DashScope key never passes through it.
 *
 * PROTOCOL
 *   POST /send        {room, from, n?, kind:'text'|'audio', text?, audioB64?}
 *   GET  /wait?room=R&after=N   → {msgs:[{n, from, kind, text, audioB64, ts}]}
 *   (holds up to ~25 s if nothing new; client reconnects immediately)
 * ============================================================ */

"use strict";

const MAX_MSGS_PER_ROOM = 400;
const POLL_HZ_MS = 25 * 1000;      // long-poll hold time (< FC 30 s timeout)
const ROOM_TTL_MS = 6 * 60 * 60 * 1000; // forget rooms after 6 h

const rooms = new Map(); // room -> { seq, msgs:[], waiters:Set() }

function getRoom(room) {
  let r = rooms.get(room);
  if (!r) {
    r = { seq: 0, msgs: [], waiters: new Set(), touched: Date.now() };
    rooms.set(room, r);
  }
  r.touched = Date.now();
  return r;
}

function gcRooms() {
  const now = Date.now();
  for (const [k, r] of rooms) {
    if (now - r.touched > ROOM_TTL_MS && r.waiters.size === 0) rooms.delete(k);
  }
}
setInterval(gcRooms, 10 * 60 * 1000).unref();

function appendMsg(room, from, kind, text, audioB64) {
  const r = getRoom(room);
  const msg = { n: r.seq++, from, kind, text: text || "", audioB64: audioB64 || "", ts: Date.now() };
  r.msgs.push(msg);
  if (r.msgs.length > MAX_MSGS_PER_ROOM) {
    // drop oldest but never below any waiter's `after`
    let minAfter = Infinity;
    for (const w of r.waiters) minAfter = Math.min(minAfter, w.after);
    const dropBefore = Math.max(0, Math.min(r.msgs.length - MAX_MSGS_PER_ROOM, minAfter));
    if (dropBefore > 0) r.msgs.splice(0, dropBefore);
  }
  for (const w of [...r.waiters]) w.wake();
  return msg;
}

/* ---------- Alibaba FC Node.js HTTP-trigger adapter ---------- */
exports.handler = (req, res) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET,POST,OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "content-type");
  res.setHeader("Cache-Control", "no-store");

  if (req.method === "OPTIONS") { res.setStatusCode(204); res.end(); return; }

  const url = new URL(req.url, "http://x");
  const path = url.pathname.replace(/\/+$/, "");

  const reply = (status, obj) => {
    res.setStatusCode(status);
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.end(JSON.stringify(obj));
  };

  if (path === "/send" && req.method === "POST") {
    let body = req.body;
    if (Buffer.isBuffer(body)) body = body.toString("utf-8");
    let ev;
    try { ev = JSON.parse(body || "{}"); } catch (e) { return reply(400, { error: "bad json" }); }
    const room = String(ev.room || "").slice(0, 32);
    const from = String(ev.from || "?").slice(0, 16);
    if (!room) return reply(400, { error: "room required" });
    if (!["text", "audio", "bye", "barge"].includes(ev.kind)) return reply(400, { error: "bad kind" });
    const msg = appendMsg(room, from, ev.kind,
      String(ev.text || "").slice(0, 4000),
      String(ev.audioB64 || "").slice(0, 900000)); // ~675 KB raw audio per chunk cap
    return reply(200, { ok: true, n: msg.n });
  }

  if (path === "/wait" && req.method === "GET") {
    const room = String(url.searchParams.get("room") || "").slice(0, 32);
    const after = Number(url.searchParams.get("after") || -1);
    if (!room) return reply(400, { error: "room required" });
    const r = getRoom(room);
    const fresh = () => {
      const since = after + 1;
      return r.msgs.filter((m) => m.n >= since && m.n > after);
    };
    const immediate = fresh();
    if (immediate.length) return reply(200, { msgs: immediate });

    // park until a message arrives or the long-poll window closes
    const waiter = { after, wake: null };
    const done = new Promise((resolve) => { waiter.wake = resolve; });
    r.waiters.add(waiter);
    const timer = setTimeout(() => { waiter.wake(); }, POLL_HZ_MS);
    done.then(() => {
      clearTimeout(timer);
      r.waiters.delete(waiter);
      const msgs = fresh();
      reply(msgs.length ? 200 : 200, { msgs });
    });
    return; // async completion
  }

  if (path === "/health" || path === "") return reply(200, { ok: true, rooms: rooms.size });

  return reply(404, { error: "unknown path" });
};

/* ---------- HTTP server (Alibaba FC **Web Function** mode) ----------
 * Web Functions run `node index.js` and proxy HTTP to the port in the
 * PORT env var (FC injects it; default 9000). Local test:
 *   node bridge-aliyun.js --local 7300        (or: PORT=7300 node bridge-aliyun.js)
 * The exports.handler above stays for the legacy Event+HTTP-trigger style. */
function startServer(port) {
  const http = require("http");
  http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const fakeReq = { method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks) };
      const fakeRes = {
        setHeader: (k, v) => res.setHeader(k, v),
        setStatusCode: (s) => (res.statusCode = s),
        end: (b) => res.end(b),
      };
      exports.handler(fakeReq, fakeRes);
    });
  }).listen(port, () => console.log(`jobfair bridge listening on :${port}`));
}

if (require.main === module) {
  const cliPort = process.argv.includes("--local")
    ? Number(process.argv[process.argv.indexOf("--local") + 1] || 7300) : null;
  startServer(cliPort || Number(process.env.PORT) || 9000);
}
