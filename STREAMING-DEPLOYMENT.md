# ReelRelay integrated streaming gateway

ReelRelay now vendors the ThunderGo Go streaming engine under `streaming/`. It serves media directly from the existing Telegram storage channel; it does not copy or re-upload the media.

## Flow

1. ReelRelay downloads the media and uploads it once using the existing MTProto storage uploader.
2. The workflow sends the resulting Telegram channel ID and message ID to each configured streaming gateway.
3. Each gateway looks up that exact existing vault message, stores only its metadata in MongoDB, and returns a player URL plus a byte-range stream URL.
4. GOATED TV uses the catalog's `playback_url` / `direct_stream_url`; `stream_urls` contains the configured gateway URLs.

The HTTP endpoints are:
- `/f/{hash}/{filename}` — browser player with seeking.
- `/f/{hash}/{filename}/raw` — direct media bytes with HTTP Range support.
- `/health` — host health check.
- `/api/register` — authenticated internal registration endpoint. It indexes an existing vault message; it never uploads media.

## Deploy the same gateway on Railway, Render, and Koyeb

Use the repository `liilsev/ReelRelay` and set the Dockerfile path to `streaming/Dockerfile` with the repository root as the build context. Configure one service on each provider. Do not deploy the Telegram bot worker as a second bot; these are streaming-only gateway replicas.

All three deployments must use the same MongoDB database and Telegram vault channel. Each deployment has its own public `TG_URL` value, matching that provider's URL. Set these environment variables on every gateway:

| Variable | Value |
|---|---|
| `TG_API_ID` | Existing Telegram API ID |
| `TG_API_HASH` | Existing Telegram API hash |
| `TG_BOT_TOKEN` | Existing ReelRelay bot token |
| `TG_VAULT_CHANNEL_ID` | `-1005901890601` |
| `TG_MONGO_URI` | Same MongoDB URI/database on all three |
| `TG_URL` | This deployment's public HTTPS base URL |
| `TG_DISABLE_BOT` | `true` |
| `TG_REGISTER_SECRET` | Same long random secret on all three |
| `TG_BIND_ADDRESS` | `0.0.0.0` |
| `TG_HTTP_PORT` | Provider's required port, if it does not set `PORT` |

`TG_OWNER_USER_ID` is not required in gateway-only mode. Keep the existing bot as an administrator in the Telegram vault channel so it can read stored media.

### GitHub Actions secrets

Add these two repository secrets in ReelRelay:

- `REELRELAY_STREAM_URL`: comma-separated public base URLs, in preferred order, e.g. `https://your-railway-host,https://your-render-host,https://your-koyeb-host`.
- `REELRELAY_REGISTER_SECRET`: exactly the same secret configured as `TG_REGISTER_SECRET` on all three gateways.

The upload and playlist workflows register the same Telegram message with every reachable gateway. The first successful gateway is the catalog's primary playback URL; all successful raw and player URLs are also saved as arrays for client-side failover.

## Security and operating notes

- Never put Telegram credentials or the registration secret in Git. Configure them only in each provider's secret environment settings.
- Streaming URLs are public bearer links, like ThunderGo's original design. Anyone who obtains a URL can stream that file.
- The registration endpoint requires the shared bearer secret and only accepts message IDs from the configured vault channel.
- All replicas must share one MongoDB database. Do not point one replica at a different database.
- Free hosting plans may sleep, limit bandwidth, or require paid always-on capacity. A health check cannot override a provider's free-tier sleep policy.
- GitHub Actions remains the downloader/uploader and catalog publisher; it is not the always-on streaming server.
