import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import pkg from '../lib/minter.js';

const {
  mintPoToken, minterStatus, lastMintError, _resetMinter, _internals,
} = pkg;
const { buildMinter } = _internals;

const CHALLENGE_HTML = [
  '<html><head></head><body>',
  '<script>ytcfg.set({"EVENT_ID":"test-event"});</script>',
  '<script>window.ytAtN({"R":{"bgChallenge":{',
  '"program":"BCPROG","globalName":"BGFN",',
  '"interpreterUrl":{"privateDoNotAccessOrElseTrustedResourceUrlWrappedValue":"//x.test/base.js"}',
  '}}})</script>',
  '</body></html>',
].join('\n');

function mockFetch(routes) {
  const calls = [];
  const fn = async (url, opts) => {
    calls.push({ url: String(url), opts: opts || {} });
    for (const [match, body, isJson] of routes) {
      const hit = typeof match === 'function' ? match(String(url)) : String(url).includes(match);
      if (hit) {
        return {
          ok: true,
          text: async () => (isJson ? JSON.stringify(body) : body),
          json: async () => (typeof body === 'string' ? JSON.parse(body) : body),
        };
      }
    }
    throw new Error(`unexpected fetch: ${url}`);
  };
  fn.calls = calls;
  return fn;
}

const fakeImpl = () => ({
  BotGuardClient: {
    create: async () => ({ snapshot: async () => 'BGRESPONSE' }),
  },
  WebPoMinter: {
    create: async () => ({ mintAsWebsafeString: async (b) => `POT:${b}` }),
  },
});

const routes = () => [
  [(u) => u === 'https://www.youtube.com', CHALLENGE_HTML, false],
  ['x.test/base.js', 'void 0', false],
  ['GenerateIT', ['INTEGRITY-TOKEN', 3600, 60, 'FALLBACK'], true],
];

beforeEach(() => _resetMinter());

describe('minter (homepage challenge path)', () => {
  it('builds from the homepage pair and mints bound tokens', async () => {
    const fetchFn = mockFetch(routes());
    const token = await mintPoToken('VISITOR123', { fetchFn, impl: fakeImpl() });
    assert.equal(token, 'POT:VISITOR123');
    assert.equal(minterStatus(), 'warm');
  });
  it('reuses the cached minter without refetching', async () => {
    const fetchFn = mockFetch(routes());
    await mintPoToken('VISITOR123', { fetchFn, impl: fakeImpl() });
    const before = fetchFn.calls.length;
    assert.ok(before > 0);
    await mintPoToken('OTHERVISITOR', { fetchFn, impl: fakeImpl() });
    assert.equal(fetchFn.calls.length, before);
    assert.equal(minterStatus(), 'warm');
  });
});

describe('minter (att/get fallback)', () => {
  it('falls back when the homepage carries no challenge', async () => {
    const fetchFn = mockFetch([
      [(u) => u === 'https://www.youtube.com', '<html><body>no challenge here</body></html>', false],
      ['att/get', { bgChallenge: { program: 'P', globalName: 'G', interpreterUrl: { privateDoNotAccessOrElseTrustedResourceUrlWrappedValue: '//x.test/base.js' } } }, true],
      ['x.test/base.js', 'void 0', false],
      ['GenerateIT', ['INTEGRITY-TOKEN', 3600, 60, 'FALLBACK'], true],
    ]);
    const token = await mintPoToken('VISITOR123', { fetchFn, impl: fakeImpl() });
    assert.equal(token, 'POT:VISITOR123');
  });
  it('sends att/get as plain JSON (protobuf content-type 400s)', async () => {
    const fetchFn = mockFetch([
      [(u) => u === 'https://www.youtube.com', '<html><body>no challenge here</body></html>', false],
      ['att/get', { bgChallenge: { program: 'P', globalName: 'G', interpreterUrl: { privateDoNotAccessOrElseTrustedResourceUrlWrappedValue: '//x.test/base.js' } } }, true],
      ['x.test/base.js', 'void 0', false],
      ['GenerateIT', ['INTEGRITY-TOKEN', 3600, 60, 'FALLBACK'], true],
    ]);
    await mintPoToken('VISITOR123', { fetchFn, impl: fakeImpl() });
    const attCall = fetchFn.calls.find((c) => c.url.includes('att/get'));
    assert.ok(attCall, 'att/get was called');
    const cts = Object.entries(attCall.opts.headers || {})
      .filter(([k]) => k.toLowerCase() === 'content-type')
      .map(([, v]) => v);
    assert.deepEqual(cts, ['application/json']);
  });
});

describe('minter (failures)', () => {
  it('records DOM setup failure with its message', async () => {
    await assert.rejects(
      mintPoToken('x', { domSetup: () => { throw new Error("Cannot find module 'jsdom'"); } }),
      /Cannot find module/,
    );
    assert.match(lastMintError(), /Cannot find module 'jsdom'/);
  });
  it('names the stage when the integrity handshake is empty', async () => {
    const fetchFn = mockFetch([
      [(u) => u === 'https://www.youtube.com', CHALLENGE_HTML, false],
      ['x.test/base.js', 'void 0', false],
      ['GenerateIT', ['', 0, 0, ''], true],
    ]);
    await assert.rejects(
      buildMinter(fetchFn, fakeImpl()),
      /empty integrity token/,
    );
    assert.equal(minterStatus(), 'cold');
  });
  it('requires a binding string', async () => {
    await assert.rejects(mintPoToken('', {}), /binding/);
    await assert.rejects(mintPoToken(null, {}), /binding/);
  });
});
