/**
 * toolz-ytapi — YouTube extraction + download microservice (Node + youtubei.js).
 *
 * Contract (called server-to-server by toolz-downloadz-api):
 *   POST /api/extract  { url, v?: 2 }
 *     v2 -> 200 { ok:true, data:{ meta, formats:[PublicRow], mux:boolean } }
 *           Rows carry NO url: googlevideo URLs are bound to this lambda's
 *           egress IP, so nobody else could use them anyway.
 *     v1 (legacy, no `v`) -> same shape with url-bearing raw rows.
 *     -> 422 { ok:false, error: unavailable|private|age|region|login|failed }
 *   GET /api/extract?t=<ticket>   (signed by the API with YTAPI_SECRET)
 *     -> re-extracts inside THIS invocation (same IP) and streams the file,
 *        muxing video-only + audio-only through ffmpeg when asked for "V+A".
 *   GET /api/extract              -> liveness / diagnostics ping.
 * Auth: POST uses Authorization: Bearer <YTAPI_SECRET>; downloads use the ticket.
 *
 * Why the client list looks the way it does (yt-dlp PO Token Guide, Jul 2026):
 *   android_vr   no PO token needed, no cookies needed        -> tried first
 *   tv           no token; needs cookies (else DRM)           -> signature+n solved here
 *   web_embedded no token; embeddable videos only
 *   mweb         needs a GVS PO token                         -> tried last, with tokens
 *   ios/android  need a platform (iOSGuard/DroidGuard) token AND reject account
 *                cookies; a BotGuard token can never satisfy them -> not used.
 * Every candidate is VERIFIED with a 2-byte ranged probe against googlevideo
 * from this same process before it is accepted, so "found formats" can never
 * again mean "formats that 403".
 *
 * Only rows WITH direct URLs are kept (no m3u8, no SABR, no DRM, no cipher-only).
 */

// --- jsdom asset shim (mirrors toolz-pot; must run before jsdom loads) ---
// Bundled jsdom resolves its default stylesheet to a path that doesn't
// exist on Lambda. Serve the vendored copy from memory.
const _pathMod = require('node:path');
const _fsMod = require('node:fs');
const { installJsdomShim } = require('../lib/jsdom-shim');
const { verifyTicket } = require('../lib/ticket');
const { buildMerged, publicRow, resolvePlan } = require('../lib/formats');
const { resolveFfmpeg } = require('../lib/ffmpeg');
const { streamPlan, UpstreamError } = require('../lib/stream');
// Capture the original BEFORE patching: the vendor read must not route
// back through the intercept (infinite recursion if the file is missing).
const _origReadFileSync = _fsMod.readFileSync.bind(_fsMod);
installJsdomShim({
  fsMod: _fsMod,
  readCss: () => _origReadFileSync(_pathMod.join(__dirname, '_vendor', 'default-stylesheet.css')),
});

/**
 * Ordered extraction candidates.
 *   cookies — 'never' (client rejects/doesn't need them), 'optional' (use the
 *             cookie session when YOUTUBE_COOKIES is set) or 'required'
 *             (skipped when none — it would duplicate the anonymous run).
 *   player  — needs the player script (signature / `n` solving). ANDROID_VR
 *             serves plain URLs, so it skips that download entirely.
 *   token   — null | 'video' | 'visitor': which identity the GVS `pot` URL
 *             token is minted against (YouTube moved to video-bound tokens;
 *             visitor-bound stays as the alternative the probe can confirm).
 */
const CANDIDATES = [
  { id: 'ANDROID_VR', client: 'ANDROID_VR', cookies: 'never', player: false, token: null },
  { id: 'ANDROID_VR+cookies', client: 'ANDROID_VR', cookies: 'required', player: false, token: null },
  { id: 'TV', client: 'TV', cookies: 'optional', player: true, token: null },
  { id: 'WEB_EMBEDDED', client: 'WEB_EMBEDDED', cookies: 'optional', player: true, token: null },
  // From a flagged (datacenter) IP the bot wall hits the player request itself.
  // A BotGuard token on that request (serviceIntegrityDimensions) is what has
  // been reported to lift it for android_vr, so the token variants of the
  // token-free clients come BEFORE mweb. The googlevideo probe confirms which
  // binding of the URL token is actually honored.
  { id: 'ANDROID_VR+pot(video)', client: 'ANDROID_VR', cookies: 'never', player: false, token: 'video' },
  { id: 'TV+pot(video)', client: 'TV', cookies: 'optional', player: true, token: 'video' },
  { id: 'MWEB+pot(video)', client: 'MWEB', cookies: 'optional', player: true, token: 'video' },
  { id: 'MWEB+pot(visitor)', client: 'MWEB', cookies: 'optional', player: true, token: 'visitor' },
];

const DEADLINE_MS = 38000; // whole extraction; the API waits up to 50s for us
const EXTRACTION_CACHE_MS = 120000;
const DEFAULT_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/149.0.0.0 Safari/537.36';

// youtubei.js v18 is pure ESM and uses top-level await, so require() can
// never load it (even on Node 22) — dynamic import() is mandatory. The
// import stays LAZY so a load failure becomes a 502 JSON answer (visible in
// the response) instead of a cold FUNCTION_INVOCATION_FAILED crash.
let _Innertube = null;
let _constants = null;
let _loadPromise = null;

async function loadInnertube() {
  if (_Innertube) return _Innertube;
  if (!_loadPromise) {
    _loadPromise = import('youtubei.js').then(
      (m) => {
        const IT = m.Innertube || (m.default && m.default.Innertube) || m.default;
        if (typeof IT !== 'function') throw new Error('youtubei.js did not export Innertube');
        _Innertube = IT;
        _constants = m.Constants || (m.default && m.default.Constants) || null;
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
  if (/[?&]sabr=1(&|$)/.test(f.url)) return null; // SABR/UMP streams can't be fetched as a file
  if ((f.drm_families && f.drm_families.length) || f.drm_track_type) return null; // DRM'd
  const mime = f.mime_type || f.mimeType || '';
  const isAudio = Boolean(!f.has_video && f.has_audio) || /^audio\//.test(mime);
  return {
    url: f.url,
    itag: f.itag ?? null,
    format_id: f.itag != null ? String(f.itag) : null,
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
    // Multi-language videos expose dubbed/descriptive tracks next to the
    // original; muxing must only ever pick the original, non-DRC track.
    is_original: f.is_original !== false && !f.is_dubbed && !f.is_auto_dubbed && !f.is_descriptive && !f.is_secondary,
    is_drc: Boolean(f.is_drc),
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

// One Innertube session per (cookies, player) flavor per warm lambda. Sessions
// aren't video-bound. ANDROID_VR needs neither cookies nor the player script,
// so it gets a lightweight anonymous session.
const sessions = new Map();
const extractionCache = new Map(); // videoId -> { at, result } (urls are IP-bound: same instance only)

// Test seam: stub network/session/minting in unit tests.
const _deps = {
  fetchFn: (...args) => fetch(...args),
  sessionFactory: null, // (cookieHeader, { cookies, player }) => Promise<Innertube>
  mintPoToken: (binding) => require('../lib/minter').mintPoToken(binding),
  probe: (url, headers) => defaultProbe(url, headers),
  now: () => Date.now(),
};

/** Names only, never values: is the cookie jar plausibly a signed-in session? */
function cookieHealth(raw) {
  const header = cookiesToHeader(raw);
  const names = header ? header.split(';').map((c) => c.split('=')[0].trim()).filter(Boolean) : [];
  const has = (n) => names.includes(n);
  return {
    count: names.length,
    signedIn: has('SID') || has('__Secure-3PSID') || has('__Secure-1PSID'),
    loginInfo: has('LOGIN_INFO'),
    // YouTube rotates these for browser-open sessions; export from a private
    // window and close it, or the jar is dead within hours.
    psidts: has('__Secure-1PSIDTS') || has('__Secure-3PSIDTS'),
  };
}

let proxyApplied = null;
/**
 * Route ALL outbound fetches (youtubei.js, BotGuard, probes, downloads) through
 * YT_PROXY. googlevideo URLs bind to the egress IP, so extraction and download
 * must share one egress: a proxy that only fronted extraction would produce
 * URLs nobody can fetch. undici's global dispatcher is the one Node's built-in
 * fetch reads, so a single call covers everything.
 */
function applyProxy() {
  const proxy = (process.env.YT_PROXY || '').trim();
  if (proxy === (proxyApplied || '')) return Boolean(proxy);
  const { ProxyAgent, Agent, setGlobalDispatcher } = require('undici');
  setGlobalDispatcher(proxy ? new ProxyAgent(proxy) : new Agent());
  proxyApplied = proxy || null;
  return Boolean(proxy);
}

/** Status of a 2-byte ranged read, made from THIS process (= the downloading IP). */
async function defaultProbe(url, headers) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 8000);
  try {
    const r = await _deps.fetchFn(url, { headers: { ...headers, range: 'bytes=0-1' }, signal: ac.signal });
    try {
      await r.body?.cancel();
    } catch {
      /* nothing to cancel */
    }
    return r.status;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchPoToken(binding, capMs = 20000) {
  // In-process minting (lib/minter): same lambda mints and redeems, so the
  // egress IP matches by construction. Best-effort with a hard cap — a slow
  // or failed mint must never block extraction of unwalled videos.
  const attempt = _deps.mintPoToken(binding);
  attempt.catch(() => {}); // loser of the race below must not reject unhandled
  let timer;
  try {
    return await Promise.race([
      attempt,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('mint timeout')), capMs);
      }),
    ]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

function getSession(cookies, player) {
  const key = `${cookies ? 'c' : 'a'}${player ? 'p' : 'n'}`;
  if (!sessions.has(key)) {
    sessions.set(key, buildSession(cookies, player).catch((e) => {
      sessions.delete(key);
      throw e;
    }));
  }
  return sessions.get(key);
}

async function buildSession(cookies, player) {
  const cookieHeader = cookies ? cookiesToHeader(process.env.YOUTUBE_COOKIES) : '';
  if (_deps.sessionFactory) return _deps.sessionFactory(cookieHeader, { cookies, player });
  const Innertube = await loadInnertube();
  return Innertube.create({
    ...(cookieHeader ? { cookie: cookieHeader } : {}),
    retrieve_player: player,
  });
}

function allFormats(info) {
  const sd = (info && info.streaming_data) || {};
  return [...(sd.formats || []), ...(sd.adaptive_formats || sd.adaptiveFormats || [])];
}

/**
 * Solve signature AND `n` challenges. A direct `url` is NOT proof the row is
 * usable: web-family URLs carry an `n` throttle challenge, and a row served
 * with it unsolved is throttled to a crawl or refused. If a row needs solving
 * and it can't be solved, it is dropped — a slow or dead URL is worse than an
 * honest absence.
 */
async function decipherFormats(info, session) {
  const player = session && session.player;
  for (const f of allFormats(info)) {
    const hasUrl = typeof f.url === 'string' && f.url.startsWith('http');
    const needs = !hasUrl || /[?&]n=/.test(f.url) || Boolean(f.signature_cipher || f.cipher);
    if (!needs) continue;
    let solved = null;
    if (player && typeof f.decipher === 'function') {
      try {
        solved = await f.decipher(player);
      } catch {
        solved = null;
      }
    }
    f.url = solved && solved.startsWith('http') ? solved : undefined;
  }
  return info;
}

/** GVS PO token travels as the `pot` query parameter on every media URL. */
function applyPot(info, token) {
  for (const f of allFormats(info)) {
    if (typeof f.url !== 'string' || !f.url.startsWith('http')) continue;
    try {
      const u = new URL(f.url);
      u.searchParams.set('pot', token);
      f.url = u.toString();
    } catch {
      f.url = undefined;
    }
  }
}

function clientUa(client) {
  const c = _constants && _constants.CLIENTS && _constants.CLIENTS[client];
  return (c && c.USER_AGENT) || DEFAULT_UA;
}

/** Smallest known video stream: cheapest representative for the GVS probe. */
function pickProbeRow(rows) {
  const videos = rows.filter((r) => !r.is_audio);
  const pool = videos.length ? videos : rows;
  return [...pool].sort((a, b) => (Number(a.content_length) || Infinity) - (Number(b.content_length) || Infinity))[0];
}

const brief = (e) => String((e && e.message) || e).replace(/\s+/g, ' ').trim().slice(0, 160);

async function tryCandidate(c, videoId, ctx) {
  const tag = c.id;
  let yt;
  try {
    yt = await getSession(c.cookies !== 'never' && ctx.hasCookies, c.player !== false);
  } catch (e) {
    ctx.attempts.push(`${tag}: session (${brief(e)})`);
    return null;
  }
  let playerToken = null;
  let urlToken = null;
  if (c.token) {
    const visitorData = (yt.session && yt.session.context && yt.session.context.client && yt.session.context.client.visitorData) || null;
    playerToken = await ctx.mint(videoId);
    urlToken = c.token === 'video' ? playerToken : (visitorData ? await ctx.mint(visitorData) : null);
    if (!playerToken || !urlToken) {
      ctx.attempts.push(`${tag}: no pot (${ctx.mintErr || 'mint failed'})`);
      return null;
    }
  }
  let info;
  try {
    info = await yt.getBasicInfo(videoId, { client: c.client, ...(playerToken ? { po_token: playerToken } : {}) });
  } catch (e) {
    ctx.attempts.push(`${tag}: transport (${brief(e).slice(0, 80)})`);
    return null;
  }
  const ps = info && info.playability_status;
  const status = ps && ps.status;
  const rawReason = String((ps && ps.reason) || '').replace(/\s+/g, ' ').trim();
  const reason = /not a bot/i.test(rawReason) ? 'bot wall' : rawReason.slice(0, 60);
  if (status !== 'OK') {
    ctx.attempts.push(`${tag}: ${status || 'no-status'}${reason ? ` (${reason})` : ''}`);
    ctx.statuses.push(status || 'no-status');
    if (status === 'UNPLAYABLE') ctx.unplayable.push(playabilityError(ps));
    if (status === 'LOGIN_REQUIRED' || status === 'UNPLAYABLE' || !status) return null;
    const mapped = playabilityError(ps);
    const err = new Error(mapped.detail);
    err.code = mapped.error;
    throw err;
  }
  ctx.statuses.push('OK');
  await decipherFormats(info, yt.session || yt);
  if (urlToken) applyPot(info, urlToken);
  const data = mapInfo(info, videoId);
  if (!data.formats.length) {
    ctx.attempts.push(`${tag}: no direct URLs`);
    return null;
  }
  const ua = clientUa(c.client);
  let code;
  try {
    code = await _deps.probe(pickProbeRow(data.formats).url, { 'user-agent': ua });
  } catch (e) {
    ctx.attempts.push(`${tag}: probe failed (${brief(e).slice(0, 80)})`);
    return null;
  }
  if (!(code >= 200 && code < 300)) {
    ctx.attempts.push(`${tag}: googlevideo ${code}`);
    return null;
  }
  return { data, client: tag, ua };
}

async function extractVideo(videoId) {
  applyProxy();
  const hasCookies = Boolean(cookiesToHeader(process.env.YOUTUBE_COOKIES));
  const deadline = _deps.now() + DEADLINE_MS;
  const tokens = new Map();
  const ctx = {
    hasCookies,
    attempts: [],
    statuses: [],
    unplayable: [],
    mintErr: null,
    // Minted lazily (only token candidates reach this) and memoized per extraction.
    async mint(binding) {
      if (tokens.has(binding)) return tokens.get(binding);
      const remaining = deadline - _deps.now();
      const token = remaining > 3000 ? await fetchPoToken(binding, Math.min(20000, remaining - 1000)) : null;
      tokens.set(binding, token);
      if (!token) {
        try {
          ctx.mintErr = require('../lib/minter').lastMintError() || 'mint timeout';
        } catch {
          ctx.mintErr = 'minter unavailable';
        }
      }
      return token;
    },
  };
  console.error(`[ytapi] extract ${videoId} cookies=${hasCookies ? 'yes' : 'no'}`);
  for (const c of CANDIDATES) {
    if (c.cookies === 'required' && !hasCookies) continue;
    if (_deps.now() > deadline) {
      ctx.attempts.push('deadline reached');
      break;
    }
    const hit = await tryCandidate(c, videoId, ctx);
    if (hit) {
      console.error(`[ytapi] ${videoId} ok via ${hit.client} (${hit.data.formats.length} rows)`);
      return hit;
    }
  }
  // Every client that answered said UNPLAYABLE: that IS the verdict (private,
  // removed, region) — don't dress it up as a transient failure.
  if (ctx.statuses.length && ctx.statuses.every((s) => s === 'UNPLAYABLE') && ctx.unplayable.length) {
    const mapped = ctx.unplayable[0];
    const err = new Error(mapped.detail);
    err.code = mapped.error;
    throw err;
  }
  const err = new Error(
    `No client returned playable streams [${ctx.attempts.join('; ') || 'unknown'}]` +
    `${ctx.mintErr ? ` [mint: ${ctx.mintErr}]` : ''}`,
  );
  err.code = 'failed';
  console.error(`[ytapi] ${videoId} failed:`, err.message);
  throw err;
}

/** Extraction memoized per warm instance: listing + download share one IP and one result. */
async function getExtraction(videoId, { fresh = false } = {}) {
  const hit = extractionCache.get(videoId);
  if (!fresh && hit && _deps.now() - hit.at < EXTRACTION_CACHE_MS) return hit.result;
  const result = await extractVideo(videoId);
  if (extractionCache.size >= 20) extractionCache.delete(extractionCache.keys().next().value);
  extractionCache.set(videoId, { at: _deps.now(), result });
  return result;
}

const maxMuxBytes = () => (Number(process.env.YT_MUX_MAX_MB) > 0 ? Number(process.env.YT_MUX_MAX_MB) : 250) * 1024 * 1024;

/** v2 callers get url-less rows plus synthetic muxed rows; legacy callers get raw rows. */
function toResponseData(data, { v2, ffmpegOk }) {
  if (!v2) return data;
  const merged = ffmpegOk ? buildMerged(data.formats, { maxBytes: maxMuxBytes() }) : [];
  return { ...data, formats: [...data.formats, ...merged].map(publicRow), mux: ffmpegOk };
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

function failureStatus(e) {
  return !e.code || e.code === 'failed' ? 502 : 422;
}

async function handleDownload(req, res, ticketStr) {
  const ticket = verifyTicket((process.env.YTAPI_SECRET || '').trim(), ticketStr);
  if (!ticket) {
    send(res, 401, { ok: false, error: 'ticket', detail: 'Invalid or expired download ticket.' });
    return;
  }
  // A cached extraction can be stale (URL expiry, rotated session): if
  // googlevideo refuses it, redo the extraction once before giving up.
  for (let pass = 0; pass < 2; pass++) {
    let result;
    try {
      result = await getExtraction(ticket.v, { fresh: pass === 1 });
    } catch (e) {
      send(res, failureStatus(e), { ok: false, error: e.code || 'failed', detail: String((e && e.message) || e).slice(0, 900) });
      return;
    }
    const plan = resolvePlan(result.data.formats, ticket.f, { height: ticket.h });
    if (!plan) {
      send(res, 404, { ok: false, error: 'format', detail: 'That quality is no longer available. Extract the link again.' });
      return;
    }
    let ffmpegPath = null;
    if (plan.kind === 'mux') {
      ffmpegPath = resolveFfmpeg();
      if (!ffmpegPath) {
        send(res, 501, { ok: false, error: 'mux', detail: 'This deployment has no ffmpeg; pick a single-stream quality.' });
        return;
      }
    }
    try {
      await streamPlan({
        req, res, plan, ua: result.ua, filename: ticket.n, ffmpegPath,
        fetchFn: (...args) => _deps.fetchFn(...args),
      });
      return;
    } catch (e) {
      if (res.headersSent) {
        res.destroy(e);
        return;
      }
      const refused = e instanceof UpstreamError && (e.status === 403 || e.status === 410);
      if (refused && pass === 0) continue;
      console.error('[ytapi] download failed:', (e && e.message) || e);
      send(res, 502, { ok: false, error: 'upstream', detail: String((e && e.message) || e).slice(0, 300) });
      return;
    }
  }
}

async function ping(res) {
  let youtubei = 'ok';
  try {
    await loadInnertube();
  } catch (e) {
    youtubei = `fail: ${String((e && e.message) || e).slice(0, 160)}`;
  }
  let minter = 'cold';
  const dom = { jsdom: false, canvas: false, jsdomError: null, canvasError: null };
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
    cookies: Boolean(cookiesToHeader(process.env.YOUTUBE_COOKIES)),
    cookie_health: cookieHealth(process.env.YOUTUBE_COOKIES),
    proxy: Boolean((process.env.YT_PROXY || '').trim()),
    auth: Boolean((process.env.YTAPI_SECRET || '').trim()),
    minter,
    dom,
    ffmpeg: Boolean(resolveFfmpeg()),
    mux_max_mb: Math.round(maxMuxBytes() / 1048576),
    candidates: CANDIDATES.map((c) => c.id),
  });
}

async function handler(req, res) {
  // Nothing in here may throw uncaught: an uncaught throw is a
  // FUNCTION_INVOCATION_FAILED with zero diagnostics. Every failure
  // below answers JSON (and logs, for Vercel Runtime Logs).
  try {
    if (req.method === 'GET') {
      const ticket = new URL(req.url || '/', 'http://local').searchParams.get('t');
      if (ticket) await handleDownload(req, res, ticket);
      else await ping(res);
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
      const { data, client } = await getExtraction(id);
      send(res, 200, {
        ok: true,
        data: toResponseData(data, { v2: body.v === 2, ffmpegOk: Boolean(resolveFfmpeg()) }),
        client,
      });
    } catch (e) {
      console.error('[ytapi] extract failed:', (e && e.message) || e);
      send(res, failureStatus(e), {
        ok: false,
        error: e.code || 'failed',
        detail: String((e && e.message) || e).slice(0, 900),
      });
    }
  } catch (e) {
    console.error('[ytapi] handler crash:', (e && e.stack) || e);
    try {
      if (res.headersSent) res.destroy(e);
      else {
        send(res, 500, {
          ok: false,
          error: 'crash',
          detail: String((e && e.message) || e).slice(0, 300),
        });
      }
    } catch {
      res.statusCode = 500;
      res.end('{"ok":false,"error":"crash"}');
    }
  }
}

module.exports = handler;
module.exports._internals = {
  CANDIDATES,
  videoIdOf,
  cookiesToHeader,
  formatRow,
  mapInfo,
  playabilityError,
  checkAuth,
  fetchPoToken,
  decipherFormats,
  applyPot,
  applyProxy,
  cookieHealth,
  extractVideo,
  getExtraction,
  toResponseData,
  _deps,
  _resetState: () => {
    sessions.clear();
    extractionCache.clear();
    _deps.fetchFn = (...args) => fetch(...args);
    _deps.sessionFactory = null;
    _deps.mintPoToken = (binding) => require('../lib/minter').mintPoToken(binding);
    _deps.probe = (url, headers) => defaultProbe(url, headers);
    _deps.now = () => Date.now();
    try {
      require('../lib/minter')._resetMinter();
    } catch {
      /* minter lib unavailable in this context */
    }
  },
};
