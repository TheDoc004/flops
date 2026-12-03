/**
 * ingredientFiber — where an ingredient's fiber is read from.
 *
 * Fiber can sit in two places on a label_ingredients row: the macro column
 * `fiber_g` and `micros_json.micros.fiber_g`. Both are stored PER STORED
 * SERVING (the same basis as calories/protein/carbs/fat — see labelMicros and
 * ingredientMicros), so no scaling is needed to move a value from one to the
 * other. Many rows have the macro column empty while micros carry fiber (label
 * imports and the micros gap-fill write micros only), which made meals show
 * far less fiber in their macros than in their micros.
 *
 * Rule, used by every server path that computes fiber for a meal:
 *   1. the macro column when it holds a number,
 *   2. else micros_json fiber (already per serving),
 *   3. else null — unknown, never 0.
 *
 * Sums follow "known fiber": a null ingredient adds nothing; when every part
 * is null the total is null (unknown), and when some are known the total is
 * the sum of the known ones (a floor, like meal micros).
 */

/** A stored fiber value -> finite non-negative number, or null. */
function fiberNumber(v) {
  if (v == null || v === '') return null;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/**
 * Fiber from a micros blob (string or parsed), per stored serving, or null.
 * Accepts the stored `{ micros: {...} }` shape and a bare `{ fiber_g }` map.
 */
function fiberFromMicros(micros_json) {
  if (micros_json == null || micros_json === '') return null;
  let p = micros_json;
  if (typeof p === 'string') {
    try {
      p = JSON.parse(p);
    } catch {
      return null;
    }
  }
  if (!p || typeof p !== 'object') return null;
  const src = p.micros && typeof p.micros === 'object' ? p.micros : p;
  return fiberNumber(src.fiber_g);
}

/** One ingredient row's fiber per stored serving: macro column, else micros, else null. */
function ingredientFiberPerServing(ingRow) {
  if (!ingRow) return null;
  const macro = fiberNumber(ingRow.fiber_g);
  if (macro != null) return macro;
  return fiberFromMicros(ingRow.micros_json);
}

/** Sum of the known (non-null) fiber values; null when none is known. */
function sumKnownFiber(values) {
  let total = null;
  for (const v of values || []) {
    const n = fiberNumber(v);
    if (n != null) total = (total || 0) + n;
  }
  return total;
}

/**
 * After an ingredient write: when the macro column is empty and micros carry
 * fiber, copy the micros value into the macro column so the row has one
 * stored answer. Returns the value written, or null when nothing changed.
 */
function fillMacroFiberFromMicros(db, userId, id) {
  const row = db
    .prepare('SELECT fiber_g, micros_json FROM label_ingredients WHERE id = ? AND user_id = ?')
    .get(id, userId);
  if (!row || fiberNumber(row.fiber_g) != null) return null;
  const fiber = fiberFromMicros(row.micros_json);
  if (fiber == null) return null;
  const value = Math.round(fiber * 100) / 100;
  db.prepare('UPDATE label_ingredients SET fiber_g = ? WHERE id = ? AND user_id = ? AND (fiber_g IS NULL OR fiber_g = \'\')')
    .run(value, id, userId);
  return value;
}

module.exports = {
  fiberNumber,
  fiberFromMicros,
  ingredientFiberPerServing,
  sumKnownFiber,
  fillMacroFiberFromMicros,
};
