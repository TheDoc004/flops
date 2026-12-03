const express = require('express');
const { uid } = require('../userId');
const {
  adjustPerServingMacrosForResolvedSlots,
  resolvedIngredientRows,
  resolveSlotsForLog,
  listVariableSlotsFromRecipeRow,
  resolveReceiptForLog,
  receiptFromRecipeTemplate,
} = require('../recipeIngredients');
const { withResolvedMicros } = require('../entryMicros');
const logEntries = require('../logEntries');

/**
 * Normalize client-provided per-ingredient rows (AI Logger / Meal Builder) into
 * the stored breakdown shape. Keeps macro fields when present; drops unusable
 * rows. Returns a JSON string or null (so old/empty logs stay null).
 */
function ingredientsJsonFromClientRows(rows) {
  if (!Array.isArray(rows)) return null;
  const num = v => (Number.isFinite(Number(v)) ? Math.round(Number(v) * 100) / 100 : null);
  const out = [];
  for (const r of rows) {
    if (!r || typeof r !== 'object') continue;
    const name = String(r.name ?? '').trim();
    if (!name) continue;
    const amount = r.amount != null && r.amount !== '' && Number.isFinite(Number(r.amount)) ? Number(r.amount) : null;
    const row = {
      name,
      amount,
      unit: typeof r.unit === 'string' ? r.unit : '',
      calories: num(r.calories),
      protein_g: num(r.protein_g),
      carbs_g: num(r.carbs_g),
      fat_g: num(r.fat_g),
      source: ['provided', 'library', 'ai', 'recipe', 'common', 'manual'].includes(r.source) ? r.source : 'estimated',
    };
    if (r.fiber_g != null) row.fiber_g = num(r.fiber_g);
    if (Number.isInteger(Number(r.label_ingredient_id)) && Number(r.label_ingredient_id) > 0) {
      row.label_ingredient_id = Number(r.label_ingredient_id);
    }
    if (Number.isInteger(Number(r.prepped_batch_id)) && Number(r.prepped_batch_id) > 0) {
      row.prepped_batch_id = Number(r.prepped_batch_id);
    }
    out.push(row);
    if (out.length >= 60) break;
  }
  return out.length ? JSON.stringify(out) : null;
}

/** Resolved per-ingredient rows for a recipe log (array). Never throws. */
function safeRecipeIngredientRows(db, recipe, resolvedSlots, userId) {
  try {
    return resolvedIngredientRows(db, recipe, resolvedSlots || {}, userId);
  } catch {
    return [];
  }
}

/** Resolved per-ingredient rows -> JSON string, or null. */
function ingredientsJsonFromRows(rows) {
  return Array.isArray(rows) && rows.length ? JSON.stringify(rows) : null;
}

/**
 * Part B — meal micros are live-derived on read from label_ingredients.micros_json.
 * Writes no longer freeze AI estimates onto log_entries.micros_json.
 */

const ENTRY_JOIN = `
  SELECT le.id, le.recipe_id, le.date, le.time_min, le.servings, le.notes,
         le.slot_selections_json, le.micros_json, le.ingredients_json,
         COALESCE(le.source, 'app') AS source,
         le.weight_basis, le.nutrition_source,
         COALESCE(le.recipe_name, r.name, 'Deleted recipe') AS recipe_name,
         COALESCE(le.serving_size, r.serving_size, '') AS serving_size,
         COALESCE(le.recipe_calories, r.calories, 0) AS recipe_calories,
         COALESCE(le.recipe_protein_g, r.protein_g, 0) AS recipe_protein_g,
         COALESCE(le.recipe_carbs_g, r.carbs_g, 0) AS recipe_carbs_g,
         COALESCE(le.recipe_fat_g, r.fat_g, 0) AS recipe_fat_g,
         COALESCE(le.recipe_fiber_g, r.fiber_g) AS recipe_fiber_g,
         COALESCE(le.recipe_is_quick_food, r.is_quick_food, 0) AS recipe_is_quick_food
  FROM log_entries le
  LEFT JOIN recipes r ON le.recipe_id = r.id
`;

const LOG_ALIVE = `COALESCE(le.is_deleted, 0) = 0`;

function logEntryResponse(db, userId, id) {
  const row = db.prepare(`${ENTRY_JOIN} WHERE le.id = ? AND le.user_id = ?`).get(id, userId);
  return withResolvedMicros(db, userId, row);
}

function logEntriesResponse(db, userId, rows) {
  return (rows || []).map(r => withResolvedMicros(db, userId, r));
}

function hasSlotPayload(body) {
  return !!(
    (body?.slot_selections && typeof body.slot_selections === 'object' && !Array.isArray(body.slot_selections)) ||
    (body?.log_slot_customizations && typeof body.log_slot_customizations === 'object' && !Array.isArray(body.log_slot_customizations))
  );
}

function mapSlotAdjustError(e) {
  if (!e || !e.code) return 'Could not calculate meal macros.';
  if (e.code === 'EMPTY_RECEIPT') return 'Add at least one ingredient with a valid amount.';
  if (e.code === 'INVALID_SLOT_SELECTION') return 'Invalid ingredient choice for a variable slot.';
  if (e.code === 'INVALID_LOG_SLOT_CUSTOMIZATION') return 'Invalid log-time ingredient customization.';
  if (e.code === 'INVALID_SLOT_AMOUNT') return 'Invalid amount on a recipe variable slot.';
  if (e.code === 'LABEL_INGREDIENT_NOT_FOUND') return 'A selected ingredient was not found in your library.';
  if (e.code === 'LABEL_INGREDIENT_NEEDS_GRAMS_PER_SERVING') {
    return 'An ingredient needs grams per serving to calculate macros. Edit it in Ingredient Library.';
  }
  if (e.code === 'LABEL_INGREDIENT_UNIT_NOT_CONVERTIBLE') {
    const name = e.ingredientName ? `“${e.ingredientName}”` : 'An ingredient';
    const unit = e.unit ? ` in ${e.unit}` : '';
    return `${name} can’t be measured${unit}. Add its gram equivalent in Ingredient Library, or log it in its own unit.`;
  }
  if (e.code === 'PREPPED_BATCH_NOT_FOUND') return 'A prepped batch was not found or is depleted.';
  if (e.code === 'PREPPED_BATCH_EXHAUSTED') {
    const name = e.batchName ? `“${e.batchName}”` : 'That prepped batch';
    return `${name} does not have enough left.`;
  }
  if (e.code === 'PREPPED_BATCH_GRAMS_ONLY') return 'Prepped batches must be logged in grams.';
  return e.message || 'Could not calculate meal macros.';
}

function normalizeTimeMin(raw) {
  if (raw === null || raw === undefined || raw === '') return null;
  const n = Number(raw);
  if (!Number.isFinite(n)) return null;
  const i = Math.round(n);
  if (i < 0 || i > 1439) return null;
  return i;
}

/** A real calendar date in YYYY-MM-DD form, or null. */
function normalizeIsoDate(raw) {
  if (!raw || typeof raw !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(raw)) return null;
  const d = new Date(`${raw}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === raw ? raw : null;
}

function normalizeNonNegNumber(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) return null;
  return n;
}

/** Servings as a finite number > 0 (a number or a numeric string), or null. */
function normalizeServings(raw) {
  if (typeof raw !== 'number' && !(typeof raw === 'string' && raw.trim() !== '')) return null;
  const n = Number(raw);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * The 409 for a write the service refused because a meal-prep template or a
 * prepped batch ran out, or null for any other error (left to the app's error
 * handler).
 */
function outOfStockResponse(e) {
  if (e?.code === 'LIMIT_USES') return { error: 'No remaining uses for this meal template.' };
  if (e?.code === 'PREPPED_BATCH_EXHAUSTED' || e?.code === 'PREPPED_BATCH_NOT_FOUND') {
    return { error: mapSlotAdjustError(e) };
  }
  return null;
}

/**
 * What a recipe log is made of: per-serving macros plus the per-serving
 * ingredient rows snapshotted into ingredients_json. In order: an edited
 * receipt from the client, variable-slot choices (older clients), the recipe's
 * template lines resolved from the library, else the recipe's saved totals.
 * Throws a coded error the route turns into a 400.
 *
 * A NEW log that posts slot choices for a recipe with no variable slots keeps
 * the saved totals, as it always has; an edit falls through to the template.
 */
function resolveRecipeLogNutrition(db, userId, recipe, body, { existingSlotJson = null, recipeChanged = true, isEdit = false } = {}) {
  const savedTotals = () => ({
    calories: recipe.calories,
    protein_g: recipe.protein_g,
    carbs_g: recipe.carbs_g,
    fat_g: recipe.fat_g,
    fiber_g: recipe.fiber_g,
  });
  const built = (perServing, rows, slotJson = null) => ({
    perServing,
    slotJson,
    ingredientsJson: ingredientsJsonFromRows(rows),
  });

  if (Array.isArray(body?.ingredients) && body.ingredients.length > 0) {
    const resolved = resolveReceiptForLog(db, body.ingredients, userId);
    return built(resolved.perServing, resolved.rows);
  }
  if (hasSlotPayload(body)) {
    if (listVariableSlotsFromRecipeRow(recipe).length > 0) {
      const resolvedSlots = resolveSlotsForLog(
        db,
        recipe,
        body.slot_selections,
        body.log_slot_customizations,
        existingSlotJson,
        recipeChanged,
        userId
      );
      const perServing = adjustPerServingMacrosForResolvedSlots(db, recipe, resolvedSlots, userId);
      return built(perServing, safeRecipeIngredientRows(db, recipe, resolvedSlots, userId), JSON.stringify(resolvedSlots));
    }
    if (!isEdit) return built(savedTotals(), safeRecipeIngredientRows(db, recipe, null, userId));
  }
  const fromTemplate = receiptFromRecipeTemplate(db, recipe, userId);
  if (fromTemplate) return built(fromTemplate.perServing, fromTemplate.rows);
  return built(savedTotals(), safeRecipeIngredientRows(db, recipe, null, userId));
}

/** The denormalized log_entries columns for a recipe log. */
function recipeEntryColumns(recipe, nutrition) {
  const { perServing } = nutrition;
  return {
    recipe_name: recipe.name,
    serving_size: recipe.serving_size,
    recipe_calories: perServing.calories,
    recipe_protein_g: perServing.protein_g,
    recipe_carbs_g: perServing.carbs_g,
    recipe_fat_g: perServing.fat_g,
    recipe_fiber_g: perServing.fiber_g,
    recipe_is_quick_food: recipe.is_quick_food ? 1 : 0,
    slot_selections_json: nutrition.slotJson,
    ingredients_json: nutrition.ingredientsJson,
  };
}

function createLogRouter(db) {
  const router = express.Router();

  router.post('/quick-food', (req, res) => {
    const userId = uid(req);
    const date = normalizeIsoDate(req.body?.date);
    if (!date) return res.status(400).json({ error: 'date is required (YYYY-MM-DD)' });

    const name = String(req.body?.name ?? '').trim();
    if (!name) return res.status(400).json({ error: 'name is required' });

    const unit = req.body?.unit === 'oz' ? 'oz' : 'g';
    const amount = Number(req.body?.amount);
    if (!Number.isFinite(amount) || amount <= 0) {
      return res.status(400).json({ error: 'amount must be a positive number' });
    }

    const calories_100g = normalizeNonNegNumber(req.body?.calories_100g);
    const protein_g_100g = normalizeNonNegNumber(req.body?.protein_g_100g);
    const carbs_g_100g = normalizeNonNegNumber(req.body?.carbs_g_100g);
    const fat_g_100g = normalizeNonNegNumber(req.body?.fat_g_100g);
    if (calories_100g == null || protein_g_100g == null || carbs_g_100g == null || fat_g_100g == null) {
      return res.status(400).json({ error: 'calories_100g, protein_g_100g, carbs_g_100g, fat_g_100g must be non-negative numbers' });
    }

    const grams = unit === 'oz' ? amount * 28.349523125 : amount;
    const servings = grams / 100;
    if (!Number.isFinite(servings) || servings <= 0) {
      return res.status(400).json({ error: 'Invalid amount' });
    }

    const t = normalizeTimeMin(req.body?.time_min);
    const notes = req.body?.notes != null ? String(req.body.notes).trim() : null;
    const macros = {
      calories: calories_100g,
      protein_g: protein_g_100g,
      carbs_g: carbs_g_100g,
      fat_g: fat_g_100g,
      fiber_g: null,
    };

    const entryId = db.transaction(() => {
      const recipeId = logEntries.ensureQuickFoodRecipe(db, userId, name, '100 g', macros);
      return logEntries.insertEntry(db, userId, {
        recipe_id: recipeId,
        date,
        time_min: t,
        servings,
        notes: notes || null,
        recipe_name: name,
        serving_size: '100 g',
        recipe_calories: calories_100g,
        recipe_protein_g: protein_g_100g,
        recipe_carbs_g: carbs_g_100g,
        recipe_fat_g: fat_g_100g,
        recipe_fiber_g: null,
        recipe_is_quick_food: 1,
        slot_selections_json: null,
      });
    })();

    res.status(201).json(logEntryResponse(db, userId, entryId));
  });

  /**
   * Log a one-off meal from absolute (per-serving) macros — e.g. macros worked
   * out elsewhere and pasted in. Like quick-food, this writes to a hidden
   * (is_quick_food=1) backing recipe so it appears in the daily log/history but
   * NEVER in the Recipe Library. Deduped by name so repeats don't pile up.
   */
  router.post('/custom', (req, res) => {
    const userId = uid(req);
    const date = normalizeIsoDate(req.body?.date);
    if (!date) return res.status(400).json({ error: 'date is required (YYYY-MM-DD)' });

    const name = String(req.body?.name ?? '').trim();
    if (!name) return res.status(400).json({ error: 'name is required' });

    const calories = normalizeNonNegNumber(req.body?.calories);
    const protein_g = normalizeNonNegNumber(req.body?.protein_g);
    const carbs_g = normalizeNonNegNumber(req.body?.carbs_g);
    const fat_g = normalizeNonNegNumber(req.body?.fat_g);
    if (calories == null || protein_g == null || carbs_g == null || fat_g == null) {
      return res.status(400).json({ error: 'calories, protein_g, carbs_g, fat_g must be non-negative numbers' });
    }
    const fiber_g = req.body?.fiber_g == null || req.body?.fiber_g === '' ? null : normalizeNonNegNumber(req.body?.fiber_g);
    if (req.body?.fiber_g != null && req.body?.fiber_g !== '' && fiber_g == null) {
      return res.status(400).json({ error: 'fiber_g must be a non-negative number' });
    }

    const servings = req.body?.servings == null ? 1 : normalizeServings(req.body.servings);
    if (servings == null) {
      return res.status(400).json({ error: 'servings must be a positive number' });
    }

    const t = normalizeTimeMin(req.body?.time_min);
    const notes = req.body?.notes != null ? String(req.body.notes).trim() : null;
    // The rows describe one serving; the service charges any prepped-batch
    // rows × servings.
    const ingredientsJson = ingredientsJsonFromClientRows(req.body?.ingredients);

    let entryId;
    try {
      entryId = db.transaction(() => {
        const recipeId = logEntries.ensureQuickFoodRecipe(db, userId, name, '1 serving', {
          calories, protein_g, carbs_g, fat_g, fiber_g,
        });
        return logEntries.insertEntry(db, userId, {
          recipe_id: recipeId,
          date,
          time_min: t,
          servings,
          notes: notes || null,
          recipe_name: name,
          serving_size: '1 serving',
          recipe_calories: calories,
          recipe_protein_g: protein_g,
          recipe_carbs_g: carbs_g,
          recipe_fat_g: fat_g,
          recipe_fiber_g: fiber_g,
          recipe_is_quick_food: 1,
          slot_selections_json: null,
          ingredients_json: ingredientsJson,
        });
      })();
    } catch (e) {
      const out = outOfStockResponse(e);
      if (out) return res.status(409).json(out);
      throw e;
    }

    // Part B: do not freeze micros onto the meal — History/MCP live-scale from
    // ingredient library micros_json on read.
    res.status(201).json(logEntryResponse(db, userId, entryId));
  });

  router.get('/days', (req, res) => {
    const userId = uid(req);
    const limitRaw = req.query.limit;
    const offsetRaw = req.query.offset;
    const limit = limitRaw == null ? 60 : Number(limitRaw);
    const offset = offsetRaw == null ? 0 : Number(offsetRaw);
    if (!Number.isInteger(limit) || limit < 1 || limit > 3650) {
      return res.status(400).json({ error: 'limit must be integer 1–3650' });
    }
    if (!Number.isInteger(offset) || offset < 0 || offset > 1_000_000) {
      return res.status(400).json({ error: 'offset must be integer 0–1,000,000' });
    }

    const rows = db
      .prepare(
        `
        SELECT le.date AS date,
               SUM(le.servings * COALESCE(le.recipe_calories, r.calories, 0)) AS calories,
               SUM(le.servings * COALESCE(le.recipe_protein_g, r.protein_g, 0)) AS protein_g,
               SUM(le.servings * COALESCE(le.recipe_carbs_g, r.carbs_g, 0)) AS carbs_g,
               SUM(le.servings * COALESCE(le.recipe_fat_g, r.fat_g, 0)) AS fat_g,
               COUNT(*) AS entries_count
          FROM log_entries le
          LEFT JOIN recipes r ON r.id = le.recipe_id
         WHERE le.user_id = ? AND COALESCE(le.is_deleted, 0) = 0
         GROUP BY le.date
         ORDER BY le.date DESC
         LIMIT ? OFFSET ?
        `
      )
      .all(userId, limit, offset)
      .map(r => ({
        ...r,
        calories: r.calories != null ? Number(r.calories) : 0,
        protein_g: r.protein_g != null ? Number(r.protein_g) : 0,
        carbs_g: r.carbs_g != null ? Number(r.carbs_g) : 0,
        fat_g: r.fat_g != null ? Number(r.fat_g) : 0,
        entries_count: r.entries_count != null ? Number(r.entries_count) : 0,
      }));

    res.json(rows);
  });

  router.get('/', (req, res) => {
    const userId = uid(req);
    const { date, start, end } = req.query;
    if (date) {
      return res.json(
        logEntriesResponse(
          db,
          userId,
          db.prepare(`${ENTRY_JOIN} WHERE le.user_id = ? AND le.date = ? AND ${LOG_ALIVE} ORDER BY le.id`).all(userId, date)
        )
      );
    }
    if (start && end) {
      return res.json(
        logEntriesResponse(
          db,
          userId,
          db
            .prepare(
              `${ENTRY_JOIN} WHERE le.user_id = ? AND le.date >= ? AND le.date <= ? AND ${LOG_ALIVE} ORDER BY le.date, le.id`
            )
            .all(userId, start, end)
        )
      );
    }
    res.status(400).json({ error: 'Provide ?date=YYYY-MM-DD or ?start=YYYY-MM-DD&end=YYYY-MM-DD' });
  });


  router.post('/', (req, res) => {
    const userId = uid(req);
    const { recipe_id, date, time_min, servings: servingsRaw, notes } = req.body;
    if (!recipe_id || !date || servingsRaw == null) {
      return res.status(400).json({ error: 'Missing required fields: recipe_id, date, servings' });
    }
    if (!normalizeIsoDate(date)) {
      return res.status(400).json({ error: 'date must be YYYY-MM-DD' });
    }
    const servings = normalizeServings(servingsRaw);
    if (servings == null) {
      return res.status(400).json({ error: 'servings must be a positive number' });
    }
    const recipe = db
      .prepare(
        `SELECT id, name, serving_size, calories, protein_g, carbs_g, fat_g, fiber_g, ingredients,
                is_quick_food, recipe_kind, remaining_uses, is_archived, meal_builder_meta
         FROM recipes WHERE id = ? AND user_id = ?`
      )
      .get(recipe_id, userId);
    if (!recipe) {
      return res.status(404).json({ error: 'Recipe not found' });
    }
    if (recipe.is_archived) {
      return res.status(400).json({ error: 'This meal template is archived (no uses left). Reactivate it from Recipes or use another recipe.' });
    }

    let nutrition;
    try {
      nutrition = resolveRecipeLogNutrition(db, userId, recipe, req.body);
    } catch (e) {
      return res.status(400).json({ error: mapSlotAdjustError(e) });
    }

    let entryId;
    try {
      entryId = logEntries.insertEntry(db, userId, {
        recipe_id,
        date,
        time_min: normalizeTimeMin(time_min),
        servings,
        notes: notes ?? null,
        ...recipeEntryColumns(recipe, nutrition),
      });
    } catch (e) {
      const out = outOfStockResponse(e);
      if (out) return res.status(409).json(out);
      throw e;
    }

    res.status(201).json(logEntryResponse(db, userId, entryId));
  });

  /**
   * Update an existing entry (used for editing past days).
   * Date is intentionally not editable here to avoid accidental day moves.
   * Uses left on a meal-prep template and prepped-batch grams follow the edit
   * (see logEntries.updateEntry).
   */
  router.put('/:id', (req, res) => {
    const userId = uid(req);
    const id = Number(req.params.id);
    if (!Number.isInteger(id) || id <= 0) {
      return res.status(400).json({ error: 'Invalid id' });
    }
    const existing = db
      .prepare('SELECT * FROM log_entries WHERE id = ? AND user_id = ? AND COALESCE(is_deleted, 0) = 0')
      .get(id, userId);
    if (!existing) {
      return res.status(404).json({ error: 'Log entry not found' });
    }

    const has = key => Object.prototype.hasOwnProperty.call(req.body, key);
    const recipe_id = has('recipe_id') ? req.body.recipe_id : existing.recipe_id;
    const time_min = has('time_min') ? req.body.time_min : existing.time_min;
    const servings = has('servings') ? req.body.servings : existing.servings;
    const notes = has('notes') ? req.body.notes : existing.notes;

    if (!recipe_id || servings == null) {
      return res.status(400).json({ error: 'Missing required fields: recipe_id, servings' });
    }
    const fullRecipe = db.prepare('SELECT * FROM recipes WHERE id = ? AND user_id = ?').get(recipe_id, userId);
    if (!fullRecipe) return res.status(404).json({ error: 'Recipe not found' });

    const recipeChanged = String(recipe_id) !== String(existing.recipe_id);
    const hasReceipt = Array.isArray(req.body.ingredients) && req.body.ingredients.length > 0;
    const selectionUpdate = recipeChanged || hasReceipt || hasSlotPayload(req.body);

    const patch = {
      recipe_id,
      time_min: normalizeTimeMin(time_min),
      servings: Number(servings),
      notes: notes ?? null,
    };
    if (selectionUpdate) {
      let nutrition;
      try {
        nutrition = resolveRecipeLogNutrition(db, userId, fullRecipe, req.body, {
          existingSlotJson: existing.slot_selections_json,
          recipeChanged,
          isEdit: true,
        });
      } catch (e) {
        return res.status(400).json({ error: mapSlotAdjustError(e) });
      }
      Object.assign(patch, recipeEntryColumns(fullRecipe, nutrition), {
        // Part B: clear any legacy frozen meal micros; reads live-scale from ingredients.
        micros_json: null,
      });
    }

    try {
      logEntries.updateEntry(db, userId, id, patch);
    } catch (e) {
      const out = outOfStockResponse(e);
      if (out) return res.status(409).json(out);
      throw e;
    }

    res.json(logEntryResponse(db, userId, id));
  });

  // Deleting a log means "I didn't eat it": the service hands meal-prep uses
  // and prepped-batch grams back.
  router.delete('/:id', (req, res) => {
    const userId = uid(req);
    if (!logEntries.softDeleteEntry(db, userId, req.params.id)) {
      return res.status(404).json({ error: 'Log entry not found' });
    }
    res.status(204).send();
  });

  return router;
}

module.exports = { createLogRouter };
