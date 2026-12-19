# Free Telegram upload streaming

This is a serverless, small-file mode for ReelRelay. It runs in the existing Cloudflare Worker; it does not need a VPS, Docker container, or phone process.

## What it does

1. A user sends a video, audio file, animation, video note, or document to the existing ReelRelay bot.
2. The Worker optionally copies that Telegram message into the configured private storage channel.
3. The bot replies with a Stream URL and a Download URL.
4. The Worker calls Telegram `getFile` and proxies the file response without exposing the bot token. It forwards an incoming HTTP Range header so compatible clients can seek.

## Important limits

- Telegram's hosted Bot API download limit is 20 MB. The Worker rejects larger uploads.
- The storage-channel copy is an archive copy; the returned link currently uses the original upload's Telegram file_id. Do not delete the original message if you need its link to keep working.
- The URL contains the Telegram file_id and is a bearer link. Anyone who has it can access the file. Share it accordingly.
- This is a small-file bridge, not unlimited movie hosting. It does not solve large-file Telegram MTProto streaming.
- Actual byte-range seeking depends on Telegram's file endpoint honoring Range. Test with a real client before relying on seeking.

## Configuration

The existing deploy workflow uses these GitHub Actions secrets:

- `CLOUDFLARE_API_TOKEN`
- `CLOUDFLARE_ACCOUNT_ID`
- `TELEGRAM_BOT_TOKEN`
- `REELRELAY_GITHUB_PAT`
- `TELEGRAM_USER_ID`
- `WEBHOOK_SECRET`

Optional channel archiving uses `STORE_CHANNEL_ID`. This is a Cloudflare Worker secret, not a GitHub Actions secret. Set it in Cloudflare Workers → your ReelRelay Worker → Settings → Variables and Secrets, or with `wrangler secret put STORE_CHANNEL_ID`. Use the numeric private channel ID including the `-100` prefix, and add the bot as a channel administrator with permission to post messages.

If `STORE_CHANNEL_ID` is not configured, channel archiving is skipped. The Worker still returns a link for an eligible upload.

Deploy by merging this branch to `main`, then run the existing **Deploy ReelRelay Telegram Worker** workflow. Configure the Telegram webhook to the deployed Worker URL with the same webhook secret. Never put bot tokens or API keys in source files.
