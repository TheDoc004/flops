/**
 * Fiber has one answer per ingredient: the macro column when set, else the
 * micros_json fiber (both per stored serving), else null — and null stays
 * null all the way into a logged meal's snapshot.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const request = require('supertest');
const { buildTestApp, createUser, authHeader, createDb } = require('./helpers');
const {
  fiberFromMicros,
  ingredientFiberPerServing,
  sumKnownFiber,
  fillMacroFiberFromMicros,
} = require('../ingredientFiber');
const { ingredientMacrosForAmount, macrosFromReceiptRows } = require('../recipeIngredients');
const writes = require('../mcp/writes');
const reads = require('../mcp/reads');
const { findFiberBackfill, applyFiberBackfill, main: backfillMain } = require('../scripts/backfill-fiber');

/** Chia seeds as found in live data: macro fiber empty, micros 8.26 g per 24 g serving. */
const CHIA_MICROS = JSON.stringify({ micros: { fiber_g: 8.26, calcium_mg: 152 }, confidence: 'high' });

function insertIngredient(db, userId, fields) {
  const row = {
    name: 'Food',
    serving_size_text: '100 g',
    grams_per_serving: 100,
    calories: 100,
    protein_g: 1,
    carbs_g: 10,
    fat_g: 1,
    fiber_g: null,
    micros_json: null,
    ...fields,
  };
  return db
    .prepare(
      `INSERT INTO label_ingredients (
         user_id, name, serving_size_text, grams_per_serving, calories, protein_g, carbs_g, fat_g, fiber_g,
         micros_json, source_type, tracking_type
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'manual', 'weight')`
    )
    .run(
      userId, row.name, row.serving_size_text, row.grams_per_serving, row.calories, row.protein_g,
      row.carbs_g, row.fat_g, row.fiber_g, row.micros_json
    ).lastInsertRowid;
}

function insertChia(db, userId) {
  return insertIngredient(db, userId, {
    name: 'Chia seeds', serving_size_text: '2 tbsp (24 g)', grams_per_serving: 24,
    calories: 117, protein_g: 4, carbs_g: 10, fat_g: 7.4, fiber_g: null, micros_json: CHIA_MICROS,
  });
}

function insertRice(db, userId) {
  return insertIngredient(db, userId, { name: 'White rice', calories: 130, protein_g: 2.7, carbs_g: 28, fat_g: 0.3 });
}

function insertRecipe(db, userId, name, lines) {
  return db
    .prepare(
      `INSERT INTO recipes (user_id, name, serving_size, calories, protein_g, carbs_g, fat_g, fiber_g, ingredients, recipe_kind)
       VALUES (?, ?, '1 bowl', 0, 0, 0, 0, NULL, ?, 'permanent')`
    )
    .run(
      userId,
      name,
      JSON.stringify(lines.map(l => ({ kind: 'ingredient', name: l.name, amount: String(l.amount), unit: 'g', label_ingredient_id: l.id })))
    ).lastInsertRowid;
}

describe('ingredientFiberPerServing', () => {
  it('uses the macro column when it is set, even if micros disagree', () => {
    expect(ingredientFiberPerServing({ fiber_g: 2, micros_json: CHIA_MICROS })).toBe(2);
    // A stored 0 is a known zero, not a gap.
    expect(ingredientFiberPerServing({ fiber_g: 0, micros_json: CHIA_MICROS })).toBe(0);
  });

  it('falls back to micros fiber, which is already per stored serving', () => {
    expect(ingredientFiberPerServing({ fiber_g: null, micros_json: CHIA_MICROS })).toBe(8.26);
    expect(ingredientFiberPerServing({ fiber_g: '', micros_json: { micros: { fiber_g: 3 } } })).toBe(3);
    // Scaling: half the 24 g serving is half the serving's fiber.
    const chia = { fiber_g: null, micros_json: CHIA_MICROS, tracking_type: 'weight', grams_per_serving: 24, calories: 117, protein_g: 4, carbs_g: 10, fat_g: 7.4 };
    expect(ingredientMacrosForAmount(chia, 12, 'g').fiber_g).toBeCloseTo(4.13, 5);
    expect(ingredientMacrosForAmount(chia, 48, 'g').fiber_g).toBeCloseTo(16.52, 5);
  });

  it('is null when neither place knows the fiber', () => {
    expect(ingredientFiberPerServing({ fiber_g: null, micros_json: null })).toBeNull();
    expect(ingredientFiberPerServing({ fiber_g: null, micros_json: JSON.stringify({ micros: { iron_mg: 2 } }) })).toBeNull();
    expect(ingredientFiberPerServing({ fiber_g: null, micros_json: 'not json' })).toBeNull();
    const rice = { fiber_g: null, micros_json: null, tracking_type: 'weight', grams_per_serving: 100, calories: 130, protein_g: 2.7, carbs_g: 28, fat_g: 0.3 };
    expect(ingredientMacrosForAmount(rice, 150, 'g').fiber_g).toBeNull();
  });

  it('reads a micros blob or a bare nutrient map', () => {
    expect(fiberFromMicros({ fiber_g: 5 })).toBe(5);
    expect(fiberFromMicros(JSON.stringify({ micros: { fiber_g: -1 } }))).toBeNull();
  });

  it('sums known fiber only; all unknown is null', () => {
    expect(sumKnownFiber([null, undefined, ''])).toBeNull();
    expect(sumKnownFiber([null, 2, 1.5])).toBe(3.5);
    expect(macrosFromReceiptRows([
      { calories: 1, protein_g: 0, carbs_g: 0, fat_g: 0, fiber_g: null },
      { calories: 1, protein_g: 0, carbs_g: 0, fat_g: 0 },
    ]).fiber_g).toBeNull();
    expect(macrosFromReceiptRows([
      { calories: 1, protein_g: 0, carbs_g: 0, fat_g: 0, fiber_g: null },
      { calories: 1, protein_g: 0, carbs_g: 0, fat_g: 0, fiber_g: 4.13 },
    ]).fiber_g).toBe(4.13);
  });
});

describe('logging a meal (app)', () => {
  let app;
  let db;
  let userId;
  let auth;
  beforeEach(() => {
    ({ app, db } = buildTestApp());
    userId = createUser(db, 'fiber@app.test').id;
    auth = authHeader(db, userId);
  });

  it('snapshots micros-only fiber instead of 0', async () => {
    const chia = insertChia(db, userId);
    const rice = insertRice(db, userId);
    const recipeId = insertRecipe(db, userId, 'Chia rice', [
      { name: 'Chia seeds', amount: 12, id: chia },
      { name: 'White rice', amount: 150, id: rice },
    ]);
    const res = await request(app).post('/api/log').set(auth).send({ recipe_id: recipeId, date: '2026-11-16', servings: 1 });
    expect(res.status).toBe(201);
    const row = db.prepare('SELECT recipe_fiber_g, ingredients_json FROM log_entries WHERE id = ?').get(res.body.id);
    // Chia's known 4.13 g; rice's unknown fiber adds nothing.
    expect(row.recipe_fiber_g).toBe(4.13);
    const rows = JSON.parse(row.ingredients_json);
    expect(rows.find(r => r.label_ingredient_id === chia).fiber_g).toBe(4.13);
    expect(rows.find(r => r.label_ingredient_id === rice).fiber_g).toBeNull();
  });

  it('keeps unknown fiber null in the snapshot', async () => {
    const rice = insertRice(db, userId);
    const recipeId = insertRecipe(db, userId, 'Plain rice', [{ name: 'White rice', amount: 150, id: rice }]);
    const res = await request(app).post('/api/log').set(auth).send({ recipe_id: recipeId, date: '2026-11-16', servings: 1 });
    expect(res.status).toBe(201);
    const row = db.prepare('SELECT recipe_fiber_g FROM log_entries WHERE id = ?').get(res.body.id);
    expect(row.recipe_fiber_g).toBeNull();
    expect(res.body.recipe_fiber_g).toBeNull();
  });

  it('reports recipe nutrition fiber from micros-only ingredients', async () => {
    const chia = insertChia(db, userId);
    const recipeId = insertRecipe(db, userId, 'Chia pudding', [{ name: 'Chia seeds', amount: 12, id: chia }]);
    const res = await request(app).get(`/api/recipes/${recipeId}/nutrition`).set(auth);
    expect(res.status).toBe(200);
    expect(res.body.macros.fiber_g).toBe(4.13);
  });
});

describe('logging a meal (Claude / MCP)', () => {
  let db;
  let userId;
  beforeEach(() => {
    ({ db } = buildTestApp());
    userId = createUser(db, 'fiber@mcp.test').id;
  });

  it('uses micros fiber for a library food and keeps unknown fiber null', () => {
    const chia = insertChia(db, userId);
    const rice = insertRice(db, userId);

    const withChia = writes.logMeal(db, userId, {
      date: '2026-11-16', weight_basis: 'raw', name: 'Fruit bowl',
      items: [
        { label_ingredient_id: chia, quantity_g: 24, nutrition_source: 'label' },
        { label_ingredient_id: rice, quantity_g: 100, nutrition_source: 'database' },
      ],
    });
    expect(withChia.error).toBeUndefined();
    const a = db.prepare('SELECT recipe_fiber_g, ingredients_json FROM log_entries WHERE id = ?').get(withChia.entry.id);
    expect(a.recipe_fiber_g).toBe(8.26);
    expect(JSON.parse(a.ingredients_json).map(r => r.fiber_g)).toEqual([8.26, null]);

    const riceOnly = writes.logMeal(db, userId, {
      date: '2026-11-17', weight_basis: 'raw', name: 'Rice',
      items: [{ label_ingredient_id: rice, quantity_g: 100, nutrition_source: 'database' }],
    });
    expect(riceOnly.error).toBeUndefined();
    const b = db.prepare('SELECT recipe_fiber_g FROM log_entries WHERE id = ?').get(riceOnly.entry.id);
    expect(b.recipe_fiber_g).toBeNull();

    // Read tools: a day's meal fiber, and the range summaries.
    expect(reads.getDay(db, userId, '2026-11-16').meal_totals.fiber_g).toBe(8.26);
    expect(reads.getDay(db, userId, '2026-11-17').meal_totals.fiber_g).toBeNull();
    const days = reads.getDailySummaries(db, userId, '2026-11-16', '2026-11-17');
    expect(days.map(d => d.fiber_g)).toEqual([8.26, null]);
    // search_ingredients shows the same per-serving fiber the meal used.
    const found = reads.searchIngredients(db, userId, 'chia')[0];
    expect(found.per_serving.fiber_g).toBe(8.26);
    expect(found.per_100g.fiber_g).toBe(34.42);
  });

  it('uses micros_per_100g fiber for a new inline food', () => {
    const r = writes.logMeal(db, userId, {
      date: '2026-11-16', weight_basis: 'raw', name: 'Snack',
      items: [{
        name: 'Flax seeds', quantity_g: 10, nutrition_source: 'database',
        calories_per_100g: 534, protein_g_per_100g: 18, carbs_g_per_100g: 29, fat_g_per_100g: 42,
        micros_per_100g: { fiber_g: 27.3 },
      }],
    });
    expect(r.error).toBeUndefined();
    const entry = db.prepare('SELECT recipe_fiber_g FROM log_entries WHERE id = ?').get(r.entry.id);
    expect(entry.recipe_fiber_g).toBe(2.73);
    const food = db.prepare("SELECT fiber_g FROM label_ingredients WHERE user_id = ? AND name = 'Flax seeds'").get(userId);
    expect(food.fiber_g).toBe(27.3);
  });
});

describe('ingredient writes fill the fiber macro from micros', () => {
  let app;
  let db;
  let userId;
  let auth;
  beforeEach(() => {
    ({ app, db } = buildTestApp());
    userId = createUser(db, 'fiber@write.test').id;
    auth = authHeader(db, userId);
  });

  const base = {
    name: 'Chia seeds', serving_size_text: '2 tbsp (24 g)', grams_per_serving: 24,
    calories: 117, protein_g: 4, carbs_g: 10, fat_g: 7.4,
  };

  it('fills on create (app) and leaves a given fiber alone', async () => {
    const created = await request(app).post('/api/label-ingredients').set(auth)
      .send({ ...base, micros: { fiber_g: 8.26 } });
    expect(created.status).toBe(201);
    expect(created.body.fiber_g).toBe(8.26);

    const given = await request(app).post('/api/label-ingredients').set(auth)
      .send({ ...base, name: 'Chia (label)', fiber_g: 10, micros: { fiber_g: 8.26 } });
    expect(given.body.fiber_g).toBe(10);

    const none = await request(app).post('/api/label-ingredients').set(auth).send({ ...base, name: 'Plain' });
    expect(none.body.fiber_g).toBeNull();
  });

  it('fills on edit (app) from the micros the row keeps', async () => {
    const id = insertChia(db, userId);
    const res = await request(app).put(`/api/label-ingredients/${id}`).set(auth).send({ ...base });
    expect(res.status).toBe(200);
    expect(res.body.fiber_g).toBe(8.26);
  });

  it('fills on add_food_item and update_food_item (Claude)', () => {
    const added = writes.addFoodItem(db, userId, {
      name: 'Chia seeds', weight_basis: 'raw', nutrition_source: 'label', grams_per_serving: 24,
      calories_per_100g: 486, protein_g_per_100g: 16.5, carbs_g_per_100g: 42, fat_g_per_100g: 30.7,
      micros_per_100g: { fiber_g: 34.4 }, micros_confidence: 'high',
    });
    expect(added.error).toBeUndefined();
    expect(added.food.fiber_g).toBe(8.26);

    const rice = insertRice(db, userId);
    const updated = writes.updateFoodItem(db, userId, { label_ingredient_id: rice, micros: { fiber_g: 0.4 }, micros_confidence: 'medium' });
    expect(updated.error).toBeUndefined();
    expect(updated.after.fiber_g).toBe(0.4);
  });

  it('fillMacroFiberFromMicros never overwrites a stored value', () => {
    const id = insertIngredient(db, userId, { fiber_g: 1, micros_json: CHIA_MICROS });
    expect(fillMacroFiberFromMicros(db, userId, id)).toBeNull();
    expect(db.prepare('SELECT fiber_g FROM label_ingredients WHERE id = ?').get(id).fiber_g).toBe(1);
  });
});

describe('scripts/backfill-fiber.js', () => {
  let dir;
  let dbPath;
  let ids;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flops-fiber-'));
    dbPath = path.join(dir, 'test.db');
    const db = createDb(dbPath);
    const userId = createUser(db, 'fiber@script.test').id;
    ids = {
      chia: insertChia(db, userId),
      estimated: insertIngredient(db, userId, {
        name: 'Oats',
        micros_json: JSON.stringify({ micros: { fiber_g: 4 }, filled_keys: ['fiber_g'], confidence: 'medium' }),
      }),
      hasMacro: insertIngredient(db, userId, { name: 'Beans', fiber_g: 6, micros_json: CHIA_MICROS }),
      noFiber: insertRice(db, userId),
    };
    db.close();
  });
  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const fiberOf = id => {
    const db = createDb(dbPath);
    try {
      return db.prepare('SELECT fiber_g FROM label_ingredients WHERE id = ?').get(id).fiber_g;
    } finally {
      db.close();
    }
  };

  it('lists only rows with an empty macro and micros fiber', () => {
    const db = createDb(dbPath);
    const plan = findFiberBackfill(db);
    db.close();
    expect(plan.map(p => [p.id, p.name, p.fiber_g, p.estimated])).toEqual([
      [ids.chia, 'Chia seeds', 8.26, false],
      [ids.estimated, 'Oats', 4, true],
    ]);
  });

  it('writes nothing on a dry run and writes with --apply', () => {
    const log = jest.spyOn(console, 'log').mockImplementation(() => {});
    try {
      expect(backfillMain(['node', 'backfill-fiber.js', dbPath])).toBe(0);
      expect(log.mock.calls.flat().join('\n')).toMatch(/dry run/);
      expect(fiberOf(ids.chia)).toBeNull();

      expect(backfillMain(['node', 'backfill-fiber.js', dbPath, '--apply'])).toBe(0);
      expect(fiberOf(ids.chia)).toBe(8.26);
      expect(fiberOf(ids.estimated)).toBe(4);
      expect(fiberOf(ids.hasMacro)).toBe(6);
      expect(fiberOf(ids.noFiber)).toBeNull();

      // Idempotent: nothing left to do.
      const db = createDb(dbPath);
      expect(findFiberBackfill(db)).toEqual([]);
      expect(applyFiberBackfill(db, [])).toBe(0);
      db.close();
    } finally {
      log.mockRestore();
    }
  });
});
