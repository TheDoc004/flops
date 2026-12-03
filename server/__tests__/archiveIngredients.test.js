/**
 * Archiving an ingredient-library row hides it from pickers, search and
 * suggestions without breaking anything that already uses it. Each describe
 * below is one risk from the archive PR's risk map.
 */
const fs = require('fs');
const os = require('os');
const path = require('path');
const request = require('supertest');
const express = require('express');
const { buildTestApp, createUser, authHeader, createDb } = require('./helpers');
const { SCHEMA_VERSION } = require('../db');
const { createAuthMiddleware } = require('../middleware/auth');
const { createBarcodeRouter } = require('../routes/barcode');
const writes = require('../mcp/writes');

const OLD_ENV = { ...process.env };
afterEach(() => {
  process.env = { ...OLD_ENV };
  delete global.fetch;
});

function insertIngredient(db, userId, name, { grams = 100, calories = 380, barcode = null } = {}) {
  return Number(
    db
      .prepare(
        `INSERT INTO label_ingredients
           (user_id, name, serving_size_text, grams_per_serving, calories, protein_g, carbs_g, fat_g,
            source_type, tracking_type, weight_basis, barcode)
         VALUES (?, ?, ?, ?, ?, 10, 60, 6, 'manual', 'weight', 'raw', ?)`
      )
      .run(userId, name, `${grams} g`, grams, calories, barcode).lastInsertRowid
  );
}

const archivedFlag = (db, id) =>
  db.prepare('SELECT is_archived FROM label_ingredients WHERE id = ?').get(id).is_archived;

/** Two users; A owns Oats and Salmon, B owns one row of its own. */
function setup() {
  const { app, db } = buildTestApp();
  const a = createUser(db, 'a@archive.test').id;
  const b = createUser(db, 'b@archive.test').id;
  const ids = {
    oats: insertIngredient(db, a, 'Rolled oats'),
    salmon: insertIngredient(db, a, 'Salmon fillet', { calories: 200 }),
    bRow: insertIngredient(db, b, 'B private food'),
  };
  return { app, db, a, b, ids, asA: authHeader(db, a), asB: authHeader(db, b) };
}

describe('migration: label_ingredients.is_archived', () => {
  let dir;
  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'flops-archive-'));
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = () => path.join(dir, 'nutrition.db');

  it('a fresh database has the column, defaulting to 0', () => {
    const db = createDb(':memory:');
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(2);
    const col = db.prepare('PRAGMA table_info(label_ingredients)').all().find(c => c.name === 'is_archived');
    expect(col).toMatchObject({ type: 'INTEGER', notnull: 1, dflt_value: '0' });
    const id = insertIngredient(db, 1, 'Oats');
    expect(archivedFlag(db, id)).toBe(0);
  });

  it('an existing version-1 database gains the column without any data change, and reboots cleanly', () => {
    const first = createDb(file());
    const id = insertIngredient(first, 1, 'Oats');
    // Look like the live database before this change.
    first.exec('ALTER TABLE label_ingredients DROP COLUMN is_archived');
    first.pragma('user_version = 1');
    const before = first.prepare('SELECT * FROM label_ingredients WHERE id = ?').get(id);
    first.close();

    const db = createDb(file());
    expect(db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    expect(db.prepare('SELECT * FROM label_ingredients WHERE id = ?').get(id)).toEqual({ ...before, is_archived: 0 });
    db.close();

    // Second boot: nothing to do, nothing changes.
    const again = createDb(file());
    expect(again.prepare('SELECT * FROM label_ingredients WHERE id = ?').get(id)).toEqual({ ...before, is_archived: 0 });
    again.close();
  });

  it('is idempotent when the column already exists but the version is behind', () => {
    const first = createDb(file());
    const id = insertIngredient(first, 1, 'Oats');
    first.prepare('UPDATE label_ingredients SET is_archived = 1 WHERE id = ?').run(id);
    first.pragma('user_version = 1');
    first.close();

    const db = createDb(file());
    expect(db.pragma('user_version', { simple: true })).toBe(SCHEMA_VERSION);
    // The flag survives: the migration only adds the column, it never resets rows.
    expect(archivedFlag(db, id)).toBe(1);
    db.close();
  });
});

describe('app endpoints: archive / unarchive', () => {
  it('archives and unarchives the owner\'s row and returns it', async () => {
    const { app, db, ids, asA } = setup();
    const res = await request(app).post(`/api/label-ingredients/${ids.oats}/archive`).set(asA);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ id: ids.oats, name: 'Rolled oats', is_archived: 1 });
    expect(archivedFlag(db, ids.oats)).toBe(1);

    // Archiving twice is harmless.
    expect((await request(app).post(`/api/label-ingredients/${ids.oats}/archive`).set(asA)).status).toBe(200);

    const back = await request(app).post(`/api/label-ingredients/${ids.oats}/unarchive`).set(asA);
    expect(back.status).toBe(200);
    expect(back.body.is_archived).toBe(0);
    expect(archivedFlag(db, ids.oats)).toBe(0);
  });

  it('changes nothing but the flag', async () => {
    const { app, db, ids, asA } = setup();
    const before = db.prepare('SELECT * FROM label_ingredients WHERE id = ?').get(ids.oats);
    await request(app).post(`/api/label-ingredients/${ids.oats}/archive`).set(asA).expect(200);
    await request(app).post(`/api/label-ingredients/${ids.oats}/unarchive`).set(asA).expect(200);
    expect(db.prepare('SELECT * FROM label_ingredients WHERE id = ?').get(ids.oats)).toEqual(before);
  });

  it('another user can neither archive, unarchive nor see your row', async () => {
    const { app, db, ids, asA, asB } = setup();
    expect((await request(app).post(`/api/label-ingredients/${ids.oats}/archive`).set(asB)).status).toBe(404);
    expect(archivedFlag(db, ids.oats)).toBe(0);

    await request(app).post(`/api/label-ingredients/${ids.oats}/archive`).set(asA).expect(200);
    expect((await request(app).post(`/api/label-ingredients/${ids.oats}/unarchive`).set(asB)).status).toBe(404);
    expect(archivedFlag(db, ids.oats)).toBe(1);

    const list = await request(app).get('/api/label-ingredients').set(asB);
    expect(list.body.map(r => r.id)).toEqual([ids.bRow]);
    expect((await request(app).get(`/api/label-ingredients/${ids.oats}`).set(asB)).status).toBe(404);
  });

  it('rejects a bad id', async () => {
    const { app, asA } = setup();
    expect((await request(app).post('/api/label-ingredients/abc/archive').set(asA)).status).toBe(400);
  });

  it('the list keeps archived rows, flagged, so screens that look recipe lines up by id still find them', async () => {
    const { app, ids, asA } = setup();
    await request(app).post(`/api/label-ingredients/${ids.oats}/archive`).set(asA).expect(200);
    const list = await request(app).get('/api/label-ingredients').set(asA);
    const byId = Object.fromEntries(list.body.map(r => [r.id, r]));
    expect(byId[ids.oats].is_archived).toBe(1);
    expect(byId[ids.salmon].is_archived).toBe(0);

    const one = await request(app).get(`/api/label-ingredients/${ids.oats}`).set(asA);
    expect(one.status).toBe(200);
    expect(one.body.is_archived).toBe(1);
  });

  it('an archived row can still be edited, marked used and hard-deleted', async () => {
    const { app, db, ids, asA } = setup();
    await request(app).post(`/api/label-ingredients/${ids.oats}/archive`).set(asA).expect(200);

    const edit = await request(app).put(`/api/label-ingredients/${ids.oats}`).set(asA).send({
      name: 'Rolled oats (old bag)', serving_size_text: '100 g', grams_per_serving: 100,
      calories: 375, protein_g: 10, carbs_g: 60, fat_g: 6,
    });
    expect(edit.status).toBe(200);
    expect(edit.body).toMatchObject({ name: 'Rolled oats (old bag)', is_archived: 1 });

    const used = await request(app).post('/api/label-ingredients/used').set(asA).send({ ids: [ids.oats] });
    expect(used.body.updated).toBe(1);

    expect((await request(app).delete(`/api/label-ingredients/${ids.oats}`).set(asA)).status).toBe(204);
    expect(db.prepare('SELECT id FROM label_ingredients WHERE id = ?').get(ids.oats)).toBeUndefined();
  });
});

describe('things that already use an archived row keep working', () => {
  async function recipeWithOats(app, asA, oatsId) {
    const res = await request(app).post('/api/recipes').set(asA).send({
      name: 'Oat bowl', serving_size: '1 bowl', calories: 190, protein_g: 5, carbs_g: 30, fat_g: 3,
      ingredients: [{ kind: 'ingredient', name: 'Rolled oats', amount: '50', unit: 'g', label_ingredient_id: oatsId }],
    });
    expect(res.status).toBe(201);
    return res.body;
  }

  it('logs an existing recipe that uses it, through the app', async () => {
    const { app, ids, asA } = setup();
    const recipe = await recipeWithOats(app, asA, ids.oats);
    await request(app).post(`/api/label-ingredients/${ids.oats}/archive`).set(asA).expect(200);

    const plain = await request(app).post('/api/log').set(asA).send({ recipe_id: recipe.id, date: '2026-12-01', servings: 1 });
    expect(plain.status).toBe(201);
    // Edited-amount receipt, as the Log Meal modal sends it: re-resolved from the library row.
    const receipt = await request(app).post('/api/log').set(asA).send({
      recipe_id: recipe.id, date: '2026-12-01', servings: 1,
      ingredients: [{ name: 'Rolled oats', amount: 100, unit: 'g', label_ingredient_id: ids.oats }],
    });
    expect(receipt.status).toBe(201);
    expect(Number(receipt.body.recipe_calories)).toBeCloseTo(380, 5);
  });

  it('an old entry still reads and can be edited after the row is archived', async () => {
    const { app, ids, asA } = setup();
    const recipe = await recipeWithOats(app, asA, ids.oats);
    const { body: entry } = await request(app).post('/api/log').set(asA).send({
      recipe_id: recipe.id, date: '2026-12-01', servings: 1,
      ingredients: [{ name: 'Rolled oats', amount: 50, unit: 'g', label_ingredient_id: ids.oats }],
    });
    await request(app).post(`/api/label-ingredients/${ids.oats}/archive`).set(asA).expect(200);

    const day = await request(app).get('/api/log?date=2026-12-01').set(asA);
    expect(day.status).toBe(200);
    const read = day.body.find(e => e.id === entry.id);
    expect(Number(read.recipe_calories)).toBeCloseTo(190, 5);
    const snap = typeof read.ingredients_json === 'string' ? JSON.parse(read.ingredients_json) : read.ingredients_json;
    expect(snap[0].label_ingredient_id).toBe(ids.oats);

    const edited = await request(app).put(`/api/log/${entry.id}`).set(asA).send({
      servings: 2,
      ingredients: [{ name: 'Rolled oats', amount: 75, unit: 'g', label_ingredient_id: ids.oats }],
    });
    expect(edited.status).toBe(200);
    expect(Number(edited.body.recipe_calories)).toBeCloseTo(285, 5);
  });
});

describe('barcode match ignores archived rows', () => {
  function barcodeApp() {
    const db = createDb(':memory:');
    const userId = createUser(db, 'scan@archive.test').id;
    const app = express();
    const { attachUser, requireAuth } = createAuthMiddleware(db);
    app.use(express.json());
    app.use(attachUser);
    app.use(requireAuth);
    const miss = jest.fn(async () => ({ ok: false, status: 404, json: async () => ({ status: 0 }) }));
    app.use('/api/barcode', createBarcodeRouter(db, { fetchImpl: miss }));
    return { app, db, userId };
  }

  it('reports an active saved product, but not an archived one', async () => {
    const { app, db, userId } = barcodeApp();
    const id = insertIngredient(db, userId, 'Granola', { barcode: '99887766' });
    expect((await request(app).get('/api/barcode/99887766')).body.existing_ingredient).toMatchObject({ id });

    db.prepare('UPDATE label_ingredients SET is_archived = 1 WHERE id = ?').run(id);
    const res = await request(app).get('/api/barcode/99887766');
    expect(res.status).toBe(404);
    expect(res.body.existing_ingredient).toBeUndefined();
  });
});

describe('AI logger and substitutes do not see archived rows', () => {
  let sent;
  function mockProvider(content) {
    process.env.AI_PROVIDER = 'openai';
    process.env.OPENAI_API_KEY = 'test';
    sent = null;
    global.fetch = jest.fn(async (_url, init) => {
      sent = JSON.parse(init.body).messages.map(m => m.content).join('\n');
      return { ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify(content) } }] }) };
    });
  }

  it('drops archived rows from the substitute library', async () => {
    const { app, db, ids, asA } = setup();
    db.prepare('UPDATE label_ingredients SET is_archived = 1 WHERE id = ?').run(ids.oats);
    mockProvider({ suggestions: [{ label_ingredient_id: ids.oats, reason: 'x' }] });
    const res = await request(app).post('/api/ai/suggest-substitutes').set(asA).send({
      ingredient: { name: 'Granola' },
      library: [{ id: ids.oats, name: 'Rolled oats' }, { id: ids.salmon, name: 'Salmon fillet' }],
    });
    expect(res.status).toBe(200);
    expect(sent).toContain('Salmon fillet');
    expect(sent).not.toContain('Rolled oats');
    // Even if the model names the archived id, it is not offered back.
    expect(res.body.suggestions.map(s => s.label_ingredient_id)).not.toContain(ids.oats);
  });

  it('drops an archived-only name from the logger\'s saved list, keeping names an active row shares', async () => {
    const { app, db, a, ids, asA } = setup();
    db.prepare('UPDATE label_ingredients SET is_archived = 1 WHERE id = ?').run(ids.oats);
    // An archived and an active row with the same name: the name stays.
    insertIngredient(db, a, 'Salmon fillet');
    db.prepare('UPDATE label_ingredients SET is_archived = 1 WHERE id = ?').run(ids.salmon);
    mockProvider({
      mealName: 'Dinner',
      ingredients: [{ name: 'Salmon', quantity: 1, unit: 'filet', calories: 350, protein: 34, carbs: 0, fat: 22 }],
      totals: { calories: 350, protein: 34, carbs: 0, fat: 22 },
    });
    const res = await request(app).post('/api/ai/macro-estimate').set(asA).send({
      description: 'salmon and oats',
      savedIngredients: [{ name: 'Rolled oats', unit: 'g' }, { name: 'Salmon fillet', unit: 'g' }],
    });
    expect(res.status).toBe(200);
    expect(sent).toContain('Salmon fillet');
    expect(sent).not.toContain('Rolled oats');
  });
});

describe('MCP', () => {
  let ctx;
  beforeEach(() => {
    ctx = setup(); // user A is the first user, so the owner token maps to A
    process.env.MCP_API_TOKEN = 'test-mcp-secret-token';
    delete process.env.MCP_USER_ID;
  });

  const call = async (name, args) => {
    const res = await request(ctx.app)
      .post('/mcp')
      .set('Authorization', 'Bearer test-mcp-secret-token')
      .set('Accept', 'application/json, text/event-stream')
      .send({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
    expect(res.status).toBe(200);
    return { isError: !!res.body.result.isError, body: JSON.parse(res.body.result.content[0].text) };
  };
  const archive = id => call('archive_food_item', { label_ingredient_id: id });

  it('search_ingredients leaves archived rows out unless include_archived', async () => {
    await archive(ctx.ids.oats);
    const plain = await call('search_ingredients', { query: 'oats' });
    expect(plain.body.ingredients).toEqual([]);
    const all = await call('search_ingredients', {});
    expect(all.body.ingredients.map(i => i.id)).toEqual([ctx.ids.salmon]);
    expect(all.body.ingredients[0].is_archived).toBeUndefined();

    const withArchived = await call('search_ingredients', { query: 'oats', include_archived: true });
    expect(withArchived.body.ingredients).toHaveLength(1);
    expect(withArchived.body.ingredients[0]).toMatchObject({ id: ctx.ids.oats, is_archived: true });

    const batch = await call('search_ingredients', { queries: ['oats', 'salmon'] });
    expect(batch.body.results[0].ingredients).toEqual([]);
    expect(batch.body.results[1].ingredients).toHaveLength(1);
  });

  it('get_ingredient reads an archived row by id and flags it', async () => {
    await archive(ctx.ids.oats);
    const { isError, body } = await call('get_ingredient', { label_ingredient_id: ctx.ids.oats });
    expect(isError).toBe(false);
    expect(body).toMatchObject({ id: ctx.ids.oats, name: 'Rolled oats', is_archived: true });
  });

  it('log_meal by an archived id still logs, with a warning', async () => {
    await archive(ctx.ids.oats);
    const { isError, body } = await call('log_meal', {
      date: '2026-12-01', weight_basis: 'raw',
      items: [{ label_ingredient_id: ctx.ids.oats, quantity_g: 50, nutrition_source: 'label' }],
    });
    expect(isError).toBe(false);
    expect(body.entry.per_serving.calories).toBeCloseTo(190, 1);
    expect(body.warnings.join(' ')).toMatch(/archived/);
  });

  it('a saved recipe that uses an archived row still logs and reads over MCP', async () => {
    const created = await call('create_recipe', {
      name: 'Oat bowl', lines: [{ label_ingredient_id: ctx.ids.oats, quantity_g: 50 }],
    });
    expect(created.isError).toBe(false);
    await archive(ctx.ids.oats);

    const logged = await call('log_meal', {
      date: '2026-12-01', items: [{ recipe_id: created.body.recipe_id, servings: 1 }],
    });
    expect(logged.isError).toBe(false);
    expect(logged.body.entry.per_serving.calories).toBeCloseTo(190, 1);

    const adjusted = await call('log_meal', {
      date: '2026-12-01',
      items: [{ recipe_id: created.body.recipe_id, servings: 1, adjust: [{ label_ingredient_id: ctx.ids.oats, quantity_g: 100 }] }],
    });
    expect(adjusted.isError).toBe(false);
    expect(adjusted.body.entry.per_serving.calories).toBeCloseTo(380, 1);

    const recipe = await call('get_recipe', { recipe_id: created.body.recipe_id });
    expect(recipe.body.lines[0]).toMatchObject({ label_ingredient_id: ctx.ids.oats, is_archived: true });
    expect(recipe.body.lines[0].calories).toBeCloseTo(190, 1);
    expect(recipe.body.lines[0].error).toBeUndefined();
  });

  it('add_food_item: an archived look-alike does not block, but is named', async () => {
    await archive(ctx.ids.oats);
    const food = {
      name: 'Rolled oats', weight_basis: 'raw', nutrition_source: 'label',
      calories_per_100g: 370, protein_g_per_100g: 13, carbs_g_per_100g: 60, fat_g_per_100g: 7,
    };
    const { isError, body } = await call('add_food_item', food);
    expect(isError).toBe(false);
    expect(body.warnings.join(' ')).toMatch(new RegExp(`archived.*#${ctx.ids.oats}`));
    expect(body.similar_library_items.map(s => s.id)).not.toContain(ctx.ids.oats);

    // The new active row does block a second copy, exactly as before.
    const again = await call('add_food_item', food);
    expect(again.isError).toBe(true);
    expect(again.body.code).toBe('DUPLICATE_FOOD');
    expect(again.body.matching.map(m => m.id)).toEqual([body.label_ingredient_id]);
    expect(again.body.matching[0].is_archived).toBeUndefined();
  });

  it('archive_food_item is audited and revert_mcp_write unarchives', async () => {
    const { body } = await archive(ctx.ids.oats);
    expect(body).toMatchObject({ op: 'archive_food_item', label_ingredient_id: ctx.ids.oats, is_archived: true, was_archived: false });
    expect(body.no_change).toBeUndefined();
    expect(archivedFlag(ctx.db, ctx.ids.oats)).toBe(1);

    const again = await archive(ctx.ids.oats);
    expect(again.body.no_change).toBe(true);

    const rev = await call('revert_mcp_write', { audit_id: body.audit_id });
    // The second (no-change) archive still holds the state the first one wrote.
    expect(rev.isError).toBe(false);
    expect(archivedFlag(ctx.db, ctx.ids.oats)).toBe(0);
    const twice = await call('revert_mcp_write', { audit_id: body.audit_id });
    expect(twice.body.code).toBe('ALREADY_REVERTED');
  });

  it('unarchive_food_item restores search, and its revert archives again', async () => {
    await archive(ctx.ids.oats);
    const { body } = await call('unarchive_food_item', { label_ingredient_id: ctx.ids.oats });
    expect(body).toMatchObject({ is_archived: false, was_archived: true });
    expect((await call('search_ingredients', { query: 'oats' })).body.ingredients).toHaveLength(1);

    await call('revert_mcp_write', { audit_id: body.audit_id });
    expect(archivedFlag(ctx.db, ctx.ids.oats)).toBe(1);
  });

  it('revert refuses when the app flipped the flag since', async () => {
    const { body } = await archive(ctx.ids.oats);
    await request(ctx.app).post(`/api/label-ingredients/${ctx.ids.oats}/unarchive`).set(ctx.asA).expect(200);
    const rev = await call('revert_mcp_write', { audit_id: body.audit_id });
    expect(rev.isError).toBe(true);
    expect(rev.body.code).toBe('NOT_REVERTIBLE');
    expect(archivedFlag(ctx.db, ctx.ids.oats)).toBe(0);
  });

  it('write_batch archives, and reverting the batch restores', async () => {
    const { isError, body } = await call('write_batch', {
      operations: [
        { op: 'archive_food_item', label_ingredient_id: ctx.ids.oats },
        { op: 'archive_food_item', label_ingredient_id: ctx.ids.salmon },
      ],
    });
    expect(isError).toBe(false);
    expect(archivedFlag(ctx.db, ctx.ids.oats)).toBe(1);
    expect(archivedFlag(ctx.db, ctx.ids.salmon)).toBe(1);
    const rev = await call('revert_mcp_write', { audit_id: body.audit_id });
    expect(rev.isError).toBe(false);
    expect(archivedFlag(ctx.db, ctx.ids.oats)).toBe(0);
    expect(archivedFlag(ctx.db, ctx.ids.salmon)).toBe(0);
  });

  it('cannot archive or read another user\'s row', async () => {
    const res = await archive(ctx.ids.bRow);
    expect(res.isError).toBe(true);
    expect(res.body.error).toMatch(/not found/);
    expect(archivedFlag(ctx.db, ctx.ids.bRow)).toBe(0);
    const read = await call('get_ingredient', { label_ingredient_id: ctx.ids.bRow });
    expect(read.isError).toBe(true);
  });

  it('refuses unknown parameters', async () => {
    const direct = writes.archiveFoodItem(ctx.db, ctx.a, { label_ingredient_id: ctx.ids.oats, name: 'x' });
    expect(direct.code).toBe('UNKNOWN_PARAM');
    const batch = await call('write_batch', {
      operations: [{ op: 'unarchive_food_item', label_ingredient_id: ctx.ids.oats, name: 'x' }],
    });
    expect(batch.body.code).toBe('UNKNOWN_PARAM');
    expect(archivedFlag(ctx.db, ctx.ids.oats)).toBe(0);
  });
});
