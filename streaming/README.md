# ReelRelay Telegram streaming bridge

This service adds direct Telegram-backed stream and download URLs to the existing ReelRelay bot.

## Flow

1. Send a video, audio file, or video document to the existing ReelRelay Telegram bot.
2. The Cloudflare Worker copies the message into the private Telegram storage channel.
3. The Worker calls the authenticated bridge endpoint on this service.
4. The service reads the copied channel message through Telegram MTProto and returns signed stream/download URLs.
5. ReelRelay replies in the same chat with **Stream** and **Download** buttons.

The streaming route uses HTTP byte-range responses, so compatible players can seek without downloading the entire file first. Media stays in Telegram; this service streams it on demand and does not keep a second permanent video copy.

## Telegram setup

Create a private channel and add **both** the ReelRelay bot and the FileStreamBot bot as administrators with permission to post messages. Use the channel ID (usually a negative number beginning with `-100`) as `LOG_CHANNEL` in `fsb.env` and as the GitHub Actions/Worker secret `FSB_LOG_CHANNEL_ID`.

The ReelRelay bot copies uploaded messages into that channel. The FileStreamBot bot must be able to read channel messages through its Telegram MTProto session.

## Deploy the streaming service

1. Copy `fsb.env.example` to `fsb.env`.
2. Fill in `API_ID`, `API_HASH`, the FileStreamBot's own `BOT_TOKEN`, and `LOG_CHANNEL`.
3. Set `HOST` to the public HTTPS URL that will serve this container.
4. Generate a long random `REELRELAY_API_SECRET`.
5. Run `docker compose -f streaming/docker-compose.yaml up -d --build` from the repository root.
6. Put a TLS reverse proxy in front of port 8080 (or use a host that provides HTTPS ingress). Do not expose the service over plain HTTP to the public internet.

The Docker build pins the upstream EverythingSuckz/TG-FileStreamBot source commit and applies `patch-fsb.py`. The upstream project is AGPL-3.0; keep its license and make the corresponding modified source available when you distribute or run the modified service over a network, as required by the AGPL.

## Cloudflare Worker secrets

Add these secrets to the ReelRelay Worker (or the repository's deployment secrets):

- `FSB_API_URL`: the public HTTPS base URL, e.g. `https://stream.example.com`
- `FSB_API_SECRET`: exactly the same random value as `REELRELAY_API_SECRET`
- `FSB_LOG_CHANNEL_ID`: the private channel ID

Also add the three values to the `Deploy Worker and configure Worker secrets` workflow's GitHub secrets. The deployment workflow forwards them to Wrangler.

## Important limits

- This does not make Telegram storage or hosting unlimited. Telegram limits, server bandwidth, provider limits, and account restrictions still apply.
- The streaming container must stay online. GitHub Actions is not a persistent streaming host. The compose file maps host port 8080 to container port 8080; place an HTTPS reverse proxy in front of it.
- Only upload or mirror media you own or are authorized to redistribute.
- Test a large file with seeking in GOATED TV before using this as a production catalog source.
