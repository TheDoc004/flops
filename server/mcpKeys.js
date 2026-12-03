/**
 * Per-user MCP connector keys.
 *
 * Each FLOPS account can create its own keys and paste one into an AI app
 * (Claude.ai custom connector header, Claude Code, Cursor). /mcp maps the key to
 * that account, so every user's AI sees and writes only that user's notebook.
 *
 * - A key is `flops_mcp_` + 32 random bytes (hex). The full key is returned once,
 *   at creation; only its SHA-256 is stored.
 * - Revoking sets revoked_at (rows stay for the export and the audit trail).
 * - A deleted account's keys never authenticate, and the account delete revokes them.
 * - last_used_at is written at most once a minute per key.
 */

const crypto = require('crypto');

const KEY_PREFIX = 'flops_mcp_';
const MAX_ACTIVE_KEYS = 10;
const MAX_NAME_LENGTH = 60;
const TOUCH_INTERVAL_MS = 60 * 1000;

function ensureMcpKeysTable(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS mcp_keys (
      id           INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id      INTEGER NOT NULL,
      name         TEXT NOT NULL,
      key_prefix   TEXT NOT NULL,
      key_hash     TEXT NOT NULL UNIQUE,
      created_at   TEXT NOT NULL,
      last_used_at TEXT,
      revoked_at   TEXT,
      FOREIGN KEY (user_id) REFERENCES users(id)
    );
    CREATE INDEX IF NOT EXISTS idx_mcp_keys_user ON mcp_keys(user_id);
  `);
}

function hashKey(key) {
  return crypto.createHash('sha256').update(String(key)).digest('hex');
}

function isMcpKeyShaped(credential) {
  return typeof credential === 'string' && credential.startsWith(KEY_PREFIX);
}

/** Display form: the prefix plus the first 6 secret characters, never the whole key. */
function displayPrefix(key) {
  return key.slice(0, KEY_PREFIX.length + 6);
}

function cleanName(raw) {
  const name = typeof raw === 'string' ? raw.trim().replace(/\s+/g, ' ') : '';
  return name.slice(0, MAX_NAME_LENGTH) || 'My AI';
}

/** Public row shape: no hash, no secret. */
function publicKeyRow(row) {
  return {
    id: row.id,
    name: row.name,
    key_prefix: row.key_prefix,
    created_at: row.created_at,
    last_used_at: row.last_used_at || null,
    revoked_at: row.revoked_at || null,
  };
}

function countActiveKeys(db, userId) {
  return db
    .prepare('SELECT COUNT(*) AS n FROM mcp_keys WHERE user_id = ? AND revoked_at IS NULL')
    .get(userId).n;
}

/**
 * Creates a key for the user. Returns { key, row } — `key` is the only time the
 * full secret exists outside the client — or { error, status }.
 */
function createMcpKey(db, userId, rawName) {
  if (countActiveKeys(db, userId) >= MAX_ACTIVE_KEYS) {
    return {
      status: 409,
      error: `You already have ${MAX_ACTIVE_KEYS} active keys. Revoke one you no longer use first.`,
    };
  }
  const key = KEY_PREFIX + crypto.randomBytes(32).toString('hex');
  const now = new Date().toISOString();
  const r = db
    .prepare(
      `INSERT INTO mcp_keys (user_id, name, key_prefix, key_hash, created_at)
       VALUES (?, ?, ?, ?, ?)`
    )
    .run(userId, cleanName(rawName), displayPrefix(key), hashKey(key), now);
  const row = db.prepare('SELECT * FROM mcp_keys WHERE id = ?').get(r.lastInsertRowid);
  return { key, row: publicKeyRow(row) };
}

function listMcpKeys(db, userId, { includeRevoked = false } = {}) {
  const rows = db
    .prepare(
      `SELECT * FROM mcp_keys
        WHERE user_id = ? ${includeRevoked ? '' : 'AND revoked_at IS NULL'}
        ORDER BY id`
    )
    .all(userId);
  return rows.map(publicKeyRow);
}

/** Revokes one of the user's own keys. False when it isn't theirs or is already revoked. */
function revokeMcpKey(db, userId, keyId) {
  const id = Number(keyId);
  if (!Number.isInteger(id) || id <= 0) return false;
  const r = db
    .prepare(
      `UPDATE mcp_keys SET revoked_at = ?
        WHERE id = ? AND user_id = ? AND revoked_at IS NULL`
    )
    .run(new Date().toISOString(), id, userId);
  return r.changes > 0;
}

/** Revokes every active key of the user (account delete). Returns the revoked ids. */
function revokeAllMcpKeys(db, userId) {
  const ids = db
    .prepare('SELECT id FROM mcp_keys WHERE user_id = ? AND revoked_at IS NULL ORDER BY id')
    .all(userId)
    .map(r => r.id);
  if (ids.length) {
    db.prepare('UPDATE mcp_keys SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL')
      .run(new Date().toISOString(), userId);
  }
  return ids;
}

/**
 * Resolves a presented key to its account: { userId, keyId } for an active key
 * of a live account, else null. Lookup is by hash, so the secret is never compared
 * in the clear.
 */
function resolveMcpKey(db, credential) {
  if (!isMcpKeyShaped(credential)) return null;
  const row = db
    .prepare(
      `SELECT k.id AS key_id, k.user_id, k.last_used_at
         FROM mcp_keys k
         JOIN users u ON u.id = k.user_id
        WHERE k.key_hash = ? AND k.revoked_at IS NULL AND u.deleted_at IS NULL`
    )
    .get(hashKey(credential));
  if (!row) return null;
  return { userId: row.user_id, keyId: row.key_id };
}

/** Records use, at most once per TOUCH_INTERVAL_MS per key. */
function touchMcpKey(db, keyId, now = new Date()) {
  const cutoff = new Date(now.getTime() - TOUCH_INTERVAL_MS).toISOString();
  db.prepare(
    `UPDATE mcp_keys SET last_used_at = ?
      WHERE id = ? AND (last_used_at IS NULL OR last_used_at < ?)`
  ).run(now.toISOString(), keyId, cutoff);
}

module.exports = {
  KEY_PREFIX,
  MAX_ACTIVE_KEYS,
  ensureMcpKeysTable,
  hashKey,
  isMcpKeyShaped,
  createMcpKey,
  listMcpKeys,
  revokeMcpKey,
  revokeAllMcpKeys,
  resolveMcpKey,
  touchMcpKey,
};
