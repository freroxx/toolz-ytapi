/**
 * lib/minter.js — in-process BotGuard PO-token minting (bgutils-js).
 *
 * WHY IN-PROCESS: YouTube requires mint and redeem on the same egress IP
 * (same range/ASN minimum). A separate minter deployment mints tokens the
 * extractor's IP can't redeem. Everything here — challenge fetch, BotGuard
 * snapshot, integrity handshake, per-video mint — runs in THIS lambda, so
 * mint IP == redeem IP by construction.
 *
 * Pipeline (mirrors the proven bgutil server flow, reimplemented against
 * the same bgutils-js primitives):
 *   homepage ytcfg+ytAtN challenge (preferred) or /att/get (fallback)
 *   -> interpreter JS install -> BotGuard snapshot -> GenerateIT handshake
 *   -> WebPoMinter (cached per lambda) -> mintAsWebsafeString(binding)
 *
 * Tokens are bound to the caller-supplied binding (our session visitorData).
 * All failures throw stage-named errors; callers treat minting as
 * best-effort and fall back to tokenless extraction.
 */
const REQUEST_KEY = 'O43z0dpjhgX20SCx4KAo'; // public BotGuard key, sent in cleartext by every client
const WEB_CLIENT_VERSION = '2.20261002.01.00'; // verified live Oct 2026

let _domInstalled = false;
let _minterCache = null; // { minter, expiry: ms epoch }
let _lastMintError = null; // stage-named, safe to surface (never contains tokens)

function ensureDom() {
  if (_domInstalled) return;
  // BotGuard fingerprints a browser-ish environment. The constructor is
  // resolved defensively: esbuild bundling can wrap jsdom's exports so a
  // plain destructure yields undefined ("JSDOM is not a constructor").
  const { resolveJSDOM } = require('./jsdom-shim');
  const JSDOM = resolveJSDOM(require('jsdom'));
  const { USER_AGENT } = require('bgutils-js/utils');
  const dom = new JSDOM(
    '<!DOCTYPE html><html lang="en"><head><title></title></head><body></body></html>',
    { url: 'https://www.youtube.com/', referrer: 'https://www.youtube.com/' },
  );
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    location: dom.window.location,
    origin: dom.window.origin,
  });
  if (!Reflect.has(globalThis, 'navigator')) {
    Object.defineProperty(globalThis, 'navigator', { value: dom.window.navigator });
  }
  globalThis.navigator.userAgent = USER_AGENT;
  _domInstalled = true;
}

/** First balanced {...} at/after `start` (brace-aware, string-aware). */
function extractBalanced(s, start) {
  let depth = 0;
  let inStr = false;
  let esc = false;
  let quote = '';
  for (let i = start; i < s.length; i++) {
    const c = s[i];
    if (inStr) {
      if (esc) esc = false;
      else if (c === '\\') esc = true;
      else if (c === quote) inStr = false;
    } else if (c === '"' || c === "'") {
      inStr = true;
      quote = c;
    } else if (c === '{') {
      depth++;
    } else if (c === '}') {
      depth--;
      if (depth === 0) return s.slice(start, i + 1);
    }
  }
  return null;
}

async function fetchHomepageChallenge(fetchFn) {
  const { USER_AGENT, parseLooseJSON } = require('bgutils-js/utils');
  const res = await fetchFn('https://www.youtube.com', {
    method: 'GET',
    headers: { accept: '*/*', 'accept-language': 'en-US,en;q=0.7', 'user-agent': USER_AGENT },
  });
  const html = await res.text();
  const ytcfgMatch = html.match(/ytcfg\.set\(({.+?})\);/s);
  if (ytcfgMatch) {
    try {
      const g = globalThis;
      const ytObj = { config_: JSON.parse(ytcfgMatch[1]) };
      g.yt = ytObj; // BotGuard reads yt.config_.EVENT_ID
      if (g.window) g.window.yt = ytObj;
    } catch {
      /* EVENT_ID missing is non-fatal; caller falls back */
    }
  }
  const atCall = html.indexOf('window.ytAtN(');
  if (atCall < 0) return null;
  const objStart = html.indexOf('{', atCall);
  if (objStart < 0) return null;
  const attText = extractBalanced(html, objStart);
  if (!attText) return null;
  const bgChallenge = parseLooseJSON(attText)?.R?.bgChallenge;
  if (!bgChallenge?.program || !bgChallenge?.interpreterUrl) return null;
  return bgChallenge;
}

async function fetchAttChallenge(fetchFn) {
  const { getHeaders } = require('bgutils-js/utils');
  // getHeaders() carries content-type: application/json+protobuf for the
  // GenerateIT handshake. att/get takes plain JSON — sending both content
  // types (case-variant duplicate keys) makes YouTube 400. Strip it.
  const { 'content-type': _protobuf, ...rest } = getHeaders();
  const res = await fetchFn('https://www.youtube.com/youtubei/v1/att/get?prettyPrint=false', {
    method: 'POST',
    headers: { ...rest, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      context: { client: { clientName: 'WEB', clientVersion: WEB_CLIENT_VERSION } },
      engagementType: 'ENGAGEMENT_TYPE_UNBOUND',
    }),
  });
  const attestation = await res.json();
  if (!attestation?.bgChallenge) throw new Error('att/get returned no bgChallenge');
  return attestation.bgChallenge;
}

async function buildMinter(fetchFn, impl) {
  const { BotGuardClient } = impl || require('bgutils-js/botguard');
  const { WebPoMinter } = impl || require('bgutils-js/webpo');
  const { buildURL, getHeaders } = require('bgutils-js/utils');

  let challenge = null;
  try {
    challenge = await fetchHomepageChallenge(fetchFn);
  } catch {
    challenge = null;
  }
  if (!challenge) challenge = await fetchAttChallenge(fetchFn);

  const { program, globalName, interpreterUrl } = challenge;
  const interpreterJS = await (await fetchFn(
    `https:${interpreterUrl.privateDoNotAccessOrElseTrustedResourceUrlWrappedValue}`,
  )).text();
  if (!interpreterJS) throw new Error('empty interpreter Javascript');

  try {
    new Function(interpreterJS)(); // install BotGuard VM globals
  } catch (e) {
    throw new Error(`VM install failed: ${(e && e.message) || e}`);
  }

  let bgClient;
  try {
    bgClient = await BotGuardClient.create({ program, globalName, globalObject: globalThis });
  } catch (e) {
    throw new Error(`BG client failed: ${(e && e.message) || e}`);
  }

  const webPoSignalOutput = [];
  const botguardResponse = await bgClient.snapshot({ webPoSignalOutput });
  const itResp = await fetchFn(buildURL('GenerateIT'), {
    method: 'POST',
    headers: getHeaders(),
    body: JSON.stringify([REQUEST_KEY, botguardResponse]),
  });
  const [integrityToken, estimatedTtlSecs] = await itResp.json();
  if (!integrityToken) throw new Error('empty integrity token from GenerateIT');
  const minter = await WebPoMinter.create(
    { integrityToken, estimatedTtlSecs, mintRefreshThreshold: 0, websafeFallbackToken: '' },
    webPoSignalOutput,
  );
  return { minter, expiry: Date.now() + Number(estimatedTtlSecs || 3600) * 1000 };
}

async function getMinter(fetchFn, impl) {
  if (_minterCache && Date.now() < _minterCache.expiry) return _minterCache.minter;
  const built = await buildMinter(fetchFn, impl);
  _minterCache = built;
  return built.minter;
}

/**
 * Mint one token bound to `binding` (caller passes the session visitorData).
 * Throws stage-named errors; callers must treat as best-effort. The last
 * failure is recorded for diagnostics (lastMintError) — it never contains
 * token material, only stage names and upstream messages.
 */
async function mintPoToken(binding, { fetchFn, impl, domSetup } = {}) {
  if (!binding || typeof binding !== 'string') throw new Error('mint requires a binding string');
  try {
    (domSetup || ensureDom)();
    const doFetch = fetchFn || fetch;
    const minter = await getMinter(doFetch, impl);
    const token = await minter.mintAsWebsafeString(binding);
    _lastMintError = null;
    return token;
  } catch (e) {
    _lastMintError = String((e && e.message) || e).slice(0, 200);
    throw e;
  }
}

function lastMintError() {
  return _lastMintError;
}

function minterStatus() {
  return _minterCache && Date.now() < _minterCache.expiry ? 'warm' : 'cold';
}

function _resetMinter() {
  _minterCache = null;
  _lastMintError = null;
}

module.exports = { mintPoToken, minterStatus, lastMintError, ensureDom, _resetMinter, _internals: { buildMinter } };
