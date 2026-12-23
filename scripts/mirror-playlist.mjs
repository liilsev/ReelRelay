// Telegram status messages use the configured Bot API endpoint.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { uploadToTelegramStorage } from "./telegram-storage.mjs";
import { cleanVideoDescription } from "./description-cleaner.mjs";

const run = promisify(execFile);
const botToken = process.env.TELEGRAM_BOT_TOKEN;
const chatId = process.env.TELEGRAM_CHAT_ID;
const contentCategory = process.env.CONTENT_CATEGORY || "other";
const mediaType = process.env.MEDIA_TYPE || "Other";
const audioLanguage = process.env.AUDIO_LANGUAGE || "other";
const audioType = process.env.AUDIO_TYPE || "original";
const subtitles = process.env.SUBTITLE_LANGUAGES || "none";
const playlistUrl = process.env.PLAYLIST_URL;
const cookieData = process.env.YOUTUBE_COOKIES || "";
const statePath = "data/mirror-state.json";
const configPath = "data/mirror-config.json";
const maxNew = Math.max(1, Math.min(20, Number(process.env.MAX_NEW_PER_RUN || 10)));
const videoConcurrency = Math.max(1, Math.min(10, Number(process.env.VIDEO_CONCURRENCY || 10)));
const maxHeight = Math.max(380, Math.min(1080, Number(process.env.MAX_VIDEO_HEIGHT || 1080)));
const minHeight = Math.max(144, Math.min(maxHeight, Number(process.env.MIN_VIDEO_HEIGHT || 360)));
const formatSelector = `bv*[height<=${maxHeight}][height>=${minHeight}]+ba/b[height<=${maxHeight}][height>=${minHeight}]/bv*[height<=${maxHeight}]+ba/b[height<=${maxHeight}]`;

async function detectVideoHeight(filePath) {
  try {
    const { stdout } = await run("ffprobe", ["-v", "error", "-select_streams", "v:0", "-show_entries", "stream=height", "-of", "csv=s=x:p=0", filePath], { timeout: 30000 });
    const height = Number(String(stdout).trim().split("x").pop());
    return Number.isFinite(height) && height > 0 ? height : null;
  } catch {
    return null;
  }
}

async function notify(message) {
  if (!botToken || !chatId) return;
  const r = await fetch(`${(process.env.TELEGRAM_API_BASE_URL || "https://api.telegram.org").replace(/\/+$/, "")}/bot${botToken}/sendMessage`, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ chat_id: chatId, text: message.slice(0, 3900), disable_web_page_preview: true })
  });
  if (!r.ok) console.error("Telegram notification failed:", r.status);
}
async function yt(args, options = {}) {
  const clientArgs = ["--js-runtimes", "deno", "--remote-components", "ejs:github"];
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
  let state = { playlist_id: playlist.id || parsed.pathname, title: playlist.title || "Media playlist", category: contentCategory, media_type: mediaType, audio_language: audioLanguage, audio_type: audioType, subtitles, uploaded: {}, last_ids: [] };
  if (fs.existsSync(statePath)) state = { ...state, ...JSON.parse(await fs.promises.readFile(statePath, "utf8")) };
  const nowIds = entries.map(v => v.id);
  const previous = new Set(state.last_ids || []);
  const current = new Set(nowIds);
  const removed = [...previous].filter(id => !current.has(id));
  const fresh = entries.filter(v => !state.uploaded?.[v.id]).slice(0, maxNew);

  // Retry streaming registration for videos already archived in Telegram.
  // This repairs temporary gateway outages without downloading or uploading
  // those videos again.
  await fs.promises.mkdir("data", { recursive: true });
  for (const video of entries) {
    const saved = state.uploaded?.[video.id];
    if (!saved?.telegram_message_id || (saved.stream_provider === "thundergo" && saved.playback_url)) continue;
    try {
      const stream = await registerTelegramArchive({
        channel_id: saved.telegram_channel_id,
        message_id: saved.telegram_message_id,
      });
      if (!stream?.raw_url) continue;
      Object.assign(saved, {
        playback_url: stream.raw_url,
        player_url: stream.player_url || null,
        direct_stream_url: stream.raw_url,
        stream_urls: stream.stream_urls || [stream.raw_url],
        player_urls: stream.player_urls || (stream.player_url ? [stream.player_url] : []),
        stream_provider: "thundergo",
        stream_hash: stream.hash || null,
      });
      await fs.promises.writeFile(statePath, JSON.stringify(state, null, 2) + "\n");
      await notify(`Streaming link restored for archived video: ${video.title}`);
    } catch (error) {
      console.warn(`Could not restore streaming link for ${video.title}:`, error?.message || error);
    }
  }
  await notify(`ReelRelay mirror check: ${state.title}\nPlaylist videos: ${entries.length}\nNew videos queued: ${fresh.length}\nRemoved since last check: ${removed.length}`);
  let succeeded = 0, failed = 0;
  let nextIndex = 0;
  let stateWrite = Promise.resolve();
  const saveState = () => {
    stateWrite = stateWrite.then(() => fs.promises.writeFile(statePath, JSON.stringify({ ...state, last_ids: nowIds, last_checked_at: new Date().toISOString() }, null, 2) + "\n"));
    return stateWrite;
  };
  async function processVideo(video) {
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "reelrelay-video-"));
    try {
      await notify(`Mirroring ${video.position}/${entries.length}: ${video.title} (target ${maxHeight}p–${minHeight}p)`);
      let fullMetadata = {};
      try {
        const details = await yt(["--no-playlist", "--dump-single-json", "--skip-download", "--ignore-no-formats-error", video.url], { timeout: 120000 });
        fullMetadata = JSON.parse(details.stdout);
      } catch (error) {
        console.warn(`Could not fetch full description for ${video.title}: ${error?.message || error}`);
      }
      const description = cleanVideoDescription(fullMetadata.description || video.description);
      const output = path.join(dir, "%(title).200B.%(ext)s");
      await yt(["--no-playlist", "--no-warnings", "--no-progress", "-f", formatSelector, "--merge-output-format", "mp4", "-o", output, video.url], { timeout: 35 * 60 * 1000 });
      const files = await fs.promises.readdir(dir);
      const file = files.find(n => /\.(mp4|mkv|webm)$/i.test(n));
      if (!file) throw new Error("Downloaded media file not found.");
      const originalPath = path.join(dir, file);
      const extension = path.extname(file).toLowerCase();
      const safeTitle = video.title
        .normalize("NFKC")
      .replace(/[\\/:*?"<>|\u0000-\u001F]/g, " ")
      .replace(/\s+/g, " ")
        .replace(/[. ]+$/g, "")
        .trim()
        .slice(0, 180) || video.id;
      const titledPath = path.join(dir, safeTitle + extension);
      if (originalPath !== titledPath) await fs.promises.rename(originalPath, titledPath);
      const actualHeight = await detectVideoHeight(titledPath);
      const actualQuality = actualHeight ? `${actualHeight}p` : "unknown";
      const archive = await uploadToTelegramStorage(titledPath, video.title.slice(0, 240), `Source: ${video.url}`, { thumbnail: video.thumbnail, description, duration: video.duration, quality: actualQuality, mediaType, category: contentCategory, audioLanguage, audioType, subtitles, source: video.url });
      let stream = null;
      try { stream = await registerTelegramArchive(archive); }
      catch (error) { console.warn("Telegram archive saved, but streaming registration failed:", error.message); }
      const playback = stream?.raw_url || null;
      state.uploaded = state.uploaded || {};
      state.uploaded[video.id] = { title: video.title, description, thumbnail: video.thumbnail, duration: video.duration, channel: video.channel, position: video.position, playback_url: playback, player_url: stream?.player_url || null, direct_stream_url: stream?.raw_url || null, stream_urls: stream?.stream_urls || [], player_urls: stream?.player_urls || [], stream_provider: stream ? "thundergo" : null, stream_hash: stream?.hash || null, archive_provider: "telegram", telegram_channel_id: archive.channel_id, telegram_message_id: archive.message_id, telegram_metadata_message_id: archive.metadata_message_id || null, archive_url: archive.archive_url, telegram_document_id: archive.document_id, quality: actualQuality, media_type: mediaType, mirrored_at: new Date().toISOString() };
      await saveState();
      succeeded++;
      await notify(`Mirrored: ${video.title}${playback ? `\nPlayback: ${playback}` : ""}`);
    } catch (e) {
      failed++;
      await notify(`Could not mirror "${video.title}": ${String(e.message || e).slice(0, 500)}`);
    } finally {
      await fs.promises.rm(dir, { recursive: true, force: true });
    }
  }
  async function worker() {
    while (true) {
      const index = nextIndex++;
      if (index >= fresh.length) return;
      await processVideo(fresh[index]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(videoConcurrency, fresh.length) }, () => worker()));
  await stateWrite;
  state.last_ids = nowIds;
  state.last_checked_at = new Date().toISOString();
  state.playlist_title = playlist.title || state.title;
  state.category = contentCategory; state.audio_language = audioLanguage; state.audio_type = audioType; state.subtitles = subtitles;
  await fs.promises.mkdir("data", { recursive: true });
  const catalogItems = entries.filter(video => state.uploaded?.[video.id]?.playback_url).map(video => {
    const saved = state.uploaded[video.id];
    return {
      id: video.id, title: video.title, description: cleanVideoDescription(video.description || saved.description || ""),
      thumbnail: video.thumbnail || saved.thumbnail || null, duration: video.duration ?? saved.duration ?? null,
      channel: video.channel || saved.channel || "", playlist_position: video.position, youtube_url: video.url,
      playback_url: saved.playback_url, player_url: saved.player_url || null, direct_stream_url: saved.direct_stream_url || null, stream_urls: saved.stream_urls || [], player_urls: saved.player_urls || [], stream_provider: saved.stream_provider || null, stream_hash: saved.stream_hash || null, archive_provider: saved.archive_provider || "telegram", telegram_channel_id: saved.telegram_channel_id, telegram_message_id: saved.telegram_message_id, telegram_metadata_message_id: saved.telegram_metadata_message_id || null, archive_url: saved.archive_url, telegram_document_id: saved.telegram_document_id, quality: saved.quality || "best", mirrored_at: saved.mirrored_at || null,
      media_type: mediaType, category: contentCategory, audio_language: audioLanguage, audio_type: audioType, subtitles, source: "playlist"
    };
  });
  const catalog = {
    schema_version: 1, generated_at: new Date().toISOString(), source: "ReelRelay", category: contentCategory, audio_language: audioLanguage, audio_type: audioType, subtitles,
    playlist: { id: state.playlist_id, title: playlist.title || state.title, source_url: url, total_entries: entries.length },
    total_videos: catalogItems.length, videos: catalogItems
  };
  await fs.promises.writeFile("data/catalog.json", JSON.stringify(catalog, null, 2) + "\n");
  await notify(`Mirror check finished. Download range: ${maxHeight}p–${minHeight}p; separate video/audio tracks are merged into MP4. Uploaded: ${succeeded}; failed: ${failed}; catalog videos: ${catalogItems.length}; pending new videos: ${Math.max(0, entries.filter(v => !state.uploaded?.[v.id]).length)}.`);
}
main().catch(async e => { console.error(e); await notify(`ReelRelay mirror failed: ${String(e.message || e).slice(0, 700)}`); process.exitCode = 1; });
