export interface Env {
  BOT_TOKEN: string;
  GITHUB_TOKEN: string;
  GITHUB_OWNER: string;
  GITHUB_REPO: string;
  ALLOWED_USER_ID: string;
  WEBHOOK_SECRET: string;
  FSB_API_URL: string;
  FSB_API_SECRET: string;
  FSB_LOG_CHANNEL_ID: string;
}

type TelegramMessage = {
  message_id: number;
  text?: string;
  chat: { id: number; type: string };
  from?: { id: number };
  video?: unknown;
  document?: { mime_type?: string };
  audio?: unknown;
  reply_to_message?: { text?: string };
};
type TelegramCallback = {
  id: string;
  data?: string;
  from: { id: number };
  message?: { chat: { id: number }; message_id: number };
};
type TelegramUpdate = { update_id: number; message?: TelegramMessage; callback_query?: TelegramCallback };

type Draft = { kind: "video" | "playlist"; category: string; language: string; audio: string; subtitles: string };
const CATEGORIES = [{t:"🎬 Movies",v:"movies"},{t:"📺 Series",v:"series"},{t:"🔥 Short dramas",v:"short_dramas"},{t:"📦 Other",v:"other"}];
const LANGUAGES = [{t:"🇬🇧 English",v:"en"},{t:"🇫🇷 French",v:"fr"},{t:"🇸🇦 Arabic",v:"ar"},{t:"🇹🇳 Tunisian Arabic",v:"tn"},{t:"🌍 Other language",v:"other"}];
const SUBTITLES = [{t:"No subtitles",v:"none"},{t:"🇬🇧 English",v:"en"},{t:"🇫🇷 French",v:"fr"},{t:"🇸🇦 Arabic",v:"ar"},{t:"🌐 Multiple languages",v:"multi"},{t:"Other",v:"other"}];

async function telegramCall(env: Env, method: string, payload: Record<string, unknown>) {
  const response = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(payload),
  });
  const data: any = await response.json().catch(() => ({}));
  if (!response.ok || data.ok === false) throw new Error(`Telegram API ${method} failed: ${JSON.stringify(data).slice(0, 300)}`);
  return data.result;
}
function isVideoUpload(message: TelegramMessage): boolean {
  return Boolean(message.video || message.audio || message.document);
}
async function createStreamLink(env: Env, message: TelegramMessage): Promise<{stream_url:string;download_url:string}> {
  if (!env.FSB_API_URL || !env.FSB_API_SECRET || !env.FSB_LOG_CHANNEL_ID) {
    throw new Error("Streaming is not configured yet. Set the ReelRelay streaming service secrets.");
  }
  const copied: any = await telegramCall(env, "copyMessage", {
    chat_id: env.FSB_LOG_CHANNEL_ID,
    from_chat_id: message.chat.id,
    message_id: message.message_id,
  });
  const endpoint = new URL("/internal/reelrelay/link", env.FSB_API_URL).toString();
  const response = await fetch(endpoint, {
    method: "POST",
    headers: { "content-type": "application/json", "x-reelrelay-secret": env.FSB_API_SECRET },
    body: JSON.stringify({ message_id: copied.message_id }),
  });
  const data: any = await response.json().catch(() => ({}));
  if (!response.ok || data.ok !== true || typeof data.stream_url !== "string" || typeof data.download_url !== "string") {
    throw new Error("Streaming service could not create a link (HTTP " + response.status + ").");
  }
  return { stream_url: data.stream_url, download_url: data.download_url };
}
async function reply(env: Env, chatId: number, text: string, extra: Record<string, unknown> = {}) {
  return telegramCall(env, "sendMessage", { chat_id: chatId, text, disable_web_page_preview: true, ...extra });
}
function keyboard(rows: {text:string;data:string}[][]) {
  return { inline_keyboard: rows.map(row => row.map(b => ({ text: b.text, callback_data: b.data }))) };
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
function parseDraft(text: string): Draft | null {
  const marker = text.split("\n").find(line => line.startsWith("RR_META|"));
  if (!marker) return null;
  const [,kind,category,language,audio,subtitles] = marker.split("|");
  if (!["video","playlist"].includes(kind) || !category || !language || !audio || !subtitles) return null;
  return { kind: kind as Draft["kind"], category, language, audio, subtitles };
}
async function askCategory(env: Env, chatId: number, draft: Draft) {
  await reply(env, chatId, "Choose a category:", { reply_markup: keyboard(CATEGORIES.map(c => [{text:c.t,data:`rr|cat|${draft.kind}|${c.v}`}])) });
}
async function askLanguage(env: Env, chatId: number, draft: Draft) {
  await reply(env, chatId, "Choose the spoken audio language:", { reply_markup: keyboard(LANGUAGES.map(x => [{text:x.t,data:`rr|lang|${draft.kind}|${draft.category}|${x.v}`}])) });
}
async function askAudioType(env: Env, chatId: number, draft: Draft) {
  await reply(env, chatId, "Choose the audio version:", { reply_markup: keyboard([[{text:"🎙️ Original",data:`rr|audio|${draft.kind}|${draft.category}|${draft.language}|original`},{text:"🗣️ Dubbed",data:`rr|audio|${draft.kind}|${draft.category}|${draft.language}|dubbed`} ]]) });
}
async function askSubtitles(env: Env, chatId: number, draft: Draft) {
  await reply(env, chatId, "Choose subtitle languages:", { reply_markup: keyboard(SUBTITLES.map(x => [{text:x.t,data:`rr|sub|${draft.kind}|${draft.category}|${draft.language}|${draft.audio}|${x.v}`}])) });
}
async function askUrl(env: Env, chatId: number, draft: Draft) {
  const marker = [draft.kind,draft.category,draft.language,draft.audio,draft.subtitles].join("|");
  await reply(env, chatId,
    `Send the direct video/playlist URL as a reply to this message.\nCategory: ${draft.category}\nAudio: ${draft.language} · ${draft.audio}\nSubtitles: ${draft.subtitles}\n\nRR_META|${marker}`,
    { reply_markup: { force_reply: true, selective: true } });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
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

    try {
      const cb=update.callback_query;
      if (cb) {
        if (String(cb.from.id)!==env.ALLOWED_USER_ID || !cb.message) { await answerCallback(env,cb.id); return new Response("OK"); }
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
        if (p[1]==="kind") await askCategory(env,chatId,{kind:p[2] as Draft["kind"],category:"",language:"",audio:"",subtitles:""});
        else if (p[1]==="cat") await askLanguage(env,chatId,{kind:p[2] as Draft["kind"],category:p[3],language:"",audio:"",subtitles:""});
        else if (p[1]==="lang") await askAudioType(env,chatId,{kind:p[2] as Draft["kind"],category:p[3],language:p[4],audio:"",subtitles:""});
        else if (p[1]==="audio") await askSubtitles(env,chatId,{kind:p[2] as Draft["kind"],category:p[3],language:p[4],audio:p[5],subtitles:""});
        else if (p[1]==="sub") await askUrl(env,chatId,{kind:p[2] as Draft["kind"],category:p[3],language:p[4],audio:p[5],subtitles:p[6]});
        return new Response("OK");
      }

      const message=update.message;
      if (!message) return new Response("OK");
      const text=message.text?.trim()||"";
      if (message.chat.type!=="private" || String(message.from?.id||"")!==env.ALLOWED_USER_ID) {
        await reply(env,message.chat.id,"This is a private ReelRelay bot. Access is not enabled for this account.");
        return new Response("OK");
      }
      if (isVideoUpload(message)) {
        const links = await createStreamLink(env, message);
        await reply(env, message.chat.id, "✅ Video stored in Telegram. Your links are ready.", {
          reply_markup: { inline_keyboard: [[
            { text: "▶️ Stream", url: links.stream_url },
            { text: "⬇️ Download", url: links.download_url },
          ]] },
        });
        return new Response("OK");
      }
      if (!text) return new Response("OK");
      const draft=message.reply_to_message?.text ? parseDraft(message.reply_to_message.text) : null;
      if (draft) {
        const mediaUrl=safeMediaUrl(text);
        if (!mediaUrl) { await reply(env,message.chat.id,"Please reply with a valid http:// or https:// media URL."); return new Response("OK"); }
        const inputs={url:mediaUrl,chat_id:String(message.chat.id),category:draft.category,audio_language:draft.language,audio_type:draft.audio,subtitles:draft.subtitles};
        const workflow = draft.kind==="video" ? "telegram-download.yml" : "telegram-mirror.yml";
        await dispatch(env,workflow,draft.kind==="video" ? inputs : {playlist_url:mediaUrl,chat_id:String(message.chat.id),category:draft.category,audio_language:draft.language,audio_type:draft.audio,subtitles:draft.subtitles});
        const queuedAt = Math.floor(Date.now() / 1000);
        await reply(env,message.chat.id,`Queued!\nType: ${draft.kind}\nCategory: ${draft.category}\nAudio: ${draft.language} · ${draft.audio}\nSubtitles: ${draft.subtitles}`,
          { reply_markup: keyboard([[{text:"🛑 Cancel this job",data:`rr|cancel|${workflow}|${queuedAt}`} ]]) });
      } else if (text==="/start" || text==="/help" || text==="/add") {
        await reply(env,message.chat.id,"🎬 ReelRelay\n\nChoose what you want to add:",{reply_markup:keyboard([[{text:"🎞️ Single video",data:"rr|kind|video"},{text:"📚 Video playlist",data:"rr|kind|playlist"}]])});
      } else if (text==="/status") await reply(env,message.chat.id,"ReelRelay is online. Send /add to add content.");
      else await reply(env,message.chat.id,"Send /add to start adding a video or playlist.");
    } catch (error) {
      const reason=error instanceof Error?error.message:"Unknown error";
      const chatId=update.message?.chat.id||update.callback_query?.message?.chat.id;
      if (chatId) await reply(env,chatId,`Could not queue the job: ${reason}`);
    }
    return new Response("OK");
  },
};
