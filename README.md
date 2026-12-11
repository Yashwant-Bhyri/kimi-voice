# JobFair Translator 招聘会实时翻译

Real-time English ⇄ Chinese voice interpretation for job fairs, built for an
international student + recruiter pair of phones. Static site — no build step,
no framework. Uses Alibaba Cloud 百炼/DashScope models.

## Three transport modes (pick in ⚙ settings, or `MODE` in config.js)

| Mode | Experience | Requires | Verified |
|------|-----------|----------|----------|
| `webrtc` (default) | Streams translation **on the fly** while you speak; browser echo-cancellation (best in noisy halls) | A tiny signaling relay (below) | Handshake verified end-to-end |
| `turns` | Hold to talk → release → ~2.5 s later translated text + voice play back. Bulletproof. | Nothing — works on plain GitHub Pages | Full pipeline verified (2.4 s to first audio) |
| `live` | Raw WebSocket streaming | `PROXY_URL` (worker.js WS relay) | Verified via header-auth test rig |

All modes use the same models: `qwen3.5-livetranslate-flash-realtime` (webrtc/live)
or `qwen3.5-omni-flash` (turns). Target language is automatic per side:
candidate EN→ZH, recruiter ZH→EN.

## Why the modes exist (read this — it cost a day of debugging)

Browsers **cannot set the `Authorization` header on a WebSocket**. This gateway's
`?api_key=` query-param auth accepts the handshake but then **silently returns no
ASR/translation results**. So a plain static page cannot use the realtime WebSocket
model directly. Two working alternatives:

1. **WebRTC** — the gateway has an official WebRTC endpoint; auth happens at the
   SDP exchange, which is a plain HTTP POST. The browser can't call it directly
   either (CORS preflight is rejected), but the POST is tiny — a ~30-line relay
   fixes it, and WebRTC gives us echo cancellation + Opus audio for free.
2. **Turn-based HTTPS** — one `fetch()` per turn; browsers send `Authorization`
   headers on fetch fine (CORS enabled on the OpenAI-compatible endpoint).
   Nothing to deploy at all.

## Deploy for tomorrow (pick one)

### Option A — GitHub Pages + Cloudflare Worker relay (recommended, ~15 min)

1. Put the contents of `jobfair-translator/` on GitHub Pages (or any static host;
   for mainland China reachability prefer Aliyun OSS+CDN or Cloudflare Pages).
2. Create a free Cloudflare Worker (dashboard → Workers → Create Worker →
   paste `worker.js` → Deploy).
3. Worker → Settings → Variables and Secrets:
   - add secret `DASHSCOPE_API_KEY` = your key
   - add plain vars `DASHSCOPE_WORKSPACE` = `ws-cbbjgfmuoxyif3sm`,
     `DASHSCOPE_REGION_HOST` = `cn-beijing.maas.aliyuncs.com`
4. Copy the worker URL (e.g. `https://jobfair-translate.x.workers.dev`) into the
   app's ⚙ settings as **Signaling relay URL** (or set `SIGNALING_URL` in config.js).
5. Open the site, Start Session → recruiter scans the QR.

The worker now relays **both** the WebRTC signaling AND chat-completions
(turns mode + post-call summary), so the API key stays server-side and nobody
— including the recruiter's phone — ever sees or types it.

(Or with Wrangler: `npx wrangler secret put DASHSCOPE_API_KEY` then `npx wrangler deploy`.)

### Option B — zero relay (turns mode only)

Works on plain GitHub Pages with no worker. The app auto-falls-back to turns
mode when no signaling relay answers. Because a static page can't hold a secret,
**paste the API key once on each phone**: lobby → ⚙ API settings → paste → the
key is stored only in that browser's localStorage (never in the repo).

### Local dev / laptop fallback at the fair

```bash
cd jobfair-translator
cp config.local.example.js config.local.js   # then paste your key into it
npm run dev      # serves app + SDP/chat relays on :7100; key stays server-side
```

`config.local.js` is gitignored — it overrides `config.js` for your machine
only, and `serve.mjs` reads it so the browser never touches the key.

## Features

- **Candidate side (English UI):** lobby → room QR + 6-digit code → live screen
  (hold-to-talk, bilingual transcript, resume button, phrase fallback panel) →
  end call → AI summary (what was discussed, positions touched, follow-ups) →
  email it to the recruiter (FormSubmit, falls back to mailto/copy).
- **Recruiter side (中文界面):** scan QR → join → 按住说话 with live
  中文原文/英文翻译 → 查看简历 → end → leave contact (姓名/公司/邮箱/微信) →
  QR code the candidate scans to collect it.
- **Offline fallback:** tap-to-speak phrase panels on both sides (browser TTS).
- **Hotwords:** pin translations of your name/jargon via `HOTWORDS` in config.js.
- **Voice clone** (webrtc/live): `ENABLE_VOICE_CLONE: true` — translated speech
  keeps the speaker's own timbre.
- **Resume:** edit `resume.html` (bilingual placeholder included — replace it!).

## Job-fair checklist

1. Edit `config.js`: your name, `HOTWORDS` with your Chinese name.
   Keep `API_KEY` **empty** in the committed copy — supply it via
   `config.local.js` (local) or ⚙ settings (any browser).
2. Replace `resume.html` with your real resume (Chinese version matters!).
3. Test on both phones **over cellular** (not just Wi-Fi): candidate opens site →
   start → recruiter scans QR → speak a sentence both directions.
4. Only ONE live session at a time on a test key — if "connected but silent",
   wait 60 s (per-minute connection quota) and retry.
5. Power bank. Chrome/Safari, mic permission, disable silent mode on iPhone.
6. Rotate/delete the API key in the 百炼 console after the fair (it is visible
   in page source — worker relay or short-lived keys fix that properly).

## Files

```
index.html        single-page app (lobby / room / live / summary / guest screens)
app.js            all logic: WebRTCSession, TurnSession, TranslateSession, UI
config.js       key, models, mode, voice, hotwords, phrases — edit me
resume.html     your resume (edit me)
worker.js       Cloudflare Worker relay (WebRTC SDP + legacy WS)
wrangler.toml   worker deploy config
serve.mjs       dependency-free dev server + local SDP relay (npm run dev)
libs/qrcode.min.js  vendored QR generator (works in China, no CDN needed)
test-audio.wav  sample English clip used for testing
```

Cost note: realtime translation ≈ 7 tokens/s audio in + 12.5 tokens/s out;
turns mode ≈ 1k tokens per short turn. Either way, a full day at the fair is a
few RMB on pay-as-you-go.
