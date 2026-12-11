/* ============================================================
 * JobFair Translator — Cloudflare Worker relay
 *
 * Three routes:
 *   POST /api/realtime/sdp    → WebRTC SDP exchange relay: injects the
 *                               DashScope Authorization header and returns
 *                               the Answer SDP. Used by MODE "webrtc".
 *   POST /api/chat/completions→ Chat-completions proxy (turns mode + summary):
 *                               attaches the key server-side, streams SSE back.
 *   WebSocket upgrade (any)   → Realtime WebSocket relay (legacy MODE "live"):
 *                               injects Authorization, relays messages both ways.
 *
 * Setup:
 *   1. dashscope-key:  wrangler secret put DASHSCOPE_API_KEY
 *   2. plain vars:     edit [vars] in wrangler.toml (or dashboard)
 *   3. deploy:         npx wrangler deploy
 *   4. paste the https URL into the app's settings as SIGNALING_URL
 *      (worker rewrites ws(s):// scheme to http(s) automatically).
 * ============================================================ */

const DASHSCOPE_API_KEY = ""; // set via: wrangler secret put DASHSCOPE_API_KEY
const WORKSPACE = "ws-cbbjgfmuoxyif3sm";
const REGION_HOST = "cn-beijing.maas.aliyuncs.com"; // or ap-southeast-1.maas.aliyuncs.com

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers": "content-type, authorization"
};

function upstreamBase(request) {
  // Allow the app to point at either https:// or wss:// worker URLs.
  const url = new URL(request.url);
  return `https://${WORKSPACE}.${REGION_HOST}`;
}

export default {
  async fetch(request, env) {
    const apiKey = env.DASHSCOPE_API_KEY || DASHSCOPE_API_KEY;
    const workspace = env.DASHSCOPE_WORKSPACE || WORKSPACE;
    const regionHost = env.DASHSCOPE_REGION_HOST || REGION_HOST;
    const base = `https://${workspace}.${regionHost}`;

    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });

    /* ---- WebSocket relay (legacy live mode) ---- */
    if ((request.headers.get("Upgrade") || "").toLowerCase() === "websocket") {
      const url = new URL(request.url);
      const model = url.searchParams.get("model") || "qwen3.5-livetranslate-flash-realtime";
      const upstream = await fetch(`${base}/api-ws/v1/realtime?model=${encodeURIComponent(model)}`, {
        headers: { Authorization: `Bearer ${apiKey}` }
      });
      const wsUp = upstream.webSocket;
      if (!wsUp) return new Response("upstream websocket failed", { status: 502, headers: CORS });
      wsUp.accept();
      const pair = new WebSocketPair();
      const [client, server] = Object.values(pair);
      server.accept();
      wsUp.addEventListener("message", (e) => { try { server.send(e.data); } catch (_) {} });
      server.addEventListener("message", (e) => { try { wsUp.send(e.data); } catch (_) {} });
      wsUp.addEventListener("close", () => { try { server.close(); } catch (_) {} });
      server.addEventListener("close", () => { try { wsUp.close(); } catch (_) {} });
      return new Response(null, { status: 101, webSocket: client });
    }

    /* ---- chat-completions proxy (turns mode + post-call summary) ---- */
    const pathname = new URL(request.url).pathname;
    if (request.method === "POST" && pathname === "/api/chat/completions") {
      const upstream = await fetch(`${base}/compatible-mode/v1/chat/completions`, {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/json" },
        body: request.body
      });
      const resp = new Response(upstream.body, {
        status: upstream.status,
        headers: { ...CORS, "Content-Type": upstream.headers.get("content-type") || "application/json", "Cache-Control": "no-store" }
      });
      return resp;
    }

    /* ---- SDP relay (webrtc mode) ---- */
    if (request.method === "POST") {
      const url = new URL(request.url);
      const model = url.searchParams.get("model") || "qwen3.5-livetranslate-flash-realtime";
      const offer = await request.text();
      const upstream = await fetch(`${base}/api/v1/webrtc/realtime?model=${encodeURIComponent(model)}`, {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}`, "Content-Type": "application/sdp" },
        body: offer
      });
      const body = await upstream.text();
      return new Response(body, { status: upstream.status, headers: { ...CORS, "Content-Type": "application/sdp; charset=utf-8" } });
    }

    return new Response("JobFair Translator relay. POST an SDP offer (webrtc mode) or open a WebSocket (live mode).", { headers: CORS });
  }
};
