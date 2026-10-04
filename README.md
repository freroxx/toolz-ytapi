# toolz-ytapi

YouTube extraction microservice for `toolz-downloadz-api`. Node + `youtubei.js`
(native signature deciphering, no external JS runtime) + operator cookies.

## Why this exists

Python yt-dlp on serverless fails YouTube two ways: ciphered streams need a
JS runtime to decipher (Vercel Python has none), and player requests
increasingly need PO tokens. `youtubei.js` deciphers natively in JS, and with
logged-in cookies it returns direct `googlevideo` URLs — the same recipe
cobalt's reference backend uses (`Innertube` + `retrieve_player` + cookie,
IOS-first clients).

The main API calls this server-to-server as a **fallback**: yt-dlp first
(fast path), this service when yt-dlp finds zero usable formats.

## Deploy (Vercel)

1. Push this repo to GitHub.
2. Vercel → Add New → Project → import it. Framework Preset: **Other**,
   no build command.
3. Environment variables (same values as the main API):
   - `YOUTUBE_COOKIES` — full Netscape `cookies.txt` from a browser logged
     into a **throwaway** Google account.
   - `YTAPI_SECRET` — `openssl rand -hex 32`. Must match `YTAPI_SECRET` in
     `toolz-downloadz-api` (server-to-server auth).
4. Deploy, then in `toolz-downloadz-api` set
   `YT_EXTRACT_URL=https://<this-deployment>.vercel.app` and redeploy it.

Verify (ping first — no secret needed, tells you if the function loads):

```bash
curl https://<this-deployment>.vercel.app/api/extract
# {"ok":true,"service":"toolz-ytapi","node":"v22.x","youtubei":"ok",
#  "cookies":true,"auth":true}
```

Then extract:

```bash
curl -X POST https://<this-deployment>.vercel.app/api/extract \
  -H "authorization: Bearer $YTAPI_SECRET" \
  -H 'content-type: application/json' \
  -d '{"url":"https://www.youtube.com/watch?v=dQw4w9WgXcQ"}'
# {"ok":true,"data":{"title":"...","formats":[...]},"client":"IOS"}
```

## Contract

`POST /api/extract` with `{ "url" }`:

- `200 { ok:true, data, client }` — `data` carries metadata plus
  `formats[]`: `{ url, itag, mime, width, height, bitrate, content_length,
  quality_label, fps, is_audio, has_audio }`. Only direct-URL rows;
  no playlists, no cipher-only entries.
- `422 { ok:false, error, detail }` — `unavailable` / `private` / `age` /
  `region` / `login` (bot-wall: rotate cookies) / `failed`.
- `401` bad secret, `400` bad URL, `405` non-POST.

## Notes

- One Innertube session per warm lambda (sessions aren't video-bound).
- PO tokens mint **in-process** (`lib/minter.js`, bgutils-js): the token is
  minted against the session's own visitorData (YouTube validates
  token<->visitor binding) and attached per-request (`getBasicInfo(id,
  { client, po_token })`, the documented youtubei.js API). Mint and redeem
  share one egress IP by construction — a separate minter deployment cannot
  satisfy this, which is why `toolz-pot` is parked as reference only.
  Each extraction tries tokenless clients
  first (a bad token can poison a good request into a 400), then repeats
  with the token; tokenless still serves unwalled videos.
- `retrieve_player: true` fetches YouTube's player JS on cold start
  (a few seconds, inside `maxDuration: 60`).
- Clients tried in order, tokenless first: IOS, ANDROID, TV, WEB_EMBEDDED; then tokened (Web-family only, per PO platform rule): MWEB, WEB_EMBEDDED.
- GPL-3.0 (youtubei.js is GPL-3.0 licensed).

## Local dev / tests

```bash
npm install
npm test   # node --test, offline (mocked transport)
npm run build  # esbuild bundle -> api/ytapi.cjs (what Vercel deploys)
```

`YOUTUBE_COOKIES`/`YTAPI_SECRET` come from `.env.example`; never commit them.
