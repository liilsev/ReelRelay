# ReelRelay Telegram bot — first setup

This first version is a **private, single-user bot**. It accepts one YouTube video URL at a time, starts a GitHub Actions runner, downloads with yt-dlp, uploads through the existing VCDN three-step API, and sends the playback URL back to Telegram. The existing web app is left in place.

Only use it for videos you own or have permission to download and mirror.

## 1. Create the Telegram bot

1. Open Telegram and message **@BotFather**.
2. Run `/newbot`, choose a display name and username.
3. Copy the bot token. Do not commit it or send it in chat.
4. Get your numeric Telegram user ID (for example, with a trusted ID helper bot) and put it in `telegram-worker/wrangler.toml` as `ALLOWED_USER_ID`.

## 2. Add GitHub Actions secrets

In this repository, open **Settings → Secrets and variables → Actions → New repository secret** and add:

- `TELEGRAM_BOT_TOKEN` — token from BotFather.
- `VCDN_API_KEY` — your VCDN API key.
- `VCDN_BASE_URL` — optional; normally `https://cdn.vcdn.me`.
- `YOUTUBE_COOKIES` — optional Cookie header, only if needed. Treat it like a password; never commit it or paste it into chat.

The workflow uses GitHub-hosted runners. They are temporary and have usage/runtime quotas; they are not unlimited servers.

## 3. Deploy the Cloudflare Worker

Install Wrangler on a computer or use Cloudflare's web editor. From the repository root:

```bash
cd telegram-worker
npx wrangler login
npx wrangler secret put BOT_TOKEN
npx wrangler secret put GITHUB_TOKEN
npx wrangler secret put WEBHOOK_SECRET
npx wrangler deploy
```

- `BOT_TOKEN`: same BotFather token.
- `GITHUB_TOKEN`: a fine-grained GitHub token limited to this repository, with **Actions: Read and write** permission. Keep it only as a Cloudflare Worker secret.
- `WEBHOOK_SECRET`: a random secret string (letters and numbers, 32+ characters). Do not reuse the bot token.

The Worker URL printed after deployment will look like `https://reelrelay-telegram.<your-subdomain>.workers.dev`.

## 4. Register the Telegram webhook

Replace the placeholders and run this from a trusted terminal. Keep the bot token and webhook secret private:

```bash
curl -X POST "https://api.telegram.org/bot< BOT_TOKEN >/setWebhook" \
  -H "Content-Type: application/json" \
  -d '{"url":"https://YOUR-WORKER-URL","secret_token":"YOUR_WEBHOOK_SECRET"}'
```

Remove the space inside `< BOT_TOKEN >` when replacing it. Telegram will then send bot messages to the Worker.

## 5. Test

Send the bot:

```text
/start
/download https://www.youtube.com/watch?v=YOUR_VIDEO_ID
```

The bot should dispatch the workflow, and GitHub Actions should send progress and the VCDN playback link back to Telegram.

## Current MVP limits

- Private bot: only the numeric Telegram user ID configured in Wrangler is allowed.
- One video URL per job; playlist mirroring, saved playlist rules, queue browsing and scheduled checks are not implemented yet.
- Quality currently defaults to 720p from Telegram.
- Upload depends on the VCDN init/chunk/complete API contract already used by ReelRelay. It still needs a real end-to-end test with your VCDN account.
- GitHub Actions temporary disk is used during transfer; the downloaded file is deleted when the job ends.
- No credentials should be placed in source files, workflow inputs, or chat messages.
