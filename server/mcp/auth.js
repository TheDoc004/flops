/**
 * MCP connector auth. Two kinds of credential, checked in this order:
 *
 * 1. A per-user connector key (`flops_mcp_…`, see ../mcpKeys.js). Any FLOPS
 *    account creates its own in Profile; /mcp serves that account only.
 * 2. The legacy owner token from env, mapped to one FLOPS user:
 *      MCP_API_TOKEN — optional now; when unset only per-user keys work
 *      MCP_USER_ID   — optional; defaults to the first users.id (owner)
 *
 * An app session token is never accepted here.
 *
 * Either header carries the credential:
 *   Authorization: Bearer <credential>
 *   x-api-key: <credential>
 *
 * Prefer x-api-key in Claude's "Request headers" UI — using Authorization there
 * can make Claude incorrectly start an OAuth flow.
 */

const crypto = require('crypto');
const { isMcpKeyShaped, resolveMcpKey, touchMcpKey } = require('../mcpKeys');

const ACCOUNT_DELETED = 'This account was deleted.';
const BAD_CREDENTIAL =
  'Invalid or missing MCP credential. Create a connector key in FLOPS (Profile → Connect your AI) and send it as '
  + 'x-api-key: <key> or Authorization: Bearer <key>.';

function resolveMcpUserId(db) {
  const raw = process.env.MCP_USER_ID;
  if (raw != null && String(raw).trim() !== '') {
    const id = Number(raw);
    if (!Number.isInteger(id) || id <= 0) {
      return { error: 'MCP_USER_ID must be a positive integer' };
    }
    const row = db.prepare('SELECT id, deleted_at FROM users WHERE id = ?').get(id);
    if (!row) return { error: `MCP_USER_ID ${id} not found` };
    if (row.deleted_at) return { error: ACCOUNT_DELETED, status: 401 };
    return { userId: id };
  }
  // A deleted owner is refused rather than skipped: falling through to the next
  // user would hand the owner's MCP token someone else's notebook.
  const owner = db.prepare('SELECT id, deleted_at FROM users ORDER BY id ASC LIMIT 1').get();
  if (!owner) return { error: 'No users in database; sign up in FLOPS first' };
  if (owner.deleted_at) return { error: ACCOUNT_DELETED, status: 401 };
  return { userId: owner.id };
}

function extractBearerToken(req) {
  const h = req.headers?.authorization || req.headers?.Authorization;
  if (!h || typeof h !== 'string') return null;
  const m = /^Bearer\s+(.+)$/i.exec(h.trim());
  return m ? m[1].trim() : null;
}

function extractApiKeyHeader(req) {
  const h = req.headers?.['x-api-key'] || req.headers?.['X-Api-Key'];
  if (!h || typeof h !== 'string') return null;
  return h.trim() || null;
}

function extractMcpCredential(req) {
  return extractBearerToken(req) || extractApiKeyHeader(req);
}

/** Constant-time string equality (via fixed-length digests). */
function safeEqual(a, b) {
  const da = crypto.createHash('sha256').update(String(a)).digest();
  const db = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(da, db);
}

/**
 * Express middleware: resolve the credential to a FLOPS user and attach
 * req.mcpUserId (and req.mcpKeyId for a per-user key).
 */
function createMcpAuthMiddleware(db) {
  return function mcpAuth(req, res, next) {
    const credential = extractMcpCredential(req);

    if (isMcpKeyShaped(credential)) {
      const hit = resolveMcpKey(db, credential);
      if (!hit) return res.status(401).json({ error: BAD_CREDENTIAL });
      try { touchMcpKey(db, hit.keyId); } catch { /* best effort */ }
      req.mcpUserId = hit.userId;
      req.mcpKeyId = hit.keyId;
      return next();
    }

    const expected = process.env.MCP_API_TOKEN;
    const ownerTokenSet = !!(expected && String(expected).trim());
    if (!credential || !ownerTokenSet || !safeEqual(credential, expected)) {
      return res.status(401).json({ error: BAD_CREDENTIAL });
    }
    const resolved = resolveMcpUserId(db);
    if (resolved.error) {
      return res.status(resolved.status || 503).json({ error: resolved.error });
    }
    req.mcpUserId = resolved.userId;
    return next();
  };
}

module.exports = {
  resolveMcpUserId,
  extractBearerToken,
  extractApiKeyHeader,
  extractMcpCredential,
  createMcpAuthMiddleware,
};
