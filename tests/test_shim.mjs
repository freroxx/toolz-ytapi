import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import pkg from '../lib/jsdom-shim.js';

const { installJsdomShim, resolveJSDOM, shouldIntercept } = pkg;

describe('shouldIntercept', () => {
  it('matches the stylesheet under any prefix, nothing else', () => {
    assert.equal(shouldIntercept('/browser/default-stylesheet.css'), true);
    assert.equal(
      shouldIntercept('/var/task/node_modules/jsdom/lib/jsdom/browser/default-stylesheet.css'),
      true,
    );
    assert.equal(shouldIntercept('/browser/other.css'), false);
    assert.equal(shouldIntercept(null), false);
    assert.equal(shouldIntercept(42), false);
  });
});

describe('installJsdomShim', () => {
  function fakeFs(files) {
    return {
      reads: [],
      readFileSync(p, ...rest) {
        this.reads.push(p);
        if (p in files) return files[p];
        throw new Error(`ENOENT: no such file or directory, open '${p}'`);
      },
    };
  }
  it('serves vendored bytes for the stylesheet, passes everything else through', () => {
    const fsMod = fakeFs({ '/real/other.txt': Buffer.from('hello') });
    let vendorReads = 0;
    const uninstall = installJsdomShim({
      fsMod,
      readCss: () => { vendorReads += 1; return Buffer.from('CSS-BYTES'); },
    });
    try {
      assert.equal(
        fsMod.readFileSync('/browser/default-stylesheet.css').toString(),
        'CSS-BYTES',
      );
      assert.equal(fsMod.readFileSync('/real/other.txt').toString(), 'hello');
      fsMod.readFileSync('/browser/default-stylesheet.css'); // cached: no second vendor read
      assert.equal(vendorReads, 1);
    } finally {
      uninstall();
    }
  });
  it('uninstall restores the original reader', () => {
    const fsMod = fakeFs({});
    const uninstall = installJsdomShim({ fsMod, readCss: () => Buffer.from('x') });
    uninstall();
    assert.throws(() => fsMod.readFileSync('/browser/default-stylesheet.css'), /ENOENT/);
  });
  it('requires a real fs module', () => {
    assert.throws(() => installJsdomShim({ fsMod: {}, readCss: () => Buffer.alloc(0) }), /readFileSync/);
  });
});

describe('resolveJSDOM', () => {
  it('handles every module shape, names the failure otherwise', () => {
    function Ctor() {}
    assert.equal(resolveJSDOM({ JSDOM: Ctor }), Ctor);
    assert.equal(resolveJSDOM({ default: { JSDOM: Ctor } }), Ctor);
    assert.equal(resolveJSDOM({ default: Ctor }), Ctor);
    assert.throws(() => resolveJSDOM({}), /not a constructor/);
    assert.throws(() => resolveJSDOM(null), /not a constructor/);
  });
});
