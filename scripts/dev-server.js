// Local dev: `npm run dev` (mirrors toolz-pot's local mode).
// Requires YOUTUBE_COOKIES + YTAPI_SECRET in the environment.
const http = require('node:http');
const handler = require('../api/extract');

const port = Number(process.env.PORT || 4418);
http
  .createServer((req, res) => {
    let path = '/';
    try {
      path = new URL(req.url, 'http://localhost').pathname;
    } catch {
      /* keep default */
    }
    if (path !== '/api/extract') {
      res.statusCode = 404;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ ok: false, error: 'route', detail: 'POST /api/extract' }));
      return;
    }
    handler(req, res).catch((e) => {
      console.error('[ytapi:dev]', (e && e.stack) || e);
      try {
        res.statusCode = 500;
        res.end('{"ok":false,"error":"crash"}');
      } catch {
        /* socket gone */
      }
    });
  })
  .listen(port, () => console.log(`toolz-ytapi dev listening on :${port}`));
