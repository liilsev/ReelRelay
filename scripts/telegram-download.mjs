import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { Transform } from "node:stream";
import { uploadToTelegramStorage } from "./telegram-storage.mjs";
const botToken = process.env.TELEGRAM_BOT_TOKEN;
const chatId = process.env.TELEGRAM_CHAT_ID;
const vcdnKey = process.env.VCDN_API_KEY;
const vcdnBase = (process.env.VCDN_BASE_URL || "https://cdn.vcdn.me").replace(/\/+$/, "");
const contentCategory = process.env.CONTENT_CATEGORY || "other";
const audioLanguage = process.env.AUDIO_LANGUAGE || "other";
const audioType = process.env.AUDIO_TYPE || "original";
const subtitles = process.env.SUBTITLE_LANGUAGES || "none";
const cookieData = process.env.YOUTUBE_COOKIES || "";
const quality = process.env.QUALITY || "720p";

async function telegram(text) {
  if (!botToken || !chatId) return null;
  const endpoint = `https://api.telegram.org/bot${botToken}/sendMessage`;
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
  await fetch(`https://api.telegram.org/bot${botToken}/editMessageText`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, message_id: messageId, text, disable_web_page_preview: true }),
  }).catch(() => {});
}

function assertVideoUrl(raw) {
  const url = new URL(raw);
  const host = url.hostname.toLowerCase().replace(/^www\./, "");
  const id = host === "youtu.be"
    ? url.pathname.split("/").filter(Boolean)[0]
    : url.searchParams.get("v");
  if (!["youtube.com", "m.youtube.com", "music.youtube.com", "youtu.be"].includes(host) ||
      !/^[A-Za-z0-9_-]{11}$/.test(id || "")) {
    throw new Error("Only a valid YouTube video URL is accepted by this first bot version.");
  }
}

function vcdnHeaders(extra = {}) {
  return {
    authorization: `Bearer ${vcdnKey}`,
    "x-api-key": vcdnKey,
    accept: "application/json",
    ...extra,
  };
}

async function responseError(response, label) {
  const body = await response.text().catch(() => "");
  throw new Error(label + " failed (HTTP " + response.status + "): " + body.slice(0, 250));
}

async function vcdnFetch(url, options, label, timeoutMs = 180000) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("request timed out")), timeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } catch (error) {
    const cause = error?.cause;
    const detail = [error?.message, cause?.code, cause?.message].filter(Boolean).join(" / ");
    throw new Error(label + " network request failed: " + (detail || "unknown fetch error"));
  } finally {
    clearTimeout(timer);
  }
}

async function uploadToVcdn(filePath, title, filename, onProgress = async () => {}) {
  const stat = await fs.promises.stat(filePath);
  if (!stat.size) throw new Error("Downloader produced an empty file.");

  await onProgress(0, stat.size, "Initializing VCDN upload…");
  const initResponse = await vcdnFetch(`${vcdnBase}/api/v1/upload/init`, {
    method: "POST",
    headers: vcdnHeaders({ "content-type": "application/json" }),
    body: JSON.stringify({ filename, title: title || filename, size: stat.size }),
  }, "VCDN upload initialization", 180000);
  if (!initResponse.ok) await responseError(initResponse, "VCDN upload initialization");
  const init = await initResponse.json();
  const uploadId = init.upload_id || init.uploadId || init.id;
  if (!uploadId) throw new Error("VCDN initialization response did not include an upload_id.");

  // Cloudflare rejects large single-request bodies (HTTP 413). Use bounded,
  // sequential 16 MiB requests to the VCDN chunk endpoint.
  const chunkSize = 16 * 1024 * 1024;
  let uploaded = 0;
  let part = 0;
  await onProgress(0, stat.size, "Uploading video to VCDN…");
  while (uploaded < stat.size) {
    const length = Math.min(chunkSize, stat.size - uploaded);
    const end = uploaded + length - 1;
    part += 1;
    const response = await vcdnFetch(
      `${vcdnBase}/api/v1/upload/${encodeURIComponent(uploadId)}/chunk`,
      {
        method: "POST",
        headers: vcdnHeaders({
          "content-type": "application/octet-stream",
          "content-length": String(length),
        }),
        body: fs.createReadStream(filePath, { start: uploaded, end }),
        duplex: "half",
      },
      `VCDN upload chunk ${part}`,
      10 * 60 * 1000
    );
    if (!response.ok) await responseError(response, `VCDN upload chunk ${part}`);
    uploaded += length;
    await onProgress(uploaded, stat.size, `Uploading video to VCDN… (chunk ${part})`);
  }

  await onProgress(stat.size, stat.size, "Finalizing VCDN upload…");
  const completeResponse = await vcdnFetch(`${vcdnBase}/api/v1/upload/complete`, {
    method: "POST",
    headers: vcdnHeaders({ "content-type": "application/json" }),
    body: JSON.stringify({ uploadId }),
  }, "VCDN upload completion", 180000);
  if (!completeResponse.ok) await responseError(completeResponse, "VCDN upload completion");
  const responseText = await completeResponse.text();
  let payload;
  try { payload = JSON.parse(responseText); }
  catch { throw new Error("VCDN completion returned non-JSON response: " + responseText.slice(0, 500)); }
  const video = payload?.data?.video || payload?.data || payload?.video || payload?.result || payload;
  const id = video.id || video.video_id || video.videoId || payload.id || payload.video_id || payload.videoId || null;
  const playback = video.playback_url || video.playbackUrl ||
    video.playback?.hls || video.playback?.url ||
    payload.playback_url || payload.playbackUrl || payload.playback?.hls ||
    (id ? `https://stream.vcdn.me/${id}/master.m3u8` : null);
  const embed = video.embed_url || video.embedUrl || video.playback?.embed ||
    payload.embed_url || payload.embedUrl || payload.playback?.embed ||
    (id ? `https://embed.vcdn.me/${id}` : null);
  if (!playback) throw new Error("VCDN completion response had no recognizable video ID or playback URL: " + JSON.stringify(payload).slice(0, 700));
  return { id, playback, embed };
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

  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "reelrelay-"));
  try {
    const statusId = await telegram("⏳ ReelRelay job started.\nFetching YouTube video information…");
    const common = ["--no-playlist", "--js-runtimes", "deno"];
    // YouTube currently breaks the tv_downgraded client for some cookie sessions.
    // Keep the normal client set and add web_embedded as the supported fallback.
    if (cookieData) common.push("--extractor-args", "youtube:player_client=default,-web_embedded");
    common.push("--remote-components", "ejs:github");
    const info = await runYtDlp([...common, "--dump-single-json", "--skip-download", "--ignore-no-formats-error", url], {
      maxBuffer: 8 * 1024 * 1024, timeout: 120000,
    });
    const metadata = JSON.parse(info.stdout);
    const title = String(metadata.title || metadata.fulltitle || "Untitled video").slice(0, 240);
    const outputTemplate = path.join(dir, "%(id)s.%(ext)s");
    const maxHeight = quality === "360p" ? 360 : quality === "480p" ? 480 : 720;
    const format = `bv*[height<=${maxHeight}]+ba/b[height<=${maxHeight}]`;

    const args = [...common, "--newline", "--progress", "--progress-template", "download:RR_PROGRESS:%(progress._percent_str)s|%(progress._downloaded_bytes_str)s|%(progress._total_bytes_str)s|%(progress._speed_str)s|%(progress._eta_str)s", "-f", format, "--merge-output-format", "mp4", "-o", outputTemplate, url];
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

    const files = (await fs.promises.readdir(dir)).filter((name) => /\.(mp4|mkv|webm|m4a|mp3)$/i.test(name));
    if (!files.length) throw new Error("yt-dlp finished but no media file was found.");
    const filename = files[0];
    const filePath = path.join(dir, filename);

    await editTelegram(statusId, `✅ Download complete: ${title}\n📦 Saving to your private Telegram channel…`);
    const archive = await uploadToTelegramStorage(filePath, title, `Source: ${url}`);
    const stream = await registerTelegramArchive(archive);
    let result = { id: null, playback: null, embed: null };
    try {
      result = await uploadToVcdn(filePath, title, filename);
    } catch (error) {
      console.warn("Telegram archive saved; VCDN playback upload failed:", error.message);
    }
    const lines = [`Telegram archive saved: ${title}`, archive.archive_url];
    if (result.playback) lines.push(`VCDN playback: ${result.playback}`);
    if (stream?.player_url) lines.push(`ThunderGo player: ${stream.player_url}`);
    if (stream?.raw_url) lines.push(`ThunderGo stream: ${stream.raw_url}`);
    await editTelegram(statusId, lines.join("\n"));

    const catalogPath = "data/catalog.json";
    await fs.promises.mkdir("data", { recursive: true });
    let catalog = { schema_version: 1, generated_at: new Date().toISOString(), videos: [] };
    try { catalog = JSON.parse(await fs.promises.readFile(catalogPath, "utf8")); } catch {}
    catalog.videos = Array.isArray(catalog.videos) ? catalog.videos : [];
    catalog.videos = catalog.videos.filter(v => v.id !== String(result.id || metadata.id || title));
    catalog.videos.push({
      id: String(result.id || metadata.id || title),
      title,
      description: String(metadata.description || ""),
      thumbnail: metadata.thumbnail || null,
      duration: Number.isFinite(metadata.duration) ? metadata.duration : null,
      playback_url: result.playback || stream?.raw_url || null,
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
      category: contentCategory,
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
