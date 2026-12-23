import fs from "node:fs";
import path from "node:path";
import https from "node:https";
import FormData from "form-data";

function formatDuration(value) {
  if (!Number.isFinite(value) || value < 0) return "";
  const seconds = Math.floor(value);
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const rest = seconds % 60;
  return hours ? [hours, String(minutes).padStart(2, "0"), String(rest).padStart(2, "0")].join(":")
    : [minutes, String(rest).padStart(2, "0")].join(":");
}

function buildInfoCaption(title, metadata = {}) {
  const lines = [title];
  if (metadata.videoId) lines.push("🆔 ID: " + metadata.videoId);
  if (metadata.year) lines.push("Year: " + metadata.year);
  if (metadata.mediaType) lines.push("Type: " + metadata.mediaType);
  if (metadata.category) lines.push("Genre: " + metadata.category);
  if (metadata.duration != null && formatDuration(metadata.duration)) lines.push("Duration: " + formatDuration(metadata.duration));
  if (metadata.quality) lines.push("Quality: " + metadata.quality);
  if (metadata.audioLanguage) lines.push("Audio: " + metadata.audioLanguage);
  if (metadata.audioType) lines.push("Audio type: " + metadata.audioType);
  if (metadata.subtitles) lines.push("Subtitles: " + metadata.subtitles);
  if (metadata.description) lines.push("", String(metadata.description).trim());
  if (metadata.source) lines.push("", "Source: " + metadata.source);
  return lines.join("\n").slice(0, 1024);
}

function sendMultipart(endpoint, form) {
  return new Promise((resolve, reject) => {
    const url = new URL(endpoint);
    form.getLength((lengthError, length) => {
      if (lengthError) return reject(lengthError);
      const request = https.request(url, {
        method: "POST",
        headers: { ...form.getHeaders(), "content-length": String(length) },
        timeout: 45 * 60 * 1000,
      }, response => {
        let raw = "";
        response.setEncoding("utf8");
        response.on("data", chunk => { raw += chunk; });
        response.on("end", () => {
          let data;
          try { data = JSON.parse(raw); } catch { return reject(new Error("Telegram returned an invalid response (HTTP " + response.statusCode + ").")); }
          if (!response.statusCode || response.statusCode < 200 || response.statusCode >= 300 || !data.ok) {
            return reject(new Error("Telegram upload failed (HTTP " + response.statusCode + "): " + String(data.description || "unknown API error").slice(0, 400)));
          }
          resolve(data.result);
        });
      });
      request.on("timeout", () => request.destroy(new Error("Telegram upload timed out.")));
      request.on("error", reject);
      form.on("error", reject);
      form.pipe(request);
    });
  });
}

export async function uploadToTelegramStorage(filePath, title, caption = "", metadata = {}) {
  const token = process.env.TELEGRAM_BOT_TOKEN;
  const channelId = process.env.TELEGRAM_STORAGE_CHAT_ID;
  const apiBase = (process.env.TELEGRAM_API_BASE_URL || "https://api.telegram.org").replace(/\/+$/, "");
  if (!token || !channelId) throw new Error("Missing Telegram Bot API settings: TELEGRAM_BOT_TOKEN and TELEGRAM_STORAGE_CHAT_ID.");
  const stat = await fs.promises.stat(filePath);
  if (!stat.isFile() || stat.size <= 0) throw new Error("The downloaded media file is missing or empty.");

  const infoCaption = buildInfoCaption(title, {
    ...metadata,
    videoId: metadata.videoId || metadata.id || "",
    source: metadata.source || caption.replace(/^Source:\s*/i, ""),
  });

  let thumbnailDir;
  let thumbnailPath;
  try {
    if (metadata.thumbnail) {
      try {
        const response = await fetch(metadata.thumbnail, { signal: AbortSignal.timeout(20000) });
        if (!response.ok) throw new Error("Thumbnail HTTP " + response.status);
        const bytes = Buffer.from(await response.arrayBuffer());
        if (!bytes.length || bytes.length > 10 * 1024 * 1024) throw new Error("Thumbnail is empty or larger than 10 MB.");
        const os = await import("node:os");
        const { execFileSync } = await import("node:child_process");
        thumbnailDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "reelrelay-thumb-"));
        const inputPath = path.join(thumbnailDir, "source-thumbnail");
        thumbnailPath = path.join(thumbnailDir, "thumbnail.jpg");
        await fs.promises.writeFile(inputPath, bytes);
        let converted = false;
        for (const quality of [6, 8, 10, 12]) {
          try {
            execFileSync("ffmpeg", ["-y", "-v", "error", "-i", inputPath, "-vf", "scale=320:320:force_original_aspect_ratio=decrease", "-frames:v", "1", "-q:v", String(quality), thumbnailPath], { stdio: "ignore" });
            const thumbStat = await fs.promises.stat(thumbnailPath);
            if (thumbStat.size > 0 && thumbStat.size <= 200 * 1024) { converted = true; break; }
          } catch {}
        }
        if (!converted) thumbnailPath = null;
      } catch (error) {
        thumbnailPath = null;
        console.warn("Thumbnail preparation failed; uploading without one:", error?.message || error);
      }
    }

    const extension = path.extname(filePath).toLowerCase();
    const audio = [".mp3", ".m4a"].includes(extension);
    const video = [".mp4", ".m4v"].includes(extension);
    const method = audio ? "sendAudio" : video ? "sendVideo" : "sendDocument";
    const field = audio ? "audio" : video ? "video" : "document";
    const form = new FormData();
    form.append("chat_id", String(channelId));
    form.append("caption", infoCaption);
    if (video) form.append("supports_streaming", "true");
    if ((audio || video) && Number.isFinite(Number(metadata.duration)) && Number(metadata.duration) > 0) {
      form.append("duration", String(Math.floor(Number(metadata.duration))));
    }
    if (audio) form.append("title", String(title).slice(0, 64));
    if (thumbnailPath) form.append("thumbnail", fs.createReadStream(thumbnailPath), { filename: "thumbnail.jpg", contentType: "image/jpeg" });
    const contentType = audio
      ? (extension === ".mp3" ? "audio/mpeg" : "audio/mp4")
      : video ? "video/mp4" : "application/octet-stream";
    form.append(field, fs.createReadStream(filePath), {
      filename: path.basename(filePath).replace(/[^a-zA-Z0-9._-]/g, "_") || "reelrelay-media",
      contentType,
      knownLength: stat.size,
    });

    const message = await sendMultipart(apiBase + "/bot" + token + "/" + method, form);
    const media = message.video || message.audio || message.document || {};
    const channel = String(message.chat?.id || channelId);
    return {
      channel_id: channel,
      message_id: Number(message.message_id),
      metadata_message_id: null,
      archive_url: "https://t.me/c/" + channel.replace(/^-100/, "") + "/" + message.message_id,
      document_id: media.file_id || null,
    };
  } finally {
    if (thumbnailDir) await fs.promises.rm(thumbnailDir, { recursive: true, force: true });
  }
}
