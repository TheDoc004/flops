/**
 * Free allowance for the in-app AI logger (POST /api/ai/macro-estimate).
 *
 * Each account gets AI_LOGGER_FREE_PER_MONTH estimates per calendar month (UTC),
 * default 25. Every call counts, a fix included, since each one is a full AI
 * call. Past the allowance the route answers 429 with code AI_LOGGER_ALLOWANCE,
 * and the app points the user to "Connect your AI" (unlimited, on their plan) or
 * to the non-AI ways to log. This sits under the overall ai_usage cap, which
 * still counts every AI call.
 *
 * Switches (server env):
 * - AI_LOGGER_ALLOWANCE=off turns the allowance off (unlimited, as before).
 * - AI_LOGGER_FREE_PER_MONTH sets the number (a whole number, 0 or more).
 * - AI_LOGGER_UNLIMITED_USER_IDS is a comma list of account ids with no limit.
 *
 * A call is reserved before the AI runs and given back if the AI fails, so
 * concurrent requests can't go past the limit and errors don't use it up.
 */

const DEFAULT_FREE_PER_MONTH = 25;

function ensureAiLoggerUsageTable(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ai_logger_usage (
      user_id INTEGER NOT NULL,
      ym      TEXT NOT NULL,
      count   INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (user_id, ym),
      FOREIGN KEY (user_id) REFERENCES users(id)
    );
  `);
}

function allowanceEnabled(env = process.env) {
  return String(env.AI_LOGGER_ALLOWANCE || '').trim().toLowerCase() !== 'off';
}

function freePerMonth(env = process.env) {
  const raw = env.AI_LOGGER_FREE_PER_MONTH;
  if (raw === undefined || String(raw).trim() === '') return DEFAULT_FREE_PER_MONTH;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : DEFAULT_FREE_PER_MONTH;
}

function isUnlimitedUser(userId, env = process.env) {
  const ids = String(env.AI_LOGGER_UNLIMITED_USER_IDS || '')
    .split(',')
    .map(s => Number(s.trim()))
    .filter(n => Number.isInteger(n) && n > 0);
  return ids.includes(Number(userId));
}

function monthKey(now = new Date()) {
  return now.toISOString().slice(0, 7);
}

/** First day of next month (UTC), as YYYY-MM-DD: when the count starts over. */
function resetsOn(now = new Date()) {
  const d = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1));
  return d.toISOString().slice(0, 10);
}

function usedThisMonth(db, userId, now = new Date()) {
  const row = db
    .prepare('SELECT count FROM ai_logger_usage WHERE user_id = ? AND ym = ?')
    .get(userId, monthKey(now));
  return row?.count || 0;
}

/**
 * The user's allowance as the app shows it. limit/remaining are null when there
 * is no limit (allowance off, or an unlimited account).
 */
function getAllowance(db, userId, { env = process.env, now = new Date() } = {}) {
  const used = usedThisMonth(db, userId, now);
  if (!allowanceEnabled(env) || isUnlimitedUser(userId, env)) {
    return { limited: false, limit: null, used, remaining: null, resets_on: resetsOn(now) };
  }
  const limit = freePerMonth(env);
  return {
    limited: true,
    limit,
    used,
    remaining: Math.max(0, limit - used),
    resets_on: resetsOn(now),
  };
}

/**
 * Reserves one estimate. Returns { ok: true, allowance, release } where release()
 * gives the reservation back, or { ok: false, allowance } when none are left.
 * better-sqlite3 is synchronous, so the check and the increment can't interleave
 * with another request.
 */
function reserveEstimate(db, userId, { env = process.env, now = new Date() } = {}) {
  const before = getAllowance(db, userId, { env, now });
  if (before.limited && before.remaining <= 0) return { ok: false, allowance: before };
  const ym = monthKey(now);
  db.prepare(
    `INSERT INTO ai_logger_usage (user_id, ym, count) VALUES (?, ?, 1)
     ON CONFLICT(user_id, ym) DO UPDATE SET count = count + 1`
  ).run(userId, ym);
  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    db.prepare(
      'UPDATE ai_logger_usage SET count = MAX(0, count - 1) WHERE user_id = ? AND ym = ?'
    ).run(userId, ym);
  };
  return { ok: true, allowance: getAllowance(db, userId, { env, now }), release };
}

/** Export rows: month and count only. */
function exportAiLoggerUsage(db, userId) {
  return db
    .prepare('SELECT ym AS month, count FROM ai_logger_usage WHERE user_id = ? ORDER BY ym')
    .all(userId);
}

/** Account delete: the counters hold nothing but numbers, so they are removed. Returns rows removed. */
function deleteAiLoggerUsage(db, userId) {
  return db.prepare('DELETE FROM ai_logger_usage WHERE user_id = ?').run(userId).changes;
}

module.exports = {
  DEFAULT_FREE_PER_MONTH,
  ensureAiLoggerUsageTable,
  getAllowance,
  reserveEstimate,
  exportAiLoggerUsage,
  deleteAiLoggerUsage,
  resetsOn,
};
