/**
 * aiUsage — the monthly AI cap (ai_usage) for calls that don't go through the
 * aiGuard middleware: background completions and AI work a read route does on
 * the side. They count against the user whose action triggered them, and when
 * that user is over the cap the call is skipped quietly instead of failing the
 * request that triggered it.
 */

const { checkAiQuota, bumpAiUsage } = require('./authService');

function hasAiQuota(db, userId) {
  try {
    checkAiQuota(db, userId);
    return true;
  } catch {
    return false;
  }
}

function recordAiUsage(db, userId) {
  try {
    bumpAiUsage(db, userId);
  } catch { /* counting must never break the caller */ }
}

/**
 * Wrap an estimator so each call is metered for `userId`: over the cap it
 * resolves null without calling the provider (and sets `.skipped`), and a call
 * that returns a result is counted.
 */
function meteredEstimator(db, userId, estimate) {
  const metered = async (...args) => {
    if (!hasAiQuota(db, userId)) {
      metered.skipped = true;
      return null;
    }
    const result = await estimate(...args);
    if (result) recordAiUsage(db, userId);
    return result;
  };
  metered.skipped = false;
  return metered;
}

module.exports = { hasAiQuota, recordAiUsage, meteredEstimator };
