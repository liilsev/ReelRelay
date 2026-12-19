# Private Telegram archive setup

ReelRelay now makes a Telegram archive copy of each downloaded video before continuing its existing VCDN playback upload. The archive uses MTProto (GramJS), not the standard Bot API uploader.

## 1. Get Telegram API credentials

1. Sign in at https://my.telegram.org.
2. Open **API development tools**.
3. Create an application and note its **api_id** and **api_hash**.

## 2. Generate your Telegram account session on Android (Termux)

Install Node.js in Termux, then run:

```sh
pkg update
pkg install nodejs
mkdir -p ~/reelrelay-session
cd ~/reelrelay-session
npm init -y
npm install telegram
```

Download `scripts/create-telegram-session.mjs` from this repository into this folder, then run:

```sh
TELEGRAM_API_ID=YOUR_API_ID TELEGRAM_API_HASH=YOUR_API_HASH node create-telegram-session.mjs
```

Enter your phone number, Telegram login code, and 2-step verification password if requested. The script prints a session string. Treat it like your Telegram password: never share it in chat or commit it to Git.

## 3. Add GitHub Actions repository secrets

Open the ReelRelay repository's **Settings → Secrets and variables → Actions → New repository secret** and add:

- `TELEGRAM_API_ID` — your api_id
- `TELEGRAM_API_HASH` — your api_hash
- `TELEGRAM_SESSION_STRING` — the session string generated above
- `TELEGRAM_STORAGE_CHAT_ID` — `-1005901890601`

Keep the existing `TELEGRAM_BOT_TOKEN` for progress notifications and the existing `VCDN_API_KEY` for the playback upload. The bot must remain an administrator in the private archive channel.

## Important playback distinction

This change stores an archive copy in your private Telegram channel. It does **not** turn the Telegram message into an MP4/HLS URL. GOATED TV playback still needs a separate HTTP streaming bridge that can read Telegram media and support byte-range requests. GitHub Actions runners are temporary and cannot host that bridge continuously.
