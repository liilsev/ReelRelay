import { handleTelegramAuth, readSession } from "./telegram-auth";

// Telegram Bot API requests use the local Railway endpoint from wrangler.toml.
export interface Env {
  BOT_TOKEN: string;
  GITHUB_TOKEN: string;
  GITHUB_OWNER: string;
  GITHUB_REPO: string;
  ALLOWED_USER_ID: string;
  WEBHOOK_SECRET: string;
  TELEGRAM_API_BASE_URL?: string;
  CATALOG_ADMIN_SECRET?: string;
  CANDY_API_SECRET?: string;
  GEMINI_API_KEY?: string;
  TELEGRAM_OIDC_CLIENT_ID: string;
  TELEGRAM_OIDC_CLIENT_SECRET: string;
  WEBHOOK_DEDUP: DurableObjectNamespace;
}

type TelegramMessage = {
  message_id: number;
  text?: string;
  caption?: string;
  entities?: Array<{ type?: string; offset?: number; length?: number; url?: string }>;
  caption_entities?: Array<{ type?: string; offset?: number; length?: number; url?: string }>;
  chat: { id: number; type: string };
  from?: { id: number };
  forward_origin?: { type: string; chat?: { id: number; title?: string; username?: string; type?: string } };
  reply_to_message?: { text?: string };
};
type TelegramCallback = {
  id: string;
  data?: string;
  from: { id: number };
  message?: { chat: { id: number }; message_id: number };
};
type TelegramChatMemberUpdate = { chat: { id: number; type: string; title?: string; username?: string }; new_chat_member: { status: string; user: { id: number } } };
type TelegramUpdate = { update_id: number; message?: TelegramMessage; callback_query?: TelegramCallback; my_chat_member?: TelegramChatMemberUpdate };

type Draft = { kind: "video" | "playlist"; mediaType: string; category: string; language: string; audio: string; subtitles: string };
const MEDIA_TYPES = [{t:"📺 VOD",v:"VOD"},{t:"🔥 Short drama",v:"Short drama"},{t:"🎬 Series short drama",v:"Series short drama"},{t:"🎵 Music",v:"Music"}];
const CATEGORIES = [{t:"⚔️ Action",v:"Action"},{t:"🗺️ Adventure",v:"Adventure"},{t:"🎨 Animation",v:"Animation"},{t:"😂 Comedy",v:"Comedy"},{t:"🕵️ Crime",v:"Crime"},{t:"🎭 Drama",v:"Drama"},{t:"🧙 Fantasy",v:"Fantasy"},{t:"👻 Horror",v:"Horror"},{t:"🔍 Mystery",v:"Mystery"},{t:"💕 Romance",v:"Romance"},{t:"🚀 Sci-Fi",v:"Sci-Fi"},{t:"😱 Thriller",v:"Thriller"},{t:"⚔️ War",v:"War"},{t:"🤠 Western",v:"Western"},{t:"🎵 Musical",v:"Musical"},{t:"📚 Biography",v:"Biography"},{t:"🏛️ History",v:"History"},{t:"🏟️ Sport",v:"Sport"},{t:"🌍 Reality",v:"Reality"},{t:"🧩 Other",v:"Other"},{t:"➖ Not specified",v:"Not specified"}];
const LANGUAGES = [{t:"🇬🇧 English",v:"en"},{t:"🇫🇷 French",v:"fr"},{t:"🇸🇦 Arabic",v:"ar"},{t:"🇹🇳 Tunisian Arabic",v:"tn"},{t:"🌍 Other language",v:"other"}];
const SUBTITLES = [{t:"No subtitles",v:"none"},{t:"🇬🇧 English",v:"en"},{t:"🇫🇷 French",v:"fr"},{t:"🇸🇦 Arabic",v:"ar"},{t:"🌐 Multiple languages",v:"multi"},{t:"Other",v:"other"}];

async function telegramCall(env: Env, method: string, payload: Record<string, unknown>) {
  const base = (env.TELEGRAM_API_BASE_URL || "https://api.telegram.org").replace(/\/+$/, "");
  const response = await fetch(`${base}/bot${env.BOT_TOKEN}/${method}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload),
  });
  const data: any = await response.json().catch(() => ({}));
  if (!response.ok || data.ok === false) throw new Error(`Telegram API ${method} failed: ${JSON.stringify(data).slice(0, 300)}`);
  return data.result;
}
async function reply(env: Env, chatId: number, text: string, extra: Record<string, unknown> = {}) {
  return telegramCall(env, "sendMessage", { chat_id: chatId, text, disable_web_page_preview: true, ...extra });
}
function keyboard(rows: {text:string;data:string}[][]) {
  return { inline_keyboard: rows.map(row => row.map(b => ({ text: b.text, callback_data: b.data }))) };
}
function mainMenu() {
  return {
    keyboard: [
      [{ text: "➕ Add content" }, { text: "📊 Status" }],
      [{ text: "📚 Catalog" }, { text: "❔ Help" }],
    ],
    resize_keyboard: true,
    is_persistent: true,
  };
}
async function answerCallback(env: Env, id: string) {
  await telegramCall(env, "answerCallbackQuery", { callback_query_id: id });
}
async function cancelWorkflow(env: Env, workflow: string, since: number) {
  const headers = { accept: "application/vnd.github+json", authorization: "Bearer " + env.GITHUB_TOKEN, "x-github-api-version": "2022-11-28", "user-agent": "ReelRelay-Telegram-Bot" };
  const base = "https://api.github.com/repos/" + env.GITHUB_OWNER + "/" + env.GITHUB_REPO;
  const list = await fetch(base + "/actions/runs?per_page=20", { headers });
  if (!list.ok) throw new Error("Could not find active jobs (GitHub HTTP " + list.status + "). Check GITHUB_TOKEN Actions read/write access.");
  const data: any = await list.json();
  const run = (data.workflow_runs || []).filter((item: any) => item.path === ".github/workflows/" + workflow && ["in_progress", "queued"].includes(item.status) && Math.floor(Date.parse(item.created_at) / 1000) >= since - 5).sort((a: any, b: any) => Date.parse(b.created_at) - Date.parse(a.created_at))[0];
  if (!run) return false;
  const response = await fetch(base + "/actions/runs/" + run.id + "/cancel", { method: "POST", headers });
  if (response.status !== 202 && response.status !== 409) throw new Error("GitHub could not cancel the job (HTTP " + response.status + "). Check GITHUB_TOKEN Actions write permission.");
  return response.status === 202;
}
async function dispatch(env: Env, workflow: string, inputs: Record<string,string>) {
  const endpoint = `https://api.github.com/repos/${env.GITHUB_OWNER}/${env.GITHUB_REPO}/actions/workflows/${workflow}/dispatches`;
  const response = await fetch(endpoint, {
    method: "POST",
    headers: { accept: "application/vnd.github+json", authorization: `Bearer ${env.GITHUB_TOKEN}`,
      "content-type": "application/json", "x-github-api-version": "2022-11-28", "user-agent": "ReelRelay-Telegram-Bot" },
    body: JSON.stringify({ ref: "main", inputs }),
  });
  if (response.status !== 204) throw new Error(`GitHub workflow dispatch failed (${response.status}): ${(await response.text()).slice(0,300)}`);
}
function isMyDramaUrl(raw: string): boolean {
  try {
    const host = new URL(raw).hostname.toLowerCase().replace(/\.$/, "");
    return host === "my-drama.com" || host.endsWith(".my-drama.com");
  } catch { return false; }
}
function isGoodShortEpisodePage(raw: string): boolean {
  try {
    const url = new URL(raw);
    const host = url.hostname.toLowerCase().replace(/^www\./, "").replace(/\.$/, "");
    const directMedia = /\.(mp4|m4v|mov|mkv|webm|m3u8|mpd)$/i.test(url.pathname);
    return (host === "goodshort.com" || host.endsWith(".goodshort.com")) && url.pathname.toLowerCase().includes("/episode/") && !directMedia;
  } catch { return false; }
}

function describeGoodShortEpisodePage(raw: string): { title: string; episode: string } {
  const url = new URL(raw);
  const parts = url.pathname.split("/").filter(Boolean);
  const episodePart = parts[parts.length - 1] || "";
  const episodeMatch = episodePart.match(/^(\d{1,4})-/);
  const slug = parts.length >= 2 ? parts[parts.length - 2] : "Unknown drama";
  const title = decodeURIComponent(slug)
    .replace(/-\d{6,}$/, "")
    .replace(/[-_]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/\b\w/g, c => c.toUpperCase()) || "Unknown drama";
  return { title: title.slice(0, 180), episode: episodeMatch ? episodeMatch[1].replace(/^0+(?=\d)/, "") : "unknown" };
}
function safeMediaUrl(raw: string): string | null {
  // Telegram replies can include surrounding whitespace or punctuation copied
  // alongside a link. Extract the URL instead of requiring the whole message
  // to be exactly one URL.
  const match = raw.trim().match(/https?:\/\/[^\s<>]+/i);
  if (!match) return null;
  const candidate = match[0].replace(/[),.!?;:'"\\]}>]+$/g, "");
  try {
    const u = new URL(candidate);
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    if (u.username || u.password || ["localhost","127.0.0.1","0.0.0.0"].includes(u.hostname.toLowerCase())) return null;
    return u.toString();
  } catch { return null; }
}

// ReelRelay Smart Brain: metadata-first classification with Gemini fallback.
type SmartAnalysis = { mediaType:string; category:string; language:string; audio:string; subtitles:string; confidence:number; reason:string };
function youtubeVideoId(url:URL):string {
  const host=url.hostname.toLowerCase().replace(/^www\./,"");
  if(host==="youtu.be") return url.pathname.split("/").filter(Boolean)[0]||"";
  return url.searchParams.get("v")||"";
}
function extractMeta(html:string,key:string):string {
  for(const match of html.matchAll(/<meta\b[^>]*>/gi)){
    const tag=match[0];
    const name=tag.match(/\b(?:property|name)=["']([^"']+)["']/i)?.[1];
    const value=tag.match(/\bcontent=["']([^"']*)["']/i)?.[1];
    if(name===key&&value) return value.replace(/&amp;/g,"&").replace(/&quot;/g,'"').replace(/&#39;/g,"'").replace(/&lt;/g,"<").replace(/&gt;/g,">").slice(0,5000);
  }
  return "";
}
async function getVideoMetadata(rawUrl:string):Promise<any> {
  const url=new URL(rawUrl), videoId=youtubeVideoId(url);
  const data:any={url:rawUrl,videoId,playlistId:url.searchParams.get("list")||"",title:"",description:"",channel:"",thumbnail:"",tags:[],hashtags:[]};
  if(videoId&&/^[A-Za-z0-9_-]{11}$/.test(videoId)){
    try{
      const response=await fetch("https://www.youtube.com/oembed?format=json&url="+encodeURIComponent("https://www.youtube.com/watch?v="+videoId),{signal:AbortSignal.timeout(10000)});
      if(response.ok){const item:any=await response.json();data.title=item.title||"";data.channel=item.author_name||"";data.thumbnail=item.thumbnail_url||"";}
    }catch{}
    try{
      const response=await fetch("https://www.youtube.com/watch?v="+videoId,{headers:{"accept-language":"en-US,en;q=0.9"},signal:AbortSignal.timeout(12000)});
      if(response.ok){
        const html=(await response.text()).slice(0,1500000);
        data.description=extractMeta(html,"og:description")||extractMeta(html,"description");
        data.title=data.title||extractMeta(html,"og:title");
        data.thumbnail=data.thumbnail||extractMeta(html,"og:image");
        const keywordMatch=html.match(/"keywords"\s*:\s*\[([^\]]*)\]/);
        if(keywordMatch)data.tags=[...keywordMatch[1].matchAll(/"([^"]+)"/g)].map(x=>x[1]).slice(0,40);
      }
    }catch{}
  }
  const combined=[data.title,data.description,...data.tags].join(" ");
  data.hashtags=[...new Set([...combined.matchAll(/#[\p{L}\p{N}_]+/gu)].map(m=>m[0].toLowerCase()))].slice(0,30);
  return data;
}
async function classifyWithGemini(env:Env,metadata:any,hashtags:string[]):Promise<SmartAnalysis>{
  const fallback:SmartAnalysis={mediaType:"VOD",category:"Other",language:"unknown",audio:"unknown",subtitles:"unknown",confidence:0,reason:"AI unavailable; safe defaults used."};
  if(!env.GEMINI_API_KEY)return fallback;
  const prompt=[
    "Classify this media link for a Telegram media catalog. Use ONLY supplied metadata. Never invent audio language, dubbing, subtitles, year, season, episode, synopsis, or media type. If not evidenced, use unknown. A title or language hashtag is not proof of spoken audio language.",
    "Allowed mediaType: VOD, Short drama, Series short drama, Music.",
    "Allowed category: Action, Adventure, Animation, Comedy, Crime, Drama, Fantasy, Horror, Mystery, Romance, Sci-Fi, Thriller, War, Western, Musical, Biography, History, Sport, Reality, Other.",
    "Detect the actual spoken language and subtitle languages across ALL languages, not only English/French/Arabic. Return ISO 639-1 two-letter codes where available (examples: en, fr, ar, zh, ja, ko, es, pt, de, it, ru, hi, tr, id, th, vi, fa, ur, bn, pl, nl, sv, no, da, fi, el, he, uk, ro, hu, cs, bg, sr, hr, sw, ms, fil). Use tn only for clearly Tunisian Arabic; use other only when a language is identifiable but has no suitable code, and unknown when evidence is insufficient. For subtitles, return a single ISO code, multi when several are explicitly evidenced, none only when confirmed, otherwise unknown.",
    "Classify short-form scripted narrative dramas as Short drama, including mini drama, micro drama, vertical drama, Chinese short drama, and episodic mobile dramas. Treat explicit metadata hashtags such as #shortdrama, #minidrama, #microdrama, #verticaldrama, and clear title/description phrases as strong evidence; do not require the word episodic if the content is clearly a short drama. Choose Series short drama only when metadata clearly indicates a multi-episode collection/series. Do not classify ordinary short clips, trailers, or short films as Short drama merely because they are brief. Music only for an actual music video/song. Anime maps to VOD + Animation. Confidence is 0-1.",
    "Metadata: "+JSON.stringify(metadata).slice(0,10000),
    "Message hashtags (user hints): "+hashtags.join(" "),
    'Return JSON only: {"mediaType":"VOD","category":"Other","language":"unknown","audio":"unknown","subtitles":"unknown","confidence":0.0,"reason":"brief evidence"}'
  ].join("\n");
  const response=await fetch("https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent",{
    method:"POST",headers:{"content-type":"application/json","x-goog-api-key":env.GEMINI_API_KEY},
    body:JSON.stringify({contents:[{parts:[{text:prompt}]}],generationConfig:{responseMimeType:"application/json",temperature:0.1,maxOutputTokens:500}}),
    signal:AbortSignal.timeout(20000)
  });
  if(!response.ok)throw new Error("Gemini API returned HTTP "+response.status);
  const payload:any=await response.json();
  const raw=payload.candidates?.[0]?.content?.parts?.map((part:any)=>part.text||"").join("")||"";
  const parsed=JSON.parse(raw);
  const types=["VOD","Short drama","Series short drama","Music"], categories=CATEGORIES.map(x=>x.v);
  const languages=["en","fr","ar","tn","zh","ja","ko","es","pt","de","it","ru","hi","tr","id","th","vi","fa","ur","bn","pl","nl","sv","no","da","fi","el","he","uk","ro","hu","cs","bg","sr","hr","sw","ms","fil","other","unknown"], audios=["original","dubbed","unknown"], subs=["none","multi","other","unknown",...languages.filter(x=>!["other","unknown"].includes(x))];
  return {
    mediaType:types.includes(parsed.mediaType)?parsed.mediaType:"VOD",
    category:categories.includes(parsed.category)?parsed.category:"Other",
    language:languages.includes(parsed.language)?parsed.language:"unknown",
    audio:audios.includes(parsed.audio)?parsed.audio:"unknown",
    subtitles:subs.includes(parsed.subtitles)?parsed.subtitles:"unknown",
    confidence:Math.max(0,Math.min(1,Number(parsed.confidence)||0)),
    reason:String(parsed.reason||"").slice(0,240)
  };
}
function detectShortDramaEvidence(metadata:any):SmartAnalysis["mediaType"]|null{
  // Search ordinary title/description/tags as well as hashtags. Match common
  // short-drama wording in English, Arabic, French, and Chinese.
  const evidence=[metadata?.title,metadata?.description,...(Array.isArray(metadata?.tags)?metadata.tags:[]),...(Array.isArray(metadata?.hashtags)?metadata.hashtags:[])].filter(Boolean).join(" ").toLowerCase();
  const explicit=/(#shortdrama|#minidrama|#microdrama|#verticaldrama|short[\s_-]*drama|mini[\s_-]*drama|micro[\s_-]*drama|vertical[\s_-]*drama|short-form[\s_-]*drama|episodic[\s_-]*short[\s_-]*drama|mobile[\s_-]*drama|drama[\s_-]*series|short[\s_-]*series|مسلسلات?\s*قصيرة|دراما\s*قصيرة|دراما\s*قصيره|مسلسل\s*قصير|مسلسلات\s*قصيره|ميني\s*دراما|دراما\s*عمودية|短剧|短劇|微短剧|微短劇)/iu.test(evidence)
    || ["reelshort","dramabox","shortmax","flex tv","flextv","netshort","goodshort"].some(name=>evidence.includes(name));
  if(!explicit)return null;
  const hasSeriesEvidence=/(episode|episodes|ep\.?\s*\d+|season|chapter|part\s*\d+|series|complete\s*drama|حلقة|الحلقة|الحلقات|الموسم|موسم\s*\d+|الجزء|جزء\s*\d+|第\s*\d+\s*[集季]|全集)/iu.test(evidence);
  return hasSeriesEvidence?"Series short drama":"Short drama";
}
function applyUserHashtags(result:SmartAnalysis,hashtags:string[]):SmartAnalysis{
  const rules:Record<string,any>={
    anime:{mediaType:"VOD",category:"Animation"},animation:{category:"Animation"},movie:{mediaType:"VOD"},film:{mediaType:"VOD"},vod:{mediaType:"VOD"},
    shortdrama:{mediaType:"Short drama"},short_drama:{mediaType:"Short drama"},minidrama:{mediaType:"Short drama"},microdrama:{mediaType:"Short drama"},verticaldrama:{mediaType:"Short drama"},seriesdrama:{mediaType:"Series short drama"},
    music:{mediaType:"Music",category:"Musical"},documentary:{mediaType:"VOD",category:"Other"},
    action:{category:"Action"},comedy:{category:"Comedy"},drama:{category:"Drama"},horror:{category:"Horror"},
    romance:{category:"Romance"},thriller:{category:"Thriller"},crime:{category:"Crime"},fantasy:{category:"Fantasy"},scifi:{category:"Sci-Fi"}
  };
  const next={...result};
  for(const item of hashtags){const rule=rules[item.replace(/^#/,"").toLowerCase()];if(rule){if(rule.mediaType)next.mediaType=rule.mediaType;if(rule.category)next.category=rule.category;}}
  return next;
}
async function autoProcessLink(env:Env,chatId:number,targetChatId:number,rawUrl:string,messageText:string):Promise<boolean>{
  const parsedUrl=new URL(rawUrl),videoId=youtubeVideoId(parsedUrl);
  const isPlaylist=!!parsedUrl.searchParams.get("list")&&!videoId||parsedUrl.pathname.toLowerCase()==="/playlist";
  const hashtags=[...new Set([...messageText.matchAll(/#[\p{L}\p{N}_]+/gu)].map(m=>m[0].toLowerCase()))].slice(0,20);
  const status=await reply(env,chatId,"🧠 ReelRelay Smart Brain is analyzing the link…");
  try{
    const metadata=await getVideoMetadata(rawUrl);
    const allHints=[...new Set([...hashtags,...(Array.isArray(metadata.hashtags)?metadata.hashtags:[])])];
    let analysis=await classifyWithGemini(env,metadata,allHints);
    const dramaEvidence=detectShortDramaEvidence(metadata);
    if(dramaEvidence){analysis={...analysis,mediaType:dramaEvidence,confidence:Math.max(analysis.confidence,0.8),reason:"Short-drama format identified from title, description, tags, or platform metadata."};}
    // Apply metadata hashtags first, then the sender's hashtags so explicit user hints win.
    analysis=applyUserHashtags(analysis,Array.isArray(metadata.hashtags)?metadata.hashtags:[]);
    analysis=applyUserHashtags(analysis,hashtags);
    const common={chat_id:String(targetChatId),media_type:analysis.mediaType,category:analysis.category,audio_language:analysis.language,audio_type:analysis.audio,subtitles:analysis.subtitles};
    if(isPlaylist)await dispatch(env,"telegram-mirror.yml",{playlist_url:rawUrl,...common});
    else await dispatch(env,"telegram-download.yml",{url:rawUrl,...common});    const confidence=analysis.confidence>=0.65?"High":analysis.confidence>=0.4?"Medium":"Low";
    const message="✅ Smart Brain analysis complete\n\n"+(metadata.title?"🎬 "+metadata.title+"\n":"")+"Type: "+analysis.mediaType+"\nCategory: "+analysis.category+"\nAudio: "+analysis.language+" · "+analysis.audio+"\nSubtitles: "+analysis.subtitles+"\nConfidence: "+confidence+(hashtags.length?"\nYour hashtags: "+hashtags.join(" "):"")+"\n\n🚀 "+(isPlaylist?"Playlist import":"Download")+" queued.\n"+analysis.reason;
    await telegramCall(env,"editMessageText",{chat_id:chatId,message_id:status.message_id,text:message});
    return true;
  }catch(error){
    const reason=error instanceof Error?error.message:"Unknown error";
    await telegramCall(env,"editMessageText",{chat_id:chatId,message_id:status.message_id,text:"⚠️ Smart Brain couldn't complete the analysis: "+reason.slice(0,400)+"\nNo job was queued. Check Gemini configuration and try again."});
    return false;
  }
}
function parseDraft(text: string): Draft | null {
  const marker = text.split("\n").find(line => line.startsWith("RR_META|"));
  if (!marker) return null;
  const [,kind,mediaType,category,language,audio,subtitles] = marker.split("|");
  if (!["video","playlist"].includes(kind) || !mediaType || !category || !language || !audio || !subtitles) return null;
  return { kind: kind as Draft["kind"], mediaType, category, language, audio, subtitles };
}
async function askMediaType(env: Env, chatId: number, kind: Draft["kind"]) {
  await reply(env, chatId, "Choose the video type:", { reply_markup: keyboard(MEDIA_TYPES.map(x => [{text:x.t,data:`rr|type|${kind}|${encodeURIComponent(x.v)}`}])) });
}
function genreMask(selected: number[]) {
  return selected.reduce((mask, index) => mask | (1 << index), 0).toString(36);
}
function genresFromMask(raw: string) {
  const mask = parseInt(raw || "0", 36) || 0;
  return CATEGORIES.filter((_, index) => (mask & (1 << index)) !== 0).map(item => item.v);
}
async function askGenres(env: Env, chatId: number, kind: Draft["kind"], mediaType: string, selected: number[] = []) {
  const mask = genreMask(selected);
  const rows = CATEGORIES.map((item, index) => [{
    text: selected.includes(index) ? "✅ " + item.t : item.t,
    data: `rr|genre|${kind}|${encodeURIComponent(mediaType)}|${mask}|${index}`
  }]);
  rows.push([{ text: `➡️ Done (${selected.length} selected)`, data: `rr|genreDone|${kind}|${encodeURIComponent(mediaType)}|${mask}` }]);
  await reply(env, chatId, "Choose one or more genres, then tap Done:", { reply_markup: keyboard(rows) });
}
async function askLanguage(env: Env, chatId: number, draft: Draft) {
  await reply(env, chatId, "Choose the spoken audio language:", { reply_markup: keyboard(LANGUAGES.map(x => [{text:x.t,data:`rr|lang|${draft.kind}|${encodeURIComponent(draft.mediaType)}|${draft.category}|${x.v}`}])) });
}
async function askAudioType(env: Env, chatId: number, draft: Draft) {
  await reply(env, chatId, "Choose the audio version:", { reply_markup: keyboard([[{text:"🎙️ Original",data:`rr|audio|${draft.kind}|${encodeURIComponent(draft.mediaType)}|${draft.category}|${draft.language}|original`},{text:"🗣️ Dubbed",data:`rr|audio|${draft.kind}|${encodeURIComponent(draft.mediaType)}|${draft.category}|${draft.language}|dubbed`} ]]) });
}
async function askSubtitles(env: Env, chatId: number, draft: Draft) {
  await reply(env, chatId, "Choose subtitle languages:", { reply_markup: keyboard(SUBTITLES.map(x => [{text:x.t,data:`rr|sub|${draft.kind}|${encodeURIComponent(draft.mediaType)}|${draft.category}|${draft.language}|${draft.audio}|${x.v}`}])) });
}
async function askUrl(env: Env, chatId: number, draft: Draft) {
  const marker = [draft.kind,draft.mediaType,draft.category,draft.language,draft.audio,draft.subtitles].join("|");
  await reply(env, chatId,
    `Send the direct video/playlist URL as a reply to this message.\nType: ${draft.mediaType}\nCategory: ${draft.category}\nAudio: ${draft.language} · ${draft.audio}\nSubtitles: ${draft.subtitles}\n\nRR_META|${marker}`,
    { reply_markup: { force_reply: true, selective: true } });
}


async function catalogAdmin(request: Request, env: Env): Promise<Response> {
  const secret = env.CATALOG_ADMIN_SECRET || "";
  if (!secret || request.headers.get("authorization") !== "Bearer " + secret) {
    return Response.json({ error: "unauthorized" }, { status: 401 });
  }
  const headers = {
    accept: "application/vnd.github+json",
    authorization: "Bearer " + env.GITHUB_TOKEN,
    "x-github-api-version": "2022-11-28",
    "user-agent": "ReelRelay-Catalog-Admin",
  };
  const endpoint = "https://api.github.com/repos/" + env.GITHUB_OWNER + "/" + env.GITHUB_REPO + "/contents/data/catalog.json?ref=main";
  const current = await fetch(endpoint, { headers });
  if (!current.ok) return Response.json({ error: "catalog_read_failed", status: current.status }, { status: 502 });
  const file: any = await current.json();
  const bytes = Uint8Array.from(atob(String(file.content || "").replace(/\n/g, "")), c => c.charCodeAt(0));
  let catalog: any;
  try { catalog = JSON.parse(new TextDecoder().decode(bytes)); }
  catch { return Response.json({ error: "catalog_invalid" }, { status: 502 }); }
  if (!Array.isArray(catalog.videos)) catalog.videos = [];
  if (request.method === "GET") {
    return Response.json({ total_videos: catalog.videos.length, videos: catalog.videos });
  }
  if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
  let body: any;
  try { body = await request.json(); } catch { return Response.json({ error: "bad_json" }, { status: 400 }); }
  if (body.action === "delete") {
    const id = typeof body.id === "string" ? body.id : "";
    if (!id) return Response.json({ error: "missing_id" }, { status: 400 });
    const before = catalog.videos.length;
    catalog.videos = catalog.videos.filter((video: any) => String(video?.id || "") !== id);
    if (catalog.videos.length === before) return Response.json({ error: "not_found" }, { status: 404 });
  } else if (body.action === "clear") {
    catalog.videos = [];
  } else {
    return Response.json({ error: "unsupported_action" }, { status: 400 });
  }
  catalog.total_videos = catalog.videos.length;
  catalog.generated_at = new Date().toISOString();
  const raw = JSON.stringify(catalog, null, 2) + "\n";
  const encoded = btoa(Array.from(new TextEncoder().encode(raw), b => String.fromCharCode(b)).join(""));
  const put = await fetch(endpoint.split("?")[0], {
    method: "PUT",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify({ message: "Admin: update ReelRelay catalog", content: encoded, sha: file.sha, branch: "main" }),
  });
  if (!put.ok) return Response.json({ error: "catalog_write_failed", status: put.status }, { status: 502 });
  return Response.json({ ok: true, total_videos: catalog.videos.length });
}


async function candyDramasApi(request: Request, env: Env): Promise<Response> {
  const cors = {
    "access-control-allow-origin": "*",
    "access-control-allow-methods": "GET, POST, OPTIONS",
    "access-control-allow-headers": "authorization, content-type",
    "cache-control": "no-store",
    "content-type": "application/json; charset=utf-8",
  };
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
  if (request.method !== "GET" && request.method !== "POST") {
    return Response.json({ error: "method_not_allowed" }, { status: 405, headers: cors });
  }
  const secret = env.CANDY_API_SECRET || "";
  if (!secret || request.headers.get("authorization") !== "Bearer " + secret) {
    return Response.json({ error: "unauthorized" }, { status: 401, headers: cors });
  }
  const headers = {
    accept: "application/vnd.github+json",
    authorization: "Bearer " + env.GITHUB_TOKEN,
    "x-github-api-version": "2022-11-28",
    "user-agent": "ReelRelay-Candy-Bridge",
  };
  const endpoint = "https://api.github.com/repos/" + env.GITHUB_OWNER + "/" + env.GITHUB_REPO + "/contents/data/dramas.json?ref=main";
  const current = await fetch(endpoint, { headers });
  if (!current.ok) return Response.json({ error: "dramas_read_failed", status: current.status }, { status: 502, headers: cors });
  const file: any = await current.json();
  const bytes = Uint8Array.from(atob(String(file.content || "").replace(/\n/g, "")), c => c.charCodeAt(0));
  let catalog: any;
  try { catalog = JSON.parse(new TextDecoder().decode(bytes)); }
  catch { return Response.json({ error: "dramas_catalog_invalid" }, { status: 502, headers: cors }); }
  if (!Array.isArray(catalog.dramas)) catalog.dramas = [];
  if (request.method === "GET") {
    return Response.json({ version: catalog.version || 1, total_dramas: catalog.dramas.length, dramas: catalog.dramas }, { headers: cors });
  }
  let body: any;
  try { body = await request.json(); } catch { return Response.json({ error: "bad_json" }, { status: 400, headers: cors }); }
  if (!body || body.action !== "upsert" || !body.drama || typeof body.drama !== "object") {
    return Response.json({ error: "unsupported_action" }, { status: 400, headers: cors });
  }
  const input = body.drama;
  const cleanText = (value: unknown, max: number) => typeof value === "string" ? value.trim().slice(0, max) : "";
  const id = cleanText(input.id, 120);
  const title = cleanText(input.title, 240);
  const sourceUrl = cleanText(input.source_url, 2048);
  if (!id || !title || !sourceUrl) return Response.json({ error: "id_title_and_source_url_required" }, { status: 400, headers: cors });
  let parsedSource: URL;
  try { parsedSource = new URL(sourceUrl); } catch { return Response.json({ error: "invalid_source_url" }, { status: 400, headers: cors }); }
  if (!["http:", "https:"].includes(parsedSource.protocol) || parsedSource.username || parsedSource.password) {
    return Response.json({ error: "invalid_source_url" }, { status: 400, headers: cors });
  }
  const safeOptionalUrl = (value: unknown) => {
    const raw = cleanText(value, 2048);
    if (!raw) return "";
    try { const u = new URL(raw); return ["http:", "https:"].includes(u.protocol) && !u.username && !u.password ? u.toString() : ""; }
    catch { return ""; }
  };
  const episodes = Array.isArray(input.episodes) ? input.episodes.slice(0, 2000).map((episode: any) => ({
    number: Math.max(0, Math.floor(Number(episode?.number) || 0)),
    title: cleanText(episode?.title, 240),
    page_url: safeOptionalUrl(episode?.page_url),
    media_url: safeOptionalUrl(episode?.media_url),
    subtitles: Array.isArray(episode?.subtitles) ? episode.subtitles.slice(0, 20).map((sub: any) => ({
      language: cleanText(sub?.language, 32),
      url: safeOptionalUrl(sub?.url),
      format: cleanText(sub?.format, 16),
    })).filter((sub: any) => sub.url) : [],
  })).filter((episode: any) => episode.number > 0) : [];
  const drama = {
    id,
    title,
    type: cleanText(input.type || "Short drama", 48),
    source_site: cleanText(input.source_site || parsedSource.hostname, 160),
    source_url: parsedSource.toString(),
    poster: safeOptionalUrl(input.poster),
    description: cleanText(input.description, 5000),
    genres: Array.isArray(input.genres) ? input.genres.slice(0, 20).map((x: unknown) => cleanText(x, 48)).filter(Boolean) : [],
    total_episodes: Math.max(episodes.length, Math.floor(Number(input.total_episodes) || 0)),
    episodes,
    updated_at: new Date().toISOString(),
  };
  const existing = catalog.dramas.findIndex((item: any) => String(item?.id || "") === id);
  if (existing >= 0) {
    const previous = catalog.dramas[existing];
    drama.episodes = episodes.length ? episodes : (Array.isArray(previous.episodes) ? previous.episodes : []);
    drama.total_episodes = Math.max(drama.total_episodes, drama.episodes.length);
    catalog.dramas[existing] = { ...previous, ...drama };
  } else {
    catalog.dramas.push({ ...drama, created_at: new Date().toISOString() });
  }
  catalog.version = 1;
  catalog.total_dramas = catalog.dramas.length;
  catalog.updated_at = new Date().toISOString();
  const raw = JSON.stringify(catalog, null, 2) + "\n";
  const encoded = btoa(Array.from(new TextEncoder().encode(raw), b => String.fromCharCode(b)).join(""));
  const put = await fetch(endpoint.split("?")[0], {
    method: "PUT",
    headers: { ...headers, "content-type": "application/json" },
    body: JSON.stringify({ message: "Candy Bridge: upsert drama " + id, content: encoded, sha: file.sha, branch: "main" }),
  });
  if (put.status === 409 || put.status === 422) return Response.json({ error: "catalog_write_conflict", retry: true }, { status: 409, headers: cors });
  if (!put.ok) return Response.json({ error: "dramas_write_failed", status: put.status }, { status: 502, headers: cors });
  return Response.json({ ok: true, action: existing >= 0 ? "updated" : "created", drama_id: id, total_dramas: catalog.dramas.length }, { headers: cors });
}


// Fail-closed channel routing: registry membership is only a candidate; Telegram verifies both admins at submit time.
type RegisteredChannel = { chat_id: number; title: string; added_at: string };
async function readRegisteredChannels(env: Env): Promise<{ channels: RegisteredChannel[]; sha?: string }> {
  const endpoint = `https://api.github.com/repos/${env.GITHUB_OWNER}/${env.GITHUB_REPO}/contents/data/telegram-channels.json?ref=main`;
  const response = await fetch(endpoint, { headers: { accept: "application/vnd.github+json", authorization: "Bearer " + env.GITHUB_TOKEN, "x-github-api-version": "2022-11-28", "user-agent": "ReelRelay-Telegram-Bot" } });
  if (response.status === 404) return { channels: [] };
  if (!response.ok) throw new Error("Could not read registered Telegram channels (GitHub HTTP " + response.status + ").");
  const file: any = await response.json();
  const raw = atob(String(file.content || "").replace(/\s/g, ""));
  const bytes = Uint8Array.from(raw, c => c.charCodeAt(0));
  const parsed = JSON.parse(new TextDecoder().decode(bytes));
  return { channels: Array.isArray(parsed.channels) ? parsed.channels : [], sha: file.sha };
}
async function writeRegisteredChannels(env: Env, channels: RegisteredChannel[], sha?: string): Promise<void> {
  const endpoint = `https://api.github.com/repos/${env.GITHUB_OWNER}/${env.GITHUB_REPO}/contents/data/telegram-channels.json`;
  const raw = JSON.stringify({ version: 1, channels }, null, 2) + "\n";
  const encoded = btoa(Array.from(new TextEncoder().encode(raw), b => String.fromCharCode(b)).join(""));
  const response = await fetch(endpoint, { method: "PUT", headers: { accept: "application/vnd.github+json", authorization: "Bearer " + env.GITHUB_TOKEN, "content-type": "application/json", "x-github-api-version": "2022-11-28", "user-agent": "ReelRelay-Telegram-Bot" }, body: JSON.stringify({ message: "Update registered Telegram bot-admin channels", content: encoded, ...(sha ? { sha } : {}), branch: "main" }) });
  if (!response.ok) throw new Error("Could not save registered Telegram channels (GitHub HTTP " + response.status + ").");
}
async function registerBotAdminChannel(env: Env, update: TelegramChatMemberUpdate): Promise<void> {
  if (!["channel", "supergroup"].includes(update.chat.type)) return;
  const me: any = await telegramCall(env, "getMe", {});
  if (Number(update.new_chat_member.user.id) !== Number(me.id)) return;
  for (let attempt = 0; attempt < 3; attempt++) {
    const current = await readRegisteredChannels(env);
    const channels = current.channels.filter(c => Number(c.chat_id) !== Number(update.chat.id));
    if (update.new_chat_member.status === "administrator" || update.new_chat_member.status === "creator") {
      channels.push({ chat_id: update.chat.id, title: update.chat.title || update.chat.username || String(update.chat.id), added_at: new Date().toISOString() });
    }
    try { await writeRegisteredChannels(env, channels, current.sha); return; }
    catch (error) { if (attempt === 2) throw error; }
  }
}
async function findEligibleDestination(env: Env, userId: number): Promise<RegisteredChannel | null> {
  const { channels } = await readRegisteredChannels(env);
  const me: any = await telegramCall(env, "getMe", {});
  for (const channel of channels) {
    try {
      const [botMember, userMember]: any[] = await Promise.all([
        telegramCall(env, "getChatMember", { chat_id: channel.chat_id, user_id: me.id }),
        telegramCall(env, "getChatMember", { chat_id: channel.chat_id, user_id: userId }),
      ]);      const botIsAdmin = botMember.status === "administrator" || botMember.status === "creator";
      const userIsAdmin = userMember.status === "administrator" || userMember.status === "creator";
      if (botIsAdmin && userIsAdmin) return channel;
    } catch { /* Fail closed if Telegram cannot verify either membership. */ }
  }
  return null;
}


// Atomic per-update Telegram webhook deduplication.
export class WebhookDeduplicator {
  private state: DurableObjectState;
  constructor(state: DurableObjectState) { this.state = state; }

  async fetch(request: Request): Promise<Response> {
    if (request.method !== "POST") return new Response("Method not allowed", { status: 405 });
    const claimed = await this.state.storage.transaction(async transaction => {
      if (await transaction.get<number>("claimed_at")) return false;
      await transaction.put("claimed_at", Date.now());
      return true;
    });
    if (!claimed) return new Response("Duplicate", { status: 409 });
    await this.state.storage.setAlarm(Date.now() + 24 * 60 * 60 * 1000);
    return new Response("Claimed", { status: 200 });
  }

  async alarm(): Promise<void> {
    await this.state.storage.deleteAll();
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    const authResponse = await handleTelegramAuth(request, env);
    if (authResponse) return authResponse;
    if (url.pathname === "/api/telegram/send") {
      if (request.method !== "POST") return Response.json({ error: "method_not_allowed" }, { status: 405 });
      const user = await readSession(request, env);
      if (!user) return Response.json({ error: "unauthorized" }, { status: 401 });
      let input: any;
      try { input = await request.json(); } catch { return Response.json({ error: "bad_json" }, { status: 400 }); }
      const messageText = typeof input?.text === "string" ? input.text.trim().slice(0, 4000) : "";
      const mediaUrl = safeMediaUrl(messageText);
      if (!mediaUrl) return Response.json({ error: "valid_http_url_required", description: "Send a valid http/https link." }, { status: 400 });
      const parsed = new URL(mediaUrl);
      if ((parsed.searchParams.has("list") && !parsed.searchParams.has("v")) || parsed.pathname.toLowerCase() === "/playlist") {
        return Response.json({ error: "playlist_not_supported", description: "Playlist publishing is temporarily disabled until its scheduled mirror can enforce the same channel-admin checks." }, { status: 400 });
      }
      const userId = Number(user.sub);
      if (!Number.isSafeInteger(userId)) return Response.json({ error: "invalid_telegram_user" }, { status: 401 });
      const destination = await findEligibleDestination(env, userId);
      if (!destination) {
        return Response.json({ error: "no_eligible_destination", description: "No eligible channel found. Both you and ReelRelay must be administrators in a registered channel. Nothing was posted." }, { status: 403 });
      }
      const processed = await autoProcessLink(env, userId, destination.chat_id, mediaUrl, messageText);
      return processed
        ? Response.json({ ok: true, queued: true, destination: destination.title })
        : Response.json({ error: "processing_failed", description: "ReelRelay could not queue this link. Check the bot reply for details." }, { status: 502 });
    }
    if (url.pathname === "/__rr-health") return Response.json({ ok: true, telegramApiBaseUrl: env.TELEGRAM_API_BASE_URL || "https://api.telegram.org" });
    if (url.pathname === "/api/dramas") return candyDramasApi(request, env);
    if (url.pathname === "/admin/catalog") return catalogAdmin(request, env);
    if (url.pathname === "/catalog" || url.pathname === "/catalog.json" || url.pathname === "/playlist.m3u" || url.pathname === "/playlist") {
      const isPlaylist = url.pathname === "/playlist.m3u" || url.pathname === "/playlist";
      const cors = { "access-control-allow-origin":"*", "access-control-allow-methods":"GET, HEAD, OPTIONS",
        "cache-control":"public, max-age=60, s-maxage=60", "content-type":isPlaylist ? "audio/x-mpegurl; charset=utf-8" : "application/json; charset=utf-8" };
      if (request.method === "OPTIONS") return new Response(null,{status:204,headers:cors});
      if (request.method !== "GET" && request.method !== "HEAD") return new Response("Method not allowed",{status:405,headers:cors});
      const endpoint = `https://api.github.com/repos/${env.GITHUB_OWNER}/${env.GITHUB_REPO}/contents/data/catalog.json?ref=main`;
      const result = await fetch(endpoint,{headers:{accept:"application/vnd.github.raw",authorization:`Bearer ${env.GITHUB_TOKEN}`,"x-github-api-version":"2022-11-28","user-agent":"ReelRelay-Catalog"}});
      if (!result.ok) return new Response(JSON.stringify({error:"catalog_unavailable",status:result.status}),{status:result.status,headers:cors});
      const raw = await result.text(); let catalog:any;
      try { catalog=JSON.parse(raw); } catch { return new Response(JSON.stringify({error:"catalog_invalid"}),{status:502,headers:cors}); }
      if (!isPlaylist) return new Response(request.method==="HEAD"?null:raw,{status:200,headers:{...cors,etag:result.headers.get("etag")||""}});
      const clean=(v:unknown)=>String(v??"").replace(/[\r\n"]/g," ").trim();
      const lines=["#EXTM3U"];
      for (const video of Array.isArray(catalog.videos)?catalog.videos:[]) {
        const stream=typeof video.playback_url==="string"?video.playback_url.trim():"";
        if (!stream.startsWith("https://")) continue;
        const title=clean(video.title||video.id||"Untitled");
        const logo=clean(video.thumbnail||"");
        const category=clean(video.category||"Other");
        const duration=video.duration!=null&&Number.isFinite(Number(video.duration))?Math.max(0,Math.floor(Number(video.duration))):-1;
        lines.push(`#EXTINF:${duration} tvg-id="${clean(video.id)}"${logo?` tvg-logo="${logo}"`:""} group-title="${category}",${title}`);
        lines.push(stream);
      }
      const body=lines.join("\n")+"\n";
      return new Response(request.method==="HEAD"?null:body,{status:200,headers:{...cors,"content-length":String(new TextEncoder().encode(body).length)}});
    }
    if (request.method !== "POST") return new Response("ReelRelay is online. Use /add in Telegram.",{status:200});
    const secret=request.headers.get("x-telegram-bot-api-secret-token")||"";
    if (!env.WEBHOOK_SECRET || secret!==env.WEBHOOK_SECRET) return new Response("Forbidden",{status:403});
    let update:TelegramUpdate;
    try { update=await request.json() as TelegramUpdate; } catch { return new Response("Bad request",{status:400}); }

    // Atomically claim the Telegram update. Durable Objects serialize claims,
    // unlike the edge cache, so concurrent webhook retries cannot both process it.
    // Deduplicate by the actual Telegram message identity as well as update delivery.
    // Telegram message_id is stable for retries and protects against duplicate webhook
    // deliveries that arrive with different update envelopes.
    const deliveryKey = update.message
      ? `message:${update.message.chat.id}:${update.message.message_id}`
      : update.callback_query
        ? `callback:${update.callback_query.id}`
        : `update:${update.update_id}`;
    const dedupId = env.WEBHOOK_DEDUP.idFromName(deliveryKey);
    const dedup = env.WEBHOOK_DEDUP.get(dedupId);
    const claim = await dedup.fetch("https://webhook-dedup/claim", { method: "POST" });
    if (claim.status === 409) return new Response("OK");
    if (!claim.ok) return new Response("Deduplication unavailable", { status: 503 });

    try {
      if (update.my_chat_member) { await registerBotAdminChannel(env, update.my_chat_member); return new Response("OK"); }

      const cb=update.callback_query;
      if (cb) {
        if (!cb.message) { await answerCallback(env,cb.id); return new Response("OK"); }
        await answerCallback(env,cb.id);
        const p=(cb.data||"").split("|");
        const chatId=cb.message.chat.id;
        if (p[0]!=="rr") return new Response("OK");
        if (p[1]==="cancel") {
          const workflow = p[2];
          const since = Number(p[3]);
          if (!["telegram-download.yml", "telegram-mirror.yml"].includes(workflow) || !Number.isFinite(since) || since <= 0) {
            await reply(env, chatId, "This cancel button is invalid or expired.");
            return new Response("OK");
          }
          const cancelled = await cancelWorkflow(env, workflow, since);
          await telegramCall(env, "editMessageReplyMarkup", { chat_id: chatId, message_id: cb.message.message_id, reply_markup: { inline_keyboard: [] } });
          await reply(env, chatId, cancelled ? "🛑 Cancellation requested. GitHub is stopping the job now." : "That job is already finished or is not active.");
          return new Response("OK");
        }
        if (p[1]==="kind") await askMediaType(env,chatId,p[2] as Draft["kind"]);
        else if (p[1]==="type") await askGenres(env,chatId,p[2] as Draft["kind"],decodeURIComponent(p[3]||"Other"));
        else if (p[1]==="genre") {
          const kind=p[2] as Draft["kind"], mediaType=decodeURIComponent(p[3]||"Other");
          const selected=genresFromMask(p[4]);
          const index=Number(p[5]);
          if (Number.isInteger(index) && index>=0 && index<CATEGORIES.length) {
            const next=selected.includes(index)?selected.filter(x=>x!==index):[...selected,index];
            await askGenres(env,chatId,kind,mediaType,next);
          }
        }
        else if (p[1]==="genreDone") {
          const genres=genresFromMask(p[4]);
          if (!genres.length) await askGenres(env,chatId,p[2] as Draft["kind"],decodeURIComponent(p[3]||"Other"));
          else await askLanguage(env,chatId,{kind:p[2] as Draft["kind"],mediaType:decodeURIComponent(p[3]||"Other"),category:genres.join(", "),language:"",audio:"",subtitles:""});
        }
        else if (p[1]==="cat") await askLanguage(env,chatId,{kind:p[2] as Draft["kind"],mediaType:decodeURIComponent(p[3]||"Other"),category:p[4],language:"",audio:"",subtitles:""});
        else if (p[1]==="lang") await askAudioType(env,chatId,{kind:p[2] as Draft["kind"],mediaType:decodeURIComponent(p[3]||"Other"),category:p[4],language:p[5],audio:"",subtitles:""});
        else if (p[1]==="audio") await askSubtitles(env,chatId,{kind:p[2] as Draft["kind"],mediaType:decodeURIComponent(p[3]||"Other"),category:p[4],language:p[5],audio:p[6],subtitles:""});
        else if (p[1]==="sub") await askUrl(env,chatId,{kind:p[2] as Draft["kind"],mediaType:decodeURIComponent(p[3]||"Other"),category:p[4],language:p[5],audio:p[6],subtitles:p[7]});
        return new Response("OK");
      }

      const message=update.message;
      if (!message) return new Response("OK");
      // Browser share sheets may deliver the URL as a caption rather than text.
      // Also support Telegram text_link entities whose visible text is not a URL.
      const rawText = (message.text || message.caption || "").trim();
      const entities = message.text ? (message.entities || []) : (message.caption_entities || []);
      const entityUrl = entities.find(entity => entity.type === "text_link" && entity.url)?.url || "";
      const text = rawText || entityUrl;
      
      if (message.chat.type!=="private" || !message.from?.id) {
        if (message.chat.type!=="private") await reply(env,message.chat.id,"Please send links to me in a private chat.");
        return new Response("OK");
      }
      // Register a channel when its owner forwards any post from it to the bot.
      // This also repairs channels that were already bot-admin before the webhook was configured.
      const forwardedChannel = message.forward_origin?.type === "channel" ? message.forward_origin.chat : undefined;
      if (forwardedChannel?.id) {
        const bot: any = await telegramCall(env, "getMe", {});
        let botMember: any, userMember: any;
        try {
          [botMember, userMember] = await Promise.all([
            telegramCall(env, "getChatMember", { chat_id: forwardedChannel.id, user_id: bot.id }),
            telegramCall(env, "getChatMember", { chat_id: forwardedChannel.id, user_id: message.from.id }),
          ]);
        } catch (error) {
          const detail = error instanceof Error ? error.message : "Telegram membership lookup failed";
          await reply(env, message.chat.id, "⚠️ Telegram could not verify channel permissions. Nothing was saved. Details: " + detail.slice(0, 350));
          return new Response("OK");
        }
        const botStatus = String(botMember?.status || "unknown");
        const userStatus = String(userMember?.status || "unknown");
        const botIsAdmin = botStatus === "administrator" || botStatus === "creator";
        const userIsAdmin = userStatus === "administrator" || userStatus === "creator";
        if (!botIsAdmin || !userIsAdmin) {
          await reply(env, message.chat.id, "🚫 Channel not registered. Telegram reports:\nReelRelay: " + botStatus + "\nYou: " + userStatus + "\nBoth must be administrator/creator. Nothing was saved.");
          return new Response("OK");
        }
        for (let attempt = 0; attempt < 3; attempt++) {
          const current = await readRegisteredChannels(env);
          const channels = current.channels.filter(c => Number(c.chat_id) !== Number(forwardedChannel.id));
          channels.push({ chat_id: forwardedChannel.id, title: forwardedChannel.title || forwardedChannel.username || String(forwardedChannel.id), added_at: new Date().toISOString() });
          try { await writeRegisteredChannels(env, channels, current.sha); break; }
          catch (error) { if (attempt === 2) throw error; }
        }
        await reply(env, message.chat.id, "✅ Channel registered: " + (forwardedChannel.title || forwardedChannel.username || forwardedChannel.id) + "\nI'll publish there only when you are still an admin. Forward a post from another channel to register it too.");
        return new Response("OK");
      }
      if (!text) {
        await reply(env, message.chat.id, "I received your message, but couldn’t find a link in its text or caption. Share the page again using the browser’s Share → ReelRelay option, or paste the URL directly.");
        return new Response("OK");
      }
      const draft=message.reply_to_message?.text ? parseDraft(message.reply_to_message.text) : null;
      if (draft) {
        const destination = await findEligibleDestination(env, message.from.id);
        if (!destination) {
          const registered = await readRegisteredChannels(env);
          const reason = registered.channels.length
            ? "I checked " + registered.channels.length + " registered channel(s), but Telegram did not confirm that both ReelRelay and you are admins."
            : "No channels are registered yet. Forward a post from the channel to ReelRelay once; I'll verify both admin roles before saving it.";
          await reply(env,message.chat.id,"🚫 No eligible destination channel found. " + reason + " Nothing was posted.");
          return new Response("OK");
        }
        if (draft.kind==="playlist") { await reply(env,message.chat.id,"🚫 Playlist publishing is temporarily disabled until its scheduled mirror can enforce the same channel-admin checks. No channel was changed."); return new Response("OK"); }
        const mediaUrl=safeMediaUrl(text);
        if (!mediaUrl) { await reply(env,message.chat.id,"Please reply with a valid http:// or https:// media URL."); return new Response("OK"); }
        if (isMyDramaUrl(mediaUrl)) {
          await reply(env,message.chat.id,"🚫 MyDrama link detected. ReelRelay cannot download or extract episodes from MyDrama because its content is restricted to authorized streaming. If MyDrama provides an official download/export option or an authorized media URL, send that supported URL instead. Protected streams and DRM will not be bypassed.");
          return new Response("OK");
        }
        if (isGoodShortEpisodePage(mediaUrl)) {
          const info = describeGoodShortEpisodePage(mediaUrl);
          await reply(env,message.chat.id,
            "🔎 GoodShort episode link recognized.\n" +
            "Drama: " + info.title + "\n" +
            "Episode: " + info.episode + "\n\n" +
            "I can identify the title and episode from the URL, but this link does not provide an authorized downloadable video file. GoodShort has not published a public download API that ReelRelay can use, and its terms prohibit unauthorized automated access.\n\n" +
            "No download was started. To continue, use a GoodShort-approved export/API or send an authorized direct MP4/M3U8 media URL. ReelRelay will not extract protected player streams or bypass DRM."
          );
          return new Response("OK");
        }
        const inputs={url:mediaUrl,chat_id:String(destination.chat_id),media_type:draft.mediaType,category:draft.category,audio_language:draft.language,audio_type:draft.audio,subtitles:draft.subtitles};
        const workflow = draft.kind==="video" ? "telegram-download.yml" : "telegram-mirror.yml";
        await dispatch(env,workflow,draft.kind==="video" ? inputs : {playlist_url:mediaUrl,chat_id:String(message.chat.id),media_type:draft.mediaType,category:draft.category,audio_language:draft.language,audio_type:draft.audio,subtitles:draft.subtitles});
        const queuedAt = Math.floor(Date.now() / 1000);
        await reply(env,message.chat.id,`Queued!\nImport: ${draft.kind}\nVideo type: ${draft.mediaType}\nCategory: ${draft.category}\nAudio: ${draft.language} · ${draft.audio}\nSubtitles: ${draft.subtitles}`,
          { reply_markup: keyboard([[{text:"🛑 Cancel this job",data:`rr|cancel|${workflow}|${queuedAt}`} ]]) });
      } else if (safeMediaUrl(text)) {
        const destination = await findEligibleDestination(env, message.from.id);
        if (!destination) { await reply(env,message.chat.id,"🚫 No eligible destination channel found. The bot must be an admin in a channel, and you must also be an admin there. Nothing was posted."); return new Response("OK"); }
        const parsed = new URL(safeMediaUrl(text)!);
        if ((parsed.searchParams.has("list") && !parsed.searchParams.has("v")) || parsed.pathname.toLowerCase()==="/playlist") { await reply(env,message.chat.id,"🚫 Playlist publishing is temporarily disabled until its scheduled mirror can enforce the same channel-admin checks. No channel was changed."); return new Response("OK"); }
        await autoProcessLink(env,message.chat.id,destination.chat_id,safeMediaUrl(text)!,text);
      } else if (["/start","/help","❔ Help"].includes(text)) {
        await reply(env,message.chat.id,"🎬 ReelRelay\n\nUse the menu below to add content, check the bot, or open your catalog.",{reply_markup:mainMenu()});
      } else if (["/add","➕ Add content"].includes(text)) {
        await reply(env,message.chat.id,"Choose what you want to add:",{reply_markup:keyboard([[{text:"🎞️ Single video",data:"rr|kind|video"},{text:"📚 Video playlist",data:"rr|kind|playlist"}]])});
      } else if (["/status","📊 Status"].includes(text)) {
        await reply(env,message.chat.id,"ReelRelay status\n🟢 Bot is online and ready.",{reply_markup:mainMenu()});
      } else if (text==="📚 Catalog") {
        const catalogUrl=new URL("/catalog",request.url).toString();
        await reply(env,message.chat.id,"📚 Your ReelRelay catalog:\n"+catalogUrl,{reply_markup:mainMenu()});
      } else {
        await reply(env,message.chat.id,"Choose an action from the menu below, or send /add.",{reply_markup:mainMenu()});
      }
    } catch (error) {
      const reason=error instanceof Error?error.message:"Unknown error";
      const chatId=update.message?.chat.id||update.callback_query?.message?.chat.id;
      if (chatId) await reply(env,chatId,`Could not queue the job: ${reason}`);
    }
    return new Response("OK");
  },
};