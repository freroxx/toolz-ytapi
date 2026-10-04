/**
 * lib/jsdom-shim.js — make bundled jsdom resolve its assets on serverless.
 *
 * Problem (mirrors toolz-pot): once bundled, jsdom resolves its default
 * stylesheet to `/browser/default-stylesheet.css`, which doesn't exist on
 * Lambda. Fix (same as toolz-pot): intercept `fs.readFileSync` and serve a
 * vendored copy from memory. The vendor file lives at
 * `api/_vendor/default-stylesheet.css` next to the deployed bundle
 * (see package.json build script + vercel.json includeFiles).
 *
 * Pure functions with injected fs/path/dirname so the intercept logic is
 * unit-testable without touching the real filesystem.
 */

function shouldIntercept(filePath) {
  return typeof filePath === 'string' && filePath.endsWith('default-stylesheet.css');
}

/**
 * Install the intercept. `readCss` loads the vendored bytes (lazy: only
 * when jsdom actually asks). Returns an uninstall function.
 */
function installJsdomShim({ fsMod, readCss }) {
  if (!fsMod || typeof fsMod.readFileSync !== 'function') {
    throw new Error('jsdom shim needs fs.readFileSync');
  }
  let cached = null;
  const original = fsMod.readFileSync.bind(fsMod);
  const css = () => {
    if (!cached) cached = readCss();
    return cached;
  };
  fsMod.readFileSync = function patched(p, ...rest) {
    if (shouldIntercept(p)) return css();
    return original(p, ...rest);
  };
  return () => {
    fsMod.readFileSync = original;
  };
}

/**
 * Resolve the JSDOM constructor across module shapes: plain CJS
 * (`{ JSDOM }`), esbuild-bundled interop (`{ default: { JSDOM } }` or
 * `{ default: JSDOM }`). Throws a named error instead of the cryptic
 * "JSDOM is not a constructor" downstream.
 */
function resolveJSDOM(loaded) {
  const JSDOM =
    (loaded && loaded.JSDOM) ||
    (loaded && loaded.default && loaded.default.JSDOM) ||
    (loaded && loaded.default);
  if (typeof JSDOM !== 'function') throw new Error('jsdom export shape unsupported (JSDOM is not a constructor)');
  return JSDOM;
}

module.exports = { installJsdomShim, resolveJSDOM, shouldIntercept };
