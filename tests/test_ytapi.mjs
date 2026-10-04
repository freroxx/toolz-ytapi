import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import handler from '../api/extract.js';
import minterPkg from '../lib/minter.js';

const {
  CLIENTS_PLAIN, CLIENTS_TOKENED, videoIdOf, cookiesToHeader, formatRow, mapInfo, playabilityError, checkAuth,
  fetchPoToken, extractVideo, _deps, _resetState,
} = handler._internals;

describe('videoIdOf', () => {
  it('parses watch/shorts/share/embed/live', () => {
    assert.equal(videoIdOf('https://www.youtube.com/watch?v=dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
    assert.equal(videoIdOf('https://youtu.be/dQw4w9WgXcQ?t=10'), 'dQw4w9WgXcQ');
    assert.equal(videoIdOf('https://www.youtube.com/shorts/dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
    assert.equal(videoIdOf('https://www.youtube.com/embed/dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
    assert.equal(videoIdOf('https://www.youtube-nocookie.com/embed/dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
    assert.equal(videoIdOf('https://music.youtube.com/watch?v=dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
  });
  it('rejects non-youtube and malformed', () => {
    assert.equal(videoIdOf('https://vimeo.com/123456'), null);
    assert.equal(videoIdOf('https://www.youtube.com/playlist?list=PL1'), null);
    assert.equal(videoIdOf('garbage'), null);
    assert.equal(videoIdOf(null), null);
  });
});

describe('cookiesToHeader', () => {
  const raw = [
    '# Netscape HTTP Cookie File',
    '.youtube.com\tTRUE\t/\tTRUE\t1999999999\tSID\tabc',
    '.youtube.com\tTRUE\t/\tTRUE\t1\tOLD\tgone',
    'malformed line',
    '.youtube.com\tTRUE\t/\tTRUE\t1999999999\tLOGIN_INFO\tdef:ghi',
  ].join('\n');
  it('joins live cookies, skips comments/expired/malformed', () => {
    assert.equal(cookiesToHeader(raw), 'SID=abc; LOGIN_INFO=def:ghi');
  });
  it('handles empty input', () => {
    assert.equal(cookiesToHeader(''), '');
    assert.equal(cookiesToHeader(null), '');
  });
});

describe('formatRow', () => {
  it('keeps direct rows and flags audio', () => {
    const v = formatRow({
      url: 'https://r1/itag=137', itag: 137, mime_type: 'video/mp4; codecs="avc1.640028"',
      width: 1920, height: 1080, bitrate: 4500000, has_video: true, has_audio: false,
    });
    assert.equal(v.itag, 137);
    assert.equal(v.is_audio, false);
    const a = formatRow({
      url: 'https://r1/itag=140', itag: 140, mime_type: 'audio/mp4; codecs="mp4a.40.2"',
      bitrate: 128000, has_video: false, has_audio: true,
    });
    assert.equal(a.is_audio, true);
    assert.equal(a.has_audio, false);
    const muxed = formatRow({
      url: 'https://r1/itag=22', itag: 22, mime_type: 'video/mp4; codecs="avc1.64001F, mp4a.40.2"',
      width: 1280, height: 720, has_video: true, has_audio: true,
    });
    assert.equal(muxed.has_audio, true);
  });
  it('drops playlists and url-less rows', () => {
    assert.equal(formatRow({ url: 'https://r1/x.m3u8', mime_type: 'video/mp4' }), null);
    assert.equal(formatRow({ mime_type: 'video/mp4', signature_cipher: 's=x' }), null);
    assert.equal(formatRow(null), null);
  });
});

describe('mapInfo', () => {
  const info = {
    streaming_data: {
      formats: [
        { url: 'https://r1/itag=22', itag: 22, mime_type: 'video/mp4; codecs="avc1.64001F, mp4a.40.2"', width: 1280, height: 720, bitrate: 2000000, quality_label: '720p', has_video: true, has_audio: true },
      ],
      adaptive_formats: [
        { url: 'https://r1/itag=137', itag: 137, mime_type: 'video/mp4; codecs="avc1.640028"', width: 1920, height: 1080, bitrate: 4500000, quality_label: '1080p', has_video: true, has_audio: false },
        { url: 'https://r1/itag=140', itag: 140, mime_type: 'audio/mp4; codecs="mp4a.40.2"', bitrate: 128000, has_video: false, has_audio: true },
      ],
    },
    basic_info: {
      title: 'Never Gonna Give You Up',
      author: 'Rick Astley',
      duration: 213,
      view_count: 100,
      thumbnail: [{ url: 'https://i.ytimg.com/vi/x/hq.jpg', width: 480, height: 360 }],
    },
    captions: { caption_tracks: [{ base_url: 'https://yt/cap?lang=en', language_code: 'en' }] },
  };
  it('builds the API contract', () => {
    const data = mapInfo(info, 'dQw4w9WgXcQ');
    assert.equal(data.title, 'Never Gonna Give You Up');
    assert.equal(data.uploader, 'Rick Astley');
    assert.equal(data.duration, 213);
    assert.equal(data.thumbnail, 'https://i.ytimg.com/vi/x/hq.jpg');
    assert.equal(data.formats.length, 3);
    assert.ok(data.formats.every((f) => f.url.startsWith('https://')));
    assert.equal(data.captions.length, 1);
  });
  it('degrades honestly on thin input', () => {
    const data = mapInfo({}, 'x');
    assert.equal(data.title, 'YouTube video x');
    assert.deepEqual(data.formats, []);
    assert.ok(data.thumbnail.includes('/x/maxresdefault.jpg'));
  });
});

describe('playabilityError', () => {
  it('maps bot-wall, age, region, private', () => {
    assert.equal(playabilityError({ status: 'LOGIN_REQUIRED', reason: 'confirm you are not a bot' }).error, 'login');
    assert.equal(playabilityError({ status: 'AGE_VERIFICATION_REQUIRED', reason: 'x' }).error, 'age');
    assert.equal(playabilityError({ status: 'UNPLAYABLE', reason: 'blocked in your country' }).error, 'region');
    assert.equal(playabilityError({ status: 'UNPLAYABLE', reason: 'Private video' }).error, 'private');
    assert.equal(playabilityError({ status: 'ERROR', reason: '' }).error, 'unavailable');
  });
});

describe('handler', () => {
  function mockRes() {
    return {
      statusCode: 200, headers: {}, body: '',
      setHeader(k, v) { this.headers[k] = v; },
      end(s) { this.body = s; },
    };
  }
  function postReq(body, headers = {}) {
    const data = Buffer.from(JSON.stringify(body));
    return {
      method: 'POST', headers,
      async *[Symbol.asyncIterator]() { yield data; },
    };
  }
  it('GET ping reports liveness without secrets', async () => {
    const res = mockRes();
    await handler({ method: 'GET', headers: {} }, res);
    assert.equal(res.statusCode, 200);
    const j = JSON.parse(res.body);
    assert.equal(j.service, 'toolz-ytapi');
    assert.equal(j.youtubei, 'ok'); // real lib loads in-process
    assert.ok(['warm', 'cold', 'unavailable'].includes(j.minter));
    assert.equal(typeof j.dom.jsdom, 'boolean');
    assert.equal(typeof j.dom.canvas, 'boolean');
    assert.ok(j.dom.jsdomError === null || typeof j.dom.jsdomError === 'string');
    assert.ok(j.dom.canvasError === null || typeof j.dom.canvasError === 'string');
    assert.match(j.node, /^v\d+/);
  });
  it('rejects non-POST methods', async () => {
    const res = mockRes();
    await handler({ method: 'PUT', headers: {} }, res);
    assert.equal(res.statusCode, 405);
  });
  it('enforces the shared secret when set', async () => {
    const prev = process.env.YTAPI_SECRET;
    process.env.YTAPI_SECRET = 's3cr3t-value-123456789012345678';
    const denied = mockRes();
    await handler(postReq({ url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' }), denied);
    assert.equal(denied.statusCode, 401);
    if (prev !== undefined) process.env.YTAPI_SECRET = prev; else delete process.env.YTAPI_SECRET;
  });
  it('rejects non-YouTube URLs with 400', async () => {
    const prev = process.env.YTAPI_SECRET;
    delete process.env.YTAPI_SECRET;
    const res = mockRes();
    await handler(postReq({ url: 'https://vimeo.com/1' }, {}), res);
    assert.equal(res.statusCode, 400);
    if (prev !== undefined) process.env.YTAPI_SECRET = prev;
  });
  it('never throws: broken request answers 500 JSON, not a crash', async () => {
    const prev = process.env.YTAPI_SECRET;
    delete process.env.YTAPI_SECRET;
    const res = mockRes();
    await handler({ method: 'POST', headers: {} }, res); // not async-iterable
    assert.equal(res.statusCode, 500);
    assert.equal(JSON.parse(res.body).error, 'crash');
    if (prev !== undefined) process.env.YTAPI_SECRET = prev;
  });
});

describe('fetchPoToken', () => {
  it('mints in-process against the given binding (no token server involved)', async () => {
    let seen = null;
    _deps.mintPoToken = async (binding) => {
      seen = binding;
      return 'TOKEN123';
    };
    try {
      assert.equal(await fetchPoToken('VISITOR123'), 'TOKEN123');
      assert.equal(seen, 'VISITOR123');
    } finally {
      _resetState();
    }
  });
  it('returns null when minting throws (best-effort, never fatal)', async () => {
    _deps.mintPoToken = async () => { throw new Error('bg exploded'); };
    try {
      assert.equal(await fetchPoToken('VISITOR123'), null);
    } finally {
      _resetState();
    }
  });
  it('needs no POT_SERVER env (minting is co-located)', async () => {
    const prev = process.env.POT_SERVER;
    delete process.env.POT_SERVER;
    _deps.mintPoToken = async () => 'TOKEN123';
    try {
      assert.equal(await fetchPoToken('VISITOR123'), 'TOKEN123');
    } finally {
      _resetState();
      if (prev !== undefined) process.env.POT_SERVER = prev;
    }
  });
});

describe('CLIENTS', () => {
  it('pins docs-ordered rotations; tokens only on Web-family clients', () => {
    assert.deepEqual(CLIENTS_PLAIN, ['IOS', 'ANDROID', 'TV', 'WEB_EMBEDDED']);
    assert.deepEqual(CLIENTS_TOKENED, ['MWEB', 'WEB_EMBEDDED']);
    for (const c of CLIENTS_TOKENED) assert.ok(['MWEB', 'WEB', 'WEB_EMBEDDED'].includes(c));
    for (const c of CLIENTS_PLAIN) assert.ok(!['MWEB'].includes(c));
  });
});

describe('extractVideo', () => {
  const emptyInfo = (status) => ({
    playability_status: { status, reason: status === 'OK' ? '' : 'denied' },
    streaming_data: { formats: [], adaptive_formats: [] },
    basic_info: {},
  });
  function stubSession(perClient) {
    _deps.sessionFactory = async () => ({
      session: {},
      getBasicInfo: async (id, { client }) => {
        const r = perClient(client);
        if (r instanceof Error) throw r;
        return r;
      },
    });
  }
  it('aggregates per-client outcomes instead of masking them', async () => {
    const prev = process.env.POT_SERVER;
    delete process.env.POT_SERVER;
    _deps.mintPoToken = async () => null; // tokenless-only scenario
    stubSession((client) => {
      if (client === 'IOS') return emptyInfo('LOGIN_REQUIRED');
      if (client === 'ANDROID') return emptyInfo('OK'); // OK but cipher-only
      if (client === 'TV') return emptyInfo('OK'); // OK but cipher-only
      return new Error('Invalid client: WEB_EMBEDDED');
    });
    try {
      await assert.rejects(extractVideo('dQw4w9WgXcQ'), (e) => {
        assert.match(e.message, /\[pot=no\]/);
        assert.match(e.message, /IOS: LOGIN_REQUIRED \(denied\)/);
        assert.match(e.message, /ANDROID: no direct URLs/);
        assert.match(e.message, /TV: no direct URLs/);
        assert.match(e.message, /WEB_EMBEDDED: transport/);
        return true;
      });
    } finally {
      _resetState();
      if (prev !== undefined) process.env.POT_SERVER = prev;
    }
  });
  it('returns the first client with direct URLs', async () => {
    const prev = process.env.POT_SERVER;
    delete process.env.POT_SERVER;
    stubSession(() => ({
      playability_status: { status: 'OK', reason: '' },
      streaming_data: {
        formats: [{ url: 'https://r1/x', mime_type: 'video/mp4', height: 360, has_video: true, has_audio: true }],
        adaptive_formats: [],
      },
      basic_info: { title: 'T' },
    }));
    try {
      const { data, client } = await extractVideo('dQw4w9WgXcQ');
      assert.equal(client, 'IOS');
      assert.equal(data.formats.length, 1);
    } finally {
      _resetState();
      if (prev !== undefined) process.env.POT_SERVER = prev;
    }
  });
  function goodSession(capture) {
    return {
      session: { context: { client: { visitorData: 'VISITOR123' } } },
      getBasicInfo: async (id, opts) => {
        capture(opts);
        return {
          playability_status: { status: 'OK', reason: '' },
          streaming_data: {
            formats: [{ url: 'https://r1/x', mime_type: 'video/mp4', height: 360, has_video: true, has_audio: true }],
            adaptive_formats: [],
          },
          basic_info: {},
        };
      },
    };
  }
  it('tries tokenless first, then tokened: tokened wins', async () => {
    let seenBinding = null;
    const seenOpts = [];
    let calls = 0;
    _deps.mintPoToken = async (binding) => {
      seenBinding = binding;
      return 'VIDTOKEN';
    };
    _deps.sessionFactory = async () => ({
      session: { context: { client: { visitorData: 'VISITOR123' } } },
      getBasicInfo: async (id, opts) => {
        calls += 1;
        seenOpts.push({ ...opts });
        if (calls <= 4) {
          return {
            playability_status: { status: 'OK', reason: '' },
            streaming_data: { formats: [], adaptive_formats: [] },
            basic_info: {},
          };
        }
        return {
          playability_status: { status: 'OK', reason: '' },
          streaming_data: {
            formats: [{ url: 'https://r1/x', mime_type: 'video/mp4', height: 360, has_video: true, has_audio: true }],
            adaptive_formats: [],
          },
          basic_info: {},
        };
      },
    });
    try {
      const { data, client } = await extractVideo('WKfZZvSVAjs');
      assert.equal(data.formats.length, 1);
      assert.equal(client, 'MWEB');
      assert.equal(seenBinding, 'VISITOR123'); // minted against the requesting visitor
      assert.ok(!('po_token' in seenOpts[0])); // tokenless pass first
      assert.equal(seenOpts[4].po_token, 'VIDTOKEN'); // token attached per-request, web-family only
      assert.equal(seenOpts[4].client, 'MWEB');
    } finally {
      _resetState();
    }
  });
  it('skips minting entirely when tokenless succeeds', async () => {
    let minted = false;
    _deps.mintPoToken = async () => { minted = true; return 'X'; };
    _deps.sessionFactory = async () => goodSession(() => {});
    try {
      const { data } = await extractVideo('dQw4w9WgXcQ');
      assert.equal(data.formats.length, 1);
      assert.equal(minted, false);
    } finally {
      _resetState();
    }
  });
  it('falls back to videoId binding when the session has no visitor', async () => {
    let seenBinding = null;
    _deps.mintPoToken = async (binding) => {
      seenBinding = binding;
      return 'VIDTOKEN';
    };
    _deps.sessionFactory = async () => ({
      session: {},
      getBasicInfo: async () => ({
        playability_status: { status: 'OK', reason: '' },
        streaming_data: { formats: [], adaptive_formats: [] },
        basic_info: {},
      }),
    });
    try {
      await assert.rejects(extractVideo('WKfZZvSVAjs'), /\[pot=yes\]/);
      assert.equal(seenBinding, 'WKfZZvSVAjs');
    } finally {
      _resetState();
    }
  });
  it('surfaces the mint failure stage in the final error', async () => {
    // Seed lib state with a real (mocked-transport) mint failure.
    await assert.rejects(
      minterPkg.mintPoToken('x', {
        fetchFn: async () => { throw new Error('net down'); },
        impl: {
          BotGuardClient: { create: async () => ({}) },
          WebPoMinter: { create: async () => ({}) },
        },
      }),
    );
    _deps.mintPoToken = async () => { throw new Error('minter broken'); };
    _deps.sessionFactory = async () => ({
      session: {},
      getBasicInfo: async () => { throw new Error('403 wall'); },
    });
    try {
      await assert.rejects(extractVideo('WKfZZvSVAjs'), (e) => {
        assert.match(e.message, /\[pot=no mint:/);
        return true;
      });
    } finally {
      _resetState();
    }
  });
});

describe('checkAuth', () => {
  it('opens only when the operator set no secret', () => {
    const prev = process.env.YTAPI_SECRET;
    delete process.env.YTAPI_SECRET;
    assert.equal(checkAuth({ headers: {} }), true);
    if (prev !== undefined) process.env.YTAPI_SECRET = prev;
  });
  it('compares bearer tokens', () => {
    const prev = process.env.YTAPI_SECRET;
    process.env.YTAPI_SECRET = 's3cr3t-value-123456789012345678';
    assert.equal(checkAuth({ headers: { authorization: 'Bearer s3cr3t-value-123456789012345678' } }), true);
    assert.equal(checkAuth({ headers: { authorization: 'Bearer wrong' } }), false);
    assert.equal(checkAuth({ headers: {} }), false);
    if (prev !== undefined) process.env.YTAPI_SECRET = prev; else delete process.env.YTAPI_SECRET;
  });
});
