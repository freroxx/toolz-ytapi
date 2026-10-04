/**
 * toolz-ytapi — YouTube extraction microservice (Node + youtubei.js).
 *
 * Why this exists alongside yt-dlp: Python yt-dlp on serverless cannot
 * decipher ciphered streams (no JS runtime) and increasingly needs PO
 * tokens. youtubei.js deciphers signatures natively in JS and, combined
 * with operator cookies (logged-in session trust), returns direct
 * googlevideo URLs — the same recipe cobalt's reference backend uses
 * ( Innertube + retrieve_player + cookie, IOS-first clients ).
 *
 * Contract (called server-to-server by toolz-downloadz-api):
 *   POST /api/extract  { "url": "https://www.youtube.com/watch?v=..." }
 *   -> 200 { ok:true, data: { meta..., formats: [FormatRow] } }
 *   -> 422 { ok:false, error: unavailable|private|age|region|login|failed,
 *            detail: "..." }
 * Auth: Authorization: Bearer <YTAPI_SECRET>.
 *
 * FormatRow: { url, itag, mime, width, height, bitrate, content_length,
 *              quality_label, fps, is_audio }
 * Only rows WITH direct URLs are returned (honesty rule shared with the API:
 * no m3u8 playlists, no cipher-only entries).
 */

// --- jsdom asset shim (mirrors toolz-pot; must run before jsdom loads) ---
// Bundled jsdom resolves its default stylesheet to a path that doesn't
// exist on Lambda. Serve the vendored copy from memory.
const _pathMod = require('node:path');
const _fsMod = require('node:fs');
const { installJsdomShim } = require('../lib/jsdom-shim');
// Capture the original BEFORE patching: the vendor read must not route
// back through the intercept (infinite recursion if the file is missing).
const _origReadFileSync = _fsMod.readFileSync.bind(_fsMod);
installJsdomShim({
  fsMod: _fsMod,
  readCss: () => _origReadFileSync(_pathMod.join(__dirname, '_vendor', 'default-stylesheet.css')),
});

const CLIENTS_PLAIN = ['IOS', 'ANDROID', 'TV', 'WEB_EMBEDDED'];
// PO tokens from BotGuard are Web-platform: per the yt-dlp PO Token Guide
// they cannot be honored on Android/iOS requests. Tokened attempts run ONLY
// on Web-family clients (wiki TL;DR: mweb client + PO token).
const CLIENTS_TOKENED = ['MWEB', 'WEB_EMBEDDED'];

// youtubei.js v18 is pure ESM and uses top-level await, so require() can
// never load it (even on Node 22) — dynamic import() is mandatory. The
// import stays LAZY so a load failure becomes a 502 JSON answer (visible in
// the response) instead of a cold FUNCTION_INVOCATION_FAILED crash.
let _Innertube = null;
let _loadPromise = null;

async function loadInnertube() {
  if (_Innertube) return _Innertube;
  if (!_loadPromise) {
    _loadPromise = import('youtubei.js').then(
      (m) => {
        const IT = m.Innertube || (m.default && m.default.Innertube) || m.default;
        if (typeof IT !== 'function') throw new Error('youtubei.js did not export Innertube');
        _Innertube = IT;
        return IT;
      },
      (e) => {
        _loadPromise = null;
        throw e;
      },
    );
  }
  return _loadPromise;
}

function videoIdOf(raw) {
  if (typeof raw !== 'string') return null;
  let u;
  try {
    u = new URL(raw.trim());
  } catch {
    return null;
  }
  const host = (u.hostname || '').toLowerCase();
  const yt = host === 'youtube.com' || host.endsWith('.youtube.com') ||
    host === 'youtu.be' || host.endsWith('.youtu.be') ||
    host === 'youtube-nocookie.com' || host.endsWith('.youtube-nocookie.com');
  if (!yt) return null;
  if (host === 'youtu.be' || host.endsWith('.youtu.be')) {
    const seg = (u.pathname || '').split('/').filter(Boolean)[0] || '';
    return /^[a-zA-Z0-9_-]{11}$/.test(seg) ? seg : null;
  }
  const m = (u.pathname || '').match(/^\/(?:shorts|embed|live|v)\/([a-zA-Z0-9_-]{11})/);
  if (m) return m[1];
  const v = u.searchParams.get('v');
  return v && /^[a-zA-Z0-9_-]{11}$/.test(v) ? v : null;
}

/** Netscape cookies.txt -> "a=b; c=d" header (expired entries skipped). */
function cookiesToHeader(netscape) {
  const now = Date.now() / 1000;
  return String(netscape || '')
    .split('\n')
    .filter((l) => l && !l.startsWith('#'))
    .map((l) => l.split('\t'))
    .filter((p) => p.length >= 7)
    .filter((p) => {
      const exp = Number(p[4]);
      return !Number.isFinite(exp) || exp === 0 || exp > now;
    })
    .map((p) => `${p[5]}=${p[6].trim()}`)
    .join('; ');
}

function text(node) {
  if (node == null) return null;
  if (typeof node === 'string') return node || null;
  if (typeof node.text === 'string') return node.text || null;
  try {
    const s = String(node);
    return s && s !== '[object Object]' ? s : null;
  } catch {
    return null;
  }
}

function bestThumb(thumbs) {
  const list = Array.isArray(thumbs) ? thumbs : [];
  const usable = list.filter((t) => t && typeof t.url === 'string' && t.url.startsWith('http'));
  usable.sort((a, b) => (b.width || 0) * (b.height || 0) - (a.width || 0) * (a.height || 0));
  return (usable[0] && usable[0].url) || null;
}

function formatRow(f) {
  if (!f || typeof f.url !== 'string' || !f.url.startsWith('http')) return null;
  if (/\.m3u8($|\?)/.test(f.url)) return null; // playlists, not files
  const mime = f.mime_type || f.mimeType || '';
  const isAudio = Boolean(!f.has_video && f.has_audio) || /^audio\//.test(mime);
  return {
    url: f.url,
    itag: f.itag ?? null,
    mime,
    width: f.width ?? null,
    height: f.height ?? null,
    bitrate: f.bitrate ?? f.average_bitrate ?? null,
    content_length: f.content_length ?? null,
    quality_label: f.quality_label || f.quality || null,
    fps: f.fps ?? null,
    is_audio: isAudio,
    // Progressive rows carry sound; adaptive video rows don't. The API and
    // UI use this to separate "with sound" from "video-only" honestly.
    has_audio: isAudio ? false : (f.has_audio ?? null),
  };
}

function mapInfo(info, videoId) {
  const sd = info.streaming_data || {};
  const rows = [...(sd.formats || []), ...(sd.adaptive_formats || sd.adaptiveFormats || [])]
    .map(formatRow)
    .filter(Boolean);
  const basic = info.basic_info || {};
  const thumbs = basic.thumbnail;
  const list = Array.isArray(thumbs) ? thumbs : (thumbs && thumbs.thumbnails) || [];
  return {
    video_id: videoId,
    title: text(basic.title) || `YouTube video ${videoId}`,
    uploader: text(basic.author) || null,
    uploader_url: (basic.channel && basic.channel.url) || basic.author_url || null,
    thumbnail: bestThumb(list) || `https://img.youtube.com/vi/${videoId}/maxresdefault.jpg`,
    duration: Number(basic.duration) || null,
    view_count: basic.view_count ?? basic.viewCount ?? null,
    like_count: (() => { const v = basic.like_count ?? basic.likeCount; return typeof v === 'number' ? v : null; })(),
    comment_count: null,
    upload_date: basic.upload_date || basic.publish_date || null,
    description: (typeof basic.short_description === 'string' && basic.short_description.slice(0, 400)) || null,
    captions: (info.captions && (info.captions.caption_tracks || info.captions.captionTracks || []) || [])
      .filter((c) => c && (c.base_url || c.baseUrl))
      .map((c) => ({ lang: c.language_code || c.languageCode || 'und', baseUrl: c.base_url || c.baseUrl })),
    formats: rows,
  };
}

function playabilityError(playability) {
  const status = playability && playability.status;
  const reason = (playability && (playability.reason || '')) || '';
  const lower = reason.toLowerCase();
  if (status === 'LOGIN_REQUIRED') {
    if (/bot/.test(lower)) return { error: 'login', detail: 'YouTube demanded sign-in (bot wall).' };
    if (/age|inappropriate/.test(lower)) return { error: 'age', detail: reason.slice(0, 160) };
    return { error: 'login', detail: reason.slice(0, 160) || 'Login required.' };
  }
  if (status === 'AGE_VERIFICATION_REQUIRED') return { error: 'age', detail: reason.slice(0, 160) };
  if (status === 'UNPLAYABLE') {
    if (/country|region|blocked/.test(lower)) return { error: 'region', detail: reason.slice(0, 160) };
    if (/private/.test(lower)) return { error: 'private', detail: reason.slice(0, 160) };
    return { error: 'unavailable', detail: reason.slice(0, 160) || 'Unplayable.' };
  }
  if (/private/.test(lower)) return { error: 'private', detail: reason.slice(0, 160) };
  return { error: 'unavailable', detail: reason.slice(0, 200) || `Playability: ${status || 'unknown'}.` };
}

// One Innertube session per warm lambda (sessions aren't video-bound).
// PO tokens attach per-request (getBasicInfo accepts { client, po_token }),
// minted in-process against this session's own visitorData.
let sessionPromise = null;

// Test seam: stub network/session/minting in unit tests.
const _deps = {
  fetchFn: (...args) => fetch(...args),
  sessionFactory: null, // (cookieHeader) => Promise<Innertube>
  mintPoToken: (binding) => require('../lib/minter').mintPoToken(binding),
};

async function fetchPoToken(binding) {
  // In-process minting (lib/minter): same lambda mints and redeems, so the
  // egress IP matches by construction. Best-effort with a hard cap — a slow
  // or failed mint must never block tokenless extraction of unwalled videos.
  const attempt = _deps.mintPoToken(binding);
  attempt.catch(() => {}); // loser of the race below must not reject unhandled
  try {
    return await Promise.race([
      attempt,
      new Promise((_, reject) => setTimeout(() => reject(new Error('mint timeout')), 30000)),
    ]);
  } catch {
    return null;
  }
}

async function getSession() {
  if (!sessionPromise) {
    sessionPromise = buildSession().catch((e) => {
      sessionPromise = null;
      throw e;
    });
  }
  return sessionPromise;
}

async function buildSession() {
  const cookieHeader = cookiesToHeader(process.env.YOUTUBE_COOKIES);
  if (_deps.sessionFactory) return _deps.sessionFactory(cookieHeader);
  const Innertube = await loadInnertube();
  return Innertube.create({
    cookie: cookieHeader,
    retrieve_player: true,
  });
}

async function decipherMissing(info, session) {
  const sd = info.streaming_data || {};
  const all = [...(sd.formats || []), ...(sd.adaptive_formats || sd.adaptiveFormats || [])];
  const player = session && session.player;
  for (const f of all) {
    if ((!f.url || !f.url.startsWith('http')) && typeof f.decipher === 'function' && player) {
      try {
        const url = await f.decipher(player);
        if (url && url.startsWith('http')) f.url = url;
      } catch {
        /* keep undeciphered; filtered by mapper */
      }
    }
  }
  return info;
}

async function extractVideo(videoId) {
  // Token must be minted against the SAME visitor the player request
  // carries (youtubei.js generates a random visitorData per session, and
  // YouTube validates token<->visitor binding). So: reuse the cached
  // session, mint against ITS visitor, attach the token per-request
  // (getBasicInfo accepts { client, po_token }).
  // Best effort throughout: tokenless still serves unwalled videos.
  const yt = await getSession();
  const visitorData = yt.session?.context?.client?.visitorData || null;
  console.error(`[ytapi] extract ${videoId} visitor=${String(visitorData).slice(0, 8)}…`);
  const attempts = [];
  // Two passes: tokenless first (a bad token can poison an otherwise good
  // request into a 400), tokened second — tokened ONLY on Web-family
  // clients (platform rule). First success wins; failures accumulate
  // across both passes for one decisive error.
  const runPass = async (token, suffix, clients) => {
    const withToken = token ? { po_token: token } : {};
    for (const client of clients) {
      const tag = `${client}${suffix}`;
      let info = null;
      try {
        info = await yt.getBasicInfo(videoId, { client, ...withToken });
      } catch (e) {
        attempts.push(`${tag}: transport (${String((e && e.message) || e).replace(/\s+/g, ' ').trim().slice(0, 220)})`);
        continue;
      }
      const ps = info && info.playability_status;
      const status = ps && ps.status;
      const reason = String((ps && ps.reason) || '').replace(/\s+/g, ' ').trim().slice(0, 90);
      if (status !== 'OK') {
        attempts.push(`${tag}: ${status || 'no-status'}${reason ? ` (${reason})` : ''}`);
        if (status === 'LOGIN_REQUIRED' || status === 'UNPLAYABLE' || !status) continue;
        const mapped = playabilityError(info.playability_status);
        const err = new Error(mapped.detail);
        err.code = mapped.error;
        throw err;
      }
      await decipherMissing(info, yt.session || yt);
      const data = mapInfo(info, videoId);
      if (!data.formats.length) {
        attempts.push(`${tag}: no direct URLs`);
        continue;
      }
      return { data, client };
    }
    return null;
  };
  const plain = await runPass(null, '', CLIENTS_PLAIN);
  if (plain) return plain;
  let poToken = null;
  let mintErr = null;
  try {
    poToken = await fetchPoToken(visitorData || videoId);
    if (!poToken) {
      try {
        mintErr = require('../lib/minter').lastMintError();
      } catch {
        mintErr = null;
      }
    }
  } catch {
    poToken = null;
  }
  console.error(
    `[ytapi] ${videoId} pot=${poToken ? `yes:${String(poToken).slice(0, 6)}…` : 'no'}` +
    (mintErr ? ` mintErr=${mintErr}` : ''),
  );
  if (poToken) {
    const tokened = await runPass(poToken, '(pot)', CLIENTS_TOKENED);
    if (tokened) return tokened;
  }
  const err = new Error(
    `No client returned direct streams [pot=${poToken ? 'yes' : 'no'}` +
    `${mintErr ? ` mint:${mintErr}` : ''}] [${attempts.join('; ') || 'unknown'}]`,
  );
  err.code = 'failed';
  console.error(`[ytapi] ${videoId} failed:`, err.message);
  throw err;
}

function checkAuth(req) {
  const secret = (process.env.YTAPI_SECRET || '').trim();
  if (!secret) return true; // open only when the operator never set one
  const header = req.headers && (req.headers.authorization || req.headers.Authorization);
  const token = String(header || '').replace(/^Bearer\s+/i, '').trim();
  if (token.length !== secret.length) return false;
  let diff = 0;
  for (let i = 0; i < token.length; i++) diff |= token.charCodeAt(i) ^ secret.charCodeAt(i);
  return diff === 0;
}

async function readJson(req) {
  const chunks = [];
  for await (const c of req) chunks.push(c);
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}');
  } catch {
    return null;
  }
}

function send(res, status, obj) {
  res.statusCode = status;
  res.setHeader('content-type', 'application/json');
  res.end(JSON.stringify(obj));
}

async function handler(req, res) {
  // Nothing in here may throw uncaught: an uncaught throw is a
  // FUNCTION_INVOCATION_FAILED with zero diagnostics. Every failure
  // below answers JSON (and logs, for Vercel Runtime Logs).
  try {
    if (req.method === 'GET') {
      let youtubei = 'ok';
      try {
        await loadInnertube();
      } catch (e) {
        youtubei = `fail: ${String((e && e.message) || e).slice(0, 160)}`;
      }
      let minter = 'cold';
      let dom = { jsdom: false, canvas: false, jsdomError: null, canvasError: null };
      try {
        const lib = require('../lib/minter');
        minter = lib.minterStatus();
        try {
          require('jsdom');
          dom.jsdom = true;
        } catch (e) {
          dom.jsdomError = String((e && e.message) || e).slice(0, 160);
        }
        try {
          const { createCanvas } = require('canvas');
          createCanvas(2, 2).getContext('2d');
          dom.canvas = true;
        } catch (e) {
          dom.canvasError = String((e && e.message) || e).slice(0, 160);
        }
      } catch {
        minter = 'unavailable';
      }
      send(res, 200, {
        ok: true,
        service: 'toolz-ytapi',
        node: process.version,
        youtubei,
        cookies: Boolean((process.env.YOUTUBE_COOKIES || '').trim()),
        auth: Boolean((process.env.YTAPI_SECRET || '').trim()),
        minter,
        dom,
      });
      return;
    }
    if (req.method !== 'POST') {
      send(res, 405, { ok: false, error: 'method', detail: 'POST only' });
      return;
    }
    if (!checkAuth(req)) {
      send(res, 401, { ok: false, error: 'auth', detail: 'Unauthorized' });
      return;
    }
    const body = await readJson(req);
    const id = videoIdOf(body && body.url);
    if (!id) {
      send(res, 400, { ok: false, error: 'url', detail: 'Provide a YouTube watch/shorts/share URL.' });
      return;
    }
    try {
      const { data, client } = await extractVideo(id);
      send(res, 200, { ok: true, data, client });
    } catch (e) {
      console.error('[ytapi] extract failed:', (e && e.message) || e);
      const transient = !e.code || e.code === 'failed';
      send(res, transient ? 502 : 422, {
        ok: false,
        error: e.code || 'failed',
        detail: String((e && e.message) || e).slice(0, 300),
      });
    }
  } catch (e) {
    console.error('[ytapi] handler crash:', (e && e.stack) || e);
    try {
      send(res, 500, {
        ok: false,
        error: 'crash',
        detail: String((e && e.message) || e).slice(0, 300),
      });
    } catch {
      res.statusCode = 500;
      res.end('{"ok":false,"error":"crash"}');
    }
  }
}

module.exports = handler;
module.exports._internals = {
  CLIENTS_PLAIN,
  CLIENTS_TOKENED,
  videoIdOf,
  cookiesToHeader,
  formatRow,
  mapInfo,
  playabilityError,
  checkAuth,
  fetchPoToken,
  extractVideo,
  _deps,
  _resetState: () => {
    sessionPromise = null;
    _deps.fetchFn = (...args) => fetch(...args);
    _deps.sessionFactory = null;
    _deps.mintPoToken = (binding) => require('../lib/minter').mintPoToken(binding);
    try {
      require('../lib/minter')._resetMinter();
    } catch {
      /* minter lib unavailable in this context */
    }
  },
};
