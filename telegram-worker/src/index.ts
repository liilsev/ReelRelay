export interface Env {
  BOT_TOKEN: string;
  GITHUB_TOKEN: string;
  GITHUB_OWNER: string;
  GITHUB_REPO: string;
  ALLOWED_USER_ID: string;
  WEBHOOK_SECRET: string;
}

type TelegramMessage = {
  message_id: number;
  text?: string;
  chat: { id: number; type: string };
  from?: { id: number };
};

type TelegramUpdate = { update_id: number; message?: TelegramMessage };

async function telegramCall(env: Env, method: string, payload: Record<string, unknown>) {
  const response = await fetch(`https://api.telegram.org/bot${env.BOT_TOKEN}/${method}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload),
  });
  if (!response.ok) {
    const body = await response.text();
    throw new Error(`Telegram API ${method} failed (${response.status}): ${body.slice(0, 300)}`);
  }
  return response.json();
}

async function reply(env: Env, chatId: number, text: string) {
  await telegramCall(env, "sendMessage", {
    chat_id: chatId,
    text,
    disable_web_page_preview: true,
  });
}

function isYouTubeVideoUrl(raw: string): boolean {
  try {
    const url = new URL(raw);
    const host = url.hostname.toLowerCase().replace(/^www\./, "");
    if (host === "youtu.be") return /^\/[A-Za-z0-9_-]{11}\/?$/.test(url.pathname);
    if (host === "youtube.com" || host === "m.youtube.com" || host === "music.youtube.com") {
      return url.pathname === "/watch" && /^[A-Za-z0-9_-]{11}$/.test(url.searchParams.get("v") || "");
    }
    return false;
  } catch {
    return false;
  }
}

async function dispatchDownload(env: Env, url: string, chatId: number, quality: string) {
  const endpoint = `https://api.github.com/repos/${env.GITHUB_OWNER}/${env.GITHUB_REPO}/actions/workflows/telegram-download.yml/dispatches`;
  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      accept: "application/vnd.github.raw",
      authorization: `Bearer ${env.GITHUB_TOKEN}`,
      "content-type": "application/json",
      "x-github-api-version": "2022-11-28",
      "user-agent": "ReelRelay-Telegram-Bot",
    },
    body: JSON.stringify({
      ref: "main",
      inputs: { url, chat_id: String(chatId), quality },
    }),
  });
  if (response.status !== 204) {
    const detail = await response.text();
    throw new Error(`GitHub workflow dispatch failed (${response.status}): ${detail.slice(0, 300)}`);
  }
}

async function dispatchMirror(env: Env, url: string, chatId: number) {
  const endpoint = `https://api.github.com/repos/${env.GITHUB_OWNER}/${env.GITHUB_REPO}/actions/workflows/telegram-mirror.yml/dispatches`;
  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${env.GITHUB_TOKEN}`,
      "content-type": "application/json",
      "x-github-api-version": "2022-11-28",
      "user-agent": "ReelRelay-Telegram-Bot",
    },
    body: JSON.stringify({ ref: "main", inputs: { playlist_url: url, chat_id: String(chatId) } }),
  });
  if (response.status !== 204) {
    const detail = await response.text();
    throw new Error(`GitHub mirror dispatch failed (${response.status}): ${detail.slice(0, 300)}`);
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/catalog" || url.pathname === "/catalog.json" || url.pathname === "/playlist.m3u" || url.pathname === "/playlist") {
      const isPlaylist = url.pathname === "/playlist.m3u" || url.pathname === "/playlist";
      const cors = {
        "access-control-allow-origin": "*",
        "access-control-allow-methods": "GET, HEAD, OPTIONS",
        "cache-control": "public, max-age=60, s-maxage=60",
        "content-type": isPlaylist ? "audio/x-mpegurl; charset=utf-8" : "application/json; charset=utf-8",
      };
      if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
      if (request.method !== "GET" && request.method !== "HEAD") return new Response("Method not allowed", { status: 405, headers: cors });

      // Read the private GitHub catalog server-side. The repository token never
      // reaches the app or playlist consumers.
      const endpoint = `https://api.github.com/repos/${env.GITHUB_OWNER}/${env.GITHUB_REPO}/contents/data/catalog.json?ref=main`;
      const result = await fetch(endpoint, {
        headers: {
          accept: "application/vnd.github.raw",
          authorization: `Bearer ${env.GITHUB_TOKEN}`,
          "x-github-api-version": "2022-11-28",
          "user-agent": "ReelRelay-Catalog",
        },
      });
      if (!result.ok) return new Response(JSON.stringify({ error: "catalog_unavailable", status: result.status }), { status: result.status, headers: { ...cors, "content-type": "application/json; charset=utf-8" } });

      const raw = await result.text();
      let catalog: any;
      try { catalog = JSON.parse(raw); }
      catch { return new Response(JSON.stringify({ error: "catalog_invalid" }), { status: 502, headers: { ...cors, "content-type": "application/json; charset=utf-8" } }); }

      if (!isPlaylist) {
        return new Response(request.method === "HEAD" ? null : raw, {
          status: 200,
          headers: { ...cors, etag: result.headers.get("etag") || "" },
        });
      }

      const clean = (value: unknown) => String(value ?? "").replaceAll(String.fromCharCode(13), " ").replaceAll(String.fromCharCode(10), " ").replace(/"/g, "'").trim();
      const lines = ["#EXTM3U"];
      for (const video of Array.isArray(catalog.videos) ? catalog.videos : []) {
        const stream = typeof video.playback_url === "string" ? video.playback_url.trim() : "";
        if (!stream.toLowerCase().startsWith("https://")) continue;
        const title = clean(video.title || video.id || "Untitled video") || "Untitled video";
        const logo = clean(video.thumbnail || "");
        const duration = video.duration != null && Number.isFinite(Number(video.duration)) ? Math.max(0, Math.floor(Number(video.duration))) : -1;
        lines.push(`#EXTINF:${duration} tvg-id="${clean(video.id)}"${logo ? ` tvg-logo="${logo}"` : ""} group-title="ReelRelay",${title}`);
        lines.push(stream);
      }
      const playlist = lines.join(String.fromCharCode(10)) + String.fromCharCode(10);
      return new Response(request.method === "HEAD" ? null : playlist, {
        status: 200,
        headers: { ...cors, "content-length": String(new TextEncoder().encode(playlist).length) },
      });
    }
    if (request.method !== "POST") {
      return new Response("ReelRelay Telegram webhook is running. Catalog: /catalog", { status: 200 });
    }

    const suppliedSecret = request.headers.get("x-telegram-bot-api-secret-token") || "";
    if (!env.WEBHOOK_SECRET || suppliedSecret !== env.WEBHOOK_SECRET) {
      return new Response("Forbidden", { status: 403 });
    }

    let update: TelegramUpdate;
    try {
      update = await request.json() as TelegramUpdate;
    } catch {
      return new Response("Bad request", { status: 400 });
    }

    const message = update.message;
    const text = message?.text?.trim() || "";
    if (!message || !text) return new Response("OK");

    if (message.chat.type !== "private" || String(message.from?.id || "") !== env.ALLOWED_USER_ID) {
      await reply(env, message.chat.id, "This is a private ReelRelay bot. Access is not enabled for this account.");
      return new Response("OK");
    }

    try {
      if (text === "/start" || text === "/help") {
        await reply(
          env,
          message.chat.id,
          "Welcome to ReelRelay!\n\n/download <YouTube video URL> [quality] — queue one video.\nQualities: 360p, 480p, 720p, best (best is capped at 720p).\nExample: /download https://youtu.be/VIDEO_ID 480p\n/mirror <YouTube playlist URL> — start automatic playlist mirroring (checks every 6 hours, max 720p).\n/status — show bot status.\n\nOnly mirror videos you own or are authorized to copy."
        );
      } else if (text === "/status") {
        await reply(env, message.chat.id, "ReelRelay bot is online. GitHub Actions will process queued downloads.");
      } else if (text.startsWith("/mirror ")) {
        const url = text.slice("/mirror ".length).trim();
        let valid = false;
        try {
          const parsed = new URL(url);
          valid = ["youtube.com", "www.youtube.com", "m.youtube.com", "music.youtube.com"].includes(parsed.hostname) && parsed.searchParams.has("list");
        } catch {}
        if (!valid) {
          await reply(env, message.chat.id, "Send a valid YouTube playlist URL containing a list= parameter.");
        } else {
          await dispatchMirror(env, url, message.chat.id);
          await reply(env, message.chat.id, "Playlist mirror configured and queued. I'll check it automatically every 6 hours and upload new videos to VCDN.");
        }
      } else if (text.startsWith("/download ")) {
        const parts = text.slice("/download ".length).trim().split(/\s+/);
        const requestedQuality = parts.length > 1 ? parts[parts.length - 1].toLowerCase() : "best";
        const quality = ["360p", "480p", "720p", "best"].includes(requestedQuality) ? requestedQuality : "best";
        const url = parts.length > 1 && ["360p", "480p", "720p", "best"].includes(requestedQuality)
          ? parts.slice(0, -1).join(" ")
          : parts.join(" ");
        if (!isYouTubeVideoUrl(url)) {
          await reply(env, message.chat.id, "Send a YouTube video URL, optionally followed by 360p, 480p, 720p, or best. Example:\n/download https://youtu.be/VIDEO_ID 720p");
        } else {
          await dispatchDownload(env, url, message.chat.id, quality);
          await reply(env, message.chat.id, `Download queued at ${quality}. Maximum resolution is 720p.`);
        }
      } else {
        await reply(env, message.chat.id, "Unknown command. Send /help to see available commands.");
      }
    } catch (error) {
      const reason = error instanceof Error ? error.message : "Unknown error";
      await reply(env, message.chat.id, `Could not queue the job: ${reason}`);
    }

    return new Response("OK");
  },
};

// Redeploy after refreshing the GitHub Actions dispatch token.
