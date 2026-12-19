import { TelegramClient } from "telegram";
import { StringSession } from "telegram/sessions/index.js";

export async function uploadToTelegramStorage(filePath, title, caption = "") {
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
  try {
    await client.connect();
    if (!await client.checkAuthorization()) throw new Error("Telegram MTProto session is not authorized; regenerate TELEGRAM_SESSION_STRING.");
    // A private channel has no public username. Resolve it from the account's
    // dialog list so the MTProto session has a cached InputPeer for the channel.
    let entity = null;
    const dialogs = await client.getDialogs({ limit: 500 });
    for (const dialog of dialogs) {
      if (dialog.entity && String(await client.getPeerId(dialog.entity)) === String(channelId)) {
        entity = dialog.entity;
        break;
      }
    }
    if (!entity) {
      throw new Error("The archive channel was not found in this Telegram account's recent dialogs. Open the private channel in Telegram using the same account as the session, then retry.");
    }
    const message = await client.sendFile(entity, {
      file: filePath,
      caption: [title, caption].filter(Boolean).join("\\n").slice(0, 1024),
      forceDocument: true,
      workers: 4,
      progressCallback: (sent, total) => {
        if (total > 0 && (sent >= total || Math.floor(sent / total * 10) !== Math.floor((sent - 1) / total * 10))) {
          console.log("Telegram archive upload: " + Math.floor(sent / total * 100) + "%");
        }
      },
    });
    return {
      channel_id: String(channelId),
      message_id: Number(message.id),
      archive_url: "https://t.me/c/" + String(channelId).replace(/^-100/, "") + "/" + message.id,
      document_id: message.media?.document?.id?.toString?.() || null,
    };
  } finally {
    await client.destroy().catch(() => {});
  }
}
