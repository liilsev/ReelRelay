import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { TelegramClient } from "telegram";
import { StringSession } from "telegram/sessions/index.js";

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
  // Keep the source video ID near the top for reliable downstream parsing.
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

export async function uploadToTelegramStorage(filePath, title, caption = "", metadata = {}) {
  const apiId = Number(process.env.TELEGRAM_API_ID);
  const apiHash = process.env.TELEGRAM_API_HASH;
  const session = process.env.TELEGRAM_SESSION_STRING;
  const channelId = process.env.TELEGRAM_STORAGE_CHAT_ID;
  if (!Number.isInteger(apiId) || apiId <= 0 || !apiHash || !session || !channelId) {
    throw new Error("Missing Telegram archive secrets: TELEGRAM_API_ID, TELEGRAM_API_HASH, TELEGRAM_SESSION_STRING, TELEGRAM_STORAGE_CHAT_ID.");
  }
  const client = new TelegramClient(new StringSession(session), apiId, apiHash, {
    connectionRetries: 5, requestRetries: 5, timeout: 120000,
  });
  let thumbnailDir;
  try {
    await client.connect();
    if (!await client.checkAuthorization()) throw new Error("Telegram MTProto session is not authorized; regenerate TELEGRAM_SESSION_STRING.");
    let entity = null;
    const dialogs = await client.getDialogs({ limit: 500 });
    for (const dialog of dialogs) {
      if (dialog.entity && String(await client.getPeerId(dialog.entity)) === String(channelId)) {
        entity = dialog.entity;
        break;
      }
    }
    if (!entity) throw new Error("The archive channel was not found in this Telegram account's recent dialogs. Open the private channel in Telegram using the same account as the session, then retry.");

    // Publish one playable video post. Keep metadata in the video's caption;
    // never send the poster as a separate reply (that made it look like a sticker).
    const infoCaption = buildInfoCaption(title, {
      ...metadata,
      videoId: metadata.videoId || metadata.id || "",
      source: metadata.source || caption.replace(/^Source:\s*/i, ""),
    });

    let thumbnailPath;
    if (metadata.thumbnail) {
      try {
        const response = await fetch(metadata.thumbnail, { signal: AbortSignal.timeout(20000) });
        if (!response.ok) throw new Error("Thumbnail HTTP " + response.status);
        const bytes = Buffer.from(await response.arrayBuffer());
        if (!bytes.length || bytes.length > 10 * 1024 * 1024) {
          throw new Error("Thumbnail is empty or larger than 10 MB.");
        }
        thumbnailDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "reelrelay-thumb-"));
        const inputPath = path.join(thumbnailDir, "source-thumbnail");
        thumbnailPath = path.join(thumbnailDir, "thumbnail.jpg");
        await fs.promises.writeFile(inputPath, bytes);

        // Telegram video thumbnails must be JPEG and small. If conversion is
        // unavailable or fails, the video still uploads without a thumbnail.
        const { execFileSync } = await import("node:child_process");
        let converted = false;
        for (const quality of [6, 8, 10, 12]) {
          try {
            execFileSync("ffmpeg", [
              "-y", "-v", "error", "-i", inputPath,
              "-vf", "scale=320:320:force_original_aspect_ratio=decrease",
              "-frames:v", "1", "-q:v", String(quality), thumbnailPath,
            ], { stdio: "ignore" });
            const stat = await fs.promises.stat(thumbnailPath);
            if (stat.size > 0 && stat.size <= 200 * 1024) {
              converted = true;
              break;
            }
          } catch {
            // Try a lower-quality encode before giving up on the thumbnail.
          }
        }
        if (!converted) {
          thumbnailPath = null;
          console.warn("Could not create a Telegram-compatible JPEG thumbnail; uploading video without one.");
        }
      } catch (error) {
        thumbnailPath = null;
        console.warn("Thumbnail preparation failed; uploading video without a thumbnail:", error?.message || error);
      }
    }

    const message = await client.sendFile(entity, {
      file: filePath,
      caption: infoCaption,
      forceDocument: false,
      supportsStreaming: true,
      ...(thumbnailPath ? { thumb: thumbnailPath } : {}),
      workers: Math.max(1, Math.min(8, Number(process.env.TELEGRAM_UPLOAD_WORKERS || 4))),
      progressCallback: (sent, total) => {
        if (total > 0 && (sent >= total || Math.floor(sent / total * 10) !== Math.floor((sent - 1) / total * 10))) {
          console.log("Telegram archive upload: " + Math.floor(sent / total * 100) + "%");
        }
      },
    });

    return {
      channel_id: String(channelId),
      message_id: Number(message.id),
      metadata_message_id: null,
      archive_url: "https://t.me/c/" + String(channelId).replace(/^-100/, "") + "/" + message.id,
      document_id: message.media?.document?.id?.toString?.() || null,
    };
  } finally {
    if (thumbnailDir) await fs.promises.rm(thumbnailDir, { recursive: true, force: true });
    await client.destroy().catch(() => {});
  }
}
