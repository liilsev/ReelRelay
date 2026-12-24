import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { uploadToTelegramStorage } from "./telegram-storage.mjs";
import { cleanVideoDescription } from "./description-cleaner.mjs";
const run = promisify(execFile);
const botToken = process.env.TELEGRAM_BOT_TOKEN;
const chatId = process.env.TELEGRAM_CHAT_ID;
const vcdnBase = (process.env.VCDN_BASE_URL || "https://cdn.vcdn.me").replace(/\/+$/, "");
const contentCategory = process.env.CONTENT_CATEGORY || "other";
const mediaType = process.env.MEDIA_TYPE || "Other";
const audioLanguage = process.env.AUDIO_LANGUAGE || "other";
const audioType = process.env.AUDIO_TYPE || "original";
const subtitles = process.env.SUBTITLE_LANGUAGES || "none";
const cookieData = process.env.YOUTUBE_COOKIES || "";
const maxHeight = Math.max(380, Math.min(1080, Number(process.env.MAX_VIDEO_HEIGHT || 1080)));
const minHeight = Math.max(144, Math.min(maxHeight, Number(process.env.MIN_VIDEO_HEIGHT || 360)));
const format = `bv*[height<=${maxHeight}][height>=${minHeight}]+ba/b[height<=${maxHeight}][height>=${minHeight}]/bv*[height<=${maxHeight}]+ba/b[height<=${maxHeight}]`;

async function detectVideoHeight(filePath) {
  try {
    const { stdout } = await run("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=height", "-of", "csv=p=0", filePath], { timeout: 30000 });
    const height = Number(String(stdout).trim());
    return Number.isFinite(height) && height > 0 ? height : null;
  } catch {
    return null;
  }
}

async function telegram(text) {
  if (!botToken || !chatId) return null;
  const endpoint = `${(process.env.TELEGRAM_API_BASE_URL || "https://api.telegram.org").replace(/\/+$/, "")}/bot${botToken}/sendMessage`;
  // Telegram is only the progress/notification channel. A temporary Telegram
  // outage must never cancel a download or VCDN upload.
  for (let attempt = 1; attempt <= 3; attempt++) {
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ chat_id: chatId, text, disable_web_page_preview: true }),
        signal: AbortSignal.timeout(20000),
      });
      const data = await response.json().catch(() => ({}));
      if (data.ok) return data.result?.message_id ?? null;
      console.warn(`Telegram sendMessage returned HTTP ${response.status}: ${JSON.stringify(data).slice(0, 300)}`);
      // Do not retry permanent API errors such as invalid chat/token.
      if (response.status >= 400 && response.status < 500 && response.status !== 429) return null;
    } catch (error) {
      console.warn(`Telegram notification attempt ${attempt}/3 failed: ${error?.cause?.code || error?.message || "unknown network error"}`);
    }
    if (attempt < 3) await new Promise(resolve => setTimeout(resolve, attempt * 1500));
  }
  console.warn("Telegram notifications unavailable; continuing without progress messages.");
  return null;
}
async function editTelegram(messageId, text) {
  if (!messageId) return;
  await fetch(`${(process.env.TELEGRAM_API_BASE_URL || "https://api.telegram.org").replace(/\/+$/, "")}/bot${botToken}/editMessageText`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, message_id: messageId, text, disable_web_page_preview: true }),
  }).catch(() => {});
}

function assertVideoUrl(raw) {
  const url = new URL(raw);
  const host = url.hostname.toLowerCase().replace(/^www\./, "");
  const pathname = url.pathname.toLowerCase();
  const directMedia = /\.(mp4|m4v|mov|mkv|webm|m3u8|mpd)$/i.test(pathname);
  if ((host === "my-drama.com" || host.endsWith(".my-drama.com")) && !directMedia) {
    throw new Error("MyDrama episode pages are not downloadable. An official, authorized direct media URL is accepted; protected streams and DRM are not supported.");
  }
  if ((host === "goodshort.com" || host.endsWith(".goodshort.com")) && !directMedia) {
    throw new Error("GoodShort episode pages cannot be extracted. Send an authorized direct MP4/M3U8 download URL instead; protected streams and DRM are not supported.");
  }
  const id = host === "youtu.be" ? url.pathname.split("/").filter(Boolean)[0] : url.searchParams.get("v");
  const isYouTube = ["youtube.com", "m.youtube.com", "music.youtube.com", "youtu.be"].includes(host) && /^[A-Za-z0-9_-]{11}$/.test(id || "");
  if (!isYouTube && !directMedia) throw new Error("Unsupported URL. Send a YouTube video link or a direct MP4, M3U8/HLS, MPD/DASH, MOV, MKV or WebM media URL.");
  return isYouTube ? "youtube" : "direct";
}

async function runYtDlp(args, options = {}) {
  let cookieDir;
  const finalArgs = [...args];
  if (cookieData) {
    if (!cookieData.includes("# Netscape HTTP Cookie File") && !cookieData.includes("# HTTP Cookie File")) {
      throw new Error("YOUTUBE_COOKIES must contain a Netscape-format cookies.txt export, not a single Cookie header.");
    }
    cookieDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "reelrelay-cookies-"));
    const cookieFile = path.join(cookieDir, "cookies.txt");
    await fs.promises.writeFile(cookieFile, cookieData + "\n", { mode: 0o600 });
    finalArgs.push("--cookies", cookieFile);
  }
  try {
    return await new Promise((resolve, reject) => {
      const child = spawn("yt-dlp", finalArgs, { stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "", stderr = "", pending = "", lastProgressAt = 0;
      const maxBuffer = options.maxBuffer || 8 * 1024 * 1024;
      const timer = setTimeout(() => child.kill("SIGTERM"), options.timeout || 35 * 60 * 1000);
      const consume = (chunk, isErr) => {
        const value = chunk.toString();
        if (isErr) stderr = (stderr + value).slice(-maxBuffer);
        else stdout = (stdout + value).slice(-maxBuffer);
        pending += value;
        const lines = pending.split(/\r?\n/);
        pending = lines.pop() || "";
        for (const line of lines) {
          const m = line.match(/RR_PROGRESS:([^|]+)\|([^|]*)\|([^|]*)\|([^|]*)\|([^|]*)/);
          if (m && options.onProgress) {
            const now = Date.now();
            if (now - lastProgressAt >= 2500 || m[1].trim() === "100%") {
              lastProgressAt = now;
              Promise.resolve(options.onProgress({percent:m[1].trim(),downloaded:m[2].trim(),total:m[3].trim(),speed:m[4].trim(),eta:m[5].trim()})).catch(()=>{});
            }
          }
        }
      };
      child.stdout.on("data", c=>consume(c,false));
      child.stderr.on("data", c=>consume(c,true));
      child.on("error", e=>{clearTimeout(timer);reject(e);});
      child.on("close", code=>{
        clearTimeout(timer);
        if(code===0) resolve({stdout,stderr});
        else reject(new Error((stderr||stdout||`yt-dlp exited with code ${code}`).trim().slice(-1800)));
      });
    });
  } finally {
    if(cookieDir) await fs.promises.rm(cookieDir,{recursive:true,force:true});
  }
}


async function publishStoredVideoToDestination(archive) {
  if (!chatId) throw new Error("Destination channel ID is missing.");
  if (!archive?.channel_id || !archive?.message_id) throw new Error("Private Telegram archive message details are missing.");
  const apiBase = (process.env.TELEGRAM_API_BASE_URL || "https://api.telegram.org").replace(/\\/+$/, "");
  const endpoint = apiBase + "/bot" + botToken + "/copyMessage";
  const response = await fetch(endpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      chat_id: String(chatId),
      from_chat_id: String(archive.channel_id),
      message_id: Number(archive.message_id),
    }),
    signal: AbortSignal.timeout(60000),
  });
  const data = await response.json().catch(() => ({}));
  if (!response.ok || !data.ok) {
    throw new Error("Video was saved in private storage, but publishing to your eligible channel failed: " + String(data.description || "Telegram copyMessage error").slice(0, 350));
  }
  return data.result;
}

async function registerTelegramArchive(archive) {
  const bases = (process.env.REELRELAY_STREAM_URL || "").split(",").map(x => { let v = x.trim(); while (v.endsWith("/")) v = v.slice(0, -1); return v; }).filter(Boolean);
  const secret = process.env.REELRELAY_REGISTER_SECRET || "";
  if (!bases.length || !secret) {
    console.warn("ThunderGo streaming registration skipped: REELRELAY_STREAM_URL or REELRELAY_REGISTER_SECRET is missing.");
    return null;
  }
  const registered = [];
  for (const base of bases) {
    try {
      const response = await fetch(base + "/api/register", {
        method: "POST",
        headers: { "content-type": "application/json", authorization: "Bearer " + secret },
        body: JSON.stringify({ channel_id: Number(archive.channel_id), message_id: Number(archive.message_id) }),
        signal: AbortSignal.timeout(60000),
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok || !payload.raw_url) throw new Error("HTTP " + response.status + " " + JSON.stringify(payload).slice(0, 250));
      registered.push(payload);
    } catch (error) {
      console.warn("ThunderGo registration failed for " + base + ": " + (error?.message || error));
    }
  }
  if (!registered.length) throw new Error("No ReelRelay streaming gateway could register the existing Telegram message.");
  return {
    ...registered[0],
    stream_urls: registered.map(x => x.raw_url),
    player_urls: registered.map(x => x.player_url),
  };
}
async function main() {
  const url = process.env.MEDIA_URL;
  if (!url || !botToken || !chatId) throw new Error("Missing media URL or Telegram notification settings.");
  const parsedUrl = new URL(url);
  if (!["http:","https:"].includes(parsedUrl.protocol)) throw new Error("Only HTTP(S) media URLs are supported.");
  const sourceKind = assertVideoUrl(url);

  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "reelrelay-"));
  try {
    const statusId = await telegram(sourceKind === "youtube" ? "⏳ ReelRelay job started.\nFetching YouTube video information…" : "⏳ ReelRelay job started.\nChecking direct media URL…");
    const common = ["--no-playlist", "--js-runtimes", "deno"];
    // YouTube currently breaks the tv_downgraded client for some cookie sessions.
    // Keep the normal client set and add web_embedded as the supported fallback.
    if (cookieData) common.push("--extractor-args", "youtube:player_client=default,-web_embedded");
    common.push("--remote-components", "ejs:github");
    let metadata = {};
    try {
      const info = await runYtDlp([...common, "--dump-single-json", "--skip-download", "--ignore-no-formats-error", url], { maxBuffer: 8 * 1024 * 1024, timeout: 120000 });
      metadata = JSON.parse(info.stdout);
    } catch (error) {
      if (sourceKind === "youtube") throw error;
      console.warn("Direct media metadata unavailable; using URL filename:", error.message);
    }
    const urlFilename = decodeURIComponent(path.basename(parsedUrl.pathname)).replace(/\.[^.]+$/, "");
    const title = String(metadata.title || metadata.fulltitle || urlFilename || "Untitled video").slice(0, 240);
    const description = cleanVideoDescription(metadata.description);
    const outputTemplate = path.join(dir, "%(id)s.%(ext)s");

    const args = [...common, "--newline", "--progress", "--progress-template", "download:RR_PROGRESS:%(progress._percent_str)s|%(progress._downloaded_bytes_str)s|%(progress._total_bytes_str)s|%(progress._speed_str)s|%(progress._eta_str)s", ...(sourceKind === "youtube" ? ["-f", format] : ["-f", "bv*+ba/b"]), "--merge-output-format", "mp4", "-o", outputTemplate, url];
    await editTelegram(statusId, `⏳ Starting download: ${title}\nPreparing media source…`);
    try {
      await runYtDlp(args, { maxBuffer: 4 * 1024 * 1024, timeout: 35 * 60 * 1000, onProgress: p => editTelegram(statusId, `📥 Downloading: ${title}\nProgress: ${p.percent}\nSize: ${p.downloaded}${p.total ? ` / ${p.total}` : ""}\nSpeed: ${p.speed || "—"}\nETA: ${p.eta || "—"}`) });
    } catch (downloadError) {
      let diagnostic = "";
      try {
        const formats = await runYtDlp(
          [...common, "--list-formats", url],
          { maxBuffer: 2 * 1024 * 1024, timeout: 120000 }
        );
        diagnostic = formats.stdout || formats.stderr || "";
      } catch (formatError) {
        diagnostic = [formatError.stdout || "", formatError.stderr || "", formatError.message || ""]
          .filter(Boolean).join("\n");
      }
      const detail = diagnostic.trim().split("\n").slice(-18).join("\n");
      const original = downloadError instanceof Error ? downloadError.message : String(downloadError);
      throw new Error(`${original}${detail ? `\n\nMedia format diagnostic:\n${detail}` : "\nFormat diagnostic returned no details."}`);
    }

    const files = (await fs.promises.readdir(dir)).filter((name) => /\.(mp4|mkv|webm|m4a|mp3|mov)$/i.test(name));
    if (!files.length) throw new Error("yt-dlp finished but no media file was found.");
    const filename = files[0];
    const downloadedPath = path.join(dir, filename);
    const extension = path.extname(filename).toLowerCase();
    const safeTitle = title
      .normalize("NFKC")
      .replace(/[\\/:*?"<>|\u0000-\u001F]/g, " ")
      .replace(/\s+/g, " ")
      .replace(/[. ]+$/g, "")
      .trim()
      .slice(0, 180) || String(metadata.id || "video");
    const filePath = path.join(dir, safeTitle + extension);
    if (downloadedPath !== filePath) await fs.promises.rename(downloadedPath, filePath);

    const actualHeight = await detectVideoHeight(filePath);
    const actualQuality = actualHeight ? `${actualHeight}p` : "unknown";
    console.log(`Selected range: ${maxHeight}p–${minHeight}p; detected output: ${actualQuality}`);
    console.log("Telegram upload filename:", path.basename(filePath));
    await editTelegram(statusId, `✅ Download complete: ${title}\n📦 Saving to your private Telegram channel…`);
    const archive = await uploadToTelegramStorage(filePath, title, `Source: ${url}`, { thumbnail: metadata.thumbnail, description, duration: metadata.duration, quality: actualQuality, mediaType, category: contentCategory, audioLanguage, audioType, subtitles, videoId: String(metadata.id || title), source: url });
    await editTelegram(statusId, `✅ Saved to private storage: ${title}\\n📤 Publishing the processed video to your eligible channel…`);
    const published = await publishStoredVideoToDestination(archive);
    let stream = null;
    try {
      stream = await registerTelegramArchive(archive);
    } catch (error) {
      console.warn("Telegram archive saved, but streaming registration failed:", error.message);
    }
    // The Telegram vault is the only media storage. Do not upload a second
    // copy to VCDN; ThunderGo serves this exact Telegram message.
    const lines = [`✅ Video downloaded and published: ${title}`, `Destination message: https://t.me/c/${String(published.chat?.id || chatId).replace(/^-100/, "")}/${published.message_id}`, `Private archive: ${archive.archive_url}`];
    if (stream?.player_url) lines.push(`ThunderGo player: ${stream.player_url}`);
    if (stream?.raw_url) lines.push(`ThunderGo stream: ${stream.raw_url}`);
    await editTelegram(statusId, lines.join("\n"));

    const catalogPath = "data/catalog.json";
    await fs.promises.mkdir("data", { recursive: true });
    let catalog = { schema_version: 1, generated_at: new Date().toISOString(), videos: [] };
    try { catalog = JSON.parse(await fs.promises.readFile(catalogPath, "utf8")); } catch {}
    catalog.videos = Array.isArray(catalog.videos) ? catalog.videos : [];
    catalog.videos = catalog.videos.filter(v => v.id !== String(metadata.id || title));
    catalog.videos.push({
      id: String(metadata.id || title),
      title,
      description,
      thumbnail: metadata.thumbnail || null,
      duration: Number.isFinite(metadata.duration) ? metadata.duration : null,
      playback_url: stream?.raw_url || null,
      player_url: stream?.player_url || null,
      direct_stream_url: stream?.raw_url || null,
      stream_urls: stream?.stream_urls || [],
      player_urls: stream?.player_urls || [],
      stream_provider: stream ? "thundergo" : null,
      stream_hash: stream?.hash || null,
      archive_provider: "telegram",
      telegram_channel_id: archive.channel_id,
      telegram_message_id: archive.message_id,
      archive_url: archive.archive_url,
      telegram_document_id: archive.document_id,
      media_type: mediaType,
      category: contentCategory,
      quality: actualQuality,
      audio_language: audioLanguage,
      audio_type: audioType,
      subtitles,
      source: "direct_url",
      added_at: new Date().toISOString()
    });
    catalog.total_videos = catalog.videos.length;
    catalog.generated_at = new Date().toISOString();
    await fs.promises.writeFile(catalogPath, JSON.stringify(catalog, null, 2) + "\n");
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
}

main().catch(async (error) => {
  const message = error instanceof Error ? error.message : "Unknown download/upload error.";
  await telegram(`❌ ReelRelay job failed: ${message.slice(0, 900)}`);
  console.error(message);
  process.exitCode = 1;
});
