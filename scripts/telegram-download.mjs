import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { Transform } from "node:stream";
const botToken = process.env.TELEGRAM_BOT_TOKEN;
const chatId = process.env.TELEGRAM_CHAT_ID;
const vcdnKey = process.env.VCDN_API_KEY;
const vcdnBase = (process.env.VCDN_BASE_URL || "https://cdn.vcdn.me").replace(/\/+$/, "");
const cookieData = process.env.YOUTUBE_COOKIES?.trim();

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
  throw new Error(`${label} failed (HTTP ${response.status}): ${body.slice(0, 250)}`);
}

async function uploadToVcdn(filePath, title, filename, onProgress = async () => {}) {
  const stat = await fs.promises.stat(filePath);
  if (!stat.size) throw new Error("yt-dlp produced an empty file.");

  const init = await fetch(`${vcdnBase}/api/v1/upload/init`, {
    method: "POST",
    headers: vcdnHeaders({ "content-type": "application/json" }),
    body: JSON.stringify({ filename, title, size: stat.size }),
  });
  if (!init.ok) await responseError(init, "VCDN upload initialization");
  const initData = await init.json();
  const uploadId = initData.upload_id || initData.uploadId || initData.id;
  if (!uploadId || !/^[A-Za-z0-9_-]{4,128}$/.test(uploadId)) {
    throw new Error("VCDN did not return a valid upload ID.");
  }

  let sent = 0;
  let lastUpdate = 0;
  const progressStream = new Transform({
    transform(chunk, encoding, callback) {
      sent += chunk.length;
      const now = Date.now();
      if (now - lastUpdate >= 2500 || sent >= stat.size) {
        lastUpdate = now;
        Promise.resolve(onProgress(sent, stat.size)).catch(() => {});
      }
      callback(null, chunk);
    },
  });
  const stream = fs.createReadStream(filePath).pipe(progressStream);
  const chunkSize = 16 * 1024 * 1024;
  for (let offset = 0; offset < stat.size; offset += chunkSize) {
    const end = Math.min(offset + chunkSize, stat.size) - 1;
    const length = end - offset + 1;
    const progressStream = new Transform({
      transform(chunk, encoding, callback) {
        sent += chunk.length;
        const now = Date.now();
        if (now - lastUpdate >= 2500 || sent >= stat.size) {
          lastUpdate = now;
          Promise.resolve(onProgress(sent, stat.size)).catch(() => {});
        }
        callback(null, chunk);
      },
    });
    const stream = fs.createReadStream(filePath, { start: offset, end }).pipe(progressStream);
    const chunk = await fetch(`${vcdnBase}/api/v1/upload/${encodeURIComponent(uploadId)}/chunk`, {
      method: "POST",
      headers: vcdnHeaders({
        "content-type": "application/octet-stream",
        "content-length": String(length),
        "content-range": `bytes ${offset}-${end}/${stat.size}`,
      }),
      body: stream,
      duplex: "half",
    });
    if (!chunk.ok) await responseError(chunk, `VCDN chunk upload (${offset}-${end})`);
  }

  const complete = await fetch(`${vcdnBase}/api/v1/upload/complete`, {
    method: "POST",
    headers: vcdnHeaders({ "content-type": "application/json" }),
    body: JSON.stringify({ upload_id: uploadId }),
  });
  if (!complete.ok) await responseError(complete, "VCDN upload completion");
  const data = await complete.json();
  const id = data.id || data.video_id || null;
  const playback = data.playback_url || data.playback?.hls ||
    (id ? `https://stream.vcdn.me/${id}/master.m3u8` : null);
  const embed = data.embed_url || data.playback?.embed ||
    (id ? `https://embed.vcdn.me/${id}` : null);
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
  const url = process.env.YOUTUBE_URL;
  const quality = process.env.VIDEO_QUALITY || "best";
  if (!url || !botToken || !chatId || !vcdnKey) {
    throw new Error("Missing required workflow inputs or secrets.");
  }
  assertVideoUrl(url);

  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "reelrelay-"));
  try {
    const common = ["--no-playlist"];

    const info = await runYtDlp([...common, "--dump-single-json", "--skip-download", "--ignore-no-formats-error", url], {
      maxBuffer: 8 * 1024 * 1024,
      timeout: 120000,
    });
    const metadata = JSON.parse(info.stdout);
    const title = String(metadata.title || "YouTube video").slice(0, 240);
    const outputTemplate = path.join(dir, "%(id)s.%(ext)s");
    const maxHeight = quality === "360p" ? 360 : quality === "480p" ? 480 : 720;
    const format = `bv*[height<=${maxHeight}]+ba/b[height<=${maxHeight}]`;

    const args = [...common, "--newline", "--progress", "--progress-template", "download:RR_PROGRESS:%(progress._percent_str)s|%(progress._downloaded_bytes_str)s|%(progress._total_bytes_str)s|%(progress._speed_str)s|%(progress._eta_str)s", "-f", format, "--merge-output-format", "mp4", "-o", outputTemplate, url];
    const statusId = await telegram(`⏳ Starting download: ${title}\nPreparing YouTube stream…`);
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
      throw new Error(`${original}${detail ? `\n\nYouTube format diagnostic:\n${detail}` : "\nFormat diagnostic returned no details."}`);
    }

    const files = (await fs.promises.readdir(dir)).filter((name) => /\.(mp4|mkv|webm|m4a|mp3)$/i.test(name));
    if (!files.length) throw new Error("yt-dlp finished but no media file was found.");
    const filename = files[0];
    const filePath = path.join(dir, filename);

    await editTelegram(statusId, `✅ Download complete: ${title}\n☁️ Uploading to VCDN…`);
    const result = await uploadToVcdn(filePath, title, filename, (sent, total) => editTelegram(statusId, `☁️ Uploading to VCDN: ${title}\\nProgress: ${Math.min(100, Math.floor(sent / total * 100))}%\\nTransferred: ${(sent / 1024 / 1024).toFixed(1)} / ${(total / 1024 / 1024).toFixed(1)} MB`));
    const lines = [`Uploaded to VCDN: ${title}`];
    if (result.playback) lines.push(`Playback: ${result.playback}`);
    if (result.embed) lines.push(`Embed: ${result.embed}`);
    await editTelegram(statusId, lines.join("\n"));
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
