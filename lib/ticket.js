/**
 * lib/ticket.js — short-lived signed download tickets.
 *
 * WHY: googlevideo URLs are bound to the egress IP that extracted them. The
 * only process that can legitimately download a stream is the one that
 * extracted it, so the Python API never touches YouTube bytes. It hands the
 * client a ticket instead; this service verifies it, re-extracts inside the
 * download invocation (same IP by construction) and streams.
 *
 * Wire format (identical on the Python side, see api/index.py):
 *   base64url(JSON payload) + "." + base64url(HMAC-SHA256(secret, firstPart))
 * Payload: { v: videoId, f: formatId, n: filename, h: heightHint, e: expiresAtEpochSeconds }
 */
const crypto = require('node:crypto');

function sign(secret, body) {
  return crypto.createHmac('sha256', secret).update(body).digest('base64url');
}

function signTicket(secret, payload) {
  if (!secret) throw new Error('ticket secret required');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  return `${body}.${sign(secret, body)}`;
}

/** Returns the payload, or null for anything forged, malformed or expired. */
function verifyTicket(secret, ticket, nowSeconds = Date.now() / 1000) {
  if (!secret || typeof ticket !== 'string') return null;
  const dot = ticket.indexOf('.');
  if (dot < 1 || dot === ticket.length - 1) return null;
  const body = ticket.slice(0, dot);
  const given = Buffer.from(ticket.slice(dot + 1));
  const expected = Buffer.from(sign(secret, body));
  if (given.length !== expected.length || !crypto.timingSafeEqual(given, expected)) return null;
  let payload;
  try {
    payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
  if (!payload || typeof payload !== 'object') return null;
  if (typeof payload.e !== 'number' || payload.e <= nowSeconds) return null;
  if (typeof payload.v !== 'string' || !/^[a-zA-Z0-9_-]{11}$/.test(payload.v)) return null;
  if (typeof payload.f !== 'string' || !/^\d+(\+\d+)?$/.test(payload.f)) return null;
  return payload;
}

module.exports = { signTicket, verifyTicket };
