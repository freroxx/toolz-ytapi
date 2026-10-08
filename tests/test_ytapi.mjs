import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import handler from '../api/extract.js';
import minterPkg from '../lib/minter.js';

const {
  CANDIDATES, decipherFormats, videoIdOf, cookiesToHeader, formatRow, mapInfo, playabilityError, checkAuth,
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
  it('drops SABR, DRM and url-less rows; flags dubbed audio as non-original', () => {
    assert.equal(formatRow({ url: 'https://r1/v?sabr=1&x=1', mime_type: 'video/mp4' }), null);
    assert.equal(formatRow({ url: 'https://r1/v', mime_type: 'video/mp4', drm_families: ['WIDEVINE'] }), null);
    const dub = formatRow({ url: 'https://r1/a', itag: 251, mime_type: 'audio/webm', has_audio: true, has_video: false, is_dubbed: true });
    assert.equal(dub.is_original, false);
    assert.equal(formatRow({ url: 'https://r1/a', itag: 140, mime_type: 'audio/mp4', has_audio: true, has_video: false }).is_original, true);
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

describe('CANDIDATES', () => {
  it('orders token-free clients first; iOS/Android are absent (platform tokens, no cookies)', () => {
    assert.deepEqual(CANDIDATES.map((c) => c.id), [
      'ANDROID_VR', 'ANDROID_VR+cookies', 'TV', 'WEB_EMBEDDED',
      'ANDROID_VR+pot(video)', 'TV+pot(video)', 'MWEB+pot(video)', 'MWEB+pot(visitor)',
    ]);
    for (const c of CANDIDATES) assert.ok(!['IOS', 'ANDROID'].includes(c.client));
  });
  it('every token variant comes after every token-free client (no minting unless needed)', () => {
    const firstTokened = CANDIDATES.findIndex((c) => c.token);
    assert.ok(CANDIDATES.slice(0, firstTokened).every((c) => !c.token));
    assert.ok(CANDIDATES.slice(firstTokened).every((c) => c.token));
  });
  it('ANDROID_VR never receives cookies in its anonymous/token runs and skips the player download', () => {
    for (const c of CANDIDATES.filter((x) => x.client === 'ANDROID_VR' && x.id !== 'ANDROID_VR+cookies')) {
      assert.equal(c.cookies, 'never');
      assert.equal(c.player, false);
    }
  });
});

describe('cookieHealth', () => {
  const { cookieHealth } = handler._internals;
  it('reports names-derived health and never values', () => {
    const jar = ['.youtube.com\tTRUE\t/\tTRUE\t1999999999\t__Secure-3PSID\tVERYSECRET',
      '.youtube.com\tTRUE\t/\tTRUE\t1999999999\tLOGIN_INFO\tx',
      '.youtube.com\tTRUE\t/\tTRUE\t1999999999\t__Secure-3PSIDTS\ty'].join('\n');
    const h = cookieHealth(jar);
    assert.deepEqual(h, { count: 3, signedIn: true, loginInfo: true, psidts: true });
    assert.ok(!JSON.stringify(h).includes('VERYSECRET'));
  });
  it('flags a jar that is not a signed-in session, and an empty one', () => {
    assert.equal(cookieHealth('.youtube.com\tTRUE\t/\tTRUE\t1999999999\tPREF\tf6=40000000').signedIn, false);
    assert.deepEqual(cookieHealth(''), { count: 0, signedIn: false, loginInfo: false, psidts: false });
  });
});

describe('proxy', () => {
  it('routes global fetch through YT_PROXY and goes direct again when unset', async () => {
    const http = await import('node:http');
    const seen = [];
    const target = http.createServer((q, r) => r.end('ok'));
    await new Promise((r) => target.listen(0, '127.0.0.1', r));
    const proxy = http.createServer((q, r) => {
      seen.push(q.url);
      const u = new URL(q.url);
      const up = http.request({ host: u.hostname, port: u.port, path: u.pathname, method: q.method, headers: q.headers },
        (res) => { r.writeHead(res.statusCode, res.headers); res.pipe(r); });
      q.pipe(up);
    });
    await new Promise((r) => proxy.listen(0, '127.0.0.1', r));
    const prev = process.env.YT_PROXY;
    const t = `http://127.0.0.1:${target.address().port}/x`;
    try {
      process.env.YT_PROXY = `http://127.0.0.1:${proxy.address().port}`;
      assert.equal(handler._internals.applyProxy(), true);
      assert.equal(await (await fetch(t)).text(), 'ok');
      assert.deepEqual(seen, [t]);
      delete process.env.YT_PROXY;
      assert.equal(handler._internals.applyProxy(), false);
      seen.length = 0;
      await (await fetch(t)).text();
      assert.deepEqual(seen, [], 'direct again');
    } finally {
      if (prev === undefined) delete process.env.YT_PROXY; else process.env.YT_PROXY = prev;
      handler._internals.applyProxy();
      target.close(); proxy.close();
    }
  });
});

describe('extractVideo', () => {
  const okInfo = (rows = [{ url: 'https://r1/x', itag: 18, mime_type: 'video/mp4', height: 360, has_video: true, has_audio: true, content_length: 10 }]) => ({
    playability_status: { status: 'OK', reason: '' },
    streaming_data: { formats: rows, adaptive_formats: [] },
    basic_info: { title: 'T' },
  });
  const status = (s, reason = 'denied') => ({
    playability_status: { status: s, reason },
    streaming_data: { formats: [], adaptive_formats: [] },
    basic_info: {},
  });
  /** perClient(client, opts, sessionFlavor) -> info | Error */
  function stubSession(perClient, { visitorData = 'VISITOR123', flavors = [] } = {}) {
    _deps.sessionFactory = async (cookieHeader, flavor) => {
      flavors.push({ ...flavor, hasCookieHeader: Boolean(cookieHeader) });
      return {
        session: { context: { client: { visitorData } } },
        getBasicInfo: async (id, opts) => {
          const r = perClient(opts.client, opts, flavor);
          if (r instanceof Error) throw r;
          return r;
        },
      };
    };
  }
  function reset() {
    _resetState();
    delete process.env.YOUTUBE_COOKIES;
    _deps.probe = async () => 206;
  }
  const COOKIES = '.youtube.com\tTRUE\t/\tTRUE\t1999999999\tSID\tabc';

  it('returns the first verified client and never mints when a token-free client works', async () => {
    reset();
    let minted = 0;
    _deps.mintPoToken = async () => { minted++; return 'T'; };
    stubSession(() => okInfo());
    try {
      const { data, client } = await extractVideo('dQw4w9WgXcQ');
      assert.equal(client, 'ANDROID_VR');
      assert.equal(data.formats.length, 1);
      assert.equal(minted, 0);
    } finally { reset(); }
  });

  it('anonymous ANDROID_VR uses a cookie-less, player-less session even when cookies are configured', async () => {
    reset();
    process.env.YOUTUBE_COOKIES = COOKIES;
    const flavors = [];
    stubSession((client) => (client === 'ANDROID_VR' ? okInfo() : status('LOGIN_REQUIRED')), { flavors });
    try {
      await extractVideo('dQw4w9WgXcQ');
      assert.deepEqual(flavors[0], { cookies: false, player: false, hasCookieHeader: false });
    } finally { reset(); }
  });

  it('a candidate whose URLs googlevideo refuses is rejected, not returned', async () => {
    reset();
    stubSession((client) => okInfo([{ url: `https://r1/${client}`, itag: 18, mime_type: 'video/mp4', height: 360, has_video: true, has_audio: true, content_length: 5 }]));
    _deps.probe = async (url) => (url.endsWith('ANDROID_VR') ? 403 : 206);
    try {
      const { client } = await extractVideo('dQw4w9WgXcQ');
      assert.equal(client, 'TV');
    } finally { reset(); }
  });

  it('aggregates every candidate outcome into one decisive error', async () => {
    reset();
    _deps.mintPoToken = async () => null;
    stubSession((client) => {
      if (client === 'ANDROID_VR') return status('LOGIN_REQUIRED');
      if (client === 'TV') return okInfo([]); // OK but nothing usable
      if (client === 'WEB_EMBEDDED') return new Error('Invalid client');
      return okInfo();
    });
    try {
      await assert.rejects(extractVideo('dQw4w9WgXcQ'), (e) => {
        assert.equal(e.code, 'failed');
        assert.match(e.message, /ANDROID_VR: LOGIN_REQUIRED \(denied\)/);
        assert.match(e.message, /TV: no direct URLs/);
        assert.match(e.message, /WEB_EMBEDDED: transport/);
        assert.match(e.message, /MWEB\+pot\(video\): no pot/);
        return true;
      });
    } finally { reset(); }
  });

  it('every client UNPLAYABLE is a verdict (private/removed), not a transient failure', async () => {
    reset();
    stubSession(() => status('UNPLAYABLE', 'This video is private'));
    try {
      await assert.rejects(extractVideo('dQw4w9WgXcQ'), (e) => e.code === 'private');
    } finally { reset(); }
  });

  it('mixed LOGIN_REQUIRED + UNPLAYABLE stays a transient failure', async () => {
    reset();
    _deps.mintPoToken = async () => null;
    stubSession((client) => (client === 'ANDROID_VR' ? status('UNPLAYABLE', 'Video unavailable') : status('LOGIN_REQUIRED')));
    try {
      await assert.rejects(extractVideo('dQw4w9WgXcQ'), (e) => e.code === 'failed');
    } finally { reset(); }
  });

  it('tokened pass: player token is video-bound, URL pot is applied to every row, probe confirms', async () => {
    reset();
    const seen = [];
    _deps.mintPoToken = async (binding) => `TOK[${binding}]`;
    stubSession((client, opts) => {
      if (client !== 'MWEB') return status('LOGIN_REQUIRED');
      seen.push(opts.po_token);
      return okInfo([
        { url: 'https://r1/v?x=1', itag: 137, mime_type: 'video/mp4', height: 1080, has_video: true, has_audio: false, content_length: 9 },
        { url: 'https://r1/a?x=1', itag: 140, mime_type: 'audio/mp4', has_video: false, has_audio: true, content_length: 3 },
      ]);
    });
    _deps.probe = async (url) => (url.includes('pot=TOK%5BdQw4w9WgXcQ%5D') ? 206 : 403);
    try {
      const { data, client } = await extractVideo('dQw4w9WgXcQ');
      assert.equal(client, 'MWEB+pot(video)');
      assert.deepEqual(seen, ['TOK[dQw4w9WgXcQ]']);
      assert.ok(data.formats.every((f) => new URL(f.url).searchParams.get('pot') === 'TOK[dQw4w9WgXcQ]'));
    } finally { reset(); }
  });

  it('falls through to the visitor-bound token when the video-bound one is refused', async () => {
    reset();
    _deps.mintPoToken = async (binding) => `TOK[${binding}]`;
    stubSession((client) => (client === 'MWEB' ? okInfo() : status('LOGIN_REQUIRED')), { visitorData: 'VIS99' });
    _deps.probe = async (url) => (url.includes('pot=TOK%5BVIS99%5D') ? 206 : 403);
    try {
      const { client } = await extractVideo('dQw4w9WgXcQ');
      assert.equal(client, 'MWEB+pot(visitor)');
    } finally { reset(); }
  });

  it('surfaces the mint failure stage in the final error', async () => {
    reset();
    _deps.mintPoToken = async () => { throw new Error('BG client failed: boom'); };
    stubSession(() => status('LOGIN_REQUIRED'));
    try {
      await assert.rejects(extractVideo('dQw4w9WgXcQ'), (e) => /no pot/.test(e.message) && e.code === 'failed');
    } finally { reset(); }
  });

  it('a player PO token lifts the bot wall for ANDROID_VR: token sent on the player request and as pot on URLs', async () => {
    reset();
    const seen = [];
    _deps.mintPoToken = async (binding) => `TOK[${binding}]`;
    stubSession((client, opts) => {
      seen.push([client, opts.po_token || null]);
      if (client === 'ANDROID_VR' && !opts.po_token) return status('LOGIN_REQUIRED', "Sign in to confirm you're not a bot");
      return client === 'ANDROID_VR' ? okInfo() : status('LOGIN_REQUIRED', "Sign in to confirm you're not a bot");
    });
    try {
      const { data, client } = await extractVideo('dQw4w9WgXcQ');
      assert.equal(client, 'ANDROID_VR+pot(video)');
      assert.deepEqual(seen.at(-1), ['ANDROID_VR', 'TOK[dQw4w9WgXcQ]']);
      assert.ok(data.formats.every((f) => new URL(f.url).searchParams.get('pot') === 'TOK[dQw4w9WgXcQ]'));
    } finally { reset(); }
  });

  it('mints the video token once for the whole run, however many candidates use it', async () => {
    reset();
    const minted = [];
    _deps.mintPoToken = async (binding) => { minted.push(binding); return `T${minted.length}`; };
    stubSession(() => status('LOGIN_REQUIRED'), { visitorData: 'VIS' });
    try {
      await assert.rejects(extractVideo('dQw4w9WgXcQ'));
      assert.deepEqual(minted, ['dQw4w9WgXcQ', 'VIS']);
    } finally { reset(); }
  });

  it('renders the bot wall compactly and the whole chain survives in the error', async () => {
    reset();
    _deps.mintPoToken = async () => null;
    stubSession(() => status('LOGIN_REQUIRED', "Sign in to confirm you're not a bot"));
    process.env.YOUTUBE_COOKIES = COOKIES;
    try {
      await assert.rejects(extractVideo('dQw4w9WgXcQ'), (e) => {
        assert.match(e.message, /ANDROID_VR: LOGIN_REQUIRED \(bot wall\)/);
        assert.match(e.message, /ANDROID_VR\+cookies: LOGIN_REQUIRED \(bot wall\)/);
        assert.doesNotMatch(e.message, /confirm you're not a bot/);
        for (const id of CANDIDATES.map((c) => c.id)) assert.ok(e.message.includes(id), `${id} missing`);
        assert.ok(e.message.length < 900, `message is ${e.message.length} chars`);
        return true;
      });
    } finally { reset(); }
  });

  it('stops trying candidates once the deadline passes', async () => {
    reset();
    let t = 0;
    _deps.now = () => (t += 20000);
    stubSession(() => status('LOGIN_REQUIRED'));
    try {
      await assert.rejects(extractVideo('dQw4w9WgXcQ'), (e) => /deadline reached/.test(e.message));
    } finally { reset(); }
  });
});

describe('decipherFormats', () => {
  const player = {};
  it('solves n on rows that already have a direct url (the old code skipped these)', async () => {
    const f = { url: 'https://r1/v?n=abc&x=1', decipher: async () => 'https://r1/v?n=SOLVED&x=1' };
    await decipherFormats({ streaming_data: { formats: [f] } }, { player });
    assert.equal(f.url, 'https://r1/v?n=SOLVED&x=1');
  });
  it('deciphers cipher-only rows', async () => {
    const f = { url: undefined, signature_cipher: 's=1', decipher: async () => 'https://r1/ok' };
    await decipherFormats({ streaming_data: { adaptive_formats: [f] } }, { player });
    assert.equal(f.url, 'https://r1/ok');
  });
  it('drops a row that needs solving but cannot be solved (throttled URL is worse than none)', async () => {
    const bad = { url: 'https://r1/v?n=abc', decipher: async () => { throw new Error('nsig'); } };
    const noPlayer = { url: 'https://r1/w?n=abc', decipher: async () => 'x' };
    await decipherFormats({ streaming_data: { formats: [bad] } }, { player });
    assert.equal(bad.url, undefined);
    await decipherFormats({ streaming_data: { formats: [noPlayer] } }, {});
    assert.equal(noPlayer.url, undefined);
  });
  it('leaves plain direct URLs (no n, no cipher) untouched and never calls decipher', async () => {
    let called = false;
    const f = { url: 'https://r1/v?x=1', decipher: async () => { called = true; return 'y'; } };
    await decipherFormats({ streaming_data: { formats: [f] } }, { player });
    assert.equal(f.url, 'https://r1/v?x=1');
    assert.equal(called, false);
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
