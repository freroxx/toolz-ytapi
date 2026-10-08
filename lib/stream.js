/**
 * lib/stream.js — move YouTube bytes from googlevideo to the client.
 *
 * Runs in the SAME invocation that extracted the URLs (IP-bound), see
 * lib/ticket.js. Two shapes:
 *   single — one file (progressive, video-only or audio-only): chunked Range
 *            reads piped straight to the client, honoring client Range.
 *   mux    — video-only + audio-only fed into ffmpeg's pipe inputs; ffmpeg
 *            stream-copies (no re-encode) into a fragmented MP4 / WebM that
 *            is streamed out while it is produced. No temp files.
 *
 * Nothing is written to the client until the first upstream byte exists, so
 * an upstream refusal becomes a clean JSON error instead of a "successful"
 * empty download.
 */
const { once } = require('node:events');
const { spawn } = require('node:child_process');

// googlevideo throttles/refuses long unchunked reads; yt-dlp uses 10 MiB too.
const CHUNK = 10 * 1024 * 1024;

class UpstreamError extends Error {
  constructor(status, message) {
    super(message);
    this.name = 'UpstreamError';
    this.status = status;
  }
}

function parseRange(header, length) {
  if (!header || !length) return null;
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header).trim());
  if (!m || (m[1] === '' && m[2] === '')) return null;
  let start;
  let end;
  if (m[1] === '') {
    start = Math.max(0, length - Number(m[2]));
    end = length - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === '' ? length - 1 : Math.min(Number(m[2]), length - 1);
  }
  if (start >= length || start > end) return 'unsatisfiable';
  return { start, end };
}

/**
 * Yield the bytes [start, end] (end=null: until the resource ends) as a
 * sequence of ranged requests. A dropped connection resumes from the last
 * byte received instead of restarting.
 */
async function* chunkedBody(url, headers, { fetchFn, signal, start = 0, end = null, chunk = CHUNK, retries = 2 }) {
  let pos = start;
  let stalls = 0;
  while (end === null || pos <= end) {
    const reqStart = pos;
    const to = end === null ? pos + chunk - 1 : Math.min(pos + chunk - 1, end);
    let resp = null;
    for (let attempt = 0; ; attempt++) {
      try {
        resp = await fetchFn(url, { headers: { ...headers, range: `bytes=${reqStart}-${to}` }, signal });
      } catch (e) {
        if (signal && signal.aborted) return;
        if (attempt >= retries) throw new UpstreamError(0, `network: ${String((e && e.message) || e).slice(0, 120)}`);
        continue;
      }
      if (resp.status === 206 || resp.status === 200) break;
      if (resp.status === 416 && end === null) return; // asked past the end of the resource
      try {
        await resp.body?.cancel();
      } catch {
        /* nothing to cancel */
      }
      if (resp.status >= 500 && attempt < retries) continue;
      throw new UpstreamError(resp.status, `upstream ${resp.status}`);
    }
    if (resp.status === 200 && reqStart > 0) {
      try {
        await resp.body?.cancel();
      } catch {
        /* ignore */
      }
      throw new UpstreamError(200, 'upstream ignored Range');
    }
    let got = 0;
    for await (const piece of resp.body) {
      const buf = Buffer.from(piece);
      got += buf.length;
      yield buf;
    }
    pos += got;
    if (resp.status === 200) return; // whole body delivered in one go
    if (end === null && got < to - reqStart + 1) return; // short read = end of resource
    if (got === 0 && ++stalls > retries) throw new UpstreamError(0, 'upstream returned an empty body');
  }
}

async function writeAll(res, buf, signal) {
  if (!res.write(buf)) await once(res, 'drain', { signal });
}

async function pump(writable, gen) {
  for await (const buf of gen) {
    if (!writable.write(buf)) await once(writable, 'drain');
  }
  writable.end();
}

function dispositionHeader(filename) {
  const clean = String(filename || 'video').replace(/[\r\n"\\]/g, ' ').replace(/\s+/g, ' ').trim() || 'video';
  const ascii = clean.replace(/[^\x20-\x7e]/g, '_');
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(clean)}`;
}

const baseMime = (mime) => String(mime || 'application/octet-stream').split(';')[0].trim();
const lengthOf = (row) => (Number(row.content_length) > 0 ? Number(row.content_length) : null);

async function streamSingle({ req, res, row, headers, fetchFn, filename, signal }) {
  const length = lengthOf(row);
  const range = parseRange(req && req.headers && req.headers.range, length);
  if (range === 'unsatisfiable') {
    res.statusCode = 416;
    res.setHeader('content-range', `bytes */${length}`);
    res.end();
    return;
  }
  const start = range ? range.start : 0;
  const end = range ? range.end : (length ? length - 1 : null);
  const it = chunkedBody(row.url, headers, { fetchFn, signal, start, end })[Symbol.asyncIterator]();
  const first = await it.next(); // throws UpstreamError before any header is sent
  res.statusCode = range ? 206 : 200;
  res.setHeader('content-type', baseMime(row.mime));
  res.setHeader('content-disposition', dispositionHeader(filename));
  res.setHeader('cache-control', 'no-store');
  res.setHeader('accept-ranges', length ? 'bytes' : 'none');
  if (length) res.setHeader('content-length', String(end - start + 1));
  if (range) res.setHeader('content-range', `bytes ${start}-${end}/${length}`);
  if (first.done) {
    res.end();
    return;
  }
  await writeAll(res, first.value, signal);
  for (let r = await it.next(); !r.done; r = await it.next()) await writeAll(res, r.value, signal);
  res.end();
}

function muxArgs(container) {
  const out = container === 'webm'
    ? ['-f', 'webm']
    : ['-movflags', 'frag_keyframe+empty_moov+default_base_moof', '-f', 'mp4'];
  return [
    '-hide_banner', '-loglevel', 'error', '-nostdin',
    '-i', 'pipe:3', '-i', 'pipe:4',
    '-map', '0:v:0', '-map', '1:a:0', '-c', 'copy',
    ...out, 'pipe:1',
  ];
}

async function streamMux({ res, plan, headers, fetchFn, filename, signal, ffmpegPath, spawnFn = spawn }) {
  const ff = spawnFn(ffmpegPath, muxArgs(plan.container), { stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe'] });
  let stderr = '';
  ff.stderr.on('data', (d) => {
    if (stderr.length < 2000) stderr += d;
  });
  const exited = new Promise((resolve) => ff.once('close', (code) => resolve(code)));
  const kill = () => {
    try {
      ff.kill('SIGKILL');
    } catch {
      /* already gone */
    }
  };
  if (signal) signal.addEventListener('abort', kill, { once: true });

  let feedError = null;
  const feed = (writable, row) => {
    const length = lengthOf(row);
    return pump(writable, chunkedBody(row.url, headers, { fetchFn, signal, end: length ? length - 1 : null }))
      .catch((e) => {
        feedError = feedError || e;
        kill();
      });
  };
  const feeds = [feed(ff.stdio[3], plan.video), feed(ff.stdio[4], plan.audio)];

  const it = ff.stdout[Symbol.asyncIterator]();
  const first = await it.next();
  if (first.done) {
    kill();
    await Promise.allSettled(feeds);
    await exited;
    if (feedError instanceof UpstreamError) throw feedError;
    throw new UpstreamError(502, `mux produced no output: ${(stderr || (feedError && feedError.message) || 'unknown').trim().slice(0, 160)}`);
  }
  res.statusCode = 200;
  res.setHeader('content-type', plan.container === 'webm' ? 'video/webm' : 'video/mp4');
  res.setHeader('content-disposition', dispositionHeader(filename));
  res.setHeader('cache-control', 'no-store');
  res.setHeader('accept-ranges', 'none');
  await writeAll(res, first.value, signal);
  for (let r = await it.next(); !r.done; r = await it.next()) await writeAll(res, r.value, signal);
  await Promise.allSettled(feeds);
  const code = await exited;
  // A cut-short stream must look failed to the client, never like a complete file.
  if (feedError || (code !== 0 && code !== null)) {
    res.destroy(new Error(`mux aborted: ${(feedError && feedError.message) || stderr.trim().slice(0, 120)}`));
    return;
  }
  res.end();
}

/** Entry point used by the handler. Throws UpstreamError before headers are sent. */
async function streamPlan({ req, res, plan, ua, filename, ffmpegPath, fetchFn, spawnFn }) {
  const ac = new AbortController();
  res.on('close', () => {
    if (!res.writableFinished) ac.abort();
  });
  const headers = ua ? { 'user-agent': ua } : {};
  try {
    if (plan.kind === 'mux') {
      await streamMux({ res, plan, headers, fetchFn, filename, signal: ac.signal, ffmpegPath, spawnFn });
    } else {
      await streamSingle({ req, res, row: plan.row, headers, fetchFn, filename, signal: ac.signal });
    }
  } catch (e) {
    if (ac.signal.aborted) return; // client went away; nothing to report
    throw e;
  }
}

module.exports = { streamPlan, chunkedBody, parseRange, dispositionHeader, UpstreamError, CHUNK };
