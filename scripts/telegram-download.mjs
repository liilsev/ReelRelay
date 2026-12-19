import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { Transform } from "node:stream";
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
  const response = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text, disable_web_page_preview: true }),
  });
  const data = await response.json().catch(() => ({}));
  return data.ok ? data.result?.message_id : null;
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

  // VCDN REST upload: initialize, send bounded chunks, then complete.
  await onProgress(0, stat.size, "Initializing VCDN upload…");
  const initResponse = await vcdnFetch(`${vcdnBase}/api/v1/upload/init`, {
    method: "POST",
    headers: vcdnHeaders({ "content-type": "application/json" }),
    body: JSON.stringify({ filename, title: title || filename, size: stat.size }),
  });
  if (!initResponse.ok) await responseError(initResponse, "VCDN upload initialization");
  const init = await initResponse.json();
  const uploadId = init.upload_id || init.uploadId || init.id;
  if (!uploadId) throw new Error("VCDN initialization response did not include an upload_id.");

  // Larger bounded requests reduce per-request overhead without risking the
  // HTTP 413 failures seen with one-shot uploads.
  const chunkSize = 32 * 1024 * 1024;
  const handle = await fs.promises.open(filePath, "r");
  let sent = 0;
  const uploadStartedAt = Date.now();
  let lastProgressAt = uploadStartedAt;
  try {
    while (sent < stat.size) {
      const length = Math.min(chunkSize, stat.size - sent);
      const buffer = Buffer.allocUnsafe(length);
      const { bytesRead } = await handle.read(buffer, 0, length, sent);
      if (!bytesRead) throw new Error("Unexpected end of file while reading upload chunk.");
      await onProgress(sent, stat.size, `Sending chunk ${Math.floor(sent / chunkSize) + 1} / ${Math.ceil(stat.size / chunkSize)}…`);
      const chunkResponse = await vcdnFetch(`${vcdnBase}/api/v1/upload/${encodeURIComponent(uploadId)}/chunk`, {
        method: "POST",
        headers: vcdnHeaders({ "content-type": "application/octet-stream" }),
        body: buffer.subarray(0, bytesRead),
      });
      if (!chunkResponse.ok) await responseError(chunkResponse, `VCDN upload chunk at byte ${sent}`);
      sent += bytesRead;
      const now = Date.now();
      // Telegram edits are status updates, not part of the data path.
      // Avoid making every chunk wait on a Telegram API round-trip.
      if (now - lastProgressAt >= 3000 || sent === stat.size) {
        lastProgressAt = now;
        const elapsed = Math.max(0.001, (now - uploadStartedAt) / 1000);
        const mbps = sent / 1048576 / elapsed;
        const speed = mbps.toFixed(2) + " MB/s (" + (mbps * 8).toFixed(1) + " Mbps)";
        const eta = sent > 0 ? Math.ceil((stat.size - sent) / (sent / elapsed)) : null;
        await onProgress(sent, stat.size, "Uploading", speed, eta, Math.ceil(sent / chunkSize), Math.ceil(stat.size / chunkSize), elapsed);
      }
    }
  } finally {
    await handle.close();
  }

  await onProgress(stat.size, stat.size, "Finalizing VCDN upload…");
  const completeResponse = await vcdnFetch(`${vcdnBase}/api/v1/upload/complete`, {
    method: "POST",
    headers: vcdnHeaders({ "content-type": "application/json" }),
    body: JSON.stringify({ uploadId }),
  });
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
  if (!playback) {
    const safeSummary = JSON.stringify(payload).slice(0, 700);
    throw new Error("VCDN completion response had no recognizable video ID or playback URL. Response: " + safeSummary);
  }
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

async function main() {
  const url = process.env.MEDIA_URL;
  if (!url || !botToken || !chatId || !vcdnKey) throw new Error("Missing media URL or required secrets.");
  const parsedUrl = new URL(url);
  if (!["http:","https:"].includes(parsedUrl.protocol)) throw new Error("Only HTTP(S) media URLs are supported.");

  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "reelrelay-"));
  try {
    const statusId = await telegram("⏳ ReelRelay job started.\nFetching YouTube video information…");
    const common = ["--no-playlist", "--js-runtimes", "deno"];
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

    await editTelegram(statusId, `✅ Download complete: ${title}\n☁️ Uploading to VCDN…`);
    const result = await uploadToVcdn(filePath, title, filename, (sent, total, stage = "Preparing…", speed = "—", eta = null, chunk = 0, chunks = 0, elapsed = 0) => editTelegram(statusId, `☁️ VCDN upload: ${title}\n${stage}\nProgress: ${Math.min(100, Math.floor(sent / total * 100))}%\nTransferred: ${(sent / 1048576).toFixed(1)} / ${(total / 1048576).toFixed(1)} MB\nSpeed: ${speed}\n${chunk ? `Chunk: ${chunk}/${chunks}\n` : ""}Elapsed: ${Math.floor(elapsed / 60)}m ${Math.floor(elapsed % 60)}s\nETA: ${eta == null ? "calculating…" : `${Math.floor(eta / 60)}m ${eta % 60}s`}`));
    const lines = [`Uploaded to VCDN: ${title}`];
    if (result.playback) lines.push(`Playback: ${result.playback}`);
    if (result.embed) lines.push(`Embed: ${result.embed}`);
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
      playback_url: result.playback || null,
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
