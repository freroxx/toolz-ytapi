import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const handler = require('../api/extract.js');
const { signTicket, verifyTicket } = require('../lib/ticket.js');
const { chunkedBody, parseRange, UpstreamError } = require('../lib/stream.js');
const { resolveFfmpeg, _resetFfmpeg } = require('../lib/ffmpeg.js');
const { _deps, _resetState } = handler._internals;

const FFMPEG = resolveFfmpeg();
const SECRET = 's3cret-for-tests';
const VID = 'dQw4w9WgXcQ';
const ffmpegReady = Boolean(FFMPEG);

let dir;
let upstream;
let base;
let log;
let mode;
let files;

function run(args) {
  const r = spawnSync(FFMPEG, ['-hide_banner', '-loglevel', 'error', '-y', ...args], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
}

/** Streams + decoded duration of a media buffer, via ffmpeg itself. */
function inspect(buf, ext) {
  const f = path.join(dir, `inspect.${ext}`);
  fs.writeFileSync(f, buf);
  const r = spawnSync(FFMPEG, ['-hide_banner', '-i', f, '-f', 'null', '-'], { encoding: 'utf8' });
  const err = r.stderr;
  const times = [...err.matchAll(/time=(\d+):(\d+):(\d+\.\d+)/g)];
  const last = times.length ? times[times.length - 1] : null;
  return {
    video: /Stream #0:\d.*Video:/.test(err),
    audio: /Stream #0:\d.*Audio:/.test(err),
    seconds: last ? Number(last[1]) * 3600 + Number(last[2]) * 60 + Number(last[3]) : 0,
  };
}

before(() => {
  if (!ffmpegReady) return;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ytapi-stream-'));
  const v = (name, codec, extra = []) =>
    run(['-f', 'lavfi', '-i', 'testsrc=duration=3:size=320x240:rate=25', ...codec, ...extra, path.join(dir, name)]);
  const a = (name, codec) =>
    run(['-f', 'lavfi', '-i', 'sine=frequency=440:duration=3', ...codec, path.join(dir, name)]);
  // Fragmented MP4 like YouTube's DASH tracks, plus WebM pair.
  v('v.mp4', ['-c:v', 'libx264', '-pix_fmt', 'yuv420p'], ['-movflags', 'frag_keyframe+empty_moov+default_base_moof']);
  a('a.m4a', ['-c:a', 'aac']);
  v('v.webm', ['-c:v', 'libvpx-vp9', '-b:v', '200k']);
  a('a.webm', ['-c:a', 'libopus']);
  files = Object.fromEntries(['v.mp4', 'a.m4a', 'v.webm', 'a.webm'].map((n) => [n, fs.readFileSync(path.join(dir, n))]));
});

before(async () => {
  if (!ffmpegReady) return;
  log = [];
  mode = { forbid: false, ignoreRange: false };
  upstream = http.createServer((req, res) => {
    const name = req.url.split('?')[0].slice(1);
    const buf = files[name];
    log.push({ name, range: req.headers.range, ua: req.headers['user-agent'] });
    if (!buf) { res.statusCode = 404; res.end(); return; }
    if (mode.forbid) { res.statusCode = 403; res.end('no'); return; }
    const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
    if (!m || mode.ignoreRange) {
      res.statusCode = 200;
      res.setHeader('content-length', buf.length);
      res.end(buf);
      return;
    }
    const start = Number(m[1]);
    const end = Math.min(m[2] === '' ? buf.length - 1 : Number(m[2]), buf.length - 1);
    if (start >= buf.length) { res.statusCode = 416; res.end(); return; }
    res.statusCode = 206;
    res.setHeader('content-range', `bytes ${start}-${end}/${buf.length}`);
    res.setHeader('content-length', end - start + 1);
    res.end(buf.subarray(start, end + 1));
  });
  await new Promise((r) => upstream.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${upstream.address().port}`;
});

after(() => {
  if (upstream) upstream.close();
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

describe('ticket', () => {
  const now = 1_000_000;
  const good = { v: VID, f: '137+140', n: 'clip.mp4', h: 1080, e: now + 60 };
  it('round-trips and rejects tampering, expiry and wrong secret', () => {
    const t = signTicket(SECRET, good);
    assert.deepEqual(verifyTicket(SECRET, t, now), good);
    assert.equal(verifyTicket('other', t, now), null);
    assert.equal(verifyTicket(SECRET, t, now + 61), null);
    const [body, sig] = t.split('.');
    const forged = Buffer.from(JSON.stringify({ ...good, f: '18' })).toString('base64url');
    assert.equal(verifyTicket(SECRET, `${forged}.${sig}`, now), null);
    assert.equal(verifyTicket(SECRET, body, now), null);
    assert.equal(verifyTicket('', t, now), null);
    assert.equal(verifyTicket(SECRET, 'garbage', now), null);
  });
  it('refuses payloads with malformed video or format ids', () => {
    assert.equal(verifyTicket(SECRET, signTicket(SECRET, { ...good, v: '../etc' }), now), null);
    assert.equal(verifyTicket(SECRET, signTicket(SECRET, { ...good, f: '137;rm' }), now), null);
  });
});

describe('parseRange', () => {
  it('handles open, closed, suffix and unsatisfiable ranges', () => {
    assert.deepEqual(parseRange('bytes=0-', 100), { start: 0, end: 99 });
    assert.deepEqual(parseRange('bytes=10-19', 100), { start: 10, end: 19 });
    assert.deepEqual(parseRange('bytes=90-500', 100), { start: 90, end: 99 });
    assert.deepEqual(parseRange('bytes=-10', 100), { start: 90, end: 99 });
    assert.equal(parseRange('bytes=100-', 100), 'unsatisfiable');
    assert.equal(parseRange('bytes=5-2', 100), 'unsatisfiable');
    assert.equal(parseRange(undefined, 100), null);
    assert.equal(parseRange('bytes=0-', null), null);
    assert.equal(parseRange('items=0-5', 100), null);
  });
});

describe('chunkedBody', { skip: !ffmpegReady }, () => {
  async function collect(gen) {
    const parts = [];
    for await (const b of gen) parts.push(b);
    return Buffer.concat(parts);
  }
  const fetchFn = (...a) => fetch(...a);
  it('reassembles the file from many ranged requests', async () => {
    log.length = 0;
    const out = await collect(chunkedBody(`${base}/a.m4a`, { 'user-agent': 'UA-X' }, { fetchFn, chunk: 1000, end: files['a.m4a'].length - 1 }));
    assert.ok(out.equals(files['a.m4a']));
    assert.ok(log.length > 3, 'was chunked');
    assert.ok(log.every((l) => /^bytes=\d+-\d+$/.test(l.range)));
    assert.ok(log.every((l) => l.ua === 'UA-X'), 'client user-agent forwarded');
  });
  it('finds the end of a resource of unknown length', async () => {
    const out = await collect(chunkedBody(`${base}/a.m4a`, {}, { fetchFn, chunk: 1000 }));
    assert.ok(out.equals(files['a.m4a']));
  });
  it('accepts a server that ignores Range only for a from-zero full read', async () => {
    mode.ignoreRange = true;
    try {
      const out = await collect(chunkedBody(`${base}/a.m4a`, {}, { fetchFn, chunk: 1000, end: files['a.m4a'].length - 1 }));
      assert.ok(out.equals(files['a.m4a']));
    } finally { mode.ignoreRange = false; }
  });
  it('turns a 403 into an UpstreamError', async () => {
    mode.forbid = true;
    try {
      await assert.rejects(collect(chunkedBody(`${base}/a.m4a`, {}, { fetchFn })), (e) => e instanceof UpstreamError && e.status === 403);
    } finally { mode.forbid = false; }
  });
});

describe('end to end through the handler', { skip: !ffmpegReady }, () => {
  let server;
  let origin;
  const size = (n) => files[n].length;

  function formats() {
    return [
      { url: `${base}/v.mp4`, itag: 137, mime_type: 'video/mp4; codecs="avc1.640028"', width: 320, height: 240, fps: 25, bitrate: 400000, content_length: size('v.mp4'), has_video: true, has_audio: false, quality_label: '240p' },
      { url: `${base}/a.m4a`, itag: 140, mime_type: 'audio/mp4; codecs="mp4a.40.2"', bitrate: 128000, content_length: size('a.m4a'), has_video: false, has_audio: true },
      { url: `${base}/v.webm`, itag: 248, mime_type: 'video/webm; codecs="vp9"', width: 320, height: 480, fps: 25, bitrate: 300000, content_length: size('v.webm'), has_video: true, has_audio: false, quality_label: '480p' },
      { url: `${base}/a.webm`, itag: 251, mime_type: 'audio/webm; codecs="opus"', bitrate: 160000, content_length: size('a.webm'), has_video: false, has_audio: true },
    ];
  }

  before(async () => {
    process.env.YTAPI_SECRET = SECRET;
    delete process.env.YOUTUBE_COOKIES;
    _resetState();
    _deps.sessionFactory = async () => ({
      session: {},
      getBasicInfo: async () => ({
        playability_status: { status: 'OK', reason: '' },
        streaming_data: { formats: [], adaptive_formats: formats() },
        basic_info: { title: 'Test clip' },
      }),
    });
    server = http.createServer(handler);
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    origin = `http://127.0.0.1:${server.address().port}`;
  });
  after(() => {
    server.close();
    _resetState();
    delete process.env.YTAPI_SECRET;
  });

  const post = (body) => fetch(`${origin}/api/extract`, {
    method: 'POST',
    headers: { authorization: `Bearer ${SECRET}`, 'content-type': 'application/json' },
    body: JSON.stringify(body),
  });
  const ticket = (over = {}) => signTicket(SECRET, { v: VID, f: '137+140', n: 'Test clip.mp4', h: 240, e: Math.floor(Date.now() / 1000) + 60, ...over });

  it('v2 listing hides URLs and offers muxed rows built from real pairs', async () => {
    const body = await (await post({ url: `https://youtu.be/${VID}`, v: 2 })).json();
    assert.equal(body.ok, true);
    assert.equal(body.data.mux, true);
    assert.ok(body.data.formats.every((f) => !('url' in f)), 'no googlevideo URL leaves the service');
    const merged = body.data.formats.filter((f) => f.kind === 'merged');
    assert.deepEqual(merged.map((f) => f.format_id).sort(), ['137+140', '248+251']);
    assert.equal(merged.find((f) => f.format_id === '137+140').ext, 'mp4');
    assert.equal(merged.find((f) => f.format_id === '248+251').ext, 'webm');
  });

  it('legacy callers (no v) still receive url-bearing rows and no muxed rows', async () => {
    const body = await (await post({ url: `https://youtu.be/${VID}` })).json();
    assert.ok(body.data.formats.every((f) => typeof f.url === 'string'));
    assert.ok(body.data.formats.every((f) => !f.merged));
  });

  it('muxes H.264 + AAC into one playable MP4 containing both streams', async () => {
    log.length = 0;
    const res = await fetch(`${origin}/api/extract?t=${ticket()}`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'video/mp4');
    assert.match(res.headers.get('content-disposition'), /attachment; filename="Test clip\.mp4"/);
    const info = inspect(Buffer.from(await res.arrayBuffer()), 'mp4');
    assert.equal(info.video, true, 'has video');
    assert.equal(info.audio, true, 'has audio');
    assert.ok(info.seconds >= 2.5, `decoded ${info.seconds}s`);
    assert.ok(log.some((l) => l.name === 'v.mp4') && log.some((l) => l.name === 'a.m4a'));
  });

  it('muxes VP9 + Opus into WebM', async () => {
    const res = await fetch(`${origin}/api/extract?t=${ticket({ f: '248+251', n: 'Test clip.webm', h: 480 })}`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'video/webm');
    const info = inspect(Buffer.from(await res.arrayBuffer()), 'webm');
    assert.equal(info.video && info.audio, true);
    assert.ok(info.seconds >= 2.5);
  });

  it('serves a single stream with Content-Length and honors Range', async () => {
    const full = await fetch(`${origin}/api/extract?t=${ticket({ f: '140', n: 'a.m4a' })}`);
    assert.equal(full.status, 200);
    assert.equal(Number(full.headers.get('content-length')), size('a.m4a'));
    assert.ok(Buffer.from(await full.arrayBuffer()).equals(files['a.m4a']));
    const part = await fetch(`${origin}/api/extract?t=${ticket({ f: '140', n: 'a.m4a' })}`, { headers: { range: 'bytes=100-199' } });
    assert.equal(part.status, 206);
    assert.equal(part.headers.get('content-range'), `bytes 100-199/${size('a.m4a')}`);
    assert.ok(Buffer.from(await part.arrayBuffer()).equals(files['a.m4a'].subarray(100, 200)));
  });

  it('rejects forged tickets, unknown formats, and reports upstream refusal as JSON', async () => {
    const bad = await fetch(`${origin}/api/extract?t=${ticket().slice(0, -3)}xyz`);
    assert.equal(bad.status, 401);
    const missing = await fetch(`${origin}/api/extract?t=${ticket({ f: '999', h: 0 })}`);
    assert.equal(missing.status, 404);
    mode.forbid = true;
    try {
      _resetState();
      _deps.sessionFactory = async () => ({
        session: {},
        getBasicInfo: async () => ({
          playability_status: { status: 'OK', reason: '' },
          streaming_data: { formats: [], adaptive_formats: formats() },
          basic_info: {},
        }),
      });
      // probe also sees 403, so extraction itself reports the GVS refusal precisely
      const res = await fetch(`${origin}/api/extract?t=${ticket()}`);
      assert.equal(res.status, 502);
      const body = await res.json();
      assert.match(body.detail, /googlevideo 403/);
    } finally { mode.forbid = false; }
  });

  it('ping reports ffmpeg and the candidate order', async () => {
    const body = await (await fetch(`${origin}/api/extract`)).json();
    assert.equal(body.ffmpeg, true);
    assert.equal(body.candidates[0], 'ANDROID_VR');
    assert.ok(body.mux_max_mb > 0);
  });
});

describe('ffmpeg resolution', () => {
  it('honors FFMPEG_PATH and reports null for a missing binary', () => {
    const prev = process.env.FFMPEG_PATH;
    try {
      process.env.FFMPEG_PATH = '/nonexistent/ffmpeg';
      assert.equal(resolveFfmpeg({ fresh: true }), null);
      if (ffmpegReady) {
        process.env.FFMPEG_PATH = FFMPEG;
        assert.equal(resolveFfmpeg({ fresh: true }), FFMPEG);
      }
    } finally {
      if (prev === undefined) delete process.env.FFMPEG_PATH; else process.env.FFMPEG_PATH = prev;
      _resetFfmpeg();
    }
  });
});
