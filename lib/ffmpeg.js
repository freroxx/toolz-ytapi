/**
 * lib/ffmpeg.js — find a usable ffmpeg binary, or report honestly that there
 * is none (callers then simply don't offer muxed qualities).
 *
 * Order: FFMPEG_PATH env → the optional `ffmpeg-static` package. Lambda
 * bundles can lose the executable bit; when the file isn't executable it is
 * copied to /tmp (writable) and chmod'ed there.
 */
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

let cached;

function executable(p) {
  try {
    fs.accessSync(p, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function candidatePath() {
  const fromEnv = (process.env.FFMPEG_PATH || '').trim();
  if (fromEnv) return fromEnv;
  try {
    // Kept external to the esbuild bundle (see package.json build script).
    return require('ffmpeg-static') || null;
  } catch {
    return null;
  }
}

function resolveFfmpeg({ fresh = false } = {}) {
  if (cached !== undefined && !fresh) return cached;
  let p = candidatePath();
  if (!p || !fs.existsSync(p)) {
    cached = null;
    return cached;
  }
  if (!executable(p)) {
    try {
      fs.chmodSync(p, 0o755);
    } catch {
      /* read-only deploy dir: fall through to the /tmp copy */
    }
  }
  if (!executable(p)) {
    try {
      const dest = path.join(os.tmpdir(), 'toolz-ffmpeg');
      if (!fs.existsSync(dest)) fs.copyFileSync(p, dest);
      fs.chmodSync(dest, 0o755);
      p = dest;
    } catch {
      cached = null;
      return cached;
    }
  }
  cached = executable(p) ? p : null;
  return cached;
}

function _resetFfmpeg() {
  cached = undefined;
}

module.exports = { resolveFfmpeg, _resetFfmpeg };
