import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { uploadToTelegramStorage } from "./telegram-storage.mjs";

const run = promisify(execFile);
const botToken = process.env.TELEGRAM_BOT_TOKEN;
const chatId = process.env.TELEGRAM_CHAT_ID;
const key = process.env.VCDN_API_KEY;
const base = (process.env.VCDN_BASE_URL || "https://cdn.vcdn.me").replace(/\/+$/, "");
const contentCategory = process.env.CONTENT_CATEGORY || "other";
const audioLanguage = process.env.AUDIO_LANGUAGE || "other";
const audioType = process.env.AUDIO_TYPE || "original";
const subtitles = process.env.SUBTITLE_LANGUAGES || "none";
const playlistUrl = process.env.PLAYLIST_URL;
const cookieData = process.env.YOUTUBE_COOKIES || "";
const statePath = "data/mirror-state.json";
const configPath = "data/mirror-config.json";
const maxNew = Math.max(1, Math.min(20, Number(process.env.MAX_NEW_PER_RUN || 10)));

async function notify(message) {
  if (!botToken || !chatId) return;
  const r = await fetch(`https://api.telegram.org/bot${botToken}/sendMessage`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text: message.slice(0, 3900), disable_web_page_preview: true })
  });
  if (!r.ok) console.error("Telegram notification failed:", r.status);
}
function headers(extra = {}) {
  return { authorization: `Bearer ${key}`, "x-api-key": key, accept: "application/json", ...extra };
}
async function fail(r, label) {
  throw new Error(`${label} failed (HTTP ${r.status}): ${(await r.text()).slice(0, 250)}`);
}
async function upload(file, title, filename) {
  const stat = await fs.promises.stat(file);
  if (!stat.size) throw new Error("Downloaded video is empty.");

  await notify("Preparing VCDN upload: " + title + " | File size: " + (stat.size / 1048576).toFixed(1) + " MB");
  const initResponse = await fetch(`${base}/api/v1/upload/init`, {
    method: "POST",
    headers: headers({ "content-type": "application/json" }),
    body: JSON.stringify({ filename, title: title || filename, size: stat.size }),
  });
  if (!initResponse.ok) await fail(initResponse, "VCDN upload initialization");
  const init = await initResponse.json();
  const uploadId = init.upload_id || init.uploadId || init.id;
  if (!uploadId) throw new Error("VCDN initialization response did not include an upload_id.");

  // Cloudflare has a per-request body limit; upload sequential 16 MiB pieces.
  const chunkSize = 16 * 1024 * 1024;
  let uploaded = 0;
  let part = 0;
  await notify("Uploading video to VCDN: " + title);
  while (uploaded < stat.size) {
    const length = Math.min(chunkSize, stat.size - uploaded);
    const end = uploaded + length - 1;
    part += 1;
    const response = await fetch(
      `${base}/api/v1/upload/${encodeURIComponent(uploadId)}/chunk`,
      {
        method: "POST",
        headers: headers({
          "content-type": "application/octet-stream",
          "content-length": String(length),
        }),
        body: fs.createReadStream(file, { start: uploaded, end }),
        duplex: "half",
        signal: AbortSignal.timeout(10 * 60 * 1000),
      }
    );
    if (!response.ok) await fail(response, `VCDN upload chunk ${part}`);
    uploaded += length;
    await notify(`VCDN upload progress: ${title} — ${Math.floor(uploaded / stat.size * 100)}% (${part} chunks)`);
  }

  const completeResponse = await fetch(`${base}/api/v1/upload/complete`, {
    method: "POST",
    headers: headers({ "content-type": "application/json" }),
    body: JSON.stringify({ uploadId }),
  });
  if (!completeResponse.ok) await fail(completeResponse, "VCDN upload completion");
  const responseText = await completeResponse.text();
  let payload;
  try { payload = JSON.parse(responseText); }
  catch { throw new Error("VCDN completion returned non-JSON response: " + responseText.slice(0, 500)); }
  const video = payload?.data?.video || payload?.data || payload?.video || payload?.result || payload;
  const videoId = video.id || video.video_id || video.videoId || payload.id || payload.video_id || payload.videoId || null;
  const playback = video.playback_url || video.playbackUrl ||
    video.playback?.hls || video.playback?.url ||
    payload.playback_url || payload.playbackUrl || payload.playback?.hls ||
    (videoId ? `https://stream.vcdn.me/${videoId}/master.m3u8` : "");
  if (!playback) {
    const safeSummary = JSON.stringify(payload).slice(0, 700);
    throw new Error("VCDN completion response had no recognizable video ID or playback URL. Response: " + safeSummary);
  }
  return playback;
}

async function yt(args, options = {}) {
  const clientArgs = ["--remote-components", "ejs:github"];
  if (cookieData) clientArgs.push("--extractor-args", "youtube:player_client=default,-web_embedded");
  args = [...args, ...clientArgs];
  if (!cookieData) return run("yt-dlp", args, { maxBuffer: 16 * 1024 * 1024, timeout: options.timeout || 120000 });
  if (!cookieData.includes("# Netscape HTTP Cookie File") && !cookieData.includes("# HTTP Cookie File")) {
    throw new Error("YOUTUBE_COOKIES must contain a Netscape-format cookies.txt export, not a single Cookie header.");
  }
  const cookieDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "reelrelay-cookies-"));
  const cookieFile = path.join(cookieDir, "cookies.txt");
  try {
    await fs.promises.writeFile(cookieFile, cookieData + "\n", { mode: 0o600 });
    return await run("yt-dlp", [...args, "--cookies", cookieFile], { maxBuffer: 16 * 1024 * 1024, timeout: options.timeout || 120000 });
  } finally {
    await fs.promises.rm(cookieDir, { recursive: true, force: true });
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
  if (!botToken || !chatId) throw new Error("Missing Telegram notification settings.");
  let config = {};
  if (fs.existsSync(configPath)) config = JSON.parse(await fs.promises.readFile(configPath, "utf8"));
  const url = playlistUrl || config.playlist_url;
  if (!url) { console.log("No playlist configured; nothing to mirror."); return; }
  const parsed = new URL(url);
  if (!["http:","https:"].includes(parsed.protocol)) throw new Error("Playlist URL must use HTTP or HTTPS.");
  const info = await yt(["--flat-playlist", "--dump-single-json", "--skip-download", "--ignore-no-formats-error", "--no-warnings", url]);
  const playlist = JSON.parse(info.stdout);
  const entries = (playlist.entries || []).filter(v => v && v.id).map((v, i) => ({
    id: String(v.id), title: String(v.title || v.id), description: String(v.description || ""), thumbnail: v.thumbnail || (Array.isArray(v.thumbnails) ? v.thumbnails.at(-1)?.url : null) || null, duration: Number.isFinite(v.duration) ? v.duration : null, channel: String(v.channel || v.uploader || ""), url: `https://www.youtube.com/watch?v=${v.id}`, position: i + 1
  }));
  if (!entries.length) throw new Error("No accessible videos were found in this playlist.");
  let state = { playlist_id: playlist.id || parsed.pathname, title: playlist.title || "Media playlist", category: contentCategory, audio_language: audioLanguage, audio_type: audioType, subtitles, uploaded: {}, last_ids: [] };
  if (fs.existsSync(statePath)) state = { ...state, ...JSON.parse(await fs.promises.readFile(statePath, "utf8")) };
  const nowIds = entries.map(v => v.id);
  const previous = new Set(state.last_ids || []);
  const current = new Set(nowIds);
  const removed = [...previous].filter(id => !current.has(id));
  const fresh = entries.filter(v => !state.uploaded?.[v.id]).slice(0, maxNew);
  await notify(`ReelRelay mirror check: ${state.title}\nPlaylist videos: ${entries.length}\nNew videos queued: ${fresh.length}\nRemoved since last check: ${removed.length}`);
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "reelrelay-mirror-"));
  let succeeded = 0, failed = 0;
  try {
    for (const video of fresh) {
      try {
        await notify(`Mirroring ${video.position}/${entries.length}: ${video.title}`);
        const output = path.join(dir, "%(id)s.%(ext)s");
        await yt(["--no-playlist", "--no-warnings", "--no-progress", "-f", "bv*[height<=720]+ba/b[height<=720]",
          "--merge-output-format", "mp4", "-o", output, video.url], { timeout: 35 * 60 * 1000 });
        const files = (await fs.promises.readdir(dir)).filter(n => /\.(mp4|mkv|webm)$/i.test(n));
        const file = files.find(n => n.startsWith(video.id));
        if (!file) throw new Error("Downloaded media file not found.");
        const archive = await uploadToTelegramStorage(path.join(dir, file), video.title.slice(0, 240), `Source: ${video.url}`);
        let stream = null;
        try {
          stream = await registerTelegramArchive(archive);
        } catch (error) {
          console.warn("Telegram archive saved, but streaming registration failed:", error.message);
        }
        // The Telegram vault is the only media storage. Do not upload a
        // second copy to VCDN; ThunderGo serves this exact Telegram message.
        const playback = stream?.raw_url || null;
        state.uploaded = state.uploaded || {};
        state.uploaded[video.id] = { title: video.title, description: video.description, thumbnail: video.thumbnail, duration: video.duration, channel: video.channel, position: video.position, playback_url: playback || stream?.raw_url || null, player_url: stream?.player_url || null, direct_stream_url: stream?.raw_url || null, stream_urls: stream?.stream_urls || [], player_urls: stream?.player_urls || [], stream_provider: stream ? "thundergo" : null, stream_hash: stream?.hash || null, archive_provider: "telegram", telegram_channel_id: archive.channel_id, telegram_message_id: archive.message_id, archive_url: archive.archive_url, telegram_document_id: archive.document_id, quality: "720p", mirrored_at: new Date().toISOString() };
        await fs.promises.writeFile(statePath, JSON.stringify({ ...state, last_ids: nowIds, last_checked_at: new Date().toISOString() }, null, 2) + "\n");
        succeeded++;
        await notify(`Mirrored: ${video.title}${playback ? `\nPlayback: ${playback}` : ""}`);
      } catch (e) {
        failed++;
        await notify(`Could not mirror "${video.title}": ${String(e.message || e).slice(0, 500)}`);
      }
    }
  } finally {
    await fs.promises.rm(dir, { recursive: true, force: true });
  }
  state.last_ids = nowIds;
  state.last_checked_at = new Date().toISOString();
  state.playlist_title = playlist.title || state.title;
  state.category = contentCategory; state.audio_language = audioLanguage; state.audio_type = audioType; state.subtitles = subtitles;
  await fs.promises.mkdir("data", { recursive: true });
  const catalogItems = entries.filter(video => state.uploaded?.[video.id]?.playback_url).map(video => {
    const saved = state.uploaded[video.id];
    return {
      id: video.id, title: video.title, description: video.description || saved.description || "",
      thumbnail: video.thumbnail || saved.thumbnail || null, duration: video.duration ?? saved.duration ?? null,
      channel: video.channel || saved.channel || "", playlist_position: video.position, youtube_url: video.url,
      playback_url: saved.playback_url, player_url: saved.player_url || null, direct_stream_url: saved.direct_stream_url || null, stream_urls: saved.stream_urls || [], player_urls: saved.player_urls || [], stream_provider: saved.stream_provider || null, stream_hash: saved.stream_hash || null, archive_provider: saved.archive_provider || "telegram", telegram_channel_id: saved.telegram_channel_id, telegram_message_id: saved.telegram_message_id, archive_url: saved.archive_url, telegram_document_id: saved.telegram_document_id, quality: saved.quality || "best", mirrored_at: saved.mirrored_at || null,
      category: contentCategory, audio_language: audioLanguage, audio_type: audioType, subtitles, source: "playlist"
    };
  });
  const catalog = {
    schema_version: 1, generated_at: new Date().toISOString(), source: "ReelRelay", category: contentCategory, audio_language: audioLanguage, audio_type: audioType, subtitles,
    playlist: { id: state.playlist_id, title: playlist.title || state.title, source_url: url, total_entries: entries.length },
    total_videos: catalogItems.length, videos: catalogItems
  };
  await fs.promises.writeFile("data/catalog.json", JSON.stringify(catalog, null, 2) + "\n");
  await notify(`Mirror check finished. Uploaded: ${succeeded}; failed: ${failed}; catalog videos: ${catalogItems.length}; pending new videos: ${Math.max(0, entries.filter(v => !state.uploaded?.[v.id]).length)}.`);
}
main().catch(async e => { console.error(e); await notify(`ReelRelay mirror failed: ${String(e.message || e).slice(0, 700)}`); process.exitCode = 1; });
