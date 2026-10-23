<div align="center">
  <img src="https://i.ibb.co/jvt7B2Cy/toolz-glass-icon-dark-bg.png" width="80" alt="Toolz Logo" />

  <h1>toolz-ytapi</h1>
  <p><strong>YouTube extraction microservice — native signature deciphering, no external JS runtime</strong></p>

  ![Node.js](https://img.shields.io/badge/Node.js-22.x-339933?style=flat-square&logo=node.js&logoColor=white)
  ![youtubei.js](https://img.shields.io/badge/youtubei.js-latest-FF0000?style=flat-square&logo=youtube&logoColor=white)
  ![Vercel](https://img.shields.io/badge/Deploy-Vercel-000000?style=flat-square&logo=vercel&logoColor=white)
  ![License](https://img.shields.io/badge/License-GPL--3.0-blue?style=flat-square&logo=gnu&logoColor=white)

  <p>
    <a href="https://discord.gg/aAswRUerwh">💬 Discord</a> &nbsp;·&nbsp;
    <a href="https://github.com/freroxx/toolz">📱 Main App</a> &nbsp;·&nbsp;
    <a href="https://github.com/freroxx/toolz-downloadz-api">⚙️ Main API</a> &nbsp;·&nbsp;
    <a href="CONTRIBUTING.md">🤝 Contributing</a>
  </p>
</div>

---

## 🎯 Why This Exists

Python `yt-dlp` on serverless **fails YouTube** — ciphered streams require a JS runtime to decipher, and Vercel's Python environment has none.

`toolz-ytapi` solves this by running **[youtubei.js](https://github.com/LuanRT/YouTube.js)**, which deciphers streams natively in JavaScript with no external dependencies. With logged-in operator cookies, it returns direct `googlevideo` URLs — the same IOS-first client strategy used by services like Cobalt.

The **main API** (`toolz-downloadz-api`) calls this service **server-to-server as a fallback**:

```
Client Request
     │
     ▼
toolz-downloadz-api
     │
     ├─ [1] yt-dlp  ──────────► formats found? → done ✅
     │
     └─ [2] toolz-ytapi  ──────► zero-format fallback → direct googlevideo URLs ✅
```

---

## 🏗️ Architecture

```
toolz-ytapi/
├── api/
│   └── extract.js          # Vercel serverless entry point (POST /api/extract)
├── lib/
│   └── minter.js           # PO Token minting via bgutils-js
├── test/
│   └── *.test.js           # node --test offline suite (mocked transport)
├── api/ytapi.cjs           # esbuild bundle → what Vercel actually deploys
└── vercel.json
```

### 🔑 PO Token Flow (In-Process)

Tokens are minted entirely in-process — no external service, no split egress:

```
Cold Start
    │
    ▼
Innertube session created (retrieve_player: true → fetches player JS, ~few sec)
    │
    ▼
visitorData extracted from session
    │
    ▼
lib/minter.js (bgutils-js) mints PO Token against visitorData
    │
    ├─ Mint + Redeem share ONE egress IP ✅ (avoids bot-wall mismatch)
    │
    └─ Extraction order:
           [1] Tokenless clients  →  IOS, ANDROID, TV, WEB_EMBEDDED
           [2] Tokened clients    →  MWEB, WEB_EMBEDDED
```

One Innertube session is kept alive **per warm lambda** — cold starts take a few seconds while the player JS is fetched (within `maxDuration: 60`).

---

## 🌐 API Contract

### `POST /api/extract`

**Request**
```json
{
  "url": "https://www.youtube.com/watch?v=dQw4w9WgXcQ"
}
```

**Headers**
```
Authorization: Bearer <YTAPI_SECRET>
Content-Type: application/json
```

### Response Codes

| Status | Body | Meaning |
|--------|------|---------|
| `200` | `{ ok: true, data, client }` | Success — `data` has metadata + `formats[]` |
| `400` | `{ ok: false, error, detail }` | Bad or missing URL |
| `401` | `{ ok: false, error }` | Invalid or missing `YTAPI_SECRET` |
| `405` | `{ ok: false, error }` | Non-POST method |
| `422` | `{ ok: false, error, detail }` | Unavailable / private / age-gated / region-blocked / bot-wall / all clients failed |

### `formats[]` Object Shape

| Field | Type | Description |
|-------|------|-------------|
| `url` | `string` | Direct `googlevideo` download URL |
| `itag` | `number` | YouTube itag identifier |
| `mime` | `string` | MIME type (e.g. `video/mp4`) |
| `width` | `number \| null` | Video width in pixels |
| `height` | `number \| null` | Video height in pixels |
| `bitrate` | `number \| null` | Bitrate in bps |
| `quality_label` | `string \| null` | Human label (e.g. `1080p`) |
| `fps` | `number \| null` | Frames per second |
| `is_audio` | `boolean` | True for audio-only tracks |
| `has_audio` | `boolean` | True if stream contains audio |

> **Direct-URL rows only** — adaptive and muxed streams with direct URLs; no manifest streams.

### Health Check

```bash
curl https://<this>.vercel.app/api/extract
# {"ok":true,"service":"toolz-ytapi","node":"v22.x","youtubei":"ok","cookies":true,"auth":true}
```

---

## ⚙️ Environment Variables

| Variable | Purpose |
|----------|---------|
| `YOUTUBE_COOKIES` | Full Netscape `cookies.txt` from a throwaway Google account — enables logged-in extraction and unlocks direct `googlevideo` URLs |
| `YTAPI_SECRET` | `openssl rand -hex 32` — server-to-server bearer token. **Must match** the `YTAPI_SECRET` set in `toolz-downloadz-api` |

---

## 🚀 Deploy to Vercel

```bash
# 1. Vercel Dashboard → Add New → Project → Import toolz-ytapi
# 2. Framework Preset: Other
#    Build Command: (leave empty)
#    Output Directory: (leave empty)
# 3. Add environment variables:
#      YOUTUBE_COOKIES  →  <paste full Netscape cookies.txt content>
#      YTAPI_SECRET     →  $(openssl rand -hex 32)
# 4. Deploy

# 5. Wire up in toolz-downloadz-api:
#      YT_EXTRACT_URL=https://<your-deployment>.vercel.app
```

---

## 🛠️ Local Development

```bash
# Install dependencies
npm install

# Run offline test suite (mocked transport — no real network calls)
npm test

# Build esbuild bundle → api/ytapi.cjs (what Vercel deploys)
npm run build
```

---

## 🔗 Companion Repos

| Repo | Role |
|------|------|
| [toolz-downloadz-api](https://github.com/freroxx/toolz-downloadz-api) | Main download API — calls this service as yt-dlp fallback |
| [toolz-downloadz](https://github.com/freroxx/toolz-downloadz) | Frontend UI |
| [toolz-cobalt](https://github.com/freroxx/toolz-cobalt) | Self-hosted Cobalt engine |
| [toolz](https://github.com/freroxx/toolz) | Main app |

---

## ⚖️ Legal & Trademarks

This extraction service is intended solely for personal, non-commercial archiving. YouTube and Google are trademarks of Google LLC. This project is not affiliated with or endorsed by Google LLC. No DRM circumvention is performed.

---

## 📄 License & Community

Distributed under the **GNU General Public License v3.0** (inherited from [youtubei.js](https://github.com/LuanRT/YouTube.js)). See [`LICENSE`](LICENSE) for details.

- [Code of Conduct](CODE_OF_CONDUCT.md)
- [Contributing Guidelines](CONTRIBUTING.md)
- [Security Policy](SECURITY.md)
- [Accessibility Statement](ACCESSIBILITY.md)

---

<div align="center">
  <img src="https://i.ibb.co/jvt7B2Cy/toolz-glass-icon-dark-bg.png" width="48" alt="Toolz Logo" /><br/>
  <sub>Part of the <a href="https://github.com/freroxx/toolz"><strong>Toolz Suite</strong></a> · Built with ❤️ by <a href="https://github.com/freroxx">freroxx</a></sub>
</div>
