import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { buildMerged, resolvePlan, publicRow, containerOf, codecsOf } = require('../lib/formats.js');

const v = (itag, height, mime, extra = {}) => ({
  url: `https://r1/${itag}`, itag, mime, width: Math.round(height * 16 / 9), height, fps: 30,
  bitrate: height * 1000, content_length: height * 10000, is_audio: false, has_audio: false,
  quality_label: `${height}p`, ...extra,
});
const a = (itag, mime, bitrate, extra = {}) => ({
  url: `https://r1/${itag}`, itag, mime, bitrate, content_length: bitrate * 10, is_audio: true, has_audio: false,
  is_original: true, ...extra,
});

const MP4 = 'video/mp4; codecs="avc1.640028"';
const VP9 = 'video/webm; codecs="vp9"';
const AV1 = 'video/mp4; codecs="av01.0.12M.08"';
const M4A = 'audio/mp4; codecs="mp4a.40.2"';
const OPUS = 'audio/webm; codecs="opus"';

describe('mime helpers', () => {
  it('parse container and codecs', () => {
    assert.equal(containerOf('video/webm; codecs="vp9"'), 'webm');
    assert.equal(containerOf(''), '');
    assert.deepEqual(codecsOf('video/mp4; codecs="avc1.64001F, mp4a.40.2"'), ['avc1.64001F', 'mp4a.40.2']);
  });
});

describe('buildMerged', () => {
  const rows = [
    v(137, 1080, MP4, { bitrate: 4500000 }), v(248, 1080, VP9, { bitrate: 2500000 }), v(399, 1080, AV1, { bitrate: 1500000 }),
    v(313, 2160, VP9), v(271, 1440, VP9), v(136, 720, MP4),
    a(140, M4A, 128000), a(139, M4A, 48000), a(251, OPUS, 160000), a(250, OPUS, 70000),
  ];
  it('one winner per height: H.264/MP4 beats VP9 beats AV1, paired with same-container audio', () => {
    const m = buildMerged(rows);
    assert.deepEqual(m.map((r) => r.format_id), ['313+251', '271+251', '137+140', '136+140']);
    const r1080 = m.find((r) => r.height === 1080);
    assert.equal(r1080.mime, 'video/mp4');
    assert.equal(r1080.audio_itag, 140, 'best-bitrate m4a, not the 48k one');
    assert.equal(m.find((r) => r.height === 2160).mime, 'video/webm');
  });
  it('sums sizes and carries has_audio so clients can label it honestly', () => {
    const r = buildMerged(rows).find((x) => x.format_id === '137+140');
    assert.equal(r.content_length, 1080 * 10000 + 128000 * 10);
    assert.equal(r.has_audio, true);
    assert.equal(r.is_audio, false);
    assert.equal(r.url, undefined);
  });
  it('omits tiers above the size cap but keeps unknown-size tiers', () => {
    const capped = buildMerged(rows, { maxBytes: 13_000_000 }).map((r) => r.height);
    assert.ok(!capped.includes(2160) && !capped.includes(1440));
    assert.ok(capped.includes(1080));
    const unknown = [v(137, 1080, MP4, { content_length: null }), a(140, M4A, 128000)];
    assert.equal(buildMerged(unknown, { maxBytes: 1 }).length, 1);
  });
  it('never pairs with dubbed, descriptive or DRC audio', () => {
    const only = [v(137, 1080, MP4), a(140, M4A, 128000, { is_original: false }), a(141, M4A, 256000, { is_drc: true })];
    assert.deepEqual(buildMerged(only), []);
  });
  it('skips a tier with no container-compatible audio', () => {
    assert.deepEqual(buildMerged([v(248, 1080, VP9), a(140, M4A, 128000)]), []);
  });
  it('skips a height the progressive file already covers, but keeps 60fps tiers', () => {
    const prog = { ...v(22, 720, 'video/mp4; codecs="avc1.64001F, mp4a.40.2"'), has_audio: true };
    assert.deepEqual(buildMerged([prog, v(136, 720, MP4), a(140, M4A, 128000)]), []);
    const fps60 = v(298, 720, MP4, { fps: 60 });
    assert.deepEqual(buildMerged([prog, fps60, a(140, M4A, 128000)]).map((r) => r.format_id), ['298+140']);
  });
});

describe('resolvePlan', () => {
  const rows = [v(137, 1080, MP4), v(136, 720, MP4), a(140, M4A, 128000), a(251, OPUS, 160000), v(248, 1080, VP9)];
  it('resolves single itags and V+A pairs', () => {
    assert.equal(resolvePlan(rows, '140').row.itag, 140);
    const mux = resolvePlan(rows, '137+140');
    assert.equal(mux.kind, 'mux');
    assert.equal(mux.container, 'mp4');
    assert.equal(resolvePlan(rows, '248+251').container, 'webm');
  });
  it('falls back to the same height when the serving client lacks the exact itag', () => {
    const other = rows.filter((r) => r.itag !== 137);
    assert.equal(resolvePlan(other, '137+140'), null, 'no hint, no guess');
    const p = resolvePlan(other, '137+140', { height: 1080 });
    assert.equal(p.video.itag, 248);
    assert.equal(p.audio.itag, 251);
    assert.equal(resolvePlan(other, '137', { height: 1080 }).row.itag, 248);
  });
  it('returns null for unknown formats and rows without a url', () => {
    assert.equal(resolvePlan(rows, '999'), null);
    assert.equal(resolvePlan([{ ...a(140, M4A, 1), url: undefined }], '140'), null);
  });
});

describe('publicRow', () => {
  it('strips the url and classifies the row', () => {
    const p = publicRow(v(137, 1080, MP4));
    assert.equal('url' in p, false);
    assert.deepEqual([p.kind, p.format_id, p.ext], ['video', '137', 'mp4']);
    assert.equal(publicRow(a(140, M4A, 1)).kind, 'audio');
    assert.equal(publicRow({ ...v(18, 360, MP4), has_audio: true }).kind, 'progressive');
    assert.equal(publicRow(buildMerged([v(137, 1080, MP4), a(140, M4A, 128000)])[0]).kind, 'merged');
  });
});
