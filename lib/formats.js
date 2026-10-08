/**
 * lib/formats.js — pure format logic (no I/O, fully unit-testable).
 *
 * Above ~360p YouTube serves video and audio as SEPARATE adaptive streams.
 * A single "1080p with sound" file therefore means pairing two streams and
 * muxing them (ffmpeg, stream copy — no re-encode). This module decides
 * which pairs are worth offering and resolves a ticket's format id back into
 * a concrete download plan.
 */

function containerOf(mime) {
  const sub = String(mime || '').split(';')[0].split('/')[1];
  return (sub || '').trim().toLowerCase();
}

function codecsOf(mime) {
  const m = /codecs="([^"]+)"/.exec(String(mime || ''));
  return m ? m[1].split(',').map((s) => s.trim()) : [];
}

/** Playable-everywhere first: H.264/MP4, then VP9/WebM, then AV1. */
function familyRank(row) {
  const container = containerOf(row.mime);
  const codec = (codecsOf(row.mime)[0] || '').toLowerCase();
  if (container === 'mp4' && codec.startsWith('avc1')) return 3;
  if (container === 'webm' && codec.startsWith('vp9')) return 2;
  if (codec.startsWith('av01')) return 1;
  return 0;
}

const byBitrateDesc = (a, b) => (b.bitrate || 0) - (a.bitrate || 0);
const isOriginalAudio = (r) => r.is_audio && r.is_original !== false && !r.is_drc;
const isVideoOnly = (r) => !r.is_audio && r.has_audio !== true && Number(r.height) > 0;
const isProgressive = (r) => !r.is_audio && r.has_audio === true;

function sizeOf(row) {
  const n = Number(row.content_length);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * Synthetic "video+audio" rows (no url: they are produced at download time).
 * One winner per (height, high-frame-rate) tier; its audio partner shares the
 * container family so stream-copy muxing is always legal (mp4+m4a, webm+opus).
 * Tiers whose KNOWN combined size exceeds maxBytes are omitted so the lambda
 * is never asked to stream more than it can finish within its time limit.
 */
function buildMerged(rows, { maxBytes = Infinity } = {}) {
  const audios = rows.filter(isOriginalAudio);
  const progressive = rows.filter(isProgressive);
  const tiers = new Map();
  for (const v of rows.filter(isVideoOnly)) {
    const key = `${v.height}:${Number(v.fps) > 30 ? 'hfr' : 'sfr'}`;
    const cur = tiers.get(key);
    if (!cur || familyRank(v) > familyRank(cur) ||
        (familyRank(v) === familyRank(cur) && (v.bitrate || 0) > (cur.bitrate || 0))) {
      tiers.set(key, v);
    }
  }
  const out = [];
  for (const v of tiers.values()) {
    const container = containerOf(v.mime) === 'webm' ? 'webm' : 'mp4';
    const a = audios.filter((x) => containerOf(x.mime) === container).sort(byBitrateDesc)[0];
    if (!a) continue;
    // A progressive file of the same height already carries sound and needs no mux.
    if (progressive.some((p) => p.height === v.height) && !(Number(v.fps) > 30)) continue;
    const vs = sizeOf(v);
    const as = sizeOf(a);
    const total = vs && as ? vs + as : null;
    if (total && total > maxBytes) continue;
    out.push({
      url: undefined,
      format_id: `${v.itag}+${a.itag}`,
      itag: `${v.itag}+${a.itag}`,
      merged: true,
      video_itag: v.itag,
      audio_itag: a.itag,
      mime: container === 'webm' ? 'video/webm' : 'video/mp4',
      width: v.width ?? null,
      height: v.height ?? null,
      fps: v.fps ?? null,
      quality_label: v.quality_label || (v.height ? `${v.height}p` : null),
      bitrate: (v.bitrate || 0) + (a.bitrate || 0) || null,
      content_length: total,
      is_audio: false,
      has_audio: true,
    });
  }
  return out.sort((x, y) => (y.height || 0) - (x.height || 0) || (Number(y.fps) || 0) - (Number(x.fps) || 0));
}

function kindOf(row) {
  if (row.merged) return 'merged';
  if (row.is_audio) return 'audio';
  return row.has_audio === true ? 'progressive' : 'video';
}

/** Strip the IP-bound URL and annotate; this is what leaves the service. */
function publicRow(row) {
  const { url: _url, ...rest } = row;
  return { ...rest, format_id: String(row.format_id ?? row.itag), kind: kindOf(row), ext: containerOf(row.mime) || null };
}

/**
 * Resolve a ticket's format id against the rows of a FRESH extraction.
 * The client that serves the download may differ from the one that served
 * the listing, so an exact itag miss falls back to the same height/container
 * (hint.height) instead of failing a download the user already chose.
 */
function resolvePlan(rows, formatId, hint = {}) {
  const byItag = (id) => rows.find((r) => String(r.itag) === String(id) && r.url);
  const pair = /^(\d+)\+(\d+)$/.exec(formatId);
  if (pair) {
    let v = byItag(pair[1]);
    let a = byItag(pair[2]);
    if ((!v || !a) && Number(hint.height) > 0) {
      const m = buildMerged(rows).find((r) => r.height === Number(hint.height));
      if (m) {
        v = byItag(m.video_itag);
        a = byItag(m.audio_itag);
      }
    }
    if (!v || !a) return null;
    return { kind: 'mux', video: v, audio: a, container: containerOf(v.mime) === 'webm' ? 'webm' : 'mp4' };
  }
  let row = byItag(formatId);
  if (!row && Number(hint.height) > 0) {
    row = rows
      .filter((r) => r.url && !r.is_audio && r.height === Number(hint.height))
      .sort((x, y) => familyRank(y) - familyRank(x) || (y.bitrate || 0) - (x.bitrate || 0))[0];
  }
  return row ? { kind: 'single', row } : null;
}

module.exports = { containerOf, codecsOf, familyRank, buildMerged, publicRow, kindOf, resolvePlan };
