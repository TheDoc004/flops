/**
 * Log entry writes — the one place a log_entries row is inserted, edited,
 * soft-deleted or restored. routes/log.js (the app) and mcp/writes.js (Claude)
 * both call this, so a meal behaves the same whichever side wrote it.
 *
 * Every write keeps two pools honest inside the same transaction:
 *  - Limited-use templates (meal prep "uses left", recipes.remaining_uses):
 *    an entry against a limited recipe takes max(1, ceil(servings)) uses;
 *    deleting it hands them back (capped at max_uses, un-archiving an
 *    exhausted template); restoring it takes them again.
 *  - Prepped batches (prepped_batches.remaining_weight_g): ingredients_json
 *    holds ONE serving's rows, so an entry uses each batch row's grams ×
 *    servings, exactly — 0.5 servings uses half. Insert charges it, delete
 *    refunds it, restore re-charges it, and an edit refunds the old usage and
 *    charges the new, so log → delete → restore → delete ends where it began.
 *
 * better-sqlite3 is synchronous; each function runs in db.transaction, which
 * nests (as a savepoint) inside a caller's transaction.
 */
const { applyBatchDelta, usageFromIngredientsJson } = require('./preppedBatchLib');

/** Columns a caller may set. Anything else in `fields` / `patch` is ignored. */
const ENTRY_COLUMNS = [
  'recipe_id',
  'date',
  'time_min',
  'servings',
  'notes',
  'recipe_name',
  'serving_size',
  'recipe_calories',
  'recipe_protein_g',
  'recipe_carbs_g',
  'recipe_fat_g',
  'recipe_fiber_g',
  'recipe_is_quick_food',
  'slot_selections_json',
  'ingredients_json',
  'micros_json',
  'source',
  'weight_basis',
  'nutrition_source',
];
const ENTRY_COLUMN_SET = new Set(ENTRY_COLUMNS);

function r2(n) {
  return Math.round(Number(n) * 100) / 100;
}

function pickColumns(obj) {
  return Object.keys(obj || {}).filter(k => ENTRY_COLUMN_SET.has(k) && obj[k] !== undefined);
}

// ── Limited-use templates ───────────────────────────────────────────────────

/** Uses one entry takes from a limited template: any part of a serving is one. */
function usesForServings(servings) {
  return Math.max(1, Math.ceil(Number(servings) || 1));
}

function isLimitedRecipe(recipe) {
  return !!recipe && recipe.recipe_kind === 'limited' && recipe.remaining_uses != null;
}

/**
 * Take `count` uses from a limited template, archiving it at zero. A recipe
 * that isn't limited is left alone. Throws code LIMIT_USES when too few remain.
 */
function takeUses(db, userId, recipeId, count) {
  const r = db
    .prepare(
      `UPDATE recipes
          SET remaining_uses = remaining_uses - ?,
              is_archived = CASE WHEN remaining_uses - ? <= 0 THEN 1 ELSE is_archived END
        WHERE id = ? AND user_id = ? AND recipe_kind = 'limited' AND remaining_uses IS NOT NULL
          AND remaining_uses >= ?`
    )
    .run(count, count, recipeId, userId, count);
  if (r.changes > 0) return;
  const row = db
    .prepare('SELECT recipe_kind, remaining_uses FROM recipes WHERE id = ? AND user_id = ?')
    .get(recipeId, userId);
  if (isLimitedRecipe(row)) {
    throw Object.assign(
      new Error(`Meal prep recipe #${recipeId} has ${row.remaining_uses} use(s) left; ${count} needed.`),
      { code: 'LIMIT_USES' }
    );
  }
}

/**
 * Hand `count` uses back to a limited template, capped at max_uses. Un-archive
 * only when it was exhausted (remaining 0) so a manually archived template
 * stays archived. SET expressions read the pre-update values.
 */
function giveUses(db, userId, recipeId, count) {
  db.prepare(
    `UPDATE recipes
        SET remaining_uses = CASE
              WHEN max_uses IS NOT NULL THEN MIN(max_uses, remaining_uses + ?)
              ELSE remaining_uses + ?
            END,
            is_archived = CASE WHEN remaining_uses <= 0 THEN 0 ELSE is_archived END
      WHERE id = ? AND user_id = ? AND recipe_kind = 'limited' AND remaining_uses IS NOT NULL`
  ).run(count, count, recipeId, userId);
}

// ── Prepped batches ─────────────────────────────────────────────────────────

/**
 * Grams each prepped batch gives to this entry: the per-serving rows in
 * ingredients_json × servings, rounded to 0.01 g so a charge and its refund
 * are the same number. Map<batchId, grams>.
 */
function batchUsageForEntry(entry) {
  const perServing = usageFromIngredientsJson(entry?.ingredients_json);
  const servings = Number(entry?.servings);
  const mult = Number.isFinite(servings) && servings > 0 ? servings : 0;
  const out = new Map();
  for (const [batchId, grams] of perServing.entries()) {
    const g = r2(grams * mult);
    if (g > 0) out.set(batchId, g);
  }
  return out;
}

function sameUsage(a, b) {
  if (a.size !== b.size) return false;
  for (const [id, g] of a.entries()) {
    if (b.get(id) !== g) return false;
  }
  return true;
}

/** Take grams from each batch. Throws PREPPED_BATCH_NOT_FOUND / _EXHAUSTED. */
function chargeBatches(db, userId, usage) {
  for (const [batchId, grams] of usage.entries()) applyBatchDelta(db, userId, batchId, grams);
}

/**
 * Give grams back to each batch. A batch that no longer exists for this user
 * is skipped: deleting a meal must never fail because its batch is gone.
 */
function refundBatches(db, userId, usage) {
  for (const [batchId, grams] of usage.entries()) {
    try {
      applyBatchDelta(db, userId, batchId, -grams);
    } catch (e) {
      if (e.code !== 'PREPPED_BATCH_NOT_FOUND') throw e;
    }
  }
}

// ── Entry reads ─────────────────────────────────────────────────────────────

function getEntry(db, userId, id) {
  return db
    .prepare(
      `SELECT id, recipe_id, servings, ingredients_json, COALESCE(is_deleted, 0) AS is_deleted
         FROM log_entries WHERE id = ? AND user_id = ?`
    )
    .get(id, userId);
}

// ── Writes ──────────────────────────────────────────────────────────────────

/**
 * Insert one log entry and charge what it uses: limited-template uses for
 * recipe_id, and prepped-batch grams for its ingredients_json × servings.
 * `fields` uses log_entries column names; omitted columns keep their defaults.
 * Throws LIMIT_USES / PREPPED_BATCH_* (nothing is written then). Returns the id.
 */
function insertEntry(db, userId, fields) {
  const cols = pickColumns(fields);
  return db.transaction(() => {
    const info = db
      .prepare(
        `INSERT INTO log_entries (user_id${cols.map(c => `, ${c}`).join('')})
         VALUES (?${cols.map(() => ', ?').join('')})`
      )
      .run(userId, ...cols.map(c => fields[c]));
    if (fields.recipe_id != null) {
      takeUses(db, userId, fields.recipe_id, usesForServings(fields.servings));
    }
    chargeBatches(db, userId, batchUsageForEntry(fields));
    return info.lastInsertRowid;
  })();
}

/**
 * Change a live entry. `patch` uses log_entries column names; only those keys
 * change. Limited uses follow the app's edit rule: the same recipe takes or
 * hands back the difference in uses (LIMIT_USES when too few remain); a
 * different recipe hands the old template its uses back and charges the new
 * one. Prepped batches: the old usage is refunded and the new one charged
 * whenever servings or ingredients change. Returns false when there is no
 * live entry with that id for this user.
 */
function updateEntry(db, userId, id, patch) {
  const cols = pickColumns(patch);
  return db.transaction(() => {
    const existing = getEntry(db, userId, id);
    if (!existing || existing.is_deleted) return false;
    const next = { ...existing };
    for (const c of cols) next[c] = patch[c];

    if (String(next.recipe_id) !== String(existing.recipe_id)) {
      if (existing.recipe_id != null) {
        giveUses(db, userId, existing.recipe_id, usesForServings(existing.servings));
      }
      if (next.recipe_id != null) {
        takeUses(db, userId, next.recipe_id, usesForServings(next.servings));
      }
    } else if (next.recipe_id != null) {
      const delta = usesForServings(next.servings) - usesForServings(existing.servings);
      if (delta > 0) takeUses(db, userId, next.recipe_id, delta);
      else if (delta < 0) giveUses(db, userId, next.recipe_id, -delta);
    }

    const oldUsage = batchUsageForEntry(existing);
    const newUsage = batchUsageForEntry(next);
    const usageChanged = !sameUsage(oldUsage, newUsage);
    if (usageChanged) refundBatches(db, userId, oldUsage);
    if (cols.length) {
      db.prepare(
        `UPDATE log_entries SET ${cols.map(c => `${c} = ?`).join(', ')}
          WHERE id = ? AND user_id = ? AND COALESCE(is_deleted, 0) = 0`
      ).run(...cols.map(c => patch[c]), id, userId);
    }
    if (usageChanged) chargeBatches(db, userId, newUsage);
    return true;
  })();
}

/**
 * Soft-delete ("I didn't eat it"): refund the entry's batch grams and hand its
 * limited uses back. Returns false when there is no live entry to delete.
 */
function softDeleteEntry(db, userId, id) {
  return db.transaction(() => {
    const e = getEntry(db, userId, id);
    if (!e || e.is_deleted) return false;
    refundBatches(db, userId, batchUsageForEntry(e));
    db.prepare('UPDATE log_entries SET is_deleted = 1 WHERE id = ? AND user_id = ?').run(id, userId);
    if (e.recipe_id != null) giveUses(db, userId, e.recipe_id, usesForServings(e.servings));
    return true;
  })();
}

/**
 * Restore a soft-deleted entry, charging its limited uses and batch grams
 * again exactly as the insert did. Throws LIMIT_USES / PREPPED_BATCH_* when
 * what it used is no longer there (nothing changes then). Returns false when
 * there is no deleted entry with that id for this user.
 */
function undeleteEntry(db, userId, id) {
  return db.transaction(() => {
    const e = getEntry(db, userId, id);
    if (!e || !e.is_deleted) return false;
    if (e.recipe_id != null) takeUses(db, userId, e.recipe_id, usesForServings(e.servings));
    chargeBatches(db, userId, batchUsageForEntry(e));
    db.prepare('UPDATE log_entries SET is_deleted = 0 WHERE id = ? AND user_id = ?').run(id, userId);
    return true;
  })();
}

/** Soft-delete several entries in one transaction. Returns the ids deleted. */
function softDeleteEntries(db, userId, ids) {
  return db.transaction(() => (ids || []).filter(id => softDeleteEntry(db, userId, id)))();
}

/**
 * The hidden (is_quick_food = 1) recipe a one-off meal is logged against,
 * found by name + serving size so repeats don't pile up, and refreshed to the
 * latest macros. Never shows in the Recipe Library. Returns its id.
 */
function ensureQuickFoodRecipe(db, userId, name, servingSize, macros) {
  const fiber = macros.fiber_g == null ? null : macros.fiber_g;
  const existing = db
    .prepare(
      `SELECT id FROM recipes
        WHERE user_id = ? AND COALESCE(is_quick_food, 0) = 1 AND lower(name) = lower(?) AND serving_size = ?
        ORDER BY id ASC LIMIT 1`
    )
    .get(userId, name, servingSize);
  if (existing?.id) {
    db.prepare(
      `UPDATE recipes SET calories = ?, protein_g = ?, carbs_g = ?, fat_g = ?, fiber_g = ?,
              ingredients = '[]', recipe_kind = 'permanent', is_archived = 0, meal_builder_meta = NULL, is_quick_food = 1
        WHERE id = ? AND user_id = ?`
    ).run(macros.calories, macros.protein_g, macros.carbs_g, macros.fat_g, fiber, existing.id, userId);
    return existing.id;
  }
  return db
    .prepare(
      `INSERT INTO recipes (
         user_id, name, serving_size, calories, protein_g, carbs_g, fat_g, fiber_g,
         ingredients, recipe_kind, remaining_uses, max_uses, is_archived, meal_builder_meta, is_quick_food
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, '[]', 'permanent', NULL, NULL, 0, NULL, 1)`
    )
    .run(userId, name, servingSize, macros.calories, macros.protein_g, macros.carbs_g, macros.fat_g, fiber)
    .lastInsertRowid;
}

module.exports = {
  ENTRY_COLUMNS,
  usesForServings,
  isLimitedRecipe,
  batchUsageForEntry,
  insertEntry,
  updateEntry,
  softDeleteEntry,
  undeleteEntry,
  softDeleteEntries,
  ensureQuickFoodRecipe,
};
