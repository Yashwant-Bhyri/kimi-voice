/* ============================================================
 *  JobFair Translator — configuration
 *  Edit the values below, or override them on the lobby screen
 *  (lobby values are saved in localStorage and take precedence).
 * ============================================================ */

const CONFIG = {
  /* --- Alibaba Cloud (DashScope / 百炼) --- */
  // Workspace-specific endpoints. Replace WORKSPACE_ID if you use a different 百炼 workspace.
  WORKSPACE_ID: "ws-cbbjgfmuoxyif3sm",
  REGION_HOST: "cn-beijing.maas.aliyuncs.com", // use "ap-southeast-1.maas.aliyuncs.com" for Singapore keys

  // Your DashScope API key. LEAVE THIS EMPTY in the shared/committed copy.
  // Three ways to supply the key (in priority order):
  //   1. Lobby → ⚙ API settings (saved only in THIS browser's localStorage).
  //   2. config.local.js next to this file — local-only secrets, gitignored,
  //      picked up by both the browser and the local relay (serve.mjs).
  //   3. A deployed relay (serve.mjs / Cloudflare worker.js) that holds the key
  //      server-side — then nobody's browser ever sees it.
  // Anything typed here IS visible to anyone who views the page source.
  API_KEY: "",

  /* --- Models --- */
  LIVE_MODEL: "qwen3.5-livetranslate-flash-realtime", // real-time interpretation
  // "qwen3.8-livetranslate-flash-realtime" also available — 3.5's default VAD
  // has proven snappier in live tests; switch here if you want to retry 3.8.
  ASR_MODEL: "qwen3-asr-flash-realtime",              // source-language transcript (3.5-model field)
  SUMMARY_MODEL: "qwen-plus",                         // post-call summary
  TURN_MODEL: "qwen3.5-omni-flash",                   // speech->speech translation (turns mode)

  /* Your self-introduction, in plain text. The live-translation model has
   * NO custom-prompt channel (verified against the Alibaba docs — only
   * HOTWORDS/corpus context is accepted), so this is injected into the
   * post-call SUMMARY model instead: it lets the summary correctly describe
   * your background, skills and projects from what was said in the call.
   * Keep it under ~300 words. Example below — replace with your own. */
  LIVE_PROMPT: "",
  // LIVE_PROMPT: "My name is Yash. I am a final-year software engineering
  //   student from India studying at HKU. I build full-stack and AI products
  //   (React/Node/Python, LLM integrations, browser extensions). I am looking
  //   for new-grad software engineer roles starting June 2027.",

  /* --- Transport mode ---
   * "webrtc"  (default): streaming translation on the fly, browser-native
   *           WebRTC to qwen3.5-livetranslate-flash-realtime. Needs a tiny
   *           signaling relay for the SDP exchange (serve.mjs locally;
   *           worker.js on Cloudflare in production — see README).
   * "turns":  bulletproof fallback — hold to talk, release, one HTTPS call
   *           returns translated text + speech. No relay needed at all.
   * "live":   legacy WebSocket streaming via PROXY_URL. */
  MODE: "turns", // "turns" works everywhere instantly (recommended for the fair);
                 // "webrtc" needs a signaling relay (same-origin serve.mjs or
                 // SIGNALING_URL worker) — config.local.js sets it for local dev.
  SIGNALING_URL: "", // e.g. "https://jobfair-translate.your-account.workers.dev" —
                     // relays WebRTC signaling AND chat (turns mode + summary),
                     // so the API key never reaches any browser. Empty = same-origin relay (local dev).

  /* --- WebSocket proxy (only used by legacy "live" mode) --- */
  PROXY_URL: "",

  /* --- Phone-to-phone bridge (Alibaba Function Compute — see bridge-aliyun.js)
   * Paste your FC HTTP trigger URL here (or in ⚙ settings) and every translated
   * turn (text + voice) is delivered to the OTHER phone in the room:
   * the recruiter hears Chinese on THEIR phone, you hear English on YOURS.
   * Empty = each phone only plays its own translations locally. */
  BRIDGE_URL: "https://jobfair-bridge-igdrkwwwbn.cn-hangzhou.fcapp.run",

  /* --- Voice --- */
  VOICE: "Tina",                 // output voice when voice clone is off
  ENABLE_VOICE_CLONE: false,     // clone YOUR voice into the translated speech
  VOICE_CLONE_FREQUENCY: "once", // "once" (single speaker) or "always" (multi-speaker)

  /* --- Translation hotwords (source phrase -> fixed translation) --- */
  HOTWORDS: {
    // "Your Full Name": "中文名 or fixed transliteration",
    // "Some Product": "固定译法"
  },

  /* --- Candidate identity (shown on the recruiter's screen) --- */
  CANDIDATE_NAME: "Alex",
  CANDIDATE_HEADLINE: "Software Engineering Graduate",
  // Your Chinese-side name shown to recruiters (helps the hotwords too):
  CANDIDATE_NAME_ZH: "亚历克斯",

  /* --- Quick phrases for the offline fallback panel (candidate side) ---
   * The first three are the curated self-introduction, split into parts so
   * you control the pacing — each tap speaks ONE part (they queue in order,
   * never crumpled) and posts it to the recruiter's transcript. Edit the
   * facts below to match your situation before the fair. */
  PHRASES: [
    { label: "Intro · Part 1 of 3",
      zh: "感谢您今天的时间。我叫 Yash，是香港中文大学计算机科学与人工智能专业的大四学生，2027 年毕业。作为国际学生，我符合 IANG 签证的申请条件，可以在香港工作。我还获得了学校和广东省政府提供的全额奖学金。",
      en: "Thank you for your time today. My name is Yash. I'm a fourth-year Computer Science and Artificial Intelligence major at The Chinese University of Hong Kong, graduating in 2027. As an international student I'm eligible for the IANG visa, which lets me work in Hong Kong. I'm also on a full scholarship from the university and the Guangdong government." },
    { label: "Intro · Part 2 of 3",
      zh: "我有一年以上的相关经验。最近我在万兴科技（Wondershare，Filmora 的开发公司）担任 AI 智能体研发实习生，负责构建多智能体系统、检索层、提示词链工程和智能体运行时。在此之前，我在深圳担任 AI 模型工程师，从事经典机器学习与 DSP 特征提取、模型微调，以及在自研 NPU 上进行量化剪枝后的端侧部署。此外，我还参与了约六个月共四个研究项目，主要方向是大语言模型、视觉语言动作模型与机器人技术，最近专注于大模型后训练与推理优化。",
      en: "I have over twelve months of experience. Most recently I was an AI Agent Engineering R&D intern at Wondershare, the company behind Filmora, where I built multi-agent systems, retrieval layers, prompt harnesses, and agent runtimes. Before that, in Shenzhen, I worked as an AI model engineer on classical ML and DSP feature extraction, model fine-tuning, and deployment on custom NPUs with quantization and pruning. I've also done about six months of research across four projects, mostly on large language models, vision-language-action models, and robotics — recently post-training and inference optimization." },
    { label: "Intro · Part 3 of 3",
      zh: "我的职业方向主要有三个：一是 AI 应用与智能体工程；二是 AI 系统工程，包括大模型后训练、推理优化和 GPU 部署；三是 AI/ML 工程，包括模型微调、评测、基准测试以及提示词与上下文工程。我希望找到 2027 年入职的全职岗位，香港或深圳均可。另外，我也愿意从 1 月中旬到 7 月底做全职实习，每周 3 到 4 天——如果合作愉快，希望能有机会转正。",
      en: "I'm mainly looking at three directions: AI application and agent engineering; AI systems engineering — post-training, inference optimization, and GPU deployment; and AI/ML engineering — fine-tuning, evaluation, benchmarking, and prompt and context engineering. I'm looking for a full-time position starting 2027, in Hong Kong or Shenzhen. I'm also open to a full-time internship from mid-January to the end of July, three to four days a week — and if it goes well, I'd love the chance to convert to full-time." },
    { zh: "你好，很高兴见到你！", en: "Hello, nice to meet you!" },
    { zh: "我是应届毕业生，主修软件工程。", en: "I am a fresh graduate majoring in software engineering." },
    { zh: "我对贵公司的这个岗位非常感兴趣。", en: "I am very interested in this position at your company." },
    { zh: "这是我的简历，请您看一下。", en: "Here is my resume, please take a look." },
    { zh: "我可以用英语和您交流吗？这个应用会帮我翻译。", en: "I can communicate in English — this app translates for us." },
    { zh: "方便加一下您的微信吗？", en: "May I add you on WeChat?" },
    { zh: "请问后续的面试流程是怎样的？", en: "What is the next step in the interview process?" },
    { zh: "谢谢您的宝贵时间！", en: "Thank you for your time!" }
  ],

  /* --- Recruiter-side quick phrases (ZH -> spoken EN) --- */
  GUEST_PHRASES: [
    { zh: "请介绍一下你自己。", en: "Please introduce yourself." },
    { zh: "你为什么想加入我们公司？", en: "Why do you want to join our company?" },
    { zh: "你有哪些项目经验？", en: "What project experience do you have?" },
    { zh: "你的期望薪资是多少？", en: "What are your salary expectations?" },
    { zh: "我们会在一周内联系你。", en: "We will contact you within a week." }
  ]
};
