#!/usr/bin/env node
// Minimal static dev server for the JobFair Translator (no dependencies).
// Forwards CLI host/port args: --host 0.0.0.0 --port 7100  (also -p 7100, env HOST/PORT).
import http from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

/* Key resolution (highest priority first):
 *   1. env vars (DASHSCOPE_API_KEY / DASHSCOPE_WORKSPACE / DASHSCOPE_REGION_HOST)
 *   2. config.local.js  (gitignored — local secrets)
 *   3. config.js        (committed; keep API_KEY empty there)
 * The browser never sees the key: it calls same-origin /api/* and this
 * process attaches the Authorization header on the way out. */
const CFG = { API_KEY: "", WORKSPACE_ID: "ws-cbbjgfmuoxyif3sm", REGION_HOST: "cn-beijing.maas.aliyuncs.com" };
for (const file of ["./config.local.js", "./config.js"]) {
  try {
    const src = await readFile(new URL(file, import.meta.url), "utf-8");
    const pick = (k, d) => { const m = src.match(new RegExp(k + '\\s*:\\s*"([^"]+)"')); return m && m[1] ? m[1] : d; };
    CFG.API_KEY = pick("API_KEY", CFG.API_KEY);
    CFG.WORKSPACE_ID = pick("WORKSPACE_ID", CFG.WORKSPACE_ID);
    CFG.REGION_HOST = pick("REGION_HOST", CFG.REGION_HOST);
  } catch { /* file missing — keep going */ }
}

const ROOT = fileURLToPath(new URL(".", import.meta.url));
const args = process.argv.slice(2);
const arg = (name) => {
  const i = args.indexOf(name);
  return i !== -1 ? args[i + 1] : undefined;
};
const HOST = arg("--host") || process.env.HOST || "0.0.0.0";
const PORT = Number(arg("--port") || arg("-p") || process.env.PORT || 7100);

const MIME = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".pdf": "application/pdf",
};

const DASHSCOPE_API_KEY = process.env.DASHSCOPE_API_KEY || CFG.API_KEY;
const WORKSPACE = process.env.DASHSCOPE_WORKSPACE || CFG.WORKSPACE_ID;
const REGION_HOST = process.env.DASHSCOPE_REGION_HOST || CFG.REGION_HOST;

/* Dev signaling relay for WebRTC mode: browser -> here -> DashScope SDP exchange.
 * (Browser CORS preflight is rejected by the gateway, so this same-origin relay
 * is needed locally. In production use the Cloudflare Worker — see worker.js.) */
async function handleSignaling(req, res, url) {
  if (!DASHSCOPE_API_KEY) {
    res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("DASHSCOPE_API_KEY env var not set — cannot relay SDP.");
    return;
  }
  const model = url.searchParams.get("model") || "qwen3.8-livetranslate-flash-realtime";
  const chunks = [];
  for await (const c of req) chunks.push(c);
  const offer = Buffer.concat(chunks);
  try {
    const upstream = await fetch(
      `https://${WORKSPACE}.${REGION_HOST}/api/v1/webrtc/realtime?model=${encodeURIComponent(model)}`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${DASHSCOPE_API_KEY}`, "Content-Type": "application/sdp" },
        body: offer
      });
    const body = await upstream.text();
    res.writeHead(upstream.status, { "Content-Type": "application/sdp; charset=utf-8" });
    res.end(body);
  } catch (e) {
    res.writeHead(502, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Upstream SDP exchange failed: " + e.message);
  }
}

/* Chat-completions proxy for turns mode + post-call summary.
 * The browser posts a plain JSON body here; we attach the key and stream the
 * gateway's SSE response straight back. Key never leaves this process. */
async function handleChat(req, res) {
  if (!DASHSCOPE_API_KEY) {
    res.writeHead(500, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("DASHSCOPE_API_KEY not configured — cannot proxy chat.");
    return;
  }
  const chunks = [];
  for await (const c of req) chunks.push(c);
  try {
    const upstream = await fetch(
      `https://${WORKSPACE}.${REGION_HOST}/compatible-mode/v1/chat/completions`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${DASHSCOPE_API_KEY}`, "Content-Type": "application/json" },
        body: Buffer.concat(chunks)
      });
    res.writeHead(upstream.status, {
      "Content-Type": upstream.headers.get("content-type") || "application/json",
      "Cache-Control": "no-store"
    });
    // stream SSE through without buffering
    const reader = upstream.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!res.write(value)) await new Promise((r) => res.once("drain", r));
    }
    res.end();
  } catch (e) {
    res.writeHead(502, { "Content-Type": "text/plain; charset=utf-8" });
    res.end("Upstream chat failed: " + e.message);
  }
}

http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, "http://x");
    if (url.pathname === "/api/realtime/sdp") return await handleSignaling(req, res, url);
    if (url.pathname === "/api/chat/completions") return await handleChat(req, res);
    let path = decodeURIComponent(url.pathname);
    if (path === "/") path = "/index.html";
    const file = normalize(join(ROOT, path));
    if (!file.startsWith(ROOT)) { res.writeHead(403); res.end(); return; }
    const data = await readFile(file);
    res.writeHead(200, { "Content-Type": MIME[extname(file)] || "application/octet-stream" });
    res.end(data);
  } catch {
    res.writeHead(404);
    res.end("Not found");
  }
}).listen(PORT, HOST, () => console.log(`JobFair Translator dev server: http://${HOST}:${PORT}/`));
